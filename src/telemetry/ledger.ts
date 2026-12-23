import { createHash, randomUUID } from "node:crypto"
import { setImmediate as yieldToHost } from "node:timers/promises"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import type { Schema } from "effect"
import type { TokenTelemetryRecord, ReadonlyTokenRecord, ApiPriceSnapshot, FrozenApiCost } from "./types.ts"
import type { CatalogPrice } from "./prices.ts"
import { frozenApiCost } from "./costs.ts"
import { asServedModel } from "./served-model.ts"
import { addPerformance, asPerformanceHistogram, type PerformanceHistogram } from "./performance.ts"
import { exclusive } from "./lock.ts"
import { compareRawRecords, dropRawRows, markRawChanged, markRawMaintenanceFailure, moveRawMarker, pruneRawMarkers, withRawRows, type RawScan, type RawSource } from "./raw-cache.ts"

const PREFIX = "quartermaster:telemetry:v1:"
// Read-only: daily rollups written before lifetime rows existed.
const ROLLUP_PREFIX = "quartermaster:telemetry:rollup:v1:"
const LIFETIME_PREFIX = "quartermaster:telemetry:lifetime:v1:"
const TOMBSTONE_PREFIX = "quartermaster:telemetry:tombstone:v1:"
const FOLD_JOURNAL_KEY = "quartermaster:telemetry:fold-journal:v1"
const COMPACT_JOURNAL_KEY = "quartermaster:telemetry:compact-journal:v1"
const FOLD_BATCH = 1_000
const DAY_MS = 86_400_000
export const TOKEN_LEDGER_RETENTION_MS = 90 * DAY_MS
export const TOKEN_LEDGER_MAX_TOMBSTONES = 50_000
export const TOKEN_LEDGER_MAX_LIFETIME_SESSIONS = 2_000
const PAGE_SIZE = 1_000
// One retention pass at a time across ledgers in this process, so two folds
// cannot overlap on the same rows. Independent processes are not coordinated.
const MAINTENANCE_LOCK = "token-ledger:maintenance"
// Bounded attempts when the folded history moves under one snapshot read.
const SNAPSHOT_ATTEMPTS = 3
// Written into journals this process creates. A journal without our owner was
// written by another process (or an older build) and is never replayed here.
const JOURNAL_OWNER_KEY = Symbol.for("quartermaster.token-fold-owner")
const ownerState = globalThis as { [JOURNAL_OWNER_KEY]?: string }
const JOURNAL_OWNER = ownerState[JOURNAL_OWNER_KEY] ??= randomUUID()
// Journals this process is applying right now (always under the maintenance
// lock). Recovery elsewhere in the process leaves them to that apply instead of
// queueing on the lock it holds, which could invert against a storage callback.
const JOURNAL_APPLYING_KEY = Symbol.for("quartermaster.token-fold-applying")
const applyingState = globalThis as { [JOURNAL_APPLYING_KEY]?: number }
const journalApplying = (): boolean => (applyingState[JOURNAL_APPLYING_KEY] ?? 0) > 0
async function whileApplying<T>(operation: () => Promise<T>): Promise<T> {
  applyingState[JOURNAL_APPLYING_KEY] = (applyingState[JOURNAL_APPLYING_KEY] ?? 0) + 1
  try {
    return await operation()
  } finally {
    applyingState[JOURNAL_APPLYING_KEY] = (applyingState[JOURNAL_APPLYING_KEY] ?? 1) - 1
  }
}

// One agent, provider, model, and variant inside a day's pruned rows. Plugin
// identity is not on the step, so it is not here. Sum the cache fields for a
// hit rate; unknownCacheRecords means that rate is incomplete.
export interface TokenRollupSlice {
  agentID: string | null
  providerID: string | null
  modelID: string | null
  variant: string | null
  // Part of the row's identity when known; absent on unknown and older rows.
  servedModel?: string
  records: number
  observedTokens: number
  unknownTokenRecords: number
  partialRecords: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  unknownCacheRecords: number
  hostCostUSD: number
  hostCostMissing: number
}

// Pruned records keep their daily counts so a report does not silently lose
// usage older than the raw window. slices keeps the category totals. A rollup
// written before slices existed still counts in the day total only.
export interface TokenRollup {
  projectID: string | null
  day: number
  records: number
  observedTokens: number
  unknownTokenRecords: number
  slices: TokenRollupSlice[]
}

// One all-time combination for a project. Same counters as a daily slice, no
// day: a step past the raw window has no time identity left to filter on.
// The session ids survive the fold so a retired session can still be listed,
// until 90-day session-row compaction merges it into the hostSessionID: null row.
export interface TokenLifetime extends TokenRollupSlice {
  projectID: string | null
  hostSessionID: string | null
  parentSessionID: string | null
  // Frozen API costs accumulated when rows leave the raw window.
  apiCost?: FrozenApiCost
  apiRecords?: number
  apiUnknownRecords?: number
  // Keyed to the model observed live. A later replay can revise usage to a
  // different model, leaving this row with timing but no accounting records.
  performance?: PerformanceHistogram
  /** Timestamp of the most recent fold into this lifetime row. */
  lastFoldedAt?: number
}

type SliceIdentity = Pick<TokenRollupSlice, "agentID" | "providerID" | "modelID" | "variant" | "servedModel">
const sliceIdentity = (item: SliceIdentity) => [item.agentID, item.providerID, item.modelID, item.variant]

const lifetimeKey = (
  projectID: string | null,
  item: SliceIdentity &
    Partial<Pick<TokenLifetime, "hostSessionID" | "parentSessionID">>,
) => `${LIFETIME_PREFIX}${encodeURIComponent(JSON.stringify([
  projectID,
  ...sliceIdentity(item),
  item.hostSessionID ?? null,
  item.parentSessionID ?? null,
  // Appended only when known, so rows written before this field keep their key.
  ...(item.servedModel === undefined ? [] : [item.servedModel]),
]))}`

// A raw step names its agent hostAgentID; a stored slice names it agentID.
const identityOf = (record: TokenTelemetryRecord) => ({
  agentID: record.hostAgentID,
  providerID: record.providerID,
  modelID: record.modelID,
  variant: record.variant,
  ...(record.servedModel === undefined ? {} : { servedModel: record.servedModel }),
})

const countable = (item: unknown): item is number => typeof item === "number" && Number.isSafeInteger(item) && item >= 0

const nonnegative = (item: unknown): item is number => typeof item === "number" && Number.isFinite(item) && item >= 0

export function asApiPrice(value: unknown): ApiPriceSnapshot | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const snapshot = value as Partial<ApiPriceSnapshot>
  const recordedAt = snapshot.recordedAt
  const source = snapshot.source
  const rawPrices = snapshot.prices
  if (!countable(recordedAt) || (source !== "catalog" && source !== "unavailable") ||
    !Array.isArray(rawPrices) || rawPrices.length > 32 ||
    (source === "unavailable" && rawPrices.length > 0)) return undefined
  const prices: CatalogPrice[] = []
  for (const row of rawPrices) {
    if (typeof row !== "object" || row === null) return undefined
    const item = row as unknown as Record<string, unknown>
    const input = item.input
    const output = item.output
    const cacheRead = item.cacheRead
    const cacheWrite = item.cacheWrite
    const tierSize = item.tierSize
    if (!nonnegative(input) || !nonnegative(output) || !nonnegative(cacheRead) ||
      !nonnegative(cacheWrite) ||
      !(tierSize === null || (Number.isSafeInteger(tierSize) && (tierSize as number) > 0)) ||
      (item.cacheReadKnown !== undefined && typeof item.cacheReadKnown !== "boolean") ||
      (item.cacheWriteKnown !== undefined && typeof item.cacheWriteKnown !== "boolean")) return undefined
    prices.push({
      tierSize: tierSize as number | null,
      input,
      output,
      cacheRead,
      cacheWrite,
      ...(item.cacheReadKnown === undefined ? {} : { cacheReadKnown: item.cacheReadKnown }),
      ...(item.cacheWriteKnown === undefined ? {} : { cacheWriteKnown: item.cacheWriteKnown }),
    })
  }
  const basis = snapshot.basis
  if (basis !== undefined && basis !== "served-model" && basis !== "alias-fallback") return undefined
  return { recordedAt, source, prices, ...(basis === undefined ? {} : { basis }) }
}

export function asFrozenCost(value: unknown): FrozenApiCost | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const cost = value as Partial<FrozenApiCost>
  const input = cost.input
  const output = cost.output
  const cacheRead = cost.cacheRead
  const cacheWrite = cost.cacheWrite
  const total = cost.total
  const pricedRecords = cost.pricedRecords
  const unpricedRecords = cost.unpricedRecords
  const partialRecords = cost.partialRecords
  const cacheUnpricedRecords = cost.cacheUnpricedRecords
  const pricedTokens = cost.pricedTokens
  const unpricedTokens = cost.unpricedTokens
  const unknownTokenRecords = cost.unknownTokenRecords
  const currency = (cost as { currency?: unknown }).currency
  if (currency !== undefined && currency !== "USD") return undefined
  if (!nonnegative(input) || !nonnegative(output) || !nonnegative(cacheRead) ||
    !nonnegative(cacheWrite) || !nonnegative(total) ||
    !countable(pricedRecords) || !countable(unpricedRecords) ||
    !countable(partialRecords) || !countable(cacheUnpricedRecords)) return undefined
  if (pricedTokens !== undefined && !countable(pricedTokens)) return undefined
  if (unpricedTokens !== undefined && !countable(unpricedTokens)) return undefined
  if (unknownTokenRecords !== undefined && !countable(unknownTokenRecords)) return undefined
  const totalRecords = pricedRecords + unpricedRecords
  if (!Number.isSafeInteger(totalRecords)) return undefined
  if (unknownTokenRecords !== undefined && unknownTokenRecords > totalRecords) return undefined
  if (partialRecords > totalRecords) return undefined
  if (cacheUnpricedRecords > totalRecords) return undefined
  const sum = input + output + cacheRead + cacheWrite
  if (!Number.isFinite(sum) || Math.abs(sum - total) > 1e-9 * Math.max(1, Math.abs(total))) return undefined
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    pricedRecords,
    unpricedRecords,
    partialRecords,
    cacheUnpricedRecords,
    ...(pricedTokens === undefined ? {} : { pricedTokens }),
    ...(unpricedTokens === undefined ? {} : { unpricedTokens }),
    ...(unknownTokenRecords === undefined ? {} : { unknownTokenRecords }),
  }
}

const nullableName = (item: unknown) => item === null || (typeof item === "string" && item.length > 0)

function asSlice(value: unknown): TokenRollupSlice | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const slice = value as Partial<TokenRollupSlice>
  if (
    !nullableName(slice.agentID) || !nullableName(slice.providerID) || !nullableName(slice.modelID) ||
    !nullableName(slice.variant) || (slice.providerID === null) !== (slice.modelID === null) ||
    !countable(slice.records) || !countable(slice.observedTokens) || !countable(slice.unknownTokenRecords) ||
    !countable(slice.partialRecords) || !countable(slice.input) || !countable(slice.output) ||
    !countable(slice.cacheRead) || !countable(slice.cacheWrite) || !countable(slice.reasoning) ||
    !countable(slice.unknownCacheRecords) || !countable(slice.hostCostMissing) ||
    typeof slice.hostCostUSD !== "number" || !Number.isFinite(slice.hostCostUSD) || slice.hostCostUSD < 0
  ) return undefined
  if (slice.servedModel !== undefined && asServedModel(slice.servedModel) !== slice.servedModel) return undefined
  return {
    ...(slice.servedModel === undefined ? {} : { servedModel: slice.servedModel }),
    agentID: slice.agentID!,
    providerID: slice.providerID!,
    modelID: slice.modelID!,
    variant: slice.variant!,
    records: slice.records!,
    observedTokens: slice.observedTokens!,
    unknownTokenRecords: slice.unknownTokenRecords!,
    partialRecords: slice.partialRecords!,
    input: slice.input!,
    output: slice.output!,
    cacheRead: slice.cacheRead!,
    cacheWrite: slice.cacheWrite!,
    reasoning: slice.reasoning!,
    unknownCacheRecords: slice.unknownCacheRecords!,
    hostCostUSD: slice.hostCostUSD,
    hostCostMissing: slice.hostCostMissing!,
  }
}

function asRollup(value: unknown): TokenRollup | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const rollup = value as Partial<TokenRollup>
  if (rollup.projectID !== null && (typeof rollup.projectID !== "string" || !rollup.projectID)) return undefined
  if (!countable(rollup.day) || !countable(rollup.records) || !countable(rollup.observedTokens) || !countable(rollup.unknownTokenRecords)) {
    return undefined
  }
  let slices: TokenRollupSlice[] = []
  if (rollup.slices !== undefined) {
    if (!Array.isArray(rollup.slices)) return undefined
    const parsed = rollup.slices.map((item) => asSlice(item))
    if (parsed.some((item) => item === undefined)) return undefined
    slices = parsed as TokenRollupSlice[]
  }
  return {
    projectID: rollup.projectID!,
    day: rollup.day!,
    records: rollup.records!,
    observedTokens: rollup.observedTokens!,
    unknownTokenRecords: rollup.unknownTokenRecords!,
    slices,
  }
}

function asLifetime(value: unknown): TokenLifetime | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const projectID = (value as { projectID?: unknown }).projectID
  if (projectID !== null && (typeof projectID !== "string" || !projectID)) return undefined
  const session = value as { hostSessionID?: unknown; parentSessionID?: unknown }
  if (!nullableName(session.hostSessionID) || !nullableName(session.parentSessionID)) return undefined
  const slice = asSlice(value)
  if (!slice) return undefined
  const apiCost = (value as { apiCost?: unknown }).apiCost === undefined
    ? undefined : asFrozenCost((value as { apiCost?: unknown }).apiCost)
  if ((value as { apiCost?: unknown }).apiCost !== undefined && apiCost === undefined) return undefined
  const apiRecords = (value as { apiRecords?: unknown }).apiRecords
  const apiUnknownRecords = (value as { apiUnknownRecords?: unknown }).apiUnknownRecords
  if (apiRecords !== undefined && !countable(apiRecords)) return undefined
  if (apiUnknownRecords !== undefined && !countable(apiUnknownRecords)) return undefined
  if (apiUnknownRecords !== undefined && apiRecords === undefined) return undefined
  if (apiRecords !== undefined && (apiUnknownRecords === undefined || apiRecords + (apiUnknownRecords as number) !== slice.records)) return undefined
  if (apiRecords !== undefined && apiRecords > 0 && apiCost === undefined) return undefined
  if (apiCost !== undefined && apiRecords === undefined) return undefined
  if (apiCost !== undefined && apiCost.pricedRecords + apiCost.unpricedRecords !== (apiRecords as number)) return undefined
  const performance = slice.providerID && slice.modelID
    ? asPerformanceHistogram((value as { performance?: unknown }).performance) : undefined
  const lastFoldedAt = (value as { lastFoldedAt?: unknown }).lastFoldedAt
  if (lastFoldedAt !== undefined && !countable(lastFoldedAt)) return undefined
  return {
    projectID: projectID as string | null,
    hostSessionID: (session.hostSessionID as string | null | undefined) ?? null,
    parentSessionID: (session.parentSessionID as string | null | undefined) ?? null,
    ...slice,
    ...(apiCost === undefined ? {} : { apiCost }),
    ...(apiRecords === undefined ? {} : { apiRecords: apiRecords as number }),
    ...(apiUnknownRecords === undefined ? {} : { apiUnknownRecords: apiUnknownRecords as number }),
    ...(performance === undefined ? {} : { performance }),
    ...(lastFoldedAt === undefined ? {} : { lastFoldedAt }),
  }
}

function emptySlice(record: TokenTelemetryRecord): TokenRollupSlice {
  return {
    agentID: record.hostAgentID,
    providerID: record.providerID,
    modelID: record.modelID,
    variant: record.variant,
    ...(record.servedModel === undefined ? {} : { servedModel: record.servedModel }),
    records: 0,
    observedTokens: 0,
    unknownTokenRecords: 0,
    partialRecords: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    unknownCacheRecords: 0,
    hostCostUSD: 0,
    hostCostMissing: 0,
  }
}

// Budgets count input + output only (report.ts observedTokens adds reasoning and cache); do not unify.
function knownTokenTotal(record: TokenTelemetryRecord): number | undefined {
  const counts = record.counts
  if (!counts) return undefined
  const total = counts.input + counts.output
  return Number.isSafeInteger(total) && total >= 0 ? total : undefined
}

// The one place a step's counters are added, so a daily slice and a lifetime
// row can never drift apart.
function addToSlice(slice: TokenRollupSlice, record: TokenTelemetryRecord): void {
  const total = knownTokenTotal(record)
  slice.records += 1
  if (total === undefined || !Number.isSafeInteger(slice.observedTokens + total)) slice.unknownTokenRecords += 1
  else slice.observedTokens += total
  if (record.partial) slice.partialRecords += 1
  const counts = record.counts
  if (counts) {
    slice.input = addStored(slice.input, counts.input)
    slice.output = addStored(slice.output, counts.output)
    slice.cacheRead = addStored(slice.cacheRead, counts.cacheRead)
    slice.cacheWrite = addStored(slice.cacheWrite, counts.cacheWrite)
    slice.reasoning = addStored(slice.reasoning, counts.reasoning)
  }
  if (!knownCacheCounts(record)) slice.unknownCacheRecords += 1
  const hostCost = record.hostCostUSD
  if (typeof hostCost === "number" && Number.isFinite(hostCost) && hostCost >= 0 && Number.isFinite(slice.hostCostUSD + hostCost)) {
    slice.hostCostUSD += hostCost
  } else slice.hostCostMissing += 1
}

function knownCacheCounts(record: TokenTelemetryRecord): boolean {
  if (record.usageStatus !== "reported" || record.partial !== false || !record.counts) return false
  const { cacheRead, cacheWrite } = record.counts
  return Number.isSafeInteger(cacheRead) && cacheRead >= 0 && Number.isSafeInteger(cacheWrite) && cacheWrite >= 0
}

function addStored(sum: number, value: number): number {
  return Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(sum + value) ? sum + value : sum
}

function addFrozenApiCost(row: TokenLifetime, record: TokenTelemetryRecord): void {
  // A row folded before snapshots existed has no api coverage yet: count its
  // existing records as historical-unknown before adding this batch's record.
  if (row.apiRecords === undefined && row.apiUnknownRecords === undefined && row.records > 0) {
    row.apiUnknownRecords = row.records
  } else if (row.apiRecords !== undefined && row.apiUnknownRecords === undefined) {
    row.apiUnknownRecords = Math.max(0, row.records - row.apiRecords)
  }
  row.apiRecords ??= 0
  row.apiUnknownRecords ??= 0
  const cost = frozenApiCost(record)
  if (!cost) {
    row.apiUnknownRecords = (row.apiUnknownRecords ?? 0) + 1
    return
  }
  const total: FrozenApiCost = row.apiCost ?? {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0,
    pricedRecords: 0, unpricedRecords: 0, partialRecords: 0, cacheUnpricedRecords: 0,
  }
  const addMoney = (sum: number, value: number) => {
    const next = sum + value
    if (!Number.isFinite(next) || next < 0) throw new Error("Token lifetime API cost overflow")
    return next
  }
  const addCount = (sum: number, value: number) => {
    const next = sum + value
    if (!Number.isSafeInteger(next) || next < 0) throw new Error("Token lifetime API count overflow")
    return next
  }
  total.input = addMoney(total.input, cost.input)
  total.output = addMoney(total.output, cost.output)
  total.cacheRead = addMoney(total.cacheRead, cost.cacheRead)
  total.cacheWrite = addMoney(total.cacheWrite, cost.cacheWrite)
  total.total = addMoney(total.total, cost.total)
  total.pricedRecords = addCount(total.pricedRecords, cost.pricedRecords)
  total.unpricedRecords = addCount(total.unpricedRecords, cost.unpricedRecords)
  total.partialRecords = addCount(total.partialRecords, cost.partialRecords)
  total.cacheUnpricedRecords = addCount(total.cacheUnpricedRecords, cost.cacheUnpricedRecords)
  total.pricedTokens = addCount(total.pricedTokens ?? 0, cost.pricedTokens ?? 0)
  total.unpricedTokens = addCount(total.unpricedTokens ?? 0, cost.unpricedTokens ?? 0)
  total.unknownTokenRecords = addCount(total.unknownTokenRecords ?? 0, cost.unknownTokenRecords ?? 0)
  row.apiCost = total
  row.apiRecords = addCount(row.apiRecords ?? 0, 1)
}

export interface TokenLedgerOptions {
  now?: () => number
  retentionMs?: number
  tombstoneRetentionMs?: number
  maxTombstones?: number
  sessionLifetimeRetentionMs?: number
  maxLifetimeSessionRows?: number
  /** Called with raw records that destructive maintenance removed. */
  onRemove?: (records: readonly TokenTelemetryRecord[]) => void
  /** Resolve a model's API price table once, before the first durable write. */
  apiPrice?: (providerID: string, modelID: string) => Promise<readonly CatalogPrice[] | null | undefined>
  /** Price table of the concrete model that served a claude-agent alias. */
  servedPrice?: (servedModel: string) => Promise<readonly CatalogPrice[] | null | undefined>
}

export interface TokenLedgerQuery {
  projectID?: string | null
  limit?: number
}

type TokenLedgerListQuery = TokenLedgerQuery & {
  /** With projectID, also include rows whose project is unresolved (null). */
  includeUnknownProject?: boolean
}

function keyFor(id: string) {
  return `${PREFIX}${encodeURIComponent(id)}`
}

function inProjectQuery(record: TokenTelemetryRecord, query: TokenLedgerListQuery): boolean {
  return query.projectID === undefined ||
    record.hostProjectID === query.projectID ||
    (query.includeUnknownProject === true && record.hostProjectID === null)
}

function asRecord(value: unknown): TokenTelemetryRecord | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Partial<TokenTelemetryRecord>
  if (
    record.hostContractVersion !== "2.0.18" ||
    (record.sourceEvent !== "session.step.ended" && record.sourceEvent !== "session.step.failed") ||
    typeof record.hostEventID !== "string" || !record.hostEventID ||
    typeof record.hostSessionID !== "string" || !record.hostSessionID ||
    typeof record.hostMessageID !== "string" || !record.hostMessageID ||
    typeof record.completedAt !== "number" || !Number.isFinite(record.completedAt)
  ) return undefined
  const nullableString = (item: unknown) => item === null || (typeof item === "string" && item.length > 0)
  const hostAgentID = record.hostAgentID ?? null
  if (
    !nullableString(record.hostProjectID) || !nullableString(record.parentSessionID) ||
    !nullableString(hostAgentID) ||
    !nullableString(record.providerID) || !nullableString(record.modelID) || !nullableString(record.variant) ||
    (record.providerID === null) !== (record.modelID === null)
  ) return undefined
  const counts = record.counts
  if (counts !== null && (
    !counts || ![counts.input, counts.output, counts.reasoning, counts.cacheRead, counts.cacheWrite]
      .every((item) => typeof item === "number" && Number.isFinite(item))
  )) return undefined
  if (record.usageStatus !== (counts === null ? "missing" : "reported")) return undefined
  const partial = record.partial
  if (partial !== undefined && typeof partial !== "boolean") return undefined
  const hostCostUSD = record.hostCostUSD
  const hostCost = typeof hostCostUSD === "number" && Number.isFinite(hostCostUSD) && hostCostUSD >= 0 ? hostCostUSD : null
  const apiPrice = record.apiPrice === undefined ? undefined : asApiPrice(record.apiPrice)
  if (record.apiPrice !== undefined && apiPrice === undefined) return undefined
  const timing = record.performance
  const histogram = typeof timing === "object" && timing !== null && typeof timing.providerID === "string" &&
    timing.providerID.length > 0 && typeof timing.modelID === "string" && timing.modelID.length > 0 &&
    nullableString(timing.variant) ? asPerformanceHistogram(timing.histogram, 1) : undefined

  // Rebuild the whitelist so even a malformed stored value cannot export extra fields.
  return {
    hostContractVersion: "2.0.18",
    hostEventID: record.hostEventID,
    sourceEvent: record.sourceEvent,
    hostSessionID: record.hostSessionID,
    hostMessageID: record.hostMessageID,
    hostProjectID: record.hostProjectID!,
    parentSessionID: record.parentSessionID!,
    hostAgentID,
    ...(record.projectFallback === true ? { projectFallback: true } : {}),
    ...(record.agentFallback === true ? { agentFallback: true } : {}),
    providerID: record.providerID!,
    modelID: record.modelID!,
    variant: record.variant!,
    ...(record.modelFallback === true ? { modelFallback: true } : {}),
    ...(asServedModel(record.servedModel) === undefined ? {} : { servedModel: asServedModel(record.servedModel) }),
    completedAt: record.completedAt,
    counts: counts === null ? null : {
      input: counts.input,
      output: counts.output,
      reasoning: counts.reasoning,
      cacheRead: counts.cacheRead,
      cacheWrite: counts.cacheWrite,
    },
    usageStatus: record.usageStatus,
    partial: partial ?? false,
    hostCostUSD: hostCost,
    ...(apiPrice === undefined ? {} : { apiPrice }),
    ...(histogram && timing ? { performance: { providerID: timing.providerID, modelID: timing.modelID, variant: timing.variant, histogram } } : {}),
  }
}

async function scanAll(storage: StorageDomain, prefix: string = PREFIX) {
  const entries: Awaited<ReturnType<StorageDomain["scan"]>>["entries"][number][] = []
  let after: string | undefined
  while (true) {
    const page = await storage.scan({ prefix, after, limit: PAGE_SIZE })
    entries.push(...page.entries)
    if (!page.next || page.next === after) return entries
    after = page.next
    await yieldToHost()
  }
}

/** Index of the first row completed after `at`; rows are in completion order. */
function firstAfter(rows: readonly TokenTelemetryRecord[], at: number): number {
  let low = 0
  let high = rows.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (rows[middle]!.completedAt <= at) low = middle + 1
    else high = middle
  }
  return low
}

const tombstoneKey = (hostEventID: string) => `${TOMBSTONE_PREFIX}${encodeURIComponent(hostEventID)}`

function asTombstone(value: unknown): { version: 1; foldedAt?: number } | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const item = value as { version?: unknown; foldedAt?: unknown }
  if (item.version !== 1) return undefined
  if (item.foldedAt === undefined) return { version: 1 }
  return countable(item.foldedAt) ? { version: 1, foldedAt: item.foldedAt } : undefined
}

function mergeLifetimeRow(target: TokenLifetime, source: TokenLifetime): void {
  const prevTargetRecords = target.records
  target.records = addStored(target.records, source.records)
  target.observedTokens = addStored(target.observedTokens, source.observedTokens)
  target.unknownTokenRecords = addStored(target.unknownTokenRecords, source.unknownTokenRecords)
  target.partialRecords = addStored(target.partialRecords, source.partialRecords)
  target.input = addStored(target.input, source.input)
  target.output = addStored(target.output, source.output)
  target.cacheRead = addStored(target.cacheRead, source.cacheRead)
  target.cacheWrite = addStored(target.cacheWrite, source.cacheWrite)
  target.reasoning = addStored(target.reasoning, source.reasoning)
  target.unknownCacheRecords = addStored(target.unknownCacheRecords, source.unknownCacheRecords)
  if (Number.isFinite(target.hostCostUSD + source.hostCostUSD)) {
    target.hostCostUSD += source.hostCostUSD
  }
  target.hostCostMissing = addStored(target.hostCostMissing, source.hostCostMissing)

  if (target.apiRecords !== undefined || source.apiRecords !== undefined) {
    const tApi = target.apiRecords ?? 0
    const tUnk = target.apiRecords !== undefined ? (target.apiUnknownRecords ?? 0) : prevTargetRecords
    const sApi = source.apiRecords ?? 0
    const sUnk = source.apiRecords !== undefined ? (source.apiUnknownRecords ?? 0) : source.records
    target.apiRecords = tApi + sApi
    target.apiUnknownRecords = tUnk + sUnk
    if (target.apiCost || source.apiCost) {
      const a = target.apiCost
      const b = source.apiCost
      target.apiCost = {
        input: (a?.input ?? 0) + (b?.input ?? 0),
        output: (a?.output ?? 0) + (b?.output ?? 0),
        cacheRead: (a?.cacheRead ?? 0) + (b?.cacheRead ?? 0),
        cacheWrite: (a?.cacheWrite ?? 0) + (b?.cacheWrite ?? 0),
        total: (a?.total ?? 0) + (b?.total ?? 0),
        pricedRecords: (a?.pricedRecords ?? 0) + (b?.pricedRecords ?? 0),
        unpricedRecords: (a?.unpricedRecords ?? 0) + (b?.unpricedRecords ?? 0),
        partialRecords: (a?.partialRecords ?? 0) + (b?.partialRecords ?? 0),
        cacheUnpricedRecords: (a?.cacheUnpricedRecords ?? 0) + (b?.cacheUnpricedRecords ?? 0),
        ...((a?.pricedTokens !== undefined || b?.pricedTokens !== undefined)
          ? { pricedTokens: (a?.pricedTokens ?? 0) + (b?.pricedTokens ?? 0) } : {}),
        ...((a?.unpricedTokens !== undefined || b?.unpricedTokens !== undefined)
          ? { unpricedTokens: (a?.unpricedTokens ?? 0) + (b?.unpricedTokens ?? 0) } : {}),
        ...((a?.unknownTokenRecords !== undefined || b?.unknownTokenRecords !== undefined)
          ? { unknownTokenRecords: (a?.unknownTokenRecords ?? 0) + (b?.unknownTokenRecords ?? 0) } : {}),
      }
    }
  }
  if (source.performance) {
    addPerformance(target.performance ??= { version: 1 }, source.performance)
  }
  if (source.lastFoldedAt !== undefined) {
    target.lastFoldedAt = Math.max(target.lastFoldedAt ?? 0, source.lastFoldedAt)
  }
}

interface CompactJournal {
  version: 1
  owner?: string
  targets: Array<{ key: string; row: TokenLifetime }>
  removeKeys: string[]
}

function asCompactJournal(value: unknown): CompactJournal | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const journal = value as Partial<CompactJournal>
  if (journal.version !== 1 || !Array.isArray(journal.targets) || !Array.isArray(journal.removeKeys) ||
    journal.targets.length === 0 || journal.removeKeys.length === 0) return undefined
  const owner = journal.owner
  if (owner !== undefined && typeof owner !== "string") return undefined
  const targets: CompactJournal["targets"] = []
  const targetKeys = new Set<string>()
  for (const target of journal.targets) {
    if (typeof target !== "object" || target === null || typeof target.key !== "string" ||
      !target.key.startsWith(LIFETIME_PREFIX)) return undefined
    const row = asLifetime(target.row)
    if (!row || target.key !== lifetimeKey(row.projectID, row) || targetKeys.has(target.key)) return undefined
    targetKeys.add(target.key)
    targets.push({ key: target.key, row })
  }
  const removeKeys = new Set<string>()
  for (const key of journal.removeKeys) {
    if (typeof key !== "string" || !key.startsWith(LIFETIME_PREFIX) || targetKeys.has(key) || removeKeys.has(key)) return undefined
    removeKeys.add(key)
  }
  return { version: 1, ...(owner === undefined ? {} : { owner }), targets, removeKeys: [...removeKeys] }
}

interface FoldJournal {
  version: 1
  owner?: string
  targets: Array<{ key: string; row: TokenLifetime }>
  rawKeys: string[]
  tombstones: string[]
}

function asJournal(value: unknown): FoldJournal | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const journal = value as Partial<FoldJournal>
  if (journal.version !== 1 || !Array.isArray(journal.targets) || !Array.isArray(journal.rawKeys) ||
    !Array.isArray(journal.tombstones) || journal.rawKeys.length > FOLD_BATCH ||
    journal.tombstones.length > FOLD_BATCH || journal.targets.length === 0 ||
    journal.targets.length > FOLD_BATCH || journal.rawKeys.length === 0 ||
    journal.rawKeys.length !== journal.tombstones.length) return undefined
  const owner = journal.owner
  if (owner !== undefined && typeof owner !== "string") return undefined
  const targets: FoldJournal["targets"] = []
  const targetKeys = new Set<string>()
  for (const target of journal.targets) {
    if (typeof target !== "object" || target === null || typeof target.key !== "string" ||
      !target.key.startsWith(LIFETIME_PREFIX)) return undefined
    const row = asLifetime(target.row)
    if (!row || target.key !== lifetimeKey(row.projectID, row) || targetKeys.has(target.key)) return undefined
    if ((row.apiRecords === undefined) !== (row.apiUnknownRecords === undefined)) return undefined
    if (row.apiRecords !== undefined && row.apiRecords + (row.apiUnknownRecords ?? 0) !== row.records) return undefined
    if (row.apiCost && row.apiCost.pricedRecords + row.apiCost.unpricedRecords !== (row.apiRecords ?? 0)) return undefined
    targetKeys.add(target.key)
    targets.push({ key: target.key, row })
  }
  const ids = new Set<string>()
  const rawKeys = new Set<string>()
  for (let index = 0; index < journal.rawKeys.length; index++) {
    const rawKey = journal.rawKeys[index]
    const id = journal.tombstones[index]
    if (typeof rawKey !== "string" || typeof id !== "string" || id.length === 0 ||
      rawKey !== keyFor(id) || ids.has(id) || rawKeys.has(rawKey)) return undefined
    ids.add(id)
    rawKeys.add(rawKey)
  }
  return { version: 1, ...(owner === undefined ? {} : { owner }), targets, rawKeys: [...rawKeys], tombstones: [...ids] }
}

// Raw rows change through any instance on a shared store, so the count lives on
// the process, not on one ledger or one copy of this module.
const RAW_REVISION = Symbol.for("quartermaster.raw-ledger-revision")
const processState = globalThis as { [RAW_REVISION]?: number }

/** Moves whenever any ledger in this process writes or removes a raw row. */
export function rawLedgerRevision(): number {
  return processState[RAW_REVISION] ?? 0
}

function rawRowsChanged(): void {
  processState[RAW_REVISION] = rawLedgerRevision() + 1
}

interface RawEntries {
  rows: Map<string, TokenTelemetryRecord>
  invalid: string[]
}

// Folded-history fingerprint: every validated lifetime and rollup row by
// content, so an update to an existing row changes it as surely as a new key.
// Order is independent of the scan order.
function historyDigest(rollups: readonly TokenRollup[], lifetime: readonly TokenLifetime[]): string {
  const hash = createHash("sha256")
  const add = (tag: string, rows: readonly unknown[]) => {
    const lines = rows.map((row) => JSON.stringify(row)).sort()
    hash.update(`${tag}:${lines.length}\n`)
    for (const line of lines) hash.update(line).update("\n")
  }
  add("rollup", rollups)
  add("lifetime", lifetime)
  return hash.digest("hex")
}

export class TokenLedger {
  private pending = Promise.resolve()
  private written = 0
  // Per instance: first activity after startup, then at most once per 24 hours.
  private lastPrunedAt: number | undefined
  private readonly storage: StorageDomain
  private readonly now: () => number
  private readonly retentionMs: number
  private readonly tombstoneRetentionMs: number
  private readonly maxTombstones: number
  private readonly sessionLifetimeRetentionMs: number
  private readonly maxLifetimeSessionRows: number
  private readonly onRemove?: (records: readonly TokenTelemetryRecord[]) => void
  private readonly apiPrice?: TokenLedgerOptions["apiPrice"]
  private readonly servedPrice?: TokenLedgerOptions["servedPrice"]

  constructor(storage: StorageDomain, options: TokenLedgerOptions = {}) {
    this.storage = storage
    this.now = options.now ?? Date.now
    this.retentionMs = Math.max(1, options.retentionMs ?? TOKEN_LEDGER_RETENTION_MS)
    this.tombstoneRetentionMs = Math.max(1, options.tombstoneRetentionMs ?? this.retentionMs)
    this.maxTombstones = Math.max(0, Math.floor(options.maxTombstones ?? TOKEN_LEDGER_MAX_TOMBSTONES))
    this.sessionLifetimeRetentionMs = Math.max(1, options.sessionLifetimeRetentionMs ?? TOKEN_LEDGER_RETENTION_MS)
    this.maxLifetimeSessionRows = Math.max(0, Math.floor(options.maxLifetimeSessionRows ?? TOKEN_LEDGER_MAX_LIFETIME_SESSIONS))
    this.onRemove = options.onRemove
    this.apiPrice = options.apiPrice
    this.servedPrice = options.servedPrice
  }

  /**
   * Bumped whenever raw rows change: ingest, prune, fold or removal. Derived
   * views use it to tell a stale copy from a current one.
   */
  get revision(): number {
    return this.written
  }

  ingest(input: TokenTelemetryRecord): Promise<void> {
    const record = asRecord(input)
    if (!record) return Promise.reject(new TypeError("Invalid token telemetry record"))
    const supplied = input.apiPrice === undefined ? undefined : asApiPrice(input.apiPrice)
    if (input.apiPrice !== undefined && supplied === undefined) {
      return Promise.reject(new TypeError("Invalid token API price snapshot"))
    }

    // Serialized within this instance, and per event across instances.
    return this.serialize(async () => {
      await this.recoverLocked()
      let stored = false
      await exclusive(`token:${record.hostEventID}`, async () => {
        const key = keyFor(record.hostEventID)
        if ((await this.storage.get(tombstoneKey(record.hostEventID))) !== undefined) return
        const existingValue = await this.storage.get(key)
        let apiPrice: ApiPriceSnapshot | undefined
        let performance: TokenTelemetryRecord["performance"]
        let servedModel = record.servedModel
        let modelFallback = record.modelFallback
        let identity = { providerID: record.providerID, modelID: record.modelID, variant: record.variant }
        let attribution = {
          hostProjectID: record.hostProjectID, parentSessionID: record.parentSessionID, hostAgentID: record.hostAgentID,
          projectFallback: record.projectFallback, agentFallback: record.agentFallback,
        }
        if (existingValue !== undefined) {
          const existing = asRecord(existingValue)
          if (!existing) throw new Error("Malformed token record")
          if (existing.hostProjectID !== null && (record.hostProjectID === null || record.projectFallback)) {
            attribution.hostProjectID = existing.hostProjectID
            attribution.projectFallback = existing.projectFallback
          }
          if (existing.hostAgentID !== null && (record.agentFallback || (record.hostAgentID === null && !existing.agentFallback))) {
            attribution.hostAgentID = existing.hostAgentID
            attribution.agentFallback = existing.agentFallback
          }
          attribution.parentSessionID ??= existing.parentSessionID
          // The frozen table is model-specific. A replay that corrects the model
          // must re-price (or store no snapshot, i.e. unpriced) rather than bill
          // the corrected model at the old model's rate. A same-model revision
          // keeps the first durable table, preserving the idempotency guarantee.
          // An instance that missed the step start knows less about the model. It
          // may revise the counts, but not what a start-derived write recorded.
          const bareFallback = record.servedModel === undefined && record.performance === undefined &&
            (record.providerID === null || (record.providerID === existing.providerID &&
              record.modelID === existing.modelID && record.variant === null && existing.variant !== null))
          if ((modelFallback && !existing.modelFallback && existing.providerID !== null) ||
            (bareFallback && (existing.servedModel !== undefined || existing.performance !== undefined))) {
            identity = { providerID: existing.providerID, modelID: existing.modelID, variant: existing.variant }
            modelFallback = existing.modelFallback
          }
          const correctedModel = existing.providerID !== identity.providerID ||
            existing.modelID !== identity.modelID || existing.variant !== identity.variant
          apiPrice = correctedModel ? (supplied ?? await this.captureApiPrice(record)) : existing.apiPrice
          // Stored timing is frozen. Missing timing is filled only by timing for this row's own model.
          const timing = record.performance
          performance = existing.performance ?? (timing && timing.providerID === identity.providerID &&
            timing.modelID === identity.modelID && timing.variant === identity.variant ? timing : undefined)
          if (!correctedModel) {
            // The first writer may have missed the step start: fill what is
            // still missing, never replace what is stored.
            servedModel = existing.servedModel ?? record.servedModel
            if (existing.servedModel === undefined && record.servedModel !== undefined &&
              (apiPrice === undefined || apiPrice.basis === "alias-fallback")) {
              const served = supplied ?? await this.captureApiPrice(record)
              if (served?.basis === "served-model" && served.prices.length > 0) apiPrice = served
            }
          }
        } else {
          apiPrice = supplied ?? await this.captureApiPrice(record)
          performance = record.performance
        }
        const { apiPrice: _incoming, performance: _timing, servedModel: _served, projectFallback: _project, agentFallback: _agent, modelFallback: _model, ...plain } = record
        const { projectFallback, agentFallback, ...resolved } = attribution
        try {
          await this.storage.set(key, {
            ...plain,
            ...identity,
            ...resolved,
            ...(projectFallback ? { projectFallback } : {}),
            ...(agentFallback ? { agentFallback } : {}),
            ...(modelFallback ? { modelFallback } : {}),
            ...(servedModel === undefined ? {} : { servedModel }),
            ...(apiPrice === undefined ? {} : { apiPrice }),
            ...(performance === undefined ? {} : { performance }),
          } as unknown as Schema.Json)
        } finally {
          await this.rawRowTouched(key)
        }
        stored = true
      })
      if (!stored) return
      await this.pruneLocked()
    })
  }

  /** Read one raw record by hostEventID without pruning or recovery. */
  async get(hostEventID: string): Promise<TokenTelemetryRecord | undefined> {
    if (typeof hostEventID !== "string" || hostEventID.length === 0) return undefined
    return this.serialize(async () => {
      const record = asRecord(await this.storage.get(keyFor(hostEventID)))
      return record && record.hostEventID === hostEventID ? record : undefined
    })
  }

  /**
   * Raw records, newest `limit`, optionally for one project and unresolved-
   * project rows. `fresh` bypasses the in-memory rows: configured
   * budget checks use it, so a write with no change marker is seen at once.
   * Recovery and a due retention pass still run, and share the fresh scan.
   */
  async list(query: TokenLedgerListQuery = {}, options: { fresh?: boolean } = {}): Promise<ReadonlyTokenRecord[]> {
    const limit = Math.max(1, Math.floor(query.limit ?? Infinity))
    return this.serialize(async () => {
      await this.recoverOwnJournals()
      if (options.fresh) return this.readFreshRaw(query, limit)
      return this.readRaw(query, limit)
    })
  }

  /**
   * Raw records whose `completedAt` falls in `(from, through]`. Read-only: no
   * prune, no fold recovery, no writes, so a quota close can measure a window
   * without mutating the ledger. Keys are host event ids, not timestamps, so
   * the rows come from the in-memory copy (see raw-cache.ts), and those records
   * are frozen. `fresh` scans the store instead, for a figure that is saved for
   * good: the copy can briefly miss a write that left no change marker.
   */
  async recordsBetween(from: number, through: number, options: { fresh?: boolean } = {}): Promise<ReadonlyTokenRecord[]> {
    if (!Number.isFinite(from) || !Number.isFinite(through) || through < from) return []
    const between = (rows: readonly TokenTelemetryRecord[]) => rows.slice(firstAfter(rows, from), firstAfter(rows, through))
    return this.serialize(async () => options.fresh
      ? between([...(await this.scanRawEntries()).rows.values()].sort(compareRawRecords))
      : this.withRows((rows) => between(rows)))
  }

  /** Forget the in-memory raw rows, so the next read scans the store again. */
  reload(): Promise<void> {
    return this.release()
  }

  /**
   * Drop the in-memory raw rows when this plugin instance is disposed. Only
   * this instance's storage handle is affected: another instance's copy stays,
   * and a read still running detaches its copy as soon as it finishes.
   */
  release(): Promise<void> {
    return this.serialize(async () => dropRawRows(this.storage))
  }

  // Legacy daily rollups, written before lifetime rows existed. Never written now.
  async listRollups(query: TokenLedgerQuery = {}): Promise<TokenRollup[]> {
    return this.serialize(async () => {
      await this.recoverOwnJournals()
      return this.readRollups(query)
    })
  }

  // Serialized so a fold that a concurrent list triggered is already on disk.
  async listLifetime(query: TokenLedgerQuery = {}): Promise<TokenLifetime[]> {
    return this.serialize(async () => {
      await this.recoverOwnJournals()
      await this.pruneLocked()
      return this.readLifetime(query)
    })
  }

  /**
   * One consistent raw/rollup/lifetime snapshot after recovery and a due
   * retention pass. Raw rows and folded history are paired by a content
   * fingerprint taken before the raw scan: if the history has moved since
   * (for example an older build folded rows into lifetime without a change
   * marker), the cache copy may hold rows already counted as archived, so it
   * is dropped and the read retried a bounded number of times before failing
   * instead of returning mixed totals.
   */
  async snapshot(query: TokenLedgerQuery = {}) {
    const limit = Math.max(1, Math.floor(query.limit ?? Infinity))
    return this.serialize(async () => {
      const inScope = (projectID: string | null) => query.projectID === undefined || projectID === (query.projectID ?? null)
      for (let attempt = 1; ; attempt++) {
        // Replay only journals this process left; a foreign pending journal (an
        // older build's or another process's) is never replayed from a read.
        const pending = await this.recoverOwnJournals() || await this.journalPending()
        if (pending) {
          dropRawRows(this.storage)
          if (attempt >= SNAPSHOT_ATTEMPTS) throw new Error("Token fold is in progress; snapshot unavailable")
          await yieldToHost()
          continue
        }
        const { records, history } = await this.readRawWithHistory(query, limit)
        if (history === undefined) {
          // The copy's fill saw a fold around its samples: it is not a pairing.
          dropRawRows(this.storage)
          if (attempt >= SNAPSHOT_ATTEMPTS) throw new Error("Token history changed while reading the snapshot")
          await yieldToHost()
          continue
        }
        // Sample history under the maintenance lock so a local fold cannot
        // overlap it, and check either side for a foreign pending journal.
        const sample = await exclusive(MAINTENANCE_LOCK, async () => {
          const before = await this.journalPending()
          const scanned = await this.scanHistory()
          const after = await this.journalPending()
          return { scanned, clean: !before && !after }
        })
        if (!sample.clean) {
          dropRawRows(this.storage)
          if (attempt >= SNAPSHOT_ATTEMPTS) throw new Error("Token fold is in progress; snapshot unavailable")
          await yieldToHost()
          continue
        }
        if (sample.scanned.digest === history) {
          return {
            records,
            rollups: sample.scanned.rollups.filter((row) => inScope(row.projectID)),
            lifetime: sample.scanned.lifetime.filter((row) => inScope(row.projectID)),
          }
        }
        dropRawRows(this.storage)
        if (attempt >= SNAPSHOT_ATTEMPTS) throw new Error("Token history changed while reading the snapshot")
        await yieldToHost()
      }
    })
  }

  // Destructive maintenance: drop every row recorded without a provider. The
  // step-model map is in memory only, so nothing can re-derive the model later;
  // such rows can only ever render as "Unattributed".
  async removeUnattributed(query: TokenLedgerQuery = {}) {
    return this.serialize(async () => {
      await this.recoverLocked()
      const inScope = (projectID: string | null) => query.projectID === undefined || projectID === (query.projectID ?? null)
      const removed = { records: 0, lifetime: 0, rollups: 0, observedTokens: 0 }
      const keys: string[] = []
      const removedRecords: TokenTelemetryRecord[] = []
      for (const { key, value } of await scanAll(this.storage)) {
        const record = asRecord(value)
        if (!record || record.providerID !== null || !inScope(record.hostProjectID)) continue
        keys.push(key)
        removedRecords.push(record)
        removed.records += 1
        removed.observedTokens += knownTokenTotal(record) ?? 0
      }
      for (const { key, value } of await scanAll(this.storage, LIFETIME_PREFIX)) {
        const row = asLifetime(value)
        if (!row || row.providerID !== null || !inScope(row.projectID)) continue
        keys.push(key)
        removed.lifetime += 1
        removed.observedTokens += row.observedTokens
      }
      for (const { key, value } of await scanAll(this.storage, ROLLUP_PREFIX)) {
        const rollup = asRollup(value)
        if (!rollup || !inScope(rollup.projectID)) continue
        const slices = rollup.slices.filter((slice) => slice.providerID !== null)
        if (slices.length === rollup.slices.length) continue
        removed.rollups += 1
        for (const slice of rollup.slices) if (slice.providerID === null) removed.observedTokens += slice.observedTokens
        if (!slices.length) { keys.push(key); continue }
        // Keep the attributed slices; the row's counters are their sums.
        await this.storage.set(key, {
          ...rollup,
          slices,
          records: slices.reduce((sum, slice) => sum + slice.records, 0),
          observedTokens: slices.reduce((sum, slice) => sum + slice.observedTokens, 0),
          unknownTokenRecords: slices.reduce((sum, slice) => sum + slice.unknownTokenRecords, 0),
        } as unknown as Parameters<StorageDomain["set"]>[1])
        this.written += 1
      }
      await Promise.all(keys.map((key) => this.remove(key)))
      this.onRemove?.(removedRecords)
      return removed
    })
  }

  // Destructive maintenance: drop every row for one project. Used when a host
  // directory is not real usage at all (the reviewer's isolation sandbox).
  async removeProject(projectID: string) {
    return this.serialize(async () => {
      await this.recoverLocked()
      const removed = { records: 0, lifetime: 0, rollups: 0, observedTokens: 0 }
      const removedRecords: TokenTelemetryRecord[] = []
      for (const { key, value } of await scanAll(this.storage)) {
        const record = asRecord(value)
        if (!record || record.hostProjectID !== projectID) continue
        removedRecords.push(record)
        removed.records += 1
        removed.observedTokens += knownTokenTotal(record) ?? 0
        await this.remove(key)
      }
      for (const { key, value } of await scanAll(this.storage, LIFETIME_PREFIX)) {
        const row = asLifetime(value)
        if (!row || row.projectID !== projectID) continue
        removed.lifetime += 1
        removed.observedTokens += row.observedTokens
        await this.remove(key)
      }
      for (const { key, value } of await scanAll(this.storage, ROLLUP_PREFIX)) {
        const rollup = asRollup(value)
        if (!rollup || rollup.projectID !== projectID) continue
        removed.rollups += 1
        removed.observedTokens += rollup.observedTokens
        await this.remove(key)
      }
      this.onRemove?.(removedRecords)
      return removed
    })
  }

  // Destructive maintenance: drop every row whose project the host no longer
  // registers, plus rows that never got one. Nothing can name those projects, so
  // they can only ever render as hash ids or Unattributed.
  async removeUnlisted(known: readonly string[]) {
    return this.serialize(async () => {
      await this.recoverLocked()
      const keep = new Set(known)
      const unbound = (projectID: string | null) => projectID === null || !keep.has(projectID)
      const removed = { records: 0, lifetime: 0, rollups: 0, observedTokens: 0 }
      const removedRecords: TokenTelemetryRecord[] = []
      for (const { key, value } of await scanAll(this.storage)) {
        const record = asRecord(value)
        if (!record || !unbound(record.hostProjectID)) continue
        removedRecords.push(record)
        removed.records += 1
        removed.observedTokens += knownTokenTotal(record) ?? 0
        await this.remove(key)
      }
      for (const { key, value } of await scanAll(this.storage, LIFETIME_PREFIX)) {
        const row = asLifetime(value)
        if (!row || !unbound(row.projectID)) continue
        removed.lifetime += 1
        removed.observedTokens += row.observedTokens
        await this.remove(key)
      }
      for (const { key, value } of await scanAll(this.storage, ROLLUP_PREFIX)) {
        const rollup = asRollup(value)
        if (!rollup || !unbound(rollup.projectID)) continue
        removed.rollups += 1
        removed.observedTokens += rollup.observedTokens
        await this.remove(key)
      }
      this.onRemove?.(removedRecords)
      return removed
    })
  }

  // Revisions move as each delete commits, so a pass that fails partway still
  // invalidates what was derived from the rows it did remove.
  private async remove(key: string, fill?: symbol): Promise<void> {
    try {
      await this.storage.remove(key)
    } finally {
      if (key.startsWith(PREFIX)) await this.rawRowTouched(key, fill)
      else this.written += 1
    }
  }

  // A failed call may still have committed, so this runs either way: only a
  // fresh fetch can say what the key holds now, and nothing derived before it
  // may pass for current. `fill` is the filling copy's token: a retention pass
  // that runs inside that fill leaves its own removed keys out of the marks.
  private async rawRowTouched(key: string, fill?: symbol): Promise<void> {
    // All before any await, so a sibling delete that fails cannot hide this one.
    markRawChanged(key, fill)
    this.written += 1
    rawRowsChanged()
    await moveRawMarker(this.storage, this.now())
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.pending.catch(() => {}).then(operation)
    this.pending = task.then(() => {}, () => {})
    return task
  }

  private async captureApiPrice(record: TokenTelemetryRecord): Promise<ApiPriceSnapshot | undefined> {
    if (!this.apiPrice) return undefined
    const recordedAt = this.now()
    if (!record.providerID || !record.modelID) {
      return asApiPrice({ recordedAt, source: "catalog", prices: [] })
    }
    // Only claude-agent resolves its own model ids, so only its rows carry a basis.
    const labelled = this.servedPrice !== undefined && record.providerID === "claude-agent"
    try {
      if (labelled && record.servedModel) {
        const own = await this.servedPrice!(record.servedModel)
        if (own?.length) return asApiPrice({ recordedAt, source: "catalog", prices: [...own], basis: "served-model" })
      }
      const prices = await this.apiPrice(record.providerID, record.modelID)
      const snapshot = asApiPrice({ recordedAt, source: "catalog", prices: prices ? [...prices] : [],
        ...(labelled && prices?.length ? { basis: "alias-fallback" } : {}) })
      return snapshot ?? asApiPrice({ recordedAt, source: "unavailable", prices: [] })
    } catch {
      return asApiPrice({ recordedAt, source: "unavailable", prices: [] })
    }
  }

  private async journalPending(): Promise<boolean> {
    return (await this.storage.get(FOLD_JOURNAL_KEY)) !== undefined ||
      (await this.storage.get(COMPACT_JOURNAL_KEY)) !== undefined
  }

  /**
   * Apply pending journals while holding the maintenance lock. With `ownOnly`,
   * a journal written by another process (a different owner, or an older build
   * that wrote none) is left untouched and reported: this process cannot know
   * whether that writer is still applying it, and replaying it would make us a
   * second writer on the same journal. Returns true when such a journal remains.
   */
  private async recoverJournalsLocked(ownOnly: boolean): Promise<boolean> {
    for (;;) {
      let applied = false
      const value = await this.storage.get(FOLD_JOURNAL_KEY)
      if (value !== undefined) {
        const journal = asJournal(value)
        if (!journal) throw new Error("Malformed token fold journal")
        if (ownOnly && journal.owner !== JOURNAL_OWNER) return true
        await whileApplying(() => this.applyJournal(journal))
        applied = true
      }
      const compactValue = await this.storage.get(COMPACT_JOURNAL_KEY)
      if (compactValue !== undefined) {
        const compact = asCompactJournal(compactValue)
        if (!compact) throw new Error("Malformed token compact journal")
        if (ownOnly && compact.owner !== JOURNAL_OWNER) return true
        await whileApplying(() => this.applyCompactJournal(compact))
        applied = true
      }
      if (!applied) return false
    }
  }

  /**
   * Replay a journal this process left behind. An apply that is under way
   * locally is left to finish (reported as pending) rather than awaited: the
   * maintenance lock it holds may be waiting on this caller. Foreign journals
   * are only reported. Reads use this instead of `recoverLocked`.
   */
  private async recoverOwnJournals(): Promise<boolean> {
    if (!(await this.journalPending())) return false
    if (journalApplying()) return true
    return exclusive(MAINTENANCE_LOCK, () => this.recoverJournalsLocked(true))
  }

  /**
   * Finish a journaled fold before any mutation or write. Targets are absolute
   * lifetime replacements, so replaying the journal is idempotent. Runs under
   * the maintenance lock so no local apply can overlap it; a local apply that
   * is already under way is left to finish.
   *
   * ponytail: single active writer per storage domain, like the rest of the
   * ledger. A multi-process host needs a CAS/lease on the journal.
   */
  private async recoverLocked(): Promise<void> {
    if (!(await this.journalPending())) return
    if (journalApplying()) return
    await exclusive(MAINTENANCE_LOCK, async () => {
      await this.recoverJournalsLocked(false)
    })
  }

  private async applyJournal(journal: FoldJournal, fill?: symbol): Promise<void> {
    for (const target of journal.targets) {
      await this.storage.set(target.key, target.row as unknown as Schema.Json)
    }
    const foldedAt = this.now()
    for (const id of journal.tombstones) {
      await this.storage.set(tombstoneKey(id), { version: 1, foldedAt } as unknown as Schema.Json)
    }
    for (const key of journal.rawKeys) await this.remove(key, fill)
    await this.storage.remove(FOLD_JOURNAL_KEY)
    // A fold rewrites raw rows into lifetime rows, so any derived view is stale.
    this.written += 1
  }

  private async applyCompactJournal(journal: CompactJournal): Promise<void> {
    for (const target of journal.targets) {
      await this.storage.set(target.key, target.row as unknown as Schema.Json)
    }
    for (const key of journal.removeKeys) await this.remove(key)
    await this.storage.remove(COMPACT_JOURNAL_KEY)
    this.written += 1
  }

  // One full raw scan: valid rows by key, and the keys that are not valid rows.
  private async scanRawEntries(): Promise<RawEntries> {
    const rows = new Map<string, TokenTelemetryRecord>()
    const invalid: string[] = []
    for (const { key, value } of await scanAll(this.storage)) {
      const record = asRecord(value)
      if (record && key === keyFor(record.hostEventID)) rows.set(key, record)
      else invalid.push(key)
    }
    return { rows, invalid }
  }

  /**
   * Folded-history snapshot: validated rollup and lifetime rows with their
   * content fingerprint, unfiltered (shared by `snapshot` and fill pairing).
   */
  private async scanHistory(): Promise<{ rollups: TokenRollup[]; lifetime: TokenLifetime[]; digest: string }> {
    const rollups = await this.readRollups()
    const lifetime = await this.readLifetime()
    return { rollups, lifetime, digest: historyDigest(rollups, lifetime) }
  }

  private async historyFingerprint(): Promise<string> {
    return (await this.scanHistory()).digest
  }

  // A read's scan with the folded-history fingerprint taken before it. A
  // pending journal on either side of a sample (ours left behind is replayed
  // first; a foreign one is never replayed or overlapped) makes the pair
  // unusable: `history` is undefined. When the read includes retention and the
  // pass is due, scan, pass and fingerprint run under the process maintenance
  // lock so no local fold can overlap them; its removals do not mark `token`'s
  // copy. Maintenance errors are tagged so the cache never mistakes them for a
  // miss or swallows them. Read-only sampling keeps no lock, so unrelated
  // stores still scan concurrently.
  private async scanForRead(maintain: boolean, token?: symbol): Promise<RawScan> {
    const sample = async (skip: symbol | undefined, prune: boolean): Promise<RawScan> => {
      let history: string | undefined = await this.historyFingerprint()
      let clean = !(await this.journalPending())
      const entries = await this.scanRawEntries()
      clean = clean && !(await this.journalPending())
      if (prune && clean) {
        try {
          // A pass that moved folded history makes the pre-scan fingerprint
          // stale for the survivors: take it again right after the pass, with
          // the same pending checks around it.
          if (await this.maintainLocked(entries, skip)) {
            history = await this.historyFingerprint()
            clean = !(await this.journalPending())
          } else clean = clean && !(await this.journalPending())
        } catch (error) {
          throw markRawMaintenanceFailure(error)
        }
      }
      return { rows: entries.rows, history: clean ? history : undefined }
    }
    if (maintain && this.pruneDueAt(this.now())) {
      return exclusive(MAINTENANCE_LOCK, async () => {
        if (await this.recoverJournalsLocked(true) || await this.journalPending()) {
          return { rows: (await this.scanRawEntries()).rows, history: undefined }
        }
        return sample(token, true)
      })
    }
    // Read-only fill: replay our own abandoned journal under the lock; a
    // foreign pending journal leaves the pair unverified.
    if (await this.recoverOwnJournals() || await this.journalPending()) {
      return { rows: (await this.scanRawEntries()).rows, history: undefined }
    }
    return sample(undefined, false)
  }

  // The in-memory rows, frozen and in completion order, with the fingerprint of
  // the folded history taken before the scan they came from. See `withRawRows`.
  // A retention-capable read also runs a due retention pass on its scan.
  private withRows<T>(use: (rows: readonly TokenTelemetryRecord[], history: string | undefined) => T, maintain = false): Promise<T> {
    const source: RawSource = {
      maintenanceDue: () => maintain && this.pruneDueAt(this.now()),
      scan: (token) => this.scanForRead(maintain, token),
      read: async (key) => {
        const record = asRecord(await this.storage.get(key))
        return record && key === keyFor(record.hostEventID) ? record : undefined
      },
    }
    return withRawRows(this.storage, this.now(), source, use)
  }

  private pickRaw(rows: readonly TokenTelemetryRecord[], query: TokenLedgerListQuery, limit: number): ReadonlyTokenRecord[] {
    // `slice` copies, so the caller gets an array no later write can move.
    return (query.projectID === undefined ? rows
      : rows.filter((record) => inProjectQuery(record, query)))
      .slice(-limit)
  }

  private readRaw(query: TokenLedgerListQuery = {}, limit = Infinity): Promise<ReadonlyTokenRecord[]> {
    return this.withRows((rows) => this.pickRaw(rows, query, limit), true)
  }

  private readRawWithHistory(query: TokenLedgerQuery, limit: number): Promise<{ records: ReadonlyTokenRecord[]; history: string | undefined }> {
    return this.withRows((rows, history) => ({ records: this.pickRaw(rows, query, limit), history }), true)
  }

  // A fresh read for budgets: one storage scan that also carries a due
  // retention pass, never served from or published to the in-memory rows.
  private async readFreshRaw(query: TokenLedgerListQuery, limit: number): Promise<ReadonlyTokenRecord[]> {
    const entries = await this.entriesWithMaintenance()
    return [...entries.rows.values()]
      .filter((record) => inProjectQuery(record, query))
      .sort(compareRawRecords)
      .slice(-limit)
  }

  // One storage scan for a fresh read; when the retention pass is due, scan and
  // pass run under the maintenance lock. A foreign pending journal is left to
  // its writer and the pass waits: a read never replays or overlaps its fold.
  private async entriesWithMaintenance(): Promise<RawEntries> {
    if (!this.pruneDueAt(this.now())) return this.scanRawEntries()
    return exclusive(MAINTENANCE_LOCK, async (): Promise<RawEntries> => {
      const pending = await this.recoverJournalsLocked(true) || await this.journalPending()
      const entries = await this.scanRawEntries()
      if (!pending && !(await this.journalPending()) && this.pruneDueAt(this.now())) await this.maintainLocked(entries)
      return entries
    })
  }

  private async readRollups(query: TokenLedgerQuery = {}): Promise<TokenRollup[]> {
    const entries = await scanAll(this.storage, ROLLUP_PREFIX)
    return entries
      .map((entry) => asRollup(entry.value))
      .filter((rollup): rollup is TokenRollup => rollup !== undefined)
      .filter((rollup) => query.projectID === undefined || rollup.projectID === (query.projectID ?? null))
      .sort((a, b) => a.day - b.day)
  }

  private async readLifetime(query: TokenLedgerQuery = {}): Promise<TokenLifetime[]> {
    const entries = await scanAll(this.storage, LIFETIME_PREFIX)
    return entries
      .map((entry) => ({ entry, row: asLifetime(entry.value) }))
      .filter(({ entry, row }) => row !== undefined && entry.key === lifetimeKey(row.projectID, row))
      .map(({ row }) => row!)
      .filter((row) => query.projectID === undefined || row.projectID === (query.projectID ?? null))
      .sort((a, b) => (a.agentID ?? "").localeCompare(b.agentID ?? "") ||
        (a.providerID ?? "").localeCompare(b.providerID ?? "") ||
        (a.modelID ?? "").localeCompare(b.modelID ?? "") ||
        (a.variant ?? "").localeCompare(b.variant ?? ""))
  }

  // One row per session, agent, provider, model, and variant, all-time. A step
  // that leaves the raw window lands here; it is never written twice, and the
  // session id is kept so the sessions ledger can still name it.
  private async foldLifetime(records: readonly TokenTelemetryRecord[], fill?: symbol): Promise<void> {
    for (let offset = 0; offset < records.length;) {
      const batch: TokenTelemetryRecord[] = []
      let slots = FOLD_BATCH
      while (offset < records.length && slots >= 1) {
        const record = records[offset]!
        const timing = record.performance
        const separateModel = timing && (timing.providerID !== record.providerID ||
          timing.modelID !== record.modelID || timing.variant !== record.variant)
        const needed = separateModel ? 2 : 1
        if (slots < needed) break
        batch.push(record)
        slots -= needed
        offset += 1
      }
      const targets = new Map<string, TokenLifetime>()
      const targetFor = async (record: TokenTelemetryRecord, model: Pick<TokenRollupSlice, "providerID" | "modelID" | "variant" | "servedModel">): Promise<TokenLifetime> => {
        const session = {
          hostSessionID: record.hostSessionID.length > 0 ? record.hostSessionID : null,
          parentSessionID: record.parentSessionID,
        }
        const key = lifetimeKey(record.hostProjectID, { agentID: record.hostAgentID, ...model, ...session })
        const pending = targets.get(key)
        if (pending) return pending
        const stored = await this.storage.get(key)
        const row = stored === undefined
          // The served model comes from the identity alone, not the record.
          ? { projectID: record.hostProjectID, ...session, ...emptySlice({ ...record, servedModel: undefined }), ...model }
          : asLifetime(stored)
        if (!row || lifetimeKey(row.projectID, row) !== key) throw new Error("Malformed token lifetime row")
        targets.set(key, row)
        return row
      }
      const foldedAt = this.now()
      for (const record of batch) {
        const row = await targetFor(record, identityOf(record))
        addFrozenApiCost(row, record)
        addToSlice(row, record)
        row.lastFoldedAt = Math.max(row.lastFoldedAt ?? 0, foldedAt)
        const performance = record.performance
        if (performance) {
          const { histogram, ...model } = performance
          // A different timed model did not serve these tokens: no servedModel.
          const sameModel = model.providerID === record.providerID && model.modelID === record.modelID &&
            model.variant === record.variant
          const timing = sameModel ? row : await targetFor(record, model)
          addPerformance(timing.performance ??= { version: 1 }, histogram)
          timing.lastFoldedAt = Math.max(timing.lastFoldedAt ?? 0, foldedAt)
        }
      }
      const journal: FoldJournal = {
        version: 1,
        owner: JOURNAL_OWNER,
        targets: [...targets].map(([key, row]) => ({ key, row })),
        rawKeys: batch.map((record) => keyFor(record.hostEventID)),
        tombstones: batch.map((record) => record.hostEventID),
      }
      const checked = asJournal(journal)
      if (!checked) throw new Error("Invalid token fold journal")
      await this.storage.set(FOLD_JOURNAL_KEY, checked as unknown as Schema.Json)
      await this.applyJournal(checked, fill)
    }
  }

  private pruneDueAt(now: number): boolean {
    return this.lastPrunedAt === undefined || now - this.lastPrunedAt >= DAY_MS
  }

  /**
   * The retention pass over one raw scan, in place: folded and invalid keys are
   * removed from `entries.rows` so a fill can publish the survivors. `fill` is
   * the filling copy's token, so removals made here do not mark that copy.
   * Throws on any failure; nothing may publish a scan whose pass failed. Returns
   * whether it moved folded history (a fold or a lifetime compaction), so a
   * caller can retake the history fingerprint after its own pass.
   */
  private async maintainLocked(entries: RawEntries, fill?: symbol): Promise<boolean> {
    const now = this.now()
    if (!this.pruneDueAt(now)) return false
    // A journal from another writer is pending: never overwrite it with ours.
    if (await this.journalPending()) throw new Error("Token fold is in progress")
    const cutoff = now - this.retentionMs
    const folder: TokenTelemetryRecord[] = []
    const invalid: string[] = []
    for (const key of entries.invalid) {
      const value = (await this.storage.get(key))
      if (typeof value === "object" && value !== null && "apiPrice" in value) {
        throw new Error("Malformed token record api price")
      }
      invalid.push(key)
    }
    for (const record of entries.rows.values()) {
      if (record.completedAt < cutoff) folder.push(record)
    }
    return whileApplying(async () => {
      await this.foldLifetime(folder, fill)
      // Runs right after folding, before junk and tombstone maintenance.
      this.onRemove?.(folder)
      for (const key of invalid) await this.remove(key, fill)
      for (const record of folder) entries.rows.delete(keyFor(record.hostEventID))
      for (const key of invalid) entries.rows.delete(key)
      const prunedTombstones = await this.pruneTombstonesLocked(now)
      const compactedLifetime = await this.compactLifetimeSessionsLocked(now)
      await pruneRawMarkers(this.storage, now)
      this.lastPrunedAt = now
      if (folder.length > 0 || invalid.length > 0 || prunedTombstones > 0 || compactedLifetime > 0) this.written += 1
      return folder.length > 0 || compactedLifetime > 0
    })
  }

  // Age only. Every step inside the window is kept, so a range filter is exact.
  // Ingest and listLifetime run this directly; list and snapshot share the
  // pass with the scan they already need.
  private async pruneLocked(): Promise<void> {
    if (!this.pruneDueAt(this.now())) return
    await exclusive(MAINTENANCE_LOCK, async () => {
      if (!this.pruneDueAt(this.now())) return
      // Own interrupted journals are replayed; a foreign pending journal is
      // left to its writer rather than overwritten by ours.
      if (await this.recoverJournalsLocked(true) || await this.journalPending()) return
      await this.maintainLocked(await this.scanRawEntries())
    })
  }

  private async pruneTombstonesLocked(now: number): Promise<number> {
    const cutoff = now - this.tombstoneRetentionMs
    const entries = await scanAll(this.storage, TOMBSTONE_PREFIX)
    const kept: Array<{ key: string; foldedAt: number | undefined }> = []
    const removeKeys: string[] = []
    for (const { key, value } of entries) {
      const marker = asTombstone(value)
      if (!marker) {
        // Fail closed: an unparseable marker may still guard against replay double-counting, so treat it like a legacy marker (restamp and keep).
        kept.push({ key, foldedAt: undefined })
        continue
      }
      if (marker.foldedAt !== undefined && marker.foldedAt < cutoff) {
        removeKeys.push(key)
      } else {
        kept.push({ key, foldedAt: marker.foldedAt })
      }
    }
    let survivors = kept
    if (kept.length > this.maxTombstones) {
      kept.sort((a, b) => {
        if (a.foldedAt === undefined && b.foldedAt !== undefined) return -1
        if (a.foldedAt !== undefined && b.foldedAt === undefined) return 1
        return (a.foldedAt ?? 0) - (b.foldedAt ?? 0) || a.key.localeCompare(b.key)
      })
      const excess = kept.length - this.maxTombstones
      for (let i = 0; i < excess; i++) removeKeys.push(kept[i]!.key)
      survivors = kept.slice(excess)
    }
    for (const key of removeKeys) await this.storage.remove(key)
    let stamped = 0
    for (const item of survivors) {
      if (item.foldedAt === undefined) {
        // Legacy tombstone without timestamp: stamp surviving entry so it ages out after one retention window.
        await this.storage.set(item.key, { version: 1, foldedAt: now } as unknown as Schema.Json)
        stamped += 1
      }
    }
    return removeKeys.length + stamped
  }

  private async compactLifetimeSessionsLocked(now: number): Promise<number> {
    const cutoff = now - this.sessionLifetimeRetentionMs
    const entries = await scanAll(this.storage, LIFETIME_PREFIX)
    const byKey = new Map<string, TokenLifetime>()
    const malformedKeys = new Set<string>()
    const sessionRows: Array<{ key: string; row: TokenLifetime }> = []
    for (const { key, value } of entries) {
      const row = asLifetime(value)
      // Skip unreadable rows (as readLifetime does) so one corrupt row cannot fail every ingest.
      if (!row || key !== lifetimeKey(row.projectID, row)) {
        malformedKeys.add(key)
        continue
      }
      byKey.set(key, row)
      if (row.hostSessionID !== null || row.parentSessionID !== null) {
        sessionRows.push({ key, row })
      }
    }
    if (sessionRows.length === 0) return 0

    const toCompact: Array<{ key: string; row: TokenLifetime }> = []
    const kept: Array<{ key: string; row: TokenLifetime }> = []
    for (const item of sessionRows) {
      if (item.row.lastFoldedAt !== undefined && item.row.lastFoldedAt < cutoff) {
        toCompact.push(item)
      } else {
        kept.push(item)
      }
    }
    let survivors = kept
    if (kept.length > this.maxLifetimeSessionRows) {
      kept.sort((a, b) => {
        if (a.row.lastFoldedAt === undefined && b.row.lastFoldedAt !== undefined) return -1
        if (a.row.lastFoldedAt !== undefined && b.row.lastFoldedAt === undefined) return 1
        return (a.row.lastFoldedAt ?? 0) - (b.row.lastFoldedAt ?? 0) || a.key.localeCompare(b.key)
      })
      const excess = kept.length - this.maxLifetimeSessionRows
      for (let i = 0; i < excess; i++) toCompact.push(kept[i]!)
      survivors = kept.slice(excess)
    }

    for (let offset = 0; offset < toCompact.length; offset += FOLD_BATCH) {
      const batch = toCompact.slice(offset, offset + FOLD_BATCH)
      const targets = new Map<string, TokenLifetime>()
      for (const { row: source } of batch) {
        const targetKey = lifetimeKey(source.projectID, {
          agentID: source.agentID,
          providerID: source.providerID,
          modelID: source.modelID,
          variant: source.variant,
          servedModel: source.servedModel,
          hostSessionID: null,
          parentSessionID: null,
        })
        // Never overwrite an existing but unreadable aggregate target.
        if (malformedKeys.has(targetKey)) throw new Error("Malformed token lifetime row")
        let target = targets.get(targetKey) ?? byKey.get(targetKey)
        if (!target) {
          target = {
            projectID: source.projectID,
            hostSessionID: null,
            parentSessionID: null,
            agentID: source.agentID,
            providerID: source.providerID,
            modelID: source.modelID,
            variant: source.variant,
            ...(source.servedModel === undefined ? {} : { servedModel: source.servedModel }),
            records: 0,
            observedTokens: 0,
            unknownTokenRecords: 0,
            partialRecords: 0,
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
            unknownCacheRecords: 0,
            hostCostUSD: 0,
            hostCostMissing: 0,
          }
        }
        mergeLifetimeRow(target, source)
        byKey.set(targetKey, target)
        targets.set(targetKey, target)
      }
      const journal: CompactJournal = {
        version: 1,
        owner: JOURNAL_OWNER,
        targets: [...targets].map(([key, row]) => ({ key, row })),
        removeKeys: batch.map((item) => item.key),
      }
      const checked = asCompactJournal(journal)
      if (!checked) throw new Error("Invalid token compact journal")
      await this.storage.set(COMPACT_JOURNAL_KEY, checked as unknown as Schema.Json)
      await this.applyCompactJournal(checked)
    }
    let stamped = 0
    for (const item of survivors) {
      if (item.row.lastFoldedAt === undefined) {
        // Legacy session row without timestamp: stamp surviving entry so it ages out after one retention window.
        await this.storage.set(item.key, { ...item.row, lastFoldedAt: now } as unknown as Schema.Json)
        stamped += 1
      }
    }
    return toCompact.length + stamped
  }
}
