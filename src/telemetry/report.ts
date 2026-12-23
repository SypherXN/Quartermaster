import { setImmediate as yieldToHost } from "node:timers/promises"
import type { ModelRef, TokenBudgetConfig, TokenRateConfig } from "../config.ts"
import { evaluateTokenBudgets, type TokenBudgetReading } from "./budgets.ts"
import { estimateComponentCosts, estimateTokenCosts, estimateRecordedApiCosts, frozenApiCost, type ApiComponentCost, type ApiEquivalentCosts, type ComponentCost } from "./costs.ts"
import type { CatalogSnapshot } from "./prices.ts"
import type { ProviderErrorLedger, ProviderErrorRecord } from "./errors.ts"
import type { TokenLedger, TokenLifetime, TokenRollup, TokenRollupSlice } from "./ledger.ts"
import type { PluginAttributionClaim, PluginAttributionLedger } from "./attribution.ts"
import type { CompactionLedger, CompactionRecord } from "./compaction.ts"
import { directUsageApiCost, type DirectUsageLedger, type DirectUsageLifetime, type DirectUsageRecord, type DirectUsageRollup, type DirectUsageRollupSlice } from "./direct-usage.ts"
import type { TurnCompletion, TurnLedger, TurnRecord } from "./turns.ts"
import type { WindowLedger, WindowRecord } from "./window.ts"
import type { TokenTelemetryRecord, FrozenApiCost } from "./types.ts"
import { sessionKey } from "./session-key.ts"
import { CLAUDE_FAMILIES } from "./models-dev.ts"
import { addPerformance, summarizePerformance, type ModelPerformance, type PerformanceHistogram } from "./performance.ts"

export const REPORT_MAX_PAGE_SIZE = 100
export const REPORT_MAX_OFFSET = 10_000
// ponytail: breakdown rows are capped at 500 after sorting by observed usage.
export const REPORT_BREAKDOWN_MAX_ITEMS = 500

export interface ReportQuery {
  since?: number
  until?: number
  limit: number
  offset: number
  // Leave out pluginAttribution, planAttribution and breakdown without computing them.
  compact?: boolean
}

export interface ModelTurnCost {
  basis: "observed-completed-turns-frozen-api-price"
  scope: "root-steps-only"
  // Confirmed single-model completed root turns (parentSessionID === null) attributed to
  // this model (pricedTurns + unpricedTurns). Child-session turns are excluded, and a
  // root turn's cost does not include spawned subagent sessions.
  turns: number
  // Mean, minimum, and maximum frozen API-equivalent USD across pricedTurns; null when pricedTurns is 0.
  avgUsd: number | null
  minUsd: number | null
  maxUsd: number | null
  // Single-model completed root turns whose steps were all fully priced.
  pricedTurns: number
  // Single-model completed root turns excluded from avg/min/max due to unpriced, partial, missing-usage, or unpriced-cache steps.
  unpricedTurns: number
  // Completed root turns that spanned more than one model (or included an unattributed-model step) alongside this model; excluded from turns and avg/min/max.
  mixedModelTurns: number
}

export interface UsageDimension {
  dimension: "provider" | "model"
  value: string | null
  records: number
  observedTokens: number
  unknownRecords: number
  partialRecords: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  unknownCacheRecords: number
  hostCostUSD: number | null
  hostCostMissing: number
  // cacheRead / (input + cacheRead + cacheWrite). Null when cache is unknown or
  // there are no prompt tokens.
  cacheHitRate: number | null
  // Per-component cost for a model row; null when nothing could be priced.
  costs: ComponentCost | null
  // Archived rows are not repriced at current rates; frozen amounts are in apiCosts.
  archivedExcludedRecords?: number
  // Frozen API cost for this provider; null when no record was priceable.
  apiCosts?: ApiComponentCost | null
  // Named host model rows only; no evidence is null with zero samples.
  performance?: ModelPerformance
  // Named host model rows only; observed completed single-model root turns (subagent cost excluded) priced from frozen step API prices.
  turnCost?: ModelTurnCost
}

export interface PluginUsageDimension {
  pluginID: string
  pluginName: string
  attribution: "self-reported-unverified"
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
  hostCostUSD: number | null
  hostCostMissing: number
  cacheHitRate: number | null
  apiCosts?: ApiComponentCost | null
}

export interface DirectUsageDimension {
  pluginID: string
  pluginName: string
  providerID: string
  modelID: string
  variant: string | null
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
  cacheHitRate: number | null
  apiCosts?: ApiComponentCost | null
}

// The model that ran the summary. Context is that model's catalog window, not the chat session's.
export interface CompactionUsageDimension {
  providerID: string | null
  modelID: string | null
  variant: string | null
  records: number
  observedTokens: number
  unknownTokenRecords: number
  partialRecords: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  lastObservedAt: number | null
  lastInputTokens: number | null
  contextLimit: number | null
  contextPercent: number | null
}

export interface AgentUsageDimension {
  agentID: string
  evidence: "exact-assistant-message"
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
  hostCostUSD: number | null
  hostCostMissing: number
  cacheHitRate: number | null
  sessions: number
  archivedUnlinkedRecords?: number
  // User prompts ("turns") across the sessions attributed to this agent.
  prompts: number
  // Observed tokens completed since prompt counting began, so the UI can divide
  // by prompts without mixing in earlier tokens. observedTokens stays the total.
  trackedTokens: number
  lastObservedAt: number | null
  models: AgentModelUsage[]
  apiCosts?: ApiComponentCost | null
}

export interface PlanUsageDimension {
  plan: string
  evidence: "exact-model-reference"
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
  hostCostUSD: number | null
  hostCostMissing: number
  cacheHitRate: number | null
}

// Character length of one session's current context. Not a token count.
export interface WindowUsageSnapshot {
  source: "context-characters"
  includedInTotals: false
  observedAt: number
  user: number
  assistant: number
  tool: number
  other: number
}

// One root session, with any child sessions rolled in. The id is a short hash so
// the report never carries a raw session identifier.
export interface ProjectModelUsage {
  providerID: string
  modelID: string
  records: number
  observedTokens: number
}

// A model row nested under an agent. trackedTokens is the part of this model's
// observed tokens that falls in the same cohort as the agent's own trackedTokens
// (so it can be divided by the agent's prompts). It is omitted when no measured
// record of this model was in that cohort (pre-tracking, legacy, pruned rollups,
// unknown token counts); a present 0 is a measured zero.
export interface AgentModelUsage extends ProjectModelUsage {
  trackedTokens?: number
}

export interface ProjectUsageDimension {
  projectID: string | null
  projectName: string | null
  records: number
  observedTokens: number
  unknownTokenRecords: number
  sessions: number
  archivedUnlinkedRecords?: number
  lastObservedAt: number | null
  // Top models by observed tokens, so a project row can name what did the work.
  models: ProjectModelUsage[]
  modelCount: number
  apiCosts?: ApiComponentCost | null
}

export interface SessionUsageDimension {
  sessionKey: string
  // Bucketed project this root's steps were recorded under, so a project row can
  // list its own sessions. Null when no step carried a project.
  projectID: string | null
  // Agent that spent the most tokens in this root. Null when no step named one.
  agentID: string | null
  // Any agent with usage in this root, not just the dominant one.
  agentIDs: string[]
  sessions: number
  // Delivered prompts on the root; child dispatches are not user turns here.
  prompts: number
  // Root-only tokens in the prompt cohort. observedTokens stays the tree total.
  trackedTokens: number
  // Retained message ids only; archivedRecords have no message identity.
  messages: number
  archivedRecords: number
  records: number
  observedTokens: number
  unknownTokenRecords: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  lastObservedAt: number | null
  lastContextObservedAt: number | null
  lastInputTokens: number | null
  contextLimit: number | null
  contextPercent: number | null
  providerID: string | null
  modelID: string | null
  // Host USD rolled in with this root, including child steps. Not a catalog estimate.
  hostCostUSD: number | null
  hostCostMissing: number
  // cacheRead / (input + cacheRead + cacheWrite). Null when this root has no
  // prompt tokens or any step left a cache count unknown.
  cacheHitRate: number | null
  // Cache-write tokens on the first write after a host compaction in that same
  // session, and every other cache write. Tied to compaction only because that
  // session's compaction event came first. No other cause is named.
  cacheWriteAfterCompaction: number
  cacheWriteOther: number
  cacheWriteUnclassified: number
  cacheQualityComplete: boolean
  // Share of this root's observed tokens, and of its host USD, from child
  // sessions. Null when the denominator is unknown or zero. A missing host
  // cost is not treated as zero.
  childTokenShare: number | null
  childHostCostShare: number | null
  // Latest character length of this root session's own context. Not a token count.
  window: WindowUsageSnapshot | null
}

export interface UsageBreakdownItem {
  agentID: string | null
  pluginID: string | null
  pluginName: string | null
  providerID: string | null
  modelID: string | null
  variant: string | null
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
  hostCostUSD: number | null
  hostCostMissing: number
  cacheHitRate: number | null
}

export interface ServedModelUsage {
  providerID: string
  /** The selected id (an alias for claude-agent). */
  modelID: string
  /** The concrete model that answered; null = not recorded. */
  servedModel: string | null
  records: number
  observedTokens: number
  unknownTokenRecords: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  firstSeenAt: number | null
  lastSeenAt: number | null
  apiCostUSD: number | null
  pricedRecords: number
  /** Retained records priced from the selected id's row, not the served model's. */
  aliasFallbackRecords: number
  /** Of `records`, how many had no recorded version and are only assumed to be `servedModel`. */
  assumedVersionRecords: number
}

export interface ServedModelReport {
  items: ServedModelUsage[]
  /** Retained raw records only, by UTC day (epoch ms at 00:00). */
  days: Array<{ day: number; providerID: string; modelID: string; servedModel: string | null; records: number; observedTokens: number; assumedVersionRecords: number }>
}

// One model row of the "By model" table, split by the concrete model that
// answered. Same metrics as the alias-level UsageDimension row it partitions.
export interface ModelVersionUsage extends UsageDimension {
  dimension: "model"
  providerID: string | null
  modelID: string | null
  /** Concrete model reported for these steps; null when none was recorded. */
  servedModel: string | null
  // True when the provider resolves its model ids (claude-agent aliases), so
  // servedModel null means unknown. False: the row is the plain model.
  servedModelTracked: boolean
  /** Of `records`, how many had no recorded version and are only assumed to be `servedModel`. */
  assumedVersionRecords: number
}

export interface ModelVersionReport {
  total: number
  items: ModelVersionUsage[]
}

export interface QuartermasterReport {
  apiVersion: 1
  status: "ok"
  projectID: string
  generatedAt: number
  freshness: { source: "live-event-ledger"; latestObservedAt: number | null; complete: false }
  totals: {
    records: number
    observedTokens: number
    unknownTokenRecords: number
    // Breakdown of the same records. observedTokens is the sum of all five
    // classes (input, output, reasoning, cacheRead, cacheWrite).
    partialTokenRecords: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    reasoning: number
    unknownCacheRecords: number
    // False when a raw step or a pruned slice left cache unknown, or a daily
    // count from before category slices has no cache split.
    cacheQualityComplete: boolean
    cacheHitRate: number | null
    complete: false
  }
  range: { since: number | null; until: number | null; budgets: "all-history" }
  sessions: {
    attribution: "host-session"
    complete: false
    total: number
    archivedUnlinkedRecords?: number
    offset: number
    limit: number
    nextOffset: number | null
    items: SessionUsageDimension[]
  }
  projects: {
    complete: false
    total: number
    // Every project group, not the capped per-project model rows.
    apiCosts?: ApiComponentCost | null
    items: ProjectUsageDimension[]
  }
  dimensions: { total: number; offset: number; limit: number; nextOffset: number | null; items: UsageDimension[] }
  // Additive split of the model rows by served model; `dimensions` keeps the
  // alias-level rows every existing consumer reads.
  modelVersions?: ModelVersionReport
  pluginAttribution: {
    attribution: "self-reported-unverified"
    verified: false
    complete: false
    totalRecords: number
    unknownRecords: number
    ambiguousRecords: number
    dimensions: { total: number; offset: number; limit: number; nextOffset: number | null; items: PluginUsageDimension[] }
  }
  // The summarizer's own call, beside the model that ran it. Not part of host totals.
  compaction: {
    source: "session-compaction"
    includedInTotals: false
    complete: false
    records: number
    failedRecords: number
    observedTokens: number
    unknownTokenRecords: number
    partialRecords: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    reasoning: number
    dimensions: { total: number; offset: number; limit: number; nextOffset: number | null; items: CompactionUsageDimension[] }
  }
  // Calls a plugin reported itself. Totals and plugin/model groups include
  // pruned slices. A day written before slices stays in the total only.
  // Separate from host totals.
  directUsage: {
    attribution: "self-reported-unverified"
    verified: false
    complete: false
    records: number
    observedTokens: number
    unknownTokenRecords: number
    partialRecords: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    reasoning: number
    // Pruned rows only. Not the host archived block, and not the plugin/model groups.
    archived: {
      records: number
      observedTokens: number
      unknownTokenRecords: number
      partialRecords: number
    }
    apiCosts?: ApiComponentCost | null
    dimensions: { total: number; offset: number; limit: number; nextOffset: number | null; items: DirectUsageDimension[] }
  }
  agentAttribution: {
    evidence: "exact-assistant-message"
    complete: false
    totalRecords: number
    unknownRecords: number
    // Every agent row plus the unattributed remainder, not the paginated page.
    apiCosts?: ApiComponentCost | null
    dimensions: { total: number; offset: number; limit: number; nextOffset: number | null; items: AgentUsageDimension[] }
  }
  planAttribution: {
    status: "model-match-unique"
    evidence: "exact-model-reference"
    complete: false
    totalRecords: number
    unknownRecords: number
    ambiguousRecords: number
    dimensions: { total: number; offset: number; limit: number; nextOffset: number | null; items: PlanUsageDimension[] }
  }
  budgets: TokenBudgetReading[]
  costs: ReturnType<typeof estimateTokenCosts> & { archivedExcludedRecords?: number }
  // Frozen-at-recording API equivalent with older cumulative totals.
  apiEquivalent?: ApiEquivalentCosts
  /** Present once claude-agent usage exists. */
  servedModels?: ServedModelReport
  errors: {
    attribution: "session-project"
    unattributedExcluded: true
    complete: false
    total: number
    byClassification: Record<string, { count: number; latestObservedAt: number | null }>
    // One row per provider that retried, so a provider line can carry its own errors.
    byProvider: Array<{
      providerID: string | null
      total: number
      latestObservedAt: number | null
      byClassification: Record<string, number>
      // How often each HTTP status appeared, keyed on the status or "none".
      byStatus: Record<string, number>
      // Retry depth the host reached on its worst call for this provider.
      maxAttempt: number
    }>
  }
  breakdown: {
    attribution: "self-reported-unverified"
    complete: false
    items: UsageBreakdownItem[]
  }
  // Usage older than the retained raw window. Counts only, folded into totals.
  archived: {
    source: "daily-rollups"
    complete: false
    rollups: number
    records: number
    observedTokens: number
    unknownTokenRecords: number
    // Split fields cover slices only. Older daily counts stay in records and
    // observedTokens, and leave cacheQualityComplete false.
    unsplitRecords: number
    unsplitObservedTokens: number
    partialRecords: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    reasoning: number
    unknownCacheRecords: number
    cacheQualityComplete: boolean
    cacheHitRate: number | null
    hostCostUSD: number | null
    hostCostMissing: number
  }
  refresh: "reread" | "not-requested"
}

// The report's token total (observedTokens): input + output + reasoning +
// cache read + cache write, matching OpenChamber's headline. Token budgets
// (ledger.ts knownTokenTotal, budgets.ts) deliberately count input + output
// only, so a configured budget does not drain faster than it was set against.
// Written out per field: this runs for every step of every rebuild, and an
// array of the five counts would be allocated each time.
function tokenValue(record: { counts: TokenTelemetryRecord["counts"] }): number | undefined {
  const counts = record.counts
  if (!counts) return undefined
  const { input, output, reasoning, cacheRead, cacheWrite } = counts
  if (!Number.isSafeInteger(input) || input < 0) return undefined
  let total = input
  if (!Number.isSafeInteger(output) || output < 0) return undefined
  total += output
  if (!Number.isSafeInteger(total)) return undefined
  if (!Number.isSafeInteger(reasoning) || reasoning < 0) return undefined
  total += reasoning
  if (!Number.isSafeInteger(total)) return undefined
  if (!Number.isSafeInteger(cacheRead) || cacheRead < 0) return undefined
  total += cacheRead
  if (!Number.isSafeInteger(total)) return undefined
  if (!Number.isSafeInteger(cacheWrite) || cacheWrite < 0) return undefined
  total += cacheWrite
  return Number.isSafeInteger(total) ? total : undefined
}

// Archived slices store observedTokens as input + output; add the other classes.
function extraClasses(slice: Pick<TokenRollupSlice, "reasoning" | "cacheRead" | "cacheWrite">): number {
  const extra = slice.reasoning + slice.cacheRead + slice.cacheWrite
  return Number.isSafeInteger(extra) && extra >= 0 ? extra : 0
}

function reportSlice<T extends TokenRollupSlice>(slice: T): T {
  const total = slice.observedTokens + extraClasses(slice)
  return Number.isSafeInteger(total) ? { ...slice, observedTokens: total } : slice
}

function reportRollup(rollup: TokenRollup): TokenRollup {
  const slices = (rollup.slices ?? []).map(reportSlice)
  const extra = slices.reduce((sum, slice, index) => sum + (slice.observedTokens - rollup.slices[index]!.observedTokens), 0)
  const total = rollup.observedTokens + extra
  return { ...rollup, observedTokens: Number.isSafeInteger(total) ? total : rollup.observedTokens, slices }
}

type ApiCostAggregate = { cost: ApiComponentCost | null; legacy: number }

const blankApiCostAggregate = (): ApiCostAggregate => ({ cost: null, legacy: 0 })
const emptyApiCost = (): ApiComponentCost => ({
  currency: "USD", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0,
  pricedRecords: 0, unpricedRecords: 0, cacheUnpricedRecords: 0, partialRecords: 0,
})
const addFinite = (sum: number, value: number) => Number.isFinite(sum + value) ? sum + value : sum

function addKnownApiCost(target: ApiCostAggregate, cost: FrozenApiCost): void {
  const total = target.cost ?? emptyApiCost()
  total.input = addFinite(total.input, cost.input)
  total.output = addFinite(total.output, cost.output)
  total.cacheRead = addFinite(total.cacheRead, cost.cacheRead)
  total.cacheWrite = addFinite(total.cacheWrite, cost.cacheWrite)
  total.total = addFinite(total.total, cost.total)
  total.pricedRecords += cost.pricedRecords
  total.unpricedRecords += cost.unpricedRecords
  total.cacheUnpricedRecords += cost.cacheUnpricedRecords
  total.partialRecords += cost.partialRecords
  target.cost = total
}

function finalizeApiCost(target: ApiCostAggregate): ApiComponentCost | null {
  if (!target.cost || target.cost.pricedRecords === 0) return null
  target.cost.unpricedRecords += target.legacy
  return target.cost
}

// A split row keeps its unpriced steps even when none were priced, so the
// version rows' coverage adds up to the alias row's.
function finalizeModelVersionApiCost(target: ApiCostAggregate | undefined): ApiComponentCost | null {
  if (!target || (!target.cost && target.legacy === 0)) return null
  const cost = target.cost ?? emptyApiCost()
  cost.unpricedRecords += target.legacy
  return cost
}

// Combine raw aggregates before either is finalized, so legacy coverage is
// folded into unpricedRecords exactly once.
function combineApiCost(target: ApiCostAggregate, source: ApiCostAggregate): void {
  if (source.cost) addKnownApiCost(target, source.cost)
  target.legacy += source.legacy
}

type ApiCostSlice = {
  apiCost?: FrozenApiCost
  apiRecords?: number
  apiUnknownRecords?: number
  records: number
}

function addSliceApiCost(target: ApiCostAggregate, slice: { records: number } & ApiCostSlice): void {
  const value = slice as TokenRollupSlice & ApiCostSlice
  if (value.apiCost) addKnownApiCost(target, value.apiCost)
  if (value.apiRecords === undefined) target.legacy += slice.records
  else target.legacy += value.apiUnknownRecords ?? 0
}

function inRange(timestamp: number, query: ReportQuery): boolean {
  return (query.since === undefined || timestamp >= query.since) &&
    (query.until === undefined || timestamp <= query.until)
}

const emptyModelTurnCost = (): ModelTurnCost => ({
  basis: "observed-completed-turns-frozen-api-price",
  scope: "root-steps-only",
  turns: 0,
  avgUsd: null,
  minUsd: null,
  maxUsd: null,
  pricedTurns: 0,
  unpricedTurns: 0,
  mixedModelTurns: 0,
})

const modelVersionKey = (providerID: string | null, modelID: string | null, servedModel: string | null): string =>
  JSON.stringify([providerID, modelID, servedModel])

// claude-agent alias ids (opus, sonnet, haiku, fable) are resolved by the
// provider; an explicit id already names its concrete model.
const CLAUDE_ALIAS_IDS: ReadonlySet<string> = new Set(CLAUDE_FAMILIES.map((family) => family.toLowerCase()))

// Provisional: claude-agent alias usage with no recorded version is reported as
// an assumed one: the previous version before versions were recorded, and after
// that the version last recorded for the alias. Report-time only, so removing
// this restores "unknown"; stored rows are never rewritten.
const ASSUMED_VERSION_CUTOFF = 1_797_954_508_753
const ASSUMED_VERSIONS: ReadonlyMap<string, string> = new Map([
  ["sonnet", "claude-sonnet-5-5"],
  ["opus", "claude-opus-5-5"],
  ["haiku", "claude-haiku-5-5"],
])

// Recorded versions per claude-agent alias, ascending by completion time.
type VersionTimeline = ReadonlyMap<string, ReadonlyArray<{ at: number; version: string }>>

function versionTimeline(records: readonly TokenTelemetryRecord[]): VersionTimeline {
  const timeline = new Map<string, Array<{ at: number; version: string }>>()
  for (const { providerID, modelID, servedModel, completedAt } of records) {
    if (providerID !== "claude-agent" || !modelID || !ASSUMED_VERSIONS.has(modelID) || !servedModel) continue
    const entries = timeline.get(modelID) ?? []
    entries.push({ at: completedAt, version: servedModel })
    timeline.set(modelID, entries)
  }
  for (const entries of timeline.values()) entries.sort((a, b) => a.at - b.at)
  return timeline
}

// Entries sharing a timestamp keep raw-record order, so the last one wins.
function latestVersion(entries: ReadonlyArray<{ at: number; version: string }>, at: number): string | undefined {
  let low = 0
  let high = entries.length - 1
  let found: string | undefined
  while (low <= high) {
    const mid = (low + high) >> 1
    if (entries[mid]!.at <= at) {
      found = entries[mid]!.version
      low = mid + 1
    } else high = mid - 1
  }
  return found
}

// `completedAt` is undefined for archived history, which has no time and counts as old.
function reportedVersion(
  providerID: string | null,
  modelID: string | null,
  recorded: string | null | undefined,
  completedAt?: number,
  timeline?: VersionTimeline,
): { servedModel: string | null; assumed: boolean } {
  const previous = !recorded && providerID === "claude-agent" && modelID !== null
    ? ASSUMED_VERSIONS.get(modelID) : undefined
  const guess = previous === undefined ? undefined
    : completedAt === undefined || completedAt < ASSUMED_VERSION_CUTOFF ? previous
    : latestVersion(timeline?.get(modelID!) ?? [], completedAt)
  return guess === undefined ? { servedModel: recorded ?? null, assumed: false } : { servedModel: guess, assumed: true }
}

const recordVersionKey = (record: TokenTelemetryRecord, timeline: VersionTimeline): string =>
  modelVersionKey(record.providerID, record.modelID,
    reportedVersion(record.providerID, record.modelID, record.servedModel, record.completedAt, timeline).servedModel)

// Archived lifetime rows and legacy rollup slices.
const sliceVersionKey = (slice: { providerID: string | null; modelID: string | null; servedModel?: string }): string =>
  modelVersionKey(slice.providerID, slice.modelID, reportedVersion(slice.providerID, slice.modelID, slice.servedModel).servedModel)

const modelVersionKeyOfModel = (model: string, recorded: string | null, completedAt: number, timeline: VersionTimeline): string | undefined => {
  const cut = model.indexOf("/")
  if (cut <= 0 || cut === model.length - 1) return undefined
  const providerID = model.slice(0, cut)
  const modelID = model.slice(cut + 1)
  return modelVersionKey(providerID, modelID, reportedVersion(providerID, modelID, recorded, completedAt, timeline).servedModel)
}

function summarizeModelTurnCosts(turns: readonly TurnRecord[], query: ReportQuery): Map<string, ModelTurnCost> {
  return summarizeTurnCosts(turns, query, (completion) => completion.models)
}

function summarizeModelVersionTurnCosts(turns: readonly TurnRecord[], query: ReportQuery, timeline: VersionTimeline): Map<string, ModelTurnCost> {
  return summarizeTurnCosts(turns, query, (completion) => {
    const keys = completion.versions !== undefined
      ? completion.versions.map((item) => modelVersionKeyOfModel(item.model, item.servedModel, completion.completedAt, timeline))
      : completion.models.map((model) => modelVersionKeyOfModel(model, null, completion.completedAt, timeline))
    // An assumed version can equal a recorded one; that is one version, not a mix.
    return [...new Set(keys.filter((key): key is string => key !== undefined))]
  })
}

function summarizeTurnCosts(
  turns: readonly TurnRecord[],
  query: ReportQuery,
  keysOf: (completion: TurnCompletion) => string[],
): Map<string, ModelTurnCost> {
  interface TurnCostAggregate {
    pricedTurns: number
    unpricedTurns: number
    mixedModelTurns: number
    sumUsd: number
    minUsd: number | null
    maxUsd: number | null
  }
  const groups = new Map<string, TurnCostAggregate>()
  const groupOf = (model: string): TurnCostAggregate => {
    let item = groups.get(model)
    if (!item) {
      item = { pricedTurns: 0, unpricedTurns: 0, mixedModelTurns: 0, sumUsd: 0, minUsd: null, maxUsd: null }
      groups.set(model, item)
    }
    return item
  }
  for (const turn of turns) {
    if (turn.parentSessionID !== null) continue
    const completion = turn.completion
    if (!completion || !inRange(completion.completedAt, query)) continue
    const keys = keysOf(completion)
    if (keys.length > 1 || completion.hasUnknownModel) {
      for (const model of keys) groupOf(model).mixedModelTurns += 1
      continue
    }
    if (keys.length !== 1) continue
    const group = groupOf(keys[0])
    const cost = completion.apiCostUSD
    if (completion.fullyPriced &&
      typeof cost === "number" && Number.isFinite(cost) && cost >= 0 &&
      Number.isFinite(group.sumUsd + cost)) {
      group.pricedTurns += 1
      group.sumUsd += cost
      group.minUsd = group.minUsd === null ? cost : Math.min(group.minUsd, cost)
      group.maxUsd = group.maxUsd === null ? cost : Math.max(group.maxUsd, cost)
    } else {
      group.unpricedTurns += 1
    }
  }
  const result = new Map<string, ModelTurnCost>()
  for (const [model, group] of groups) {
    result.set(model, {
      basis: "observed-completed-turns-frozen-api-price",
      scope: "root-steps-only",
      turns: group.pricedTurns + group.unpricedTurns,
      avgUsd: group.pricedTurns > 0 ? group.sumUsd / group.pricedTurns : null,
      minUsd: group.minUsd,
      maxUsd: group.maxUsd,
      pricedTurns: group.pricedTurns,
      unpricedTurns: group.unpricedTurns,
      mixedModelTurns: group.mixedModelTurns,
    })
  }
  return result
}

// Delivered user turns per session, ascending by delivery. Built from the full
// non-excluded history so a later out-of-range turn still ends an earlier cohort.
type TurnIndex = Map<string, TurnRecord[]>

function indexTurns(turns: readonly TurnRecord[]): TurnIndex {
  const index: TurnIndex = new Map()
  for (const turn of [...turns].sort((a, b) => a.deliveredAt - b.deliveredAt || a.inboxID.localeCompare(b.inboxID))) {
    const list = index.get(turn.sessionID)
    if (list) list.push(turn)
    else index.set(turn.sessionID, [turn])
  }
  return index
}

// The latest delivered turn at or before a step's completion. The record has no
// step start time, so completion is the approximation: a step that began under
// one turn and finished after the next is attributed to the later one.
function precedingTurn(index: TurnIndex, sessionID: string, completedAt: number): TurnRecord | undefined {
  const list = index.get(sessionID)
  if (!list) return undefined
  let low = 0
  let high = list.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (list[mid]!.deliveredAt <= completedAt) low = mid + 1
    else high = mid
  }
  return low === 0 ? undefined : list[low - 1]
}

function pluginClaimsBySession(
  projectID: string,
  claims: readonly PluginAttributionClaim[],
): Map<string, Map<string, PluginAttributionClaim>> {
  const claimsBySession = new Map<string, Map<string, PluginAttributionClaim>>()
  for (const claim of claims) {
    if (claim.projectID !== projectID) continue
    const identity = JSON.stringify([claim.pluginID, claim.pluginName])
    const owners = claimsBySession.get(claim.hostSessionID) ?? new Map<string, PluginAttributionClaim>()
    owners.set(identity, claim)
    claimsBySession.set(claim.hostSessionID, owners)
  }
  return claimsBySession
}

function summarizeErrors(records: readonly ProviderErrorRecord[]) {
  const byClassification: Record<string, { count: number; latestObservedAt: number | null }> = {}
  const providers = new Map<string, { providerID: string | null; total: number; latestObservedAt: number | null; byClassification: Record<string, number>; byStatus: Record<string, number>; maxAttempt: number }>()
  for (const record of records) {
    const summary = byClassification[record.classification] ?? { count: 0, latestObservedAt: null }
    summary.count += 1
    summary.latestObservedAt = Math.max(summary.latestObservedAt ?? record.observedAt, record.observedAt)
    byClassification[record.classification] = summary
    const key = record.providerID ?? ""
    const provider = providers.get(key) ?? { providerID: record.providerID, total: 0, latestObservedAt: null, byClassification: {}, byStatus: {}, maxAttempt: 0 }
    provider.total += 1
    provider.latestObservedAt = Math.max(provider.latestObservedAt ?? record.observedAt, record.observedAt)
    provider.byClassification[record.classification] = (provider.byClassification[record.classification] ?? 0) + 1
    const status = record.httpStatus === null ? "none" : String(record.httpStatus)
    provider.byStatus[status] = (provider.byStatus[status] ?? 0) + 1
    provider.maxAttempt = Math.max(provider.maxAttempt, record.attempt)
    providers.set(key, provider)
  }
  return {
    attribution: "session-project" as const,
    unattributedExcluded: true as const,
    complete: false as const,
    total: records.length,
    byClassification,
    byProvider: [...providers.values()].sort((a, b) => b.total - a.total),
  }
}

function resolvePluginClaimForRecord(
  projectID: string,
  record: TokenTelemetryRecord,
  claimsBySession: Map<string, Map<string, PluginAttributionClaim>>,
): PluginAttributionClaim | null {
  const owners = record.hostProjectID === projectID ? claimsBySession.get(record.hostSessionID) : undefined
  if (!owners || owners.size !== 1) return null
  return owners.values().next().value as PluginAttributionClaim
}

const ZERO_SUB_COUNTS: Readonly<Pick<UsageBreakdownItem, "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning">> =
  Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 })

function breakdownSubCounts(record: TokenTelemetryRecord): Pick<
  UsageBreakdownItem,
  "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning"
> {
  const zero = ZERO_SUB_COUNTS
  if (record.usageStatus === "missing") return zero
  const counts = record.counts
  if (!counts) return zero
  const { input, output, cacheRead, cacheWrite, reasoning } = counts
  if (
    !Number.isSafeInteger(input) || input < 0 ||
    !Number.isSafeInteger(output) || output < 0 ||
    !Number.isSafeInteger(cacheRead) || cacheRead < 0 ||
    !Number.isSafeInteger(cacheWrite) || cacheWrite < 0 ||
    !Number.isSafeInteger(reasoning) || reasoning < 0
  ) {
    return zero
  }
  return { input, output, cacheRead, cacheWrite, reasoning }
}

function compareBreakdownItems(a: UsageBreakdownItem, b: UsageBreakdownItem): number {
  if (b.observedTokens !== a.observedTokens) return b.observedTokens - a.observedTokens
  const agent = (a.agentID ?? "").localeCompare(b.agentID ?? "")
  if (agent !== 0) return agent
  const plugin = (a.pluginID ?? "").localeCompare(b.pluginID ?? "")
  if (plugin !== 0) return plugin
  const provider = (a.providerID ?? "").localeCompare(b.providerID ?? "")
  if (provider !== 0) return provider
  const model = (a.modelID ?? "").localeCompare(b.modelID ?? "")
  if (model !== 0) return model
  return (a.variant ?? "").localeCompare(b.variant ?? "")
}

function summarizeUsageBreakdown(
  projectID: string,
  records: readonly TokenTelemetryRecord[],
  claims: readonly PluginAttributionClaim[],
  rollups: readonly TokenRollup[],
): QuartermasterReport["breakdown"] {
  const claimsBySession = pluginClaimsBySession(projectID, claims)
  const byKey = new Map<string, UsageBreakdownItem>()
  for (const record of records) {
    if (record.hostProjectID !== projectID) continue
    const claim = resolvePluginClaimForRecord(projectID, record, claimsBySession)
    const agentID = record.hostAgentID
    const pluginID = claim?.pluginID ?? null
    const pluginName = claim?.pluginName ?? null
    const { providerID, modelID, variant } = record
    const key = JSON.stringify([agentID, pluginID, pluginName, providerID, modelID, variant])
    const item = byKey.get(key) ?? {
      agentID,
      pluginID,
      pluginName,
      providerID,
      modelID,
      variant,
      ...blankTotal(),
      cacheHitRate: null,
    }
    absorbRecord(item, record)
    byKey.set(key, item)
  }
  for (const slice of hostSlices(rollups)) {
    const key = JSON.stringify([slice.agentID, null, null, slice.providerID, slice.modelID, slice.variant])
    const item = byKey.get(key) ?? {
      agentID: slice.agentID,
      pluginID: null,
      pluginName: null,
      providerID: slice.providerID,
      modelID: slice.modelID,
      variant: slice.variant,
      ...blankTotal(),
      cacheHitRate: null,
    }
    absorbSlice(item, slice)
    byKey.set(key, item)
  }
  const items = [...byKey.values()].map((item) => ({ ...item, cacheHitRate: hitRate(item) })).sort(compareBreakdownItems).slice(0, REPORT_BREAKDOWN_MAX_ITEMS)
  return {
    attribution: "self-reported-unverified",
    complete: false,
    items,
  }
}

function summarizePluginUsage(
  projectID: string,
  records: readonly TokenTelemetryRecord[],
  claims: readonly PluginAttributionClaim[],
  query: ReportQuery,
  rollups: readonly TokenRollup[],
) {
  const claimsBySession = pluginClaimsBySession(projectID, claims)

  const usageByPlugin = new Map<string, PluginUsageDimension>()
  const apiByPlugin = new Map<string, ApiCostAggregate>()
  let unknownRecords = 0
  let ambiguousRecords = 0
  for (const record of records) {
    const owners = record.hostProjectID === projectID ? claimsBySession.get(record.hostSessionID) : undefined
    const claim = resolvePluginClaimForRecord(projectID, record, claimsBySession)
    if (!claim) {
      unknownRecords += 1
      if (owners && owners.size > 1) ambiguousRecords += 1
      continue
    }
    const key = JSON.stringify([claim.pluginID, claim.pluginName])
    const item = usageByPlugin.get(key) ?? {
      pluginID: claim.pluginID,
      pluginName: claim.pluginName,
      attribution: "self-reported-unverified" as const,
      ...blankTotal(),
      cacheHitRate: null,
    }
    absorbRecord(item, record)
    usageByPlugin.set(key, item)
    const api = apiByPlugin.get(key) ?? blankApiCostAggregate()
    const frozen = frozenApiCost(record)
    if (frozen) addKnownApiCost(api, frozen)
    else api.legacy += 1
    apiByPlugin.set(key, api)
  }
  // A pruned step has no plugin claim. It stays unknown, not a named plugin.
  const prunedRecords = hostSlices(rollups).reduce((sum, slice) => addNumbers(sum, slice.records), 0)
  unknownRecords += prunedRecords

  const all = [...usageByPlugin.values()].map((item) => ({
    ...item,
    cacheHitRate: hitRate(item),
    apiCosts: finalizeApiCost(apiByPlugin.get(JSON.stringify([item.pluginID, item.pluginName])) ?? blankApiCostAggregate()),
  })).sort((a, b) =>
    a.pluginID.localeCompare(b.pluginID) || a.pluginName.localeCompare(b.pluginName),
  )
  const page = all.slice(query.offset, query.offset + query.limit)
  return {
    attribution: "self-reported-unverified" as const,
    verified: false as const,
    complete: false as const,
    totalRecords: records.length + prunedRecords,
    unknownRecords,
    ambiguousRecords,
    dimensions: {
      total: all.length,
      offset: query.offset,
      limit: query.limit,
      nextOffset: query.offset + page.length < all.length ? query.offset + page.length : null,
      items: page,
    },
  }
}

function summarizeAgentUsage(
  records: readonly TokenTelemetryRecord[],
  query: ReportQuery,
  rollups: readonly TokenRollup[],
  // Unranged, non-excluded turns and session evidence.
  turns: readonly TurnRecord[],
  history: readonly TokenTelemetryRecord[],
  archived: readonly TokenLifetime[],
) {
  const turnIndex = indexTurns(turns)
  // Resolve null-agent turns only from unique step evidence. A named delivery
  // can contradict that evidence but cannot establish it on its own.
  const agentsBySession = new Map<string, Set<string>>()
  const noteSessionAgent = (sessionID: string | null, agentID: string | null | undefined) => {
    if (!sessionID || !agentID) return
    const set = agentsBySession.get(sessionID) ?? new Set<string>()
    set.add(agentID)
    agentsBySession.set(sessionID, set)
  }
  for (const record of history) noteSessionAgent(record.hostSessionID, record.hostAgentID)
  for (const row of archived) noteSessionAgent(row.hostSessionID, row.agentID)
  for (const turn of turns) {
    const named = agentsBySession.get(turn.sessionID)
    if (turn.agentID !== null && named && !named.has(turn.agentID)) agentsBySession.delete(turn.sessionID)
  }
  const agentOfTurn = (turn: TurnRecord): string | null => {
    if (turn.agentID !== null) return turn.agentID
    const named = agentsBySession.get(turn.sessionID)
    return named?.size === 1 ? [...named][0]! : null
  }
  const promptsByAgent = new Map<string, number>()
  for (const turn of turns) {
    if (!inRange(turn.deliveredAt, query)) continue
    const agentID = agentOfTurn(turn)
    if (agentID !== null) promptsByAgent.set(agentID, (promptsByAgent.get(agentID) ?? 0) + 1)
  }
  const trackedByAgent = new Map<string, number>()
  const usageByAgent = new Map<string, AgentUsageDimension>()
  const apiByAgent = new Map<string, ApiCostAggregate>()
  const apiUnattributed = blankApiCostAggregate()
  type AgentDetail = { models: Map<string, AgentModelUsage>; sessions: Set<string>; lastObservedAt: number | null; archivedUnlinkedRecords: number }
  const details = new Map<string, AgentDetail>()
  const detailOf = (agentID: string) => {
    const item = details.get(agentID) ?? { models: new Map<string, AgentModelUsage>(), sessions: new Set<string>(), lastObservedAt: null, archivedUnlinkedRecords: 0 }
    details.set(agentID, item)
    return item
  }
  const addModel = (
    detail: AgentDetail,
    providerID: string | null,
    modelID: string | null,
    records: number,
    observedTokens: number,
    tracked?: number,
  ) => {
    if (!providerID || !modelID) return
    const key = `${providerID}/${modelID}`
    const model = detail.models.get(key) ?? { providerID, modelID, records: 0, observedTokens: 0 }
    model.records += records
    model.observedTokens += observedTokens
    if (tracked !== undefined) model.trackedTokens = (model.trackedTokens ?? 0) + tracked
    detail.models.set(key, model)
  }
  let unknownRecords = 0
  // Steps that name no agent are counted with the rest of the ledger, so they
  // keep their own totals instead of only a step count in the footer.
  const unattributed = { ...blankTotal() }
  const unattributedDetail: AgentDetail = { models: new Map<string, ProjectModelUsage>(), sessions: new Set<string>(), lastObservedAt: null, archivedUnlinkedRecords: 0 }
  const agentItem = (agentID: string) => {
    const item = usageByAgent.get(agentID) ?? {
      agentID,
      evidence: "exact-assistant-message" as const,
      ...blankTotal(),
      cacheHitRate: null,
      sessions: 0,
      prompts: 0,
      trackedTokens: 0,
      lastObservedAt: null,
      models: [],
    }
    usageByAgent.set(agentID, item)
    return item
  }
  for (const record of records) {
    if (!record.hostAgentID) {
      unknownRecords += 1
      const frozen = frozenApiCost(record)
      if (frozen) addKnownApiCost(apiUnattributed, frozen)
      else apiUnattributed.legacy += 1
      absorbRecord(unattributed, record)
      unattributedDetail.sessions.add(record.hostSessionID)
      addModel(unattributedDetail, record.providerID, record.modelID, 1, tokenValue(record) ?? 0)
      unattributedDetail.lastObservedAt = unattributedDetail.lastObservedAt === null
        ? record.completedAt
        : Math.max(unattributedDetail.lastObservedAt, record.completedAt)
      continue
    }
    absorbRecord(agentItem(record.hostAgentID), record)
    // Only steps that follow an in-range delivered turn of this same agent can be
    // divided by that agent's turn count.
    const turn = precedingTurn(turnIndex, record.hostSessionID, record.completedAt)
    const inTracked = turn !== undefined && inRange(turn.deliveredAt, query) && agentOfTurn(turn) === record.hostAgentID
    if (inTracked) {
      trackedByAgent.set(record.hostAgentID, (trackedByAgent.get(record.hostAgentID) ?? 0) + (tokenValue(record) ?? 0))
    }
    const modelTokens = tokenValue(record)
    const agentApi = apiByAgent.get(record.hostAgentID) ?? blankApiCostAggregate()
    const frozen = frozenApiCost(record)
    if (frozen) addKnownApiCost(agentApi, frozen)
    else agentApi.legacy += 1
    apiByAgent.set(record.hostAgentID, agentApi)
    // Per-agent detail, so an agent row can be expanded the way a project row is.
    const detail = detailOf(record.hostAgentID)
    detail.sessions.add(record.hostSessionID)
    addModel(detail, record.providerID, record.modelID, 1, modelTokens ?? 0, inTracked && modelTokens !== undefined ? modelTokens : undefined)
    detail.lastObservedAt = detail.lastObservedAt === null ? record.completedAt : Math.max(detail.lastObservedAt, record.completedAt)
  }
  let prunedRecords = 0
  for (const slice of hostSlices(rollups)) {
    prunedRecords = addNumbers(prunedRecords, slice.records)
    const detail = slice.agentID ? detailOf(slice.agentID) : unattributedDetail
    if ("hostSessionID" in slice && typeof slice.hostSessionID === "string") detail.sessions.add(slice.hostSessionID)
    else detail.archivedUnlinkedRecords += slice.records
    addModel(detail, slice.providerID, slice.modelID, slice.records, slice.observedTokens)
    if (!slice.agentID) {
      unknownRecords += slice.records
      addSliceApiCost(apiUnattributed, slice)
      absorbSlice(unattributed, slice)
      continue
    }
    const item = agentItem(slice.agentID)
    absorbSlice(item, slice)
    const sliceApi = apiByAgent.get(slice.agentID) ?? blankApiCostAggregate()
    addSliceApiCost(sliceApi, slice)
    apiByAgent.set(slice.agentID, sliceApi)
  }
  // Unsplit legacy rollup records have no agent slice; they stay unknown rather
  // than disappearing from the API coverage.
  for (const rollup of rollups) {
    const covered = rollup.slices.reduce((sum, slice) => sum + slice.records, 0)
    const residual = Math.max(0, rollup.records - covered)
    if (residual === 0) continue
    apiUnattributed.legacy = addNumbers(apiUnattributed.legacy, residual)
    prunedRecords += residual
    unknownRecords += residual
    unattributedDetail.archivedUnlinkedRecords += residual
    const unsliced = (field: "observedTokens" | "unknownTokenRecords") =>
      Math.max(0, rollup[field] - rollup.slices.reduce((sum, slice) => sum + slice[field], 0))
    unattributed.observedTokens = addNumbers(unattributed.observedTokens, unsliced("observedTokens"))
    unattributed.unknownTokenRecords = addNumbers(unattributed.unknownTokenRecords, unsliced("unknownTokenRecords"))
    unattributed.unknownCacheRecords += residual
    unattributed.hostCostMissing += residual
  }
  const apiTotal = blankApiCostAggregate()
  for (const api of apiByAgent.values()) combineApiCost(apiTotal, api)
  combineApiCost(apiTotal, apiUnattributed)
  const all = [...usageByAgent.values()].map((item) => {
    const detail = details.get(item.agentID)
    return {
      ...item,
      cacheHitRate: hitRate(item),
      sessions: detail?.sessions.size ?? 0,
      ...(detail?.archivedUnlinkedRecords ? { archivedUnlinkedRecords: detail.archivedUnlinkedRecords } : {}),
      prompts: promptsByAgent.get(item.agentID) ?? 0,
      trackedTokens: trackedByAgent.get(item.agentID) ?? 0,
      lastObservedAt: detail?.lastObservedAt ?? null,
      models: detail ? [...detail.models.values()].sort((a, b) => b.observedTokens - a.observedTokens).slice(0, 50) : [],
      apiCosts: finalizeApiCost(apiByAgent.get(item.agentID) ?? blankApiCostAggregate()),
    }
  }).sort((a, b) => b.observedTokens - a.observedTokens)
  const page = all.slice(query.offset, query.offset + query.limit)
  return {
    evidence: "exact-assistant-message" as const,
    complete: false as const,
    totalRecords: records.length + prunedRecords,
    unknownRecords,
    apiCosts: finalizeApiCost(apiTotal),
    unattributed: {
      ...unattributed,
      records: unknownRecords,
      cacheHitRate: hitRate(unattributed),
      sessions: unattributedDetail.sessions.size,
      ...(unattributedDetail.archivedUnlinkedRecords ? { archivedUnlinkedRecords: unattributedDetail.archivedUnlinkedRecords } : {}),
      lastObservedAt: unattributedDetail.lastObservedAt,
      models: [...unattributedDetail.models.values()].sort((a, b) => b.observedTokens - a.observedTokens).slice(0, 50),
      apiCosts: finalizeApiCost(apiUnattributed),
    },
    dimensions: {
      total: all.length,
      offset: query.offset,
      limit: query.limit,
      nextOffset: query.offset + page.length < all.length ? query.offset + page.length : null,
      items: page,
    },
  }
}

const planRefKey = (providerID: string, modelID: string, variant: string | null): string =>
  JSON.stringify([providerID, modelID, variant])

function planRefFrom(entry: unknown): { providerID: string; modelID: string; variant: string | null } | undefined {
  const split = (id: string) => {
    const cut = id.indexOf("/")
    return cut <= 0 || cut === id.length - 1 ? undefined : { providerID: id.slice(0, cut), modelID: id.slice(cut + 1) }
  }
  if (typeof entry === "string") return split(entry) && { ...split(entry)!, variant: null }
  if (!entry || typeof entry !== "object") return undefined
  const item = entry as { id?: unknown; providerID?: unknown; modelID?: unknown; variant?: unknown }
  const variant = typeof item.variant === "string" ? item.variant : null
  // Config normalizes to providerID/modelID; a raw draft may still carry an id.
  if (typeof item.providerID === "string" && typeof item.modelID === "string" && item.providerID && item.modelID) {
    return { providerID: item.providerID, modelID: item.modelID, variant }
  }
  if (typeof item.id === "string") {
    const ref = split(item.id)
    return ref ? { ...ref, variant } : undefined
  }
  return undefined
}

function planIndex(plans: Readonly<Record<string, readonly ModelRef[]>> | undefined): Map<string, string[]> {
  const index = new Map<string, string[]>()
  for (const [plan, entries] of Object.entries(plans ?? {})) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      const ref = planRefFrom(entry)
      if (!ref) continue
      const key = planRefKey(ref.providerID, ref.modelID, ref.variant)
      const owners = index.get(key) ?? []
      if (!owners.includes(plan)) owners.push(plan)
      index.set(key, owners)
    }
  }
  return index
}

// A step carries no plan identity, so a record is attributed only when exactly
// one configured plan references that exact provider/model/variant.
function summarizePlanUsage(
  plans: Readonly<Record<string, readonly ModelRef[]>> | undefined,
  records: readonly TokenTelemetryRecord[],
  query: ReportQuery,
  rollups: readonly TokenRollup[],
) {
  const index = planIndex(plans)
  const usageByPlan = new Map<string, PlanUsageDimension>()
  let unknownRecords = 0
  let ambiguousRecords = 0
  const assign = (providerID: string | null, modelID: string | null, variant: string | null, weight: number, apply: (total: RunningTotal) => void) => {
    const owners = providerID && modelID ? index.get(planRefKey(providerID, modelID, variant)) : undefined
    if (!owners || owners.length === 0) {
      unknownRecords += weight
      return
    }
    if (owners.length > 1) {
      ambiguousRecords += weight
      return
    }
    const plan = owners[0]!
    const item = usageByPlan.get(plan) ?? {
      plan,
      evidence: "exact-model-reference" as const,
      ...blankTotal(),
      cacheHitRate: null,
    }
    apply(item)
    usageByPlan.set(plan, item)
  }
  for (const record of records) {
    assign(record.providerID, record.modelID, record.variant ?? null, 1, (total) => absorbRecord(total, record))
  }
  let prunedRecords = 0
  for (const slice of hostSlices(rollups)) {
    prunedRecords = addNumbers(prunedRecords, slice.records)
    assign(slice.providerID, slice.modelID, slice.variant, slice.records, (total) => absorbSlice(total, slice))
  }
  const all = [...usageByPlan.values()].map((item) => ({ ...item, cacheHitRate: hitRate(item) })).sort((a, b) => a.plan.localeCompare(b.plan))
  const page = all.slice(query.offset, query.offset + query.limit)
  return {
    status: "model-match-unique" as const,
    evidence: "exact-model-reference" as const,
    complete: false as const,
    totalRecords: records.length + prunedRecords,
    unknownRecords,
    ambiguousRecords,
    dimensions: {
      total: all.length,
      offset: query.offset,
      limit: query.limit,
      nextOffset: query.offset + page.length < all.length ? query.offset + page.length : null,
      items: page,
    },
  }
}

// A step records its session and immediate parent, so a child's usage rolls up
// to the highest session that is still present in the retained records.
function latestWindows(records: readonly WindowRecord[], query: ReportQuery): Map<string, WindowUsageSnapshot> {
  const latest = new Map<string, WindowUsageSnapshot>()
  for (const record of records) {
    if (!inRange(record.observedAt, query)) continue
    const current = latest.get(record.sessionID)
    if (current && current.observedAt > record.observedAt) continue
    latest.set(record.sessionID, {
      source: "context-characters",
      includedInTotals: false,
      observedAt: record.observedAt,
      user: record.user,
      assistant: record.assistant,
      tool: record.tool,
      other: record.other,
    })
  }
  return latest
}

function knownCache(record: TokenTelemetryRecord): { input: number; cacheRead: number; cacheWrite: number } | undefined {
  if (record.usageStatus !== "reported" || record.partial !== false || !record.counts) return undefined
  const { input, cacheRead, cacheWrite } = record.counts
  if (!Number.isSafeInteger(input) || input < 0) return undefined
  if (!Number.isSafeInteger(cacheRead) || cacheRead < 0 || !Number.isSafeInteger(cacheWrite) || cacheWrite < 0) return undefined
  return { input, cacheRead, cacheWrite }
}

function contextInput(record: Pick<TokenTelemetryRecord, "counts" | "partial">): number | null {
  if (!record.counts || record.partial) return null
  const { input, cacheRead, cacheWrite } = record.counts
  const total = input + cacheRead + cacheWrite
  return [input, cacheRead, cacheWrite].every((value) => Number.isSafeInteger(value) && value >= 0) &&
    Number.isSafeInteger(total) ? total : null
}

// The first cache write after a compaction in that same session. A write with
// the same timestamp is not after it: the compaction has to come first. A
// compaction row with no session hash cannot be joined, so it names no cause.
function cacheWritesAfterCompaction(
  records: readonly TokenTelemetryRecord[],
  compactions: readonly CompactionRecord[],
  included?: ReadonlySet<string>,
): Map<string, { afterCompaction: number; other: number }> {
  // sessionKey is a SHA-256: hash each session once, not each of its records.
  const hashed = new Map<string, string>()
  const hashOf = (sessionID: string) => {
    let key = hashed.get(sessionID)
    if (key === undefined) hashed.set(sessionID, key = sessionKey(sessionID))
    return key
  }
  const marks = new Map<string, number[]>()
  for (const record of compactions) {
    if (!record.sessionKey || record.sourceEvent !== "session.compaction.ended") continue
    const list = marks.get(record.sessionKey) ?? []
    list.push(record.completedAt)
    marks.set(record.sessionKey, list)
  }
  const splits = new Map<string, { afterCompaction: number; other: number }>()
  // No compaction names a session, so no write can follow one: sum per session
  // without recording and sorting every write.
  if (marks.size === 0) {
    for (const record of records) {
      const cache = knownCache(record)
      if (!cache || cache.cacheWrite === 0) continue
      // A write outside the report does not count against the report's split.
      if (included !== undefined && !included.has(record.hostEventID)) continue
      const key = hashOf(record.hostSessionID)
      const sum = splits.get(key)?.other ?? 0
      if (Number.isSafeInteger(sum + cache.cacheWrite)) splits.set(key, { afterCompaction: 0, other: sum + cache.cacheWrite })
    }
    return splits
  }
  const writes = new Map<string, Array<{ at: number; write: number; count: boolean }>>()
  for (const record of records) {
    const cache = knownCache(record)
    if (!cache || cache.cacheWrite === 0) continue
    const key = hashOf(record.hostSessionID)
    const list = writes.get(key) ?? []
    // A write outside the report still consumes the post-compaction slot so a
    // later in-range write is not labeled as the rebuild.
    list.push({
      at: record.completedAt,
      write: cache.cacheWrite,
      count: included === undefined || included.has(record.hostEventID),
    })
    writes.set(key, list)
  }
  for (const key of new Set([...writes.keys(), ...marks.keys()])) {
    const events: Array<{ at: number; kind: "write" | "compaction"; write: number; count: boolean }> = []
    for (const write of writes.get(key) ?? []) events.push({ at: write.at, kind: "write", write: write.write, count: write.count })
    for (const at of marks.get(key) ?? []) events.push({ at, kind: "compaction", write: 0, count: false })
    events.sort((a, b) => a.at - b.at || (a.kind === "write" ? 0 : 1) - (b.kind === "write" ? 0 : 1))
    let pending = false
    let afterCompaction = 0
    let other = 0
    for (const event of events) {
      if (event.kind === "compaction") {
        pending = true
        continue
      }
      if (pending) {
        if (event.count && Number.isSafeInteger(afterCompaction + event.write)) afterCompaction += event.write
        pending = false
      } else if (event.count && Number.isSafeInteger(other + event.write)) other += event.write
    }
    splits.set(key, { afterCompaction, other })
  }
  return splits
}

function ratio(part: number, whole: number): number | null {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return null
  const value = part / whole
  return Number.isFinite(value) ? value : null
}

interface RunningTotal {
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
  hostCostUSD: number | null
  hostCostMissing: number
}

function blankTotal(): RunningTotal {
  return {
    records: 0, observedTokens: 0, unknownTokenRecords: 0, partialRecords: 0,
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    unknownCacheRecords: 0, hostCostUSD: null, hostCostMissing: 0,
  }
}

function addNumbers(sum: number, value: number): number {
  return Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(sum + value) ? sum + value : sum
}

function absorbRecord(total: RunningTotal, record: TokenTelemetryRecord): void {
  total.records += 1
  const value = tokenValue(record)
  if (value === undefined || !Number.isSafeInteger(total.observedTokens + value)) total.unknownTokenRecords += 1
  else total.observedTokens += value
  if (record.partial) total.partialRecords += 1
  const sub = breakdownSubCounts(record)
  total.input = addNumbers(total.input, sub.input)
  total.output = addNumbers(total.output, sub.output)
  total.cacheRead = addNumbers(total.cacheRead, sub.cacheRead)
  total.cacheWrite = addNumbers(total.cacheWrite, sub.cacheWrite)
  total.reasoning = addNumbers(total.reasoning, sub.reasoning)
  if (!knownCache(record)) total.unknownCacheRecords += 1
  const hostCost = record.hostCostUSD
  if (typeof hostCost === "number" && Number.isFinite(hostCost) && hostCost >= 0 &&
    (total.hostCostUSD === null || Number.isFinite(total.hostCostUSD + hostCost))) {
    total.hostCostUSD = (total.hostCostUSD ?? 0) + hostCost
  } else total.hostCostMissing += 1
}

function absorbSlice(total: RunningTotal, slice: TokenRollupSlice): void {
  total.records = addNumbers(total.records, slice.records)
  total.observedTokens = addNumbers(total.observedTokens, slice.observedTokens)
  total.unknownTokenRecords = addNumbers(total.unknownTokenRecords, slice.unknownTokenRecords)
  total.partialRecords = addNumbers(total.partialRecords, slice.partialRecords)
  total.input = addNumbers(total.input, slice.input)
  total.output = addNumbers(total.output, slice.output)
  total.cacheRead = addNumbers(total.cacheRead, slice.cacheRead)
  total.cacheWrite = addNumbers(total.cacheWrite, slice.cacheWrite)
  total.reasoning = addNumbers(total.reasoning, slice.reasoning)
  total.unknownCacheRecords = addNumbers(total.unknownCacheRecords, slice.unknownCacheRecords)
  const reported = slice.records - slice.hostCostMissing
  if (reported > 0 && Number.isFinite(slice.hostCostUSD)) {
    const next = (total.hostCostUSD ?? 0) + slice.hostCostUSD
    if (Number.isFinite(next)) total.hostCostUSD = next
  }
  total.hostCostMissing = addNumbers(total.hostCostMissing, slice.hostCostMissing)
}

// Share of prompt tokens read from cache. The host stores `input` without cache
// reads and writes, so the whole prompt is the sum of the three.
function cacheShare(input: number, cacheRead: number, cacheWrite: number): number | null {
  return ratio(cacheRead, input + cacheRead + cacheWrite)
}

function hitRate(total: Pick<RunningTotal, "input" | "cacheRead" | "cacheWrite" | "unknownCacheRecords">): number | null {
  if (total.unknownCacheRecords > 0) return null
  return cacheShare(total.input, total.cacheRead, total.cacheWrite)
}

function hostSlices(rollups: readonly TokenRollup[]): TokenRollupSlice[] {
  return rollups.flatMap((rollup) => rollup.slices ?? [])
}

function blankDimension(dimension: UsageDimension["dimension"], value: string | null): UsageDimension {
  return {
    dimension, value, records: 0, observedTokens: 0, unknownRecords: 0,
    partialRecords: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    unknownCacheRecords: 0, hostCostUSD: null, hostCostMissing: 0, cacheHitRate: null, costs: null,
  }
}

// `absorbRecord` into a dimension row directly: same sums and checks, without
// the closure and RunningTotal copy `absorbDimension` makes for a slice.
function absorbDimensionRecord(item: UsageDimension, record: TokenTelemetryRecord): void {
  item.records += 1
  const value = tokenValue(record)
  if (value === undefined || !Number.isSafeInteger(item.observedTokens + value)) item.unknownRecords += 1
  else item.observedTokens += value
  if (record.partial) item.partialRecords += 1
  const sub = breakdownSubCounts(record)
  item.input = addNumbers(item.input, sub.input)
  item.output = addNumbers(item.output, sub.output)
  item.cacheRead = addNumbers(item.cacheRead, sub.cacheRead)
  item.cacheWrite = addNumbers(item.cacheWrite, sub.cacheWrite)
  item.reasoning = addNumbers(item.reasoning, sub.reasoning)
  if (!knownCache(record)) item.unknownCacheRecords += 1
  const hostCost = record.hostCostUSD
  if (typeof hostCost === "number" && Number.isFinite(hostCost) && hostCost >= 0 &&
    (item.hostCostUSD === null || Number.isFinite(item.hostCostUSD + hostCost))) {
    item.hostCostUSD = (item.hostCostUSD ?? 0) + hostCost
  } else item.hostCostMissing += 1
}

function absorbDimension(item: UsageDimension, apply: (total: RunningTotal) => void): void {
  const total: RunningTotal = {
    records: item.records,
    observedTokens: item.observedTokens,
    unknownTokenRecords: item.unknownRecords,
    partialRecords: item.partialRecords,
    input: item.input,
    output: item.output,
    cacheRead: item.cacheRead,
    cacheWrite: item.cacheWrite,
    reasoning: item.reasoning,
    unknownCacheRecords: item.unknownCacheRecords,
    hostCostUSD: item.hostCostUSD,
    hostCostMissing: item.hostCostMissing,
  }
  apply(total)
  item.records = total.records
  item.observedTokens = total.observedTokens
  item.unknownRecords = total.unknownTokenRecords
  item.partialRecords = total.partialRecords
  item.input = total.input
  item.output = total.output
  item.cacheRead = total.cacheRead
  item.cacheWrite = total.cacheWrite
  item.reasoning = total.reasoning
  item.unknownCacheRecords = total.unknownCacheRecords
  item.hostCostUSD = total.hostCostUSD
  item.hostCostMissing = total.hostCostMissing
}

// A partial sum is not a rank. Any missing step leaves the root unknown, and
// unknown is not zero, so those rows sort after every fully priced root.
function sessionHostCostRank(item: SessionUsageDimension): number | null {
  if (item.hostCostMissing > 0 || item.hostCostUSD === null) return null
  return item.hostCostUSD
}

function compareSessionsByHostCost(a: SessionUsageDimension, b: SessionUsageDimension): number {
  // Observed tokens first: the sessions list feeds the project and agent row
  // expansions, and only the first page of it is sent to the page.
  if (a.observedTokens !== b.observedTokens) return b.observedTokens - a.observedTokens
  const aCost = sessionHostCostRank(a)
  const bCost = sessionHostCostRank(b)
  if ((aCost !== null) !== (bCost !== null)) return aCost !== null ? -1 : 1
  if (aCost !== null && bCost !== null && aCost !== bCost) return bCost - aCost
  return a.sessionKey.localeCompare(b.sessionKey)
}

function sessionParents(
  records: readonly TokenTelemetryRecord[], archived: readonly TokenLifetime[], turns: readonly TurnRecord[],
): ReadonlyMap<string, string | null> {
  const parentOf = new Map<string, string | null>()
  for (const record of records) {
    if (record.parentSessionID !== null || !parentOf.has(record.hostSessionID)) parentOf.set(record.hostSessionID, record.parentSessionID)
  }
  // A parent link is evidence even if the corresponding usage isn't in range.
  for (const row of archived) {
    if (row.hostSessionID !== null && parentOf.get(row.hostSessionID) == null) parentOf.set(row.hostSessionID, row.parentSessionID)
  }
  for (const turn of turns) {
    if (turn.parentSessionID !== null && parentOf.get(turn.sessionID) == null) parentOf.set(turn.sessionID, turn.parentSessionID)
  }
  return parentOf
}

function summarizeSessions(
  records: readonly TokenTelemetryRecord[],
  query: ReportQuery,
  catalog: CatalogSnapshot | undefined,
  parentOf: ReadonlyMap<string, string | null>,
  windows: readonly WindowRecord[],
  compactions: readonly CompactionRecord[],
  archived: readonly TokenLifetime[],
  // Maps a host project id to the bucket the page shows, so a session row carries
  // the same project as the projects table.
  projectIDOf: (hostProjectID: string | null) => string | null,
  turns: readonly TurnRecord[],
): QuartermasterReport["sessions"] {
  const windowOf = latestWindows(windows, query)
  const turnIndex = indexTurns(turns)
  const ranged = records.filter((record) => inRange(record.completedAt, query))
  // A compaction or write outside this range still decides which later write is
  // the rebuild. Only an in-range write is added to the published split. With no
  // compaction to follow, only in-range writes can count, so read those alone.
  const writeSplits = compactions.some((record) => record.sessionKey)
    ? cacheWritesAfterCompaction(records, compactions, new Set(ranged.map((record) => record.hostEventID)))
    : cacheWritesAfterCompaction(ranged, compactions)
  // `parentOf` does not change after this, so each session resolves once.
  const roots = new Map<string, string>()
  const rootOf = (sessionID: string): string => {
    const known = roots.get(sessionID)
    if (known !== undefined) return known
    let current = sessionID
    const seen = new Set<string>([current])
    while (true) {
      const parent = parentOf.get(current)
      if (!parent || seen.has(parent) || !parentOf.has(parent)) break
      seen.add(parent)
      current = parent
    }
    roots.set(sessionID, current)
    return current
  }

  const blankUsage = (key: string): SessionUsageDimension => ({
    sessionKey: key,
    projectID: null,
    agentID: null,
    agentIDs: [],
    sessions: 0,
    prompts: 0,
    trackedTokens: 0,
    messages: 0,
    archivedRecords: 0,
    records: 0,
    observedTokens: 0,
    unknownTokenRecords: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    lastObservedAt: null,
    lastContextObservedAt: null,
    lastInputTokens: null,
    contextLimit: null,
    contextPercent: null,
    providerID: null,
    modelID: null,
    hostCostUSD: null,
    hostCostMissing: 0,
    cacheHitRate: null,
    cacheWriteAfterCompaction: 0,
    cacheWriteOther: 0,
    cacheWriteUnclassified: 0,
    cacheQualityComplete: false,
    childTokenShare: null,
    childHostCostShare: null,
    window: null,
  })

  const sessions = new Map<string, Set<string>>()
  const messages = new Map<string, Set<string>>()
  const usage = new Map<string, SessionUsageDimension>()
  const childTokens = new Map<string, number>()
  const childTokensBroken = new Set<string>()
  const childHost = new Map<string, number>()
  const childHostBroken = new Set<string>()
  const cacheReadKnown = new Map<string, number>()
  // Input + cache read + cache write of the same rows.
  const cachePromptKnown = new Map<string, number>()
  const cacheBroken = new Set<string>()
  // Agent tokens per root, so a session row can name the agent that did the work.
  const agentTokens = new Map<string, Map<string, number>>()
  const addAgent = (root: string, agentID: string | null, value: number) => {
    if (!agentID) return
    const tally = agentTokens.get(root) ?? new Map<string, number>()
    tally.set(agentID, addNumbers(tally.get(agentID) ?? 0, value))
    agentTokens.set(root, tally)
  }
  for (const record of ranged) {
    const root = rootOf(record.hostSessionID)
    const members = sessions.get(root) ?? new Set<string>()
    members.add(record.hostSessionID)
    sessions.set(root, members)
    const ids = messages.get(root) ?? new Set<string>()
    ids.add(record.hostMessageID)
    messages.set(root, ids)

    const item = usage.get(root) ?? blankUsage(sessionKey(root))
    item.records += 1
    if (item.projectID === null) item.projectID = projectIDOf(record.hostProjectID)
    const value = tokenValue(record)
    if (value === undefined || !Number.isSafeInteger(item.observedTokens + value)) item.unknownTokenRecords += 1
    else item.observedTokens += value
    if (record.hostSessionID === root && parentOf.get(root) == null && value !== undefined) {
      const turn = precedingTurn(turnIndex, root, record.completedAt)
      if (turn && turn.parentSessionID === null && inRange(turn.deliveredAt, query)) {
        item.trackedTokens = addNumbers(item.trackedTokens, value)
      }
    }
    addAgent(root, record.hostAgentID, value ?? 0)
    const sub = breakdownSubCounts(record)
    if (Number.isSafeInteger(item.input + sub.input)) item.input += sub.input
    if (Number.isSafeInteger(item.output + sub.output)) item.output += sub.output
    if (Number.isSafeInteger(item.cacheRead + sub.cacheRead)) item.cacheRead += sub.cacheRead
    if (Number.isSafeInteger(item.cacheWrite + sub.cacheWrite)) item.cacheWrite += sub.cacheWrite
    if (Number.isSafeInteger(item.reasoning + sub.reasoning)) item.reasoning += sub.reasoning
    const hostCost = record.hostCostUSD
    if (typeof hostCost === "number" && Number.isFinite(hostCost) && hostCost >= 0 &&
      (item.hostCostUSD === null || Number.isFinite(item.hostCostUSD + hostCost))) {
      item.hostCostUSD = (item.hostCostUSD ?? 0) + hostCost
    } else {
      item.hostCostMissing += 1
    }
    const cache = knownCache(record)
    if (!cache) cacheBroken.add(root)
    else {
      const read = (cacheReadKnown.get(root) ?? 0) + cache.cacheRead
      const prompt = (cachePromptKnown.get(root) ?? 0) + cache.input + cache.cacheRead + cache.cacheWrite
      if (!Number.isSafeInteger(read) || !Number.isSafeInteger(prompt)) cacheBroken.add(root)
      else {
        cacheReadKnown.set(root, read)
        cachePromptKnown.set(root, prompt)
      }
    }
    if (record.hostSessionID !== root) {
      if (value === undefined || !Number.isSafeInteger((childTokens.get(root) ?? 0) + value)) childTokensBroken.add(root)
      else childTokens.set(root, (childTokens.get(root) ?? 0) + value)
      if (
        typeof hostCost !== "number" || !Number.isFinite(hostCost) || hostCost < 0 ||
        !Number.isFinite((childHost.get(root) ?? 0) + hostCost)
      ) childHostBroken.add(root)
      else childHost.set(root, (childHost.get(root) ?? 0) + hostCost)
    }
    item.lastObservedAt = Math.max(item.lastObservedAt ?? record.completedAt, record.completedAt)
    if (record.hostSessionID === root && (item.lastContextObservedAt === null || record.completedAt >= item.lastContextObservedAt)) {
      item.lastContextObservedAt = record.completedAt
      item.providerID = record.providerID
      item.modelID = record.modelID
      item.lastInputTokens = contextInput(record)
    }
    usage.set(root, item)
  }

  for (const row of archived) {
    if (row.hostSessionID === null) continue
    const root = rootOf(row.hostSessionID)
    const members = sessions.get(root) ?? new Set<string>()
    members.add(row.hostSessionID)
    sessions.set(root, members)
    const item = usage.get(root) ?? blankUsage(sessionKey(root))
    if (item.projectID === null) item.projectID = projectIDOf(row.projectID)
    addAgent(root, row.agentID, row.observedTokens)
    item.archivedRecords += row.records
    item.records += row.records
    item.observedTokens += row.observedTokens
    item.unknownTokenRecords += row.unknownTokenRecords
    item.input += row.input
    item.output += row.output
    item.cacheRead += row.cacheRead
    item.cacheWrite += row.cacheWrite
    item.reasoning += row.reasoning
    if (row.records > row.hostCostMissing) item.hostCostUSD = (item.hostCostUSD ?? 0) + row.hostCostUSD
    item.hostCostMissing += row.hostCostMissing
    if (row.unknownCacheRecords > 0) cacheBroken.add(root)
    else {
      cacheReadKnown.set(root, (cacheReadKnown.get(root) ?? 0) + row.cacheRead)
      cachePromptKnown.set(root, (cachePromptKnown.get(root) ?? 0) + row.input + row.cacheRead + row.cacheWrite)
    }
    if (row.hostSessionID !== root) {
      childTokens.set(root, (childTokens.get(root) ?? 0) + row.observedTokens)
      childHost.set(root, (childHost.get(root) ?? 0) + row.hostCostUSD)
    }
    usage.set(root, item)
  }

  // Turn-only children are still members, but dispatches are not root prompts.
  const promptsByRoot = new Map<string, number>()
  for (const turn of turns) {
    if (!inRange(turn.deliveredAt, query)) continue
    const root = rootOf(turn.sessionID)
    if (!usage.has(root)) continue
    if (turn.sessionID === root && parentOf.get(root) == null && turn.parentSessionID === null) {
      promptsByRoot.set(root, (promptsByRoot.get(root) ?? 0) + 1)
    } else {
      const members = sessions.get(root) ?? new Set<string>()
      members.add(turn.sessionID)
      sessions.set(root, members)
    }
  }

  const items = [...usage.entries()].map(([root, item]) => {
    item.sessions = sessions.get(root)?.size ?? 1
    item.messages = messages.get(root)?.size ?? 0
    item.prompts = promptsByRoot.get(root) ?? 0
    // Name the agent that spent the most tokens in this root; ties keep the first.
    let topAgent: string | null = null
    let topTokens = -1
    for (const [agentID, spent] of agentTokens.get(root) ?? []) {
      if (spent > topTokens) {
        topAgent = agentID
        topTokens = spent
      }
    }
    item.agentID = topAgent
    item.agentIDs = [...(agentTokens.get(root)?.keys() ?? [])].sort()
    item.window = windowOf.get(root) ?? null
    const limit = item.providerID && item.modelID
      ? catalog?.contextLimits.get(`${item.providerID}/${item.modelID}`)
      : undefined
    item.contextLimit = limit ?? null
    item.contextPercent = limit && item.lastInputTokens !== null && limit > 0
      ? Math.min(100, Math.round((item.lastInputTokens / limit) * 100))
      : null
    let afterCompaction = 0
    let otherWrites = 0
    for (const id of sessions.get(root) ?? []) {
      const split = writeSplits.get(sessionKey(id))
      if (!split) continue
      if (Number.isSafeInteger(afterCompaction + split.afterCompaction)) afterCompaction += split.afterCompaction
      if (Number.isSafeInteger(otherWrites + split.other)) otherWrites += split.other
    }
    item.cacheWriteAfterCompaction = afterCompaction
    item.cacheWriteOther = otherWrites
    item.cacheWriteUnclassified = Math.max(0, item.cacheWrite - afterCompaction - otherWrites)
    const cacheKnown = !cacheBroken.has(root)
    item.cacheQualityComplete = cacheKnown
    item.cacheHitRate = cacheKnown ? ratio(cacheReadKnown.get(root) ?? 0, cachePromptKnown.get(root) ?? 0) : null
    item.childTokenShare = item.unknownTokenRecords > 0 || childTokensBroken.has(root)
      ? null
      : ratio(childTokens.get(root) ?? 0, item.observedTokens)
    item.childHostCostShare = item.hostCostMissing > 0 || item.hostCostUSD === null || childHostBroken.has(root)
      ? null
      : ratio(childHost.get(root) ?? 0, item.hostCostUSD)
    return item
  }).sort(compareSessionsByHostCost)

  const page = items.slice(query.offset, query.offset + query.limit)
  return {
    attribution: "host-session",
    complete: false,
    total: items.length,
    offset: query.offset,
    limit: query.limit,
    nextOffset: query.offset + page.length < items.length ? query.offset + page.length : null,
    items: page,
  }
}

function summarizeCompaction(
  records: readonly CompactionRecord[],
  query: ReportQuery,
  catalog: CatalogSnapshot | undefined,
): QuartermasterReport["compaction"] {
  const add = (sum: number, value: number) => Number.isSafeInteger(sum + value) && sum + value >= 0 ? sum + value : sum
  const groups = new Map<string, CompactionUsageDimension>()
  let observedTokens = 0
  let unknownTokenRecords = 0
  let partialRecords = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let reasoning = 0
  let failedRecords = 0
  for (const record of records) {
    if (record.sourceEvent === "session.compaction.failed") {
      failedRecords += 1
      continue
    }
    const counts = record.counts
    const total = tokenValue(record)
    const known = total !== undefined && Number.isSafeInteger(observedTokens + total)
    if (!known) unknownTokenRecords += 1
    else observedTokens += total
    if (record.partial) partialRecords += 1
    if (counts) {
      input = add(input, counts.input)
      output = add(output, counts.output)
      cacheRead = add(cacheRead, counts.cacheRead)
      cacheWrite = add(cacheWrite, counts.cacheWrite)
      reasoning = add(reasoning, counts.reasoning)
    }
    const key = JSON.stringify([record.providerID, record.modelID, record.variant])
    const item = groups.get(key) ?? {
      providerID: record.providerID,
      modelID: record.modelID,
      variant: record.variant,
      records: 0,
      observedTokens: 0,
      unknownTokenRecords: 0,
      partialRecords: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      lastObservedAt: null,
      lastInputTokens: null,
      contextLimit: null,
      contextPercent: null,
    }
    item.records += 1
    if (!known || (total !== undefined && !Number.isSafeInteger(item.observedTokens + total))) item.unknownTokenRecords += 1
    else if (total !== undefined) item.observedTokens += total
    if (record.partial) item.partialRecords += 1
    if (counts) {
      item.input = add(item.input, counts.input)
      item.output = add(item.output, counts.output)
      item.cacheRead = add(item.cacheRead, counts.cacheRead)
      item.cacheWrite = add(item.cacheWrite, counts.cacheWrite)
      item.reasoning = add(item.reasoning, counts.reasoning)
    }
    if (item.lastObservedAt === null || record.completedAt >= item.lastObservedAt) {
      item.lastObservedAt = record.completedAt
      item.lastInputTokens = contextInput(record)
    }
    groups.set(key, item)
  }
  const items = [...groups.values()].map((item) => {
    const limit = item.providerID && item.modelID
      ? catalog?.contextLimits.get(`${item.providerID}/${item.modelID}`)
      : undefined
    item.contextLimit = limit ?? null
    item.contextPercent = limit && item.lastInputTokens !== null && limit > 0
      ? Math.min(100, Math.round((item.lastInputTokens / limit) * 100))
      : null
    return item
  }).sort((a, b) =>
    b.observedTokens - a.observedTokens ||
    (a.providerID ?? "").localeCompare(b.providerID ?? "") ||
    (a.modelID ?? "").localeCompare(b.modelID ?? ""))
  const page = items.slice(query.offset, query.offset + query.limit)
  return {
    source: "session-compaction",
    includedInTotals: false,
    complete: false,
    records: records.length - failedRecords,
    failedRecords,
    observedTokens,
    unknownTokenRecords,
    partialRecords,
    input, output, cacheRead, cacheWrite, reasoning,
    dimensions: {
      total: items.length,
      offset: query.offset,
      limit: query.limit,
      nextOffset: query.offset + page.length < items.length ? query.offset + page.length : null,
      items: page,
    },
  }
}

function summarizeDirectUsage(
  records: readonly DirectUsageRecord[],
  rollups: readonly DirectUsageRollup[],
  query: ReportQuery,
): QuartermasterReport["directUsage"] {
  const empty = (): DirectUsageDimension => ({
    pluginID: "", pluginName: "", providerID: "", modelID: "", variant: null,
    records: 0, observedTokens: 0, unknownTokenRecords: 0, partialRecords: 0,
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    unknownCacheRecords: 0, cacheHitRate: null,
  })
  const add = (sum: number, value: number) => Number.isSafeInteger(sum + value) && sum + value >= 0 ? sum + value : sum
  const groups = new Map<string, DirectUsageDimension>()
  const apiByGroup = new Map<string, ApiCostAggregate>()
  const directApi = blankApiCostAggregate()
  let observedTokens = 0
  let unknownTokenRecords = 0
  let partialRecords = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let reasoning = 0
  for (const record of records) {
    const counts = record.counts
    const total = counts.input + counts.output + counts.reasoning + counts.cacheRead + counts.cacheWrite
    const known = Number.isSafeInteger(total) && total >= 0 && Number.isSafeInteger(observedTokens + total)
    if (!known) unknownTokenRecords += 1
    else observedTokens += total
    if (record.partial) partialRecords += 1
    input = add(input, record.counts.input)
    output = add(output, record.counts.output)
    cacheRead = add(cacheRead, record.counts.cacheRead)
    cacheWrite = add(cacheWrite, record.counts.cacheWrite)
    reasoning = add(reasoning, record.counts.reasoning)
    const key = JSON.stringify([record.pluginID, record.pluginName, record.providerID, record.modelID, record.variant])
    const item = groups.get(key) ?? {
      ...empty(),
      pluginID: record.pluginID,
      pluginName: record.pluginName,
      providerID: record.providerID,
      modelID: record.modelID,
      variant: record.variant,
    }
    item.records += 1
    if (!known || !Number.isSafeInteger(item.observedTokens + total)) item.unknownTokenRecords += 1
    else item.observedTokens += total
    if (record.partial) item.partialRecords += 1
    if (record.partial) item.unknownCacheRecords += 1
    item.input = add(item.input, record.counts.input)
    item.output = add(item.output, record.counts.output)
    item.cacheRead = add(item.cacheRead, record.counts.cacheRead)
    item.cacheWrite = add(item.cacheWrite, record.counts.cacheWrite)
    item.reasoning = add(item.reasoning, record.counts.reasoning)
    groups.set(key, item)
    const frozen = directUsageApiCost(record)
    const api = apiByGroup.get(key) ?? blankApiCostAggregate()
    if (frozen) addKnownApiCost(api, frozen)
    else api.legacy += 1
    apiByGroup.set(key, api)
    if (frozen) addKnownApiCost(directApi, frozen)
    else directApi.legacy += 1
  }
  const addSlice = (slice: DirectUsageRollupSlice) => {
    const key = JSON.stringify([slice.pluginID, slice.pluginName, slice.providerID, slice.modelID, slice.variant])
    const item = groups.get(key) ?? {
      ...empty(),
      pluginID: slice.pluginID,
      pluginName: slice.pluginName,
      providerID: slice.providerID,
      modelID: slice.modelID,
      variant: slice.variant,
    }
    item.records = add(item.records, slice.records)
    item.observedTokens = add(item.observedTokens, add(slice.observedTokens, extraClasses(slice)))
    item.unknownTokenRecords = add(item.unknownTokenRecords, slice.unknownTokenRecords)
    item.partialRecords = add(item.partialRecords, slice.partialRecords)
    item.unknownCacheRecords = add(item.unknownCacheRecords, slice.unknownCacheRecords)
    item.input = add(item.input, slice.input)
    item.output = add(item.output, slice.output)
    item.cacheRead = add(item.cacheRead, slice.cacheRead)
    item.cacheWrite = add(item.cacheWrite, slice.cacheWrite)
    item.reasoning = add(item.reasoning, slice.reasoning)
    groups.set(key, item)
    const api = apiByGroup.get(key) ?? blankApiCostAggregate()
    addSliceApiCost(api, slice)
    apiByGroup.set(key, api)
    addSliceApiCost(directApi, slice)
  }
  // A since/until filter does not apply: host totals include every rollup too.
  // Slices carry the plugin and model. A day written before slices has none.
  let archivedRecords = 0
  let archivedTokens = 0
  let archivedUnknown = 0
  let archivedPartial = 0
  for (const rollup of rollups) {
    archivedRecords = add(archivedRecords, rollup.records)
    archivedTokens = add(archivedTokens, add(rollup.observedTokens, extraClasses(rollup)))
    archivedUnknown = add(archivedUnknown, rollup.unknownTokenRecords)
    archivedPartial = add(archivedPartial, rollup.partialRecords)
    input = add(input, rollup.input)
    output = add(output, rollup.output)
    cacheRead = add(cacheRead, rollup.cacheRead)
    cacheWrite = add(cacheWrite, rollup.cacheWrite)
    reasoning = add(reasoning, rollup.reasoning)
    for (const slice of rollup.slices ?? []) addSlice(slice)
    // Records a legacy rollup counted before slices existed have no plugin or
    // model left to name; keep them as unknown coverage in the grand total.
    const covered = (rollup.slices ?? []).reduce((sum, slice) => sum + slice.records, 0)
    const residual = Math.max(0, rollup.records - covered)
    if (residual > 0) directApi.legacy = add(directApi.legacy, residual)
  }
  const items = [...groups.values()].map((item) => ({
    ...item,
    cacheHitRate: hitRate(item),
    apiCosts: finalizeApiCost(apiByGroup.get(JSON.stringify([item.pluginID, item.pluginName, item.providerID, item.modelID, item.variant])) ?? blankApiCostAggregate()),
  })).sort((a, b) =>
    b.observedTokens - a.observedTokens || a.pluginID.localeCompare(b.pluginID) || a.modelID.localeCompare(b.modelID))
  const page = items.slice(query.offset, query.offset + query.limit)
  return {
    attribution: "self-reported-unverified",
    verified: false,
    complete: false,
    records: add(records.length, archivedRecords),
    observedTokens: add(observedTokens, archivedTokens),
    unknownTokenRecords: add(unknownTokenRecords, archivedUnknown),
    partialRecords: add(partialRecords, archivedPartial),
    input, output, cacheRead, cacheWrite, reasoning,
    archived: {
      records: archivedRecords,
      observedTokens: archivedTokens,
      unknownTokenRecords: archivedUnknown,
      partialRecords: archivedPartial,
    },
    apiCosts: finalizeApiCost(directApi),
    dimensions: {
      total: items.length,
      offset: query.offset,
      limit: query.limit,
      nextOffset: query.offset + page.length < items.length ? query.offset + page.length : null,
      items: page,
    },
  }
}

// The host lists projects with their directories, which is how chat sandboxes and
// retired directories are recognised; the plugin itself cannot see that list, so
// the caller supplies the view it built from /api/project.
export interface ProjectView {
  names: ReadonlyMap<string, string>
  /** Project ids folded into another row, e.g. every chat directory into one bucket. */
  merge: ReadonlyMap<string, string>
  exclude: ReadonlySet<string>
  /** Every id the caller accounted for: named, merged or excluded. */
  known: ReadonlySet<string>
  /** Row for ids the host no longer lists; null leaves them as separate rows. */
  fallback: { id: string; name: string } | null
}

function summarizeServedModels(
  tokens: readonly TokenTelemetryRecord[],
  rollups: readonly TokenRollup[],
  timeline: VersionTimeline,
): ServedModelReport | undefined {
  const items = new Map<string, ServedModelUsage>()
  const days = new Map<string, ServedModelReport["days"][number]>()
  const itemOf = (providerID: string, modelID: string, servedModel: string | null) => {
    const key = JSON.stringify([providerID, modelID, servedModel])
    const item = items.get(key) ?? {
      providerID, modelID, servedModel, records: 0, observedTokens: 0, unknownTokenRecords: 0,
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
      firstSeenAt: null, lastSeenAt: null, apiCostUSD: null, pricedRecords: 0, aliasFallbackRecords: 0,
      assumedVersionRecords: 0,
    }
    items.set(key, item)
    return item
  }
  const addCost = (item: ServedModelUsage, cost: FrozenApiCost | undefined) => {
    if (!cost?.pricedRecords) return
    item.pricedRecords += cost.pricedRecords
    item.apiCostUSD = (item.apiCostUSD ?? 0) + cost.total
  }
  for (const record of tokens) {
    const { providerID, modelID } = record
    if (providerID !== "claude-agent" || !modelID) continue
    const { servedModel, assumed } = reportedVersion(providerID, modelID, record.servedModel, record.completedAt, timeline)
    const item = itemOf(providerID, modelID, servedModel)
    if (assumed) item.assumedVersionRecords += 1
    const value = tokenValue(record)
    const sub = breakdownSubCounts(record)
    item.records += 1
    if (value === undefined) item.unknownTokenRecords += 1
    else item.observedTokens += value
    item.input += sub.input
    item.output += sub.output
    item.cacheRead += sub.cacheRead
    item.cacheWrite += sub.cacheWrite
    item.reasoning += sub.reasoning
    item.firstSeenAt = Math.min(item.firstSeenAt ?? record.completedAt, record.completedAt)
    item.lastSeenAt = Math.max(item.lastSeenAt ?? record.completedAt, record.completedAt)
    addCost(item, frozenApiCost(record))
    if (record.apiPrice?.basis === "alias-fallback") item.aliasFallbackRecords += 1
    const day = Math.floor(record.completedAt / 86_400_000) * 86_400_000
    const key = JSON.stringify([day, providerID, modelID, servedModel])
    const bucket = days.get(key) ?? { day, providerID, modelID, servedModel, records: 0, observedTokens: 0, assumedVersionRecords: 0 }
    bucket.records += 1
    if (assumed) bucket.assumedVersionRecords += 1
    bucket.observedTokens += value ?? 0
    days.set(key, bucket)
  }
  // Archived rows have totals but no day.
  for (const rollup of rollups) {
    for (const slice of rollup.slices as Array<TokenRollupSlice & { apiCost?: FrozenApiCost }>) {
      const { providerID, modelID } = slice
      if (providerID !== "claude-agent" || !modelID) continue
      const { servedModel, assumed } = reportedVersion(providerID, modelID, slice.servedModel)
      const item = itemOf(providerID, modelID, servedModel)
      if (assumed) item.assumedVersionRecords += slice.records
      item.records += slice.records
      item.observedTokens += slice.observedTokens
      item.unknownTokenRecords += slice.unknownTokenRecords
      item.input += slice.input
      item.output += slice.output
      item.cacheRead += slice.cacheRead
      item.cacheWrite += slice.cacheWrite
      item.reasoning += slice.reasoning
      addCost(item, slice.apiCost)
    }
  }
  if (items.size === 0) return undefined
  const order = (a: { modelID: string; servedModel: string | null }, b: { modelID: string; servedModel: string | null }) =>
    a.modelID.localeCompare(b.modelID) || (a.servedModel ?? "").localeCompare(b.servedModel ?? "")
  return {
    items: [...items.values()].sort(order),
    days: [...days.values()].sort((a, b) => a.day - b.day || order(a, b)),
  }
}

export async function buildQuartermasterReport(
  deps: {
    projectID: string
    tokenLedger: Pick<TokenLedger, "list" | "listRollups"> & {
      listLifetime?: TokenLedger["listLifetime"]
      snapshot?: TokenLedger["snapshot"]
    }
    errorLedger: Pick<ProviderErrorLedger, "list">
    attributionLedger: Pick<PluginAttributionLedger, "list">
    directUsageLedger?: Pick<DirectUsageLedger, "list"> & {
      // Production reads one coherent raw/rollup/lifetime snapshot; older test
      // fixtures keep the separate read methods.
      snapshot?: DirectUsageLedger["snapshot"]
      listRollups?: DirectUsageLedger["listRollups"]
      listLifetime?: DirectUsageLedger["listLifetime"]
    }
    compactionLedger?: Pick<CompactionLedger, "list">
    windowLedger?: Pick<WindowLedger, "list">
    turnLedger?: Pick<TurnLedger, "list">
    budgets: readonly TokenBudgetConfig[] | undefined
    tokenRates: readonly TokenRateConfig[] | undefined
    plans?: Readonly<Record<string, readonly ModelRef[]>>
    catalog?: () => Promise<CatalogSnapshot>
    now?: () => number
  },
  query: ReportQuery,
  refreshed: boolean,
  view?: ProjectView,
): Promise<QuartermasterReport> {
  const now = (deps.now ?? Date.now)()
  const excluded = (projectID: string | null) => projectID !== null && (view?.exclude.has(projectID) ?? false)
  const bucketOf = (projectID: string | null) => {
    if (projectID === null) return null
    const merged = view?.merge.get(projectID)
    if (merged !== undefined) return merged
    // A directory the host no longer registers keeps its history under an id that
    // nothing can name; group those instead of printing thousands of hash rows.
    return view?.fallback && !view.known.has(projectID) ? view.fallback.id : projectID
  }
  const nameOf = (projectID: string | null) => projectID === null
    ? null
    : view?.names.get(projectID) ?? (projectID === view?.fallback?.id ? view.fallback.name : null)
  // History is older than the raw window, so a since/until view leaves it out.
  // Only an unfiltered view is all-time.
  const allTime = query.since === undefined && query.until === undefined
  // Lifetime ids are evidence for session ancestry even in a ranged view.
  const tokenRows = async () => {
    if (deps.tokenLedger.snapshot) return deps.tokenLedger.snapshot({})
    return {
      records: await deps.tokenLedger.list({}),
      rollups: allTime ? await (deps.tokenLedger.listRollups?.({}) ?? []) : [],
      lifetime: await (deps.tokenLedger.listLifetime?.({}) ?? []),
    }
  }
  const directRows = async () => {
    const ledger = deps.directUsageLedger
    const empty = { rollups: [] as DirectUsageRollup[], lifetime: [] as DirectUsageLifetime[] }
    if (!ledger) return { records: [] as DirectUsageRecord[], ...empty }
    if (!allTime) return { records: await ledger.list(), ...empty }
    // Snapshot recovers, folds and prunes under one lock, so raw and lifetime
    // rows cannot disagree across a fold. Older fixtures fall back to separate reads.
    if (ledger.snapshot) return ledger.snapshot()
    return {
      records: await ledger.list(),
      rollups: await (ledger.listRollups?.() ?? []),
      lifetime: await (ledger.listLifetime?.() ?? []),
    }
  }
  const [ledgerRows, allErrors, allClaims, catalog, directUsageRows, allCompaction, allWindows, allTurns] = await Promise.all([
    tokenRows(),
    // Errors follow the token view: every project, so a provider line can carry
    // the retries that belong to it.
    deps.errorLedger.list({ limit: 10_000 }),
    // Claims feed only the sections a compact report leaves out.
    query.compact ? Promise.resolve([] as PluginAttributionClaim[]) : deps.attributionLedger.list(deps.projectID),
    deps.catalog ? deps.catalog() : Promise.resolve(undefined),
    directRows(),
    deps.compactionLedger ? deps.compactionLedger.list() : Promise.resolve([]),
    deps.windowLedger ? deps.windowLedger.list(deps.projectID) : Promise.resolve([]),
    // Every project: a delivered turn is counted wherever its session lives.
    deps.turnLedger ? deps.turnLedger.list() : Promise.resolve([] as TurnRecord[]),
  ])
  const turns = allTurns.filter((turn) => !excluded(turn.projectID))
  const allTokens = ledgerRows.records
  // Unfiltered: a version recorded outside the range or project still dates the alias.
  const timeline = versionTimeline(allTokens)
  // The ledger stores input+output (its budget definition). Re-base archived
  // rows onto the report definition from their stored category counts.
  const legacyRollups = allTime ? ledgerRows.rollups.map(reportRollup) : []
  const lifetime = ledgerRows.lifetime.filter((row) => !excluded(row.projectID)).map(reportSlice)
  const archivedUsage = lifetime.filter((row) => row.records > 0)
  const prices = catalog?.prices
  // A lifetime row is one combination. Presenting it as a day rollup with a
  // single slice lets every existing fold treat both history shapes alike.
  const rollups: TokenRollup[] = (allTime ? [
    ...legacyRollups,
    ...archivedUsage.map((row: TokenLifetime) => ({
      projectID: row.projectID,
      day: 0,
      records: row.records,
      observedTokens: row.observedTokens,
      unknownTokenRecords: row.unknownTokenRecords,
      slices: [row],
    })),
  ] : []).filter((rollup) => !excluded(rollup.projectID))
  const directRollups: DirectUsageRollup[] = (allTime ? [
    ...directUsageRows.rollups,
    ...directUsageRows.lifetime.map((row: DirectUsageLifetime) => ({
      projectID: row.projectID,
      day: 0,
      records: row.records,
      observedTokens: row.observedTokens,
      unknownTokenRecords: row.unknownTokenRecords,
      partialRecords: row.partialRecords,
      input: row.input,
      output: row.output,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      reasoning: row.reasoning,
      slices: [row],
    })),
  ] : []).filter((rollup) => !excluded(rollup.projectID))
  const archivedRecords = rollups.reduce((sum, rollup) => sum + rollup.records, 0)
  const archivedTokens = rollups.reduce((sum, rollup) => sum + rollup.observedTokens, 0)
  const archivedUnknown = rollups.reduce((sum, rollup) => sum + rollup.unknownTokenRecords, 0)
  const includedTokens = allTokens.filter((record) => !excluded(record.hostProjectID))
  const tokens = includedTokens.filter((record) => inRange(record.completedAt, query))
  const errors = allErrors.filter((record) => record.projectID !== null && !excluded(record.projectID) && inRange(record.observedAt, query))
  const direct = directUsageRows.records.filter((record) => inRange(record.reportedAt, query) && !excluded(record.projectID))
  const includedCompaction = allCompaction.filter((record) => !excluded(record.projectID))
  const compaction = includedCompaction.filter((record) => inRange(record.completedAt, query))
  // Nested by dimension so a row needs no serialized key; `dimensionItems`
  // keeps first-seen order for a stable sort.
  const dimensions = new Map<UsageDimension["dimension"], Map<string | null, UsageDimension>>()
  const dimensionItems: UsageDimension[] = []
  const modelVersions = new Map<string, ModelVersionUsage>()
  const modelPerformance = new Map<string, PerformanceHistogram>()
  const modelVersionPerformance = new Map<string, PerformanceHistogram>()
  const providerApi = new Map<string, ApiCostAggregate>()
  let observedTokens = 0
  let unknownTokenRecords = 0
  let partialTokenRecords = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let reasoningTokens = 0
  let unknownCacheRecords = 0
  const place = (dimension: UsageDimension["dimension"], value: string | null): UsageDimension => {
    const group = dimensions.get(dimension) ?? new Map<string | null, UsageDimension>()
    dimensions.set(dimension, group)
    const placed = group.get(value)
    if (placed) return placed
    const item = blankDimension(dimension, value)
    group.set(value, item)
    dimensionItems.push(item)
    return item
  }
  const addModelPerformance = (providerID: string, modelID: string, histogram: PerformanceHistogram) => {
    const key = `${providerID}/${modelID}`
    const total = modelPerformance.get(key) ?? { version: 1 as const }
    addPerformance(total, histogram)
    modelPerformance.set(key, total)
    // A timed model can differ from the accounting model after a replay.
    place("model", key)
  }
  // A null provider or model is the unattributed row, as in `dimensions`.
  const placeModelVersion = (providerID: string | null, modelID: string | null, servedModel: string | null): ModelVersionUsage => {
    const named = providerID !== null && modelID !== null
    const id = named ? providerID : null
    const model = named ? modelID : null
    const key = modelVersionKey(id, model, named ? servedModel : null)
    const existing = modelVersions.get(key)
    if (existing) return existing
    const item: ModelVersionUsage = {
      ...blankDimension("model", named ? `${id}/${model}` : null),
      dimension: "model",
      providerID: id,
      modelID: model,
      servedModel: named ? servedModel : null,
      servedModelTracked: (named && servedModel !== null) ||
        (id === "claude-agent" && model !== null && CLAUDE_ALIAS_IDS.has(model)),
      assumedVersionRecords: 0,
    }
    modelVersions.set(key, item)
    return item
  }
  const addModelVersionPerformance = (providerID: string, modelID: string, servedModel: string | null, histogram: PerformanceHistogram) => {
    const key = modelVersionKey(providerID, modelID, servedModel)
    const total = modelVersionPerformance.get(key) ?? { version: 1 as const }
    addPerformance(total, histogram)
    modelVersionPerformance.set(key, total)
    placeModelVersion(providerID, modelID, servedModel)
  }
  let processed = 0
  // Project ids change when the host re-registers a directory, so usage is
  // grouped per project instead of behind the id that happens to be active.
  const projectGroups = new Map<string, {
    projectID: string | null
    projectName: string | null
    records: number
    observedTokens: number
    unknownTokenRecords: number
    sessions: Set<string>
    archivedUnlinkedRecords: number
    lastObservedAt: number | null
    models: Map<string, ProjectModelUsage>
    apiCost: ApiCostAggregate
  }>()
  const projectOf = (projectID: string | null) => {
    const id = bucketOf(projectID)
    const key = id ?? ""
    const item = projectGroups.get(key) ?? {
      projectID: id, projectName: nameOf(id), records: 0, observedTokens: 0, unknownTokenRecords: 0, sessions: new Set<string>(), archivedUnlinkedRecords: 0, lastObservedAt: null, models: new Map<string, ProjectModelUsage>(), apiCost: blankApiCostAggregate(),
    }
    projectGroups.set(key, item)
    return item
  }
  const projectModel = (item: ReturnType<typeof projectOf>, providerID: string | null, modelID: string | null, records: number, observedTokens: number) => {
    if (!providerID || !modelID) return
    const key = `${providerID}/${modelID}`
    const model = item.models.get(key) ?? { providerID, modelID, records: 0, observedTokens: 0 }
    model.records += records
    model.observedTokens += observedTokens
    item.models.set(key, model)
  }
  // ponytail: retained rows still occupy O(n) memory for session joins/sorting;
  // use streaming accumulators if the 90-day working set becomes too large.
  for (const record of tokens) {
    if (++processed % 1_000 === 0) await yieldToHost()
    const value = tokenValue(record)
    if (value === undefined || !Number.isSafeInteger(observedTokens + value)) unknownTokenRecords += 1
    else observedTokens += value
    if (record.partial) partialTokenRecords += 1
    const sub = breakdownSubCounts(record)
    if (Number.isSafeInteger(inputTokens + sub.input)) inputTokens += sub.input
    if (Number.isSafeInteger(outputTokens + sub.output)) outputTokens += sub.output
    if (Number.isSafeInteger(cacheReadTokens + sub.cacheRead)) cacheReadTokens += sub.cacheRead
    if (Number.isSafeInteger(cacheWriteTokens + sub.cacheWrite)) cacheWriteTokens += sub.cacheWrite
    if (Number.isSafeInteger(reasoningTokens + sub.reasoning)) reasoningTokens += sub.reasoning
    if (!knownCache(record)) unknownCacheRecords += 1
    const projectItem = projectOf(record.hostProjectID)
    projectItem.records += 1
    const frozen = frozenApiCost(record)
    if (frozen) addKnownApiCost(projectItem.apiCost, frozen)
    else projectItem.apiCost.legacy += 1
    if (value === undefined) projectItem.unknownTokenRecords += 1
    else projectItem.observedTokens += value
    projectItem.sessions.add(record.hostSessionID)
    projectItem.lastObservedAt = Math.max(projectItem.lastObservedAt ?? record.completedAt, record.completedAt)
    projectModel(projectItem, record.providerID, record.modelID, 1, value ?? 0)
    const providerKey = record.providerID ?? "\u0000"
    const providerCost = providerApi.get(providerKey) ?? blankApiCostAggregate()
    if (frozen) addKnownApiCost(providerCost, frozen)
    else providerCost.legacy += 1
    providerApi.set(providerKey, providerCost)
    absorbDimensionRecord(place("provider", record.providerID), record)
    absorbDimensionRecord(place("model", record.providerID && record.modelID ? `${record.providerID}/${record.modelID}` : null), record)
    const version = reportedVersion(record.providerID, record.modelID, record.servedModel, record.completedAt, timeline)
    const versionRow = placeModelVersion(record.providerID, record.modelID, version.servedModel)
    if (version.assumed) versionRow.assumedVersionRecords += 1
    absorbDimensionRecord(versionRow, record)
    const timing = record.performance
    if (timing) {
      addModelPerformance(timing.providerID, timing.modelID, timing.histogram)
      // A timed model that differs from the accounting model has no recorded
      // served model of its own, matching how the ledger folds it. Timing-only
      // samples are never assumed, so they carry no assumed-version marker.
      const sameModel = timing.providerID === record.providerID && timing.modelID === record.modelID &&
        timing.variant === record.variant
      addModelVersionPerformance(timing.providerID, timing.modelID, sameModel ? version.servedModel : null, timing.histogram)
    }
  }
  for (const row of allTime ? lifetime : []) {
    if (row.performance && row.providerID && row.modelID) {
      addModelPerformance(row.providerID, row.modelID, row.performance)
      // A row with no records only carries timing: its version is never assumed.
      const servedModel = row.records === 0 ? row.servedModel ?? null
        : reportedVersion(row.providerID, row.modelID, row.servedModel).servedModel
      addModelVersionPerformance(row.providerID, row.modelID, servedModel, row.performance)
    }
  }
  const archivedSlices = hostSlices(rollups)
  const archivedSplit = blankTotal()
  for (const slice of archivedSlices) {
    absorbSlice(archivedSplit, slice)
    const targets: Array<[UsageDimension["dimension"], string | null]> = [
      ["provider", slice.providerID],
      ["model", slice.providerID && slice.modelID ? `${slice.providerID}/${slice.modelID}` : null],
    ]
    const providerKey = slice.providerID ?? "\u0000"
    const providerCost = providerApi.get(providerKey) ?? blankApiCostAggregate()
    addSliceApiCost(providerCost, slice)
    providerApi.set(providerKey, providerCost)
    for (const [dimension, target] of targets) {
      const item = place(dimension, target)
      absorbDimension(item, (total) => absorbSlice(total, slice))
      item.archivedExcludedRecords = (item.archivedExcludedRecords ?? 0) + slice.records
    }
    const version = reportedVersion(slice.providerID, slice.modelID, slice.servedModel)
    const versionRow = placeModelVersion(slice.providerID, slice.modelID, version.servedModel)
    if (version.assumed) versionRow.assumedVersionRecords += slice.records
    absorbDimension(versionRow, (total) => absorbSlice(total, slice))
    versionRow.archivedExcludedRecords = (versionRow.archivedExcludedRecords ?? 0) + slice.records
  }
  inputTokens = addNumbers(inputTokens, archivedSplit.input)
  outputTokens = addNumbers(outputTokens, archivedSplit.output)
  cacheReadTokens = addNumbers(cacheReadTokens, archivedSplit.cacheRead)
  cacheWriteTokens = addNumbers(cacheWriteTokens, archivedSplit.cacheWrite)
  reasoningTokens = addNumbers(reasoningTokens, archivedSplit.reasoning)
  partialTokenRecords = addNumbers(partialTokenRecords, archivedSplit.partialRecords)
  unknownCacheRecords = addNumbers(unknownCacheRecords, archivedSplit.unknownCacheRecords)
  const legacyUnsplit = Math.max(0, archivedRecords - archivedSplit.records)
  const cacheQualityComplete = unknownCacheRecords === 0 && legacyUnsplit === 0
  const componentCosts = estimateComponentCosts(tokens, deps.tokenRates, prices)
  const modelVersionCosts = estimateComponentCosts(tokens, deps.tokenRates, prices, (record) => recordVersionKey(record, timeline))
  const recorded = estimateRecordedApiCosts(tokens)
  const apiComponentCosts = new Map(recorded.components)
  const legacyByModel = new Map<string, number>()
  for (const record of tokens) {
    if (!record.apiPrice && record.providerID && record.modelID) {
      const key = `${record.providerID}/${record.modelID}`
      legacyByModel.set(key, (legacyByModel.get(key) ?? 0) + 1)
    }
  }
  const splitApi = new Map<string, ApiCostAggregate>()
  const splitApiOf = (key: string) => {
    const item = splitApi.get(key) ?? blankApiCostAggregate()
    splitApi.set(key, item)
    return item
  }
  for (const record of tokens) {
    if (!record.providerID || !record.modelID) continue
    const key = recordVersionKey(record, timeline)
    const frozen = frozenApiCost(record)
    if (frozen) addKnownApiCost(splitApiOf(key), frozen)
    else splitApiOf(key).legacy += 1
  }
  const archived = {
    usd: 0, pricedRecords: 0, unpricedRecords: 0, partialRecords: 0,
    cacheUnpricedRecords: 0, pricedTokens: 0, unpricedTokens: 0,
    unknownTokenRecords: 0, records: 0, legacyUnknown: 0,
  }
  const addNumber = (sum: number, value: number) => Number.isFinite(sum + value) ? sum + value : sum
  if (allTime) {
    for (const row of archivedUsage) {
      archived.records += row.records
      const unknown = row.apiUnknownRecords ?? (row.apiRecords === undefined ? row.records : 0)
      archived.legacyUnknown += unknown
      archived.unpricedRecords += unknown
      if (row.providerID && row.modelID) {
        const key = `${row.providerID}/${row.modelID}`
        legacyByModel.set(key, (legacyByModel.get(key) ?? 0) + unknown)
        splitApiOf(sliceVersionKey(row)).legacy += unknown
      }
      if (row.apiRecords === undefined) {
        archived.unpricedTokens = addNumber(archived.unpricedTokens, row.observedTokens)
        archived.unknownTokenRecords = addNumber(archived.unknownTokenRecords, row.unknownTokenRecords)
      } else if (unknown > 0) {
        archived.unknownTokenRecords = addNumber(archived.unknownTokenRecords, unknown)
      }
      if (!row.apiCost) continue
      archived.pricedRecords += row.apiCost.pricedRecords
      archived.unpricedRecords += row.apiCost.unpricedRecords
      archived.partialRecords += row.apiCost.partialRecords
      archived.cacheUnpricedRecords += row.apiCost.cacheUnpricedRecords
      archived.pricedTokens = addNumber(archived.pricedTokens, row.apiCost.pricedTokens ?? 0)
      archived.unpricedTokens = addNumber(archived.unpricedTokens, row.apiCost.unpricedTokens ?? 0)
      archived.unknownTokenRecords = addNumber(archived.unknownTokenRecords, row.apiCost.unknownTokenRecords ?? 0)
      if (Number.isFinite(archived.usd + row.apiCost.total)) archived.usd += row.apiCost.total
      if (row.providerID && row.modelID) {
        const key = `${row.providerID}/${row.modelID}`
        const total = apiComponentCosts.get(key) ?? {
          currency: "USD", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0,
          pricedRecords: 0, unpricedRecords: 0, cacheUnpricedRecords: 0, partialRecords: 0,
        }
        total.input = addNumber(total.input, row.apiCost.input)
        total.output = addNumber(total.output, row.apiCost.output)
        total.cacheRead = addNumber(total.cacheRead, row.apiCost.cacheRead)
        total.cacheWrite = addNumber(total.cacheWrite, row.apiCost.cacheWrite)
        total.total = addNumber(total.total, row.apiCost.total)
        total.pricedRecords += row.apiCost.pricedRecords
        total.unpricedRecords += row.apiCost.unpricedRecords
        total.cacheUnpricedRecords += row.apiCost.cacheUnpricedRecords
        total.partialRecords += row.apiCost.partialRecords
        apiComponentCosts.set(key, total)
        addKnownApiCost(splitApiOf(sliceVersionKey(row)), row.apiCost)
      }
    }
    for (const rollup of legacyRollups) {
      if (excluded(rollup.projectID)) continue
      archived.records += rollup.records
      archived.legacyUnknown += rollup.records
      archived.unpricedRecords += rollup.records
      archived.unpricedTokens = addNumber(archived.unpricedTokens, rollup.observedTokens)
      archived.unknownTokenRecords = addNumber(archived.unknownTokenRecords, rollup.unknownTokenRecords)
      for (const slice of rollup.slices) {
        if (!slice.providerID || !slice.modelID) continue
        const key = `${slice.providerID}/${slice.modelID}`
        legacyByModel.set(key, (legacyByModel.get(key) ?? 0) + slice.records)
        splitApiOf(sliceVersionKey(slice)).legacy += slice.records
      }
    }
  }
  for (const [key, total] of apiComponentCosts) {
    if (total.pricedRecords > 0) total.unpricedRecords += legacyByModel.get(key) ?? 0
  }
  const archivedApiUSD = archived.pricedRecords > 0 && Number.isFinite(archived.usd) ? archived.usd : null
  const legacyUnknownRecords = recorded.legacyUnknownRecords + (allTime ? archived.legacyUnknown : 0)
  const pricedRecords = recorded.pricedRecords + (allTime ? archived.pricedRecords : 0)
  const unpricedRecords = recorded.unpricedRecords + recorded.legacyUnknownRecords +
    (allTime ? archived.unpricedRecords : 0)
  const pricedTokens = recorded.pricedTokens + (allTime ? archived.pricedTokens : 0)
  const unpricedTokens = recorded.unpricedTokens + recorded.legacyUnknownTokens +
    (allTime ? archived.unpricedTokens : 0)
  const apiUnknownTokenRecords = recorded.unknownTokenRecords + recorded.legacyUnknownTokenRecords +
    (allTime ? archived.unknownTokenRecords : 0)
  const partialRecords = recorded.partialRecords + (allTime ? archived.partialRecords : 0)
  const cacheUnpricedRecords = recorded.cacheUnpricedRecords + (allTime ? archived.cacheUnpricedRecords : 0)
  const totalUSD = pricedRecords > 0
    ? (recorded.retainedUSD ?? 0) + (allTime ? archivedApiUSD ?? 0 : 0)
    : null
  const currencies = totalUSD === null ? [] : [{
    currency: "USD",
    estimatedAmount: totalUSD,
    estimatedCacheReadSavings: 0,
    cacheSavingsRecords: 0,
    pricedRecords,
    pricedTokens,
    source: "catalog" as const,
    rates: [],
  }]
  const hasArchive = allTime && (archivedUsage.length > 0 ||
    legacyRollups.some((rollup) => !excluded(rollup.projectID)))
  const showApiEquivalent = tokens.length > 0 || hasArchive
  const apiScope: ApiEquivalentCosts["scope"] = allTime
    ? "selected-range-with-older-cumulative" : "retained-raw-records"
  const apiEquivalent: ApiEquivalentCosts | undefined = showApiEquivalent ? {
    status: "estimated-not-billed",
    basis: "input-output-cache-per-million",
    complete: false,
    pricedRecords,
    pricedTokens,
    unpricedRecords,
    unpricedTokens,
    unpricedTokenPercentage: pricedTokens + unpricedTokens > 0
      ? 100 * (unpricedTokens / (pricedTokens + unpricedTokens)) : null,
    unknownTokenRecords: apiUnknownTokenRecords,
    cacheUnpricedRecords,
    currencies,
    hostReported: { currency: "USD", amount: null, records: 0, missingRecords: 0 },
    pricing: "recorded-api-price",
    scope: apiScope,
    partialRecords,
    retainedUSD: recorded.retainedUSD,
    archivedUSD: allTime ? archivedApiUSD : null,
    archivedRecords: allTime ? archived.records : 0,
    legacyUnknownRecords,
  } : undefined
  const parentOf = sessionParents(includedTokens, archivedUsage, turns)
  const rootTurns = turns.filter((turn) => parentOf.get(turn.sessionID) == null)
  const modelTurnCosts = summarizeModelTurnCosts(rootTurns, query)
  const modelVersionTurnCosts = summarizeModelVersionTurnCosts(rootTurns, query, timeline)
  for (const item of dimensionItems) {
    item.cacheHitRate = hitRate(item)
    // Component costs for a model row, so the page can price each part of the split.
    if (item.dimension === "model" && item.value) {
      item.performance = summarizePerformance(modelPerformance.get(item.value))
      item.costs = componentCosts.get(item.value) ?? null
      const apiCost = apiComponentCosts.get(item.value)
      item.apiCosts = apiCost && apiCost.pricedRecords > 0 ? apiCost : null
      item.turnCost = modelTurnCosts.get(item.value) ?? emptyModelTurnCost()
    } else if (item.dimension === "provider") {
      item.apiCosts = finalizeApiCost(providerApi.get(item.value ?? "\u0000") ?? blankApiCostAggregate())
    }
  }
  // One recorded version makes every row of that model a version split, so the
  // unrecorded remainder reads as unknown rather than as the model's total.
  const trackedValues = new Set([...modelVersions.values()].filter((item) => item.servedModelTracked).map((item) => item.value))
  for (const [key, item] of modelVersions) {
    item.servedModelTracked = item.value !== null && trackedValues.has(item.value)
    item.cacheHitRate = hitRate(item)
    if (!item.providerID || !item.modelID) continue
    item.performance = summarizePerformance(modelVersionPerformance.get(key))
    item.costs = modelVersionCosts.get(key) ?? null
    item.apiCosts = finalizeModelVersionApiCost(splitApi.get(key))
    item.turnCost = modelVersionTurnCosts.get(key) ?? emptyModelTurnCost()
  }
  const modelVersionItems = [...modelVersions.values()].sort((a, b) =>
    b.observedTokens - a.observedTokens || (a.value ?? "").localeCompare(b.value ?? "") ||
    (a.servedModel ?? "\uffff").localeCompare(b.servedModel ?? "\uffff"),
  )
  const items = [...dimensionItems].sort((a, b) =>
    a.dimension.localeCompare(b.dimension) || (a.value ?? "").localeCompare(b.value ?? ""),
  )
  const page = items.slice(query.offset, query.offset + query.limit)
  const latestObservedAt = tokens.reduce<number | null>(
    (latest, record) => Math.max(latest ?? record.completedAt, record.completedAt),
    null,
  )
  for (const rollup of rollups) {
    const item = projectOf(rollup.projectID)
    item.records += rollup.records
    item.observedTokens += rollup.observedTokens
    item.unknownTokenRecords += rollup.unknownTokenRecords
    for (const slice of rollup.slices) {
      addSliceApiCost(item.apiCost, slice)
      projectModel(item, slice.providerID, slice.modelID, slice.records, slice.observedTokens)
      if ("hostSessionID" in slice && typeof slice.hostSessionID === "string") item.sessions.add(slice.hostSessionID)
      else item.archivedUnlinkedRecords += slice.records
    }
    // Records counted before slices existed keep their unknown coverage on the
    // project aggregate instead of vanishing behind the priced slices.
    const covered = rollup.slices.reduce((sum, slice) => sum + slice.records, 0)
    const residual = Math.max(0, rollup.records - covered)
    if (residual > 0) {
      item.apiCost.legacy = addNumbers(item.apiCost.legacy, residual)
      item.archivedUnlinkedRecords += residual
    }
  }
  const projectApiTotal = blankApiCostAggregate()
  for (const item of projectGroups.values()) combineApiCost(projectApiTotal, item.apiCost)
  const projects = [...projectGroups.values()]
    .map(({ sessions: seen, models, apiCost, archivedUnlinkedRecords, ...item }) => ({
      ...item,
      sessions: seen.size,
      ...(archivedUnlinkedRecords > 0 ? { archivedUnlinkedRecords } : {}),
      models: [...models.values()].sort((a, b) => b.observedTokens - a.observedTokens).slice(0, 50),
      modelCount: models.size,
      apiCosts: finalizeApiCost(apiCost),
    }))
    .sort((a, b) => b.observedTokens - a.observedTokens)
  const servedModels = summarizeServedModels(tokens, rollups, timeline)
  const costs = estimateTokenCosts(tokens, deps.tokenRates, prices, { fallbackPrices: catalog?.quotaPrices })
  const archivedHostRecords = archivedSplit.records - archivedSplit.hostCostMissing
  const hostAmount = (costs.hostReported.amount ?? 0) + (archivedSplit.hostCostUSD ?? 0)
  const combineHost = archivedHostRecords > 0 && Number.isFinite(hostAmount)
  if (combineHost) {
    costs.hostReported.amount = hostAmount
    costs.hostReported.records += archivedHostRecords
  }
  costs.hostReported.missingRecords += legacyUnsplit + archivedSplit.hostCostMissing + (combineHost ? 0 : Math.max(0, archivedHostRecords))
  const budgetRows = deps.budgets?.length
    ? await deps.tokenLedger.list({ projectID: deps.projectID, includeUnknownProject: true }, { fresh: true })
    : []
  const archivedUnlinkedRecords = projects.reduce((sum, item) => sum + (item.archivedUnlinkedRecords ?? 0), 0)
  return {
    apiVersion: 1,
    status: "ok",
    projectID: deps.projectID,
    generatedAt: now,
    freshness: { source: "live-event-ledger", latestObservedAt, complete: false },
    totals: {
      records: tokens.length + archivedRecords,
      observedTokens: observedTokens + archivedTokens,
      unknownTokenRecords: unknownTokenRecords + archivedUnknown,
      partialTokenRecords,
      input: inputTokens,
      output: outputTokens,
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
      reasoning: reasoningTokens,
      unknownCacheRecords,
      cacheQualityComplete,
      cacheHitRate: cacheQualityComplete ? cacheShare(inputTokens, cacheReadTokens, cacheWriteTokens) : null,
      complete: false,
    },
    range: { since: query.since ?? null, until: query.until ?? null, budgets: "all-history" },
    // Full history, not the page range: an earlier compaction or write still
    // decides which later write is the cache rebuild. The summary counts only
    // steps inside the range.
    sessions: {
      ...summarizeSessions(includedTokens, query, catalog, parentOf, allWindows, includedCompaction, allTime ? archivedUsage : [], bucketOf, turns),
      ...(archivedUnlinkedRecords > 0 ? { archivedUnlinkedRecords } : {}),
    },
    projects: { complete: false, total: projects.length, apiCosts: finalizeApiCost(projectApiTotal), items: projects },
    dimensions: {
      total: items.length,
      offset: query.offset,
      limit: query.limit,
      nextOffset: query.offset + page.length < items.length ? query.offset + page.length : null,
      items: page,
    },
    modelVersions: { total: modelVersionItems.length, items: modelVersionItems },
    ...(query.compact ? {} as Pick<QuartermasterReport, "pluginAttribution">
      : { pluginAttribution: summarizePluginUsage(deps.projectID, tokens, allClaims, query, rollups) }),
    compaction: summarizeCompaction(compaction, query, catalog),
    directUsage: summarizeDirectUsage(direct, directRollups, query),
    agentAttribution: summarizeAgentUsage(tokens, query, rollups, turns, includedTokens, archivedUsage),
    ...(query.compact ? {} as Pick<QuartermasterReport, "planAttribution">
      : { planAttribution: summarizePlanUsage(deps.plans, tokens, query, rollups) }),
    budgets: evaluateTokenBudgets(deps.budgets, budgetRows, now, deps.projectID, { rates: deps.tokenRates, prices }),
    costs: { ...costs, ...(archivedRecords > 0 ? { archivedExcludedRecords: archivedRecords } : {}) },
    ...(apiEquivalent === undefined ? {} : { apiEquivalent }),
    ...(servedModels === undefined ? {} : { servedModels }),
    errors: summarizeErrors(errors),
    ...(query.compact ? {} as Pick<QuartermasterReport, "breakdown">
      : { breakdown: summarizeUsageBreakdown(deps.projectID, tokens, allClaims, rollups) }),
    archived: {
      source: "daily-rollups",
      complete: false,
      rollups: rollups.length,
      records: archivedRecords,
      observedTokens: archivedTokens,
      unknownTokenRecords: archivedUnknown,
      unsplitRecords: legacyUnsplit,
      unsplitObservedTokens: Math.max(0, archivedTokens - archivedSplit.observedTokens),
      partialRecords: archivedSplit.partialRecords,
      input: archivedSplit.input,
      output: archivedSplit.output,
      cacheRead: archivedSplit.cacheRead,
      cacheWrite: archivedSplit.cacheWrite,
      reasoning: archivedSplit.reasoning,
      unknownCacheRecords: archivedSplit.unknownCacheRecords,
      cacheQualityComplete: archivedSplit.unknownCacheRecords === 0 && legacyUnsplit === 0,
      cacheHitRate: archivedSplit.unknownCacheRecords === 0 && legacyUnsplit === 0
        ? cacheShare(archivedSplit.input, archivedSplit.cacheRead, archivedSplit.cacheWrite)
        : null,
      hostCostUSD: archivedSplit.hostCostUSD,
      hostCostMissing: archivedSplit.hostCostMissing + legacyUnsplit,
    },
    refresh: refreshed ? "reread" : "not-requested",
  }
}
