import type { StorageDomain } from "@opencode/plugin/promise/storage"
import type { Schema } from "effect"
import { sessionKey } from "./session-key.ts"
import type { TokenCounts } from "./types.ts"

const PREFIX = "quartermaster:compaction:v1:"
const DAY_MS = 86_400_000
const RETENTION_MS = 90 * DAY_MS
const MAX_RECORDS_PER_PROJECT = 10_000
const PAGE_SIZE = 1_000

export interface CompactionRecord {
  hostEventID: string
  projectID: string | null
  // Hash of the compacted session. Null on rows stored before this field.
  // The raw session id is not kept.
  sessionKey: string | null
  sourceEvent: "session.compaction.ended" | "session.compaction.failed"
  reason: "auto" | "manual" | null
  providerID: string | null
  modelID: string | null
  variant: string | null
  completedAt: number
  counts: TokenCounts | null
  usageStatus: "reported" | "missing"
  partial: boolean
}

export interface CompactionDraft extends Omit<CompactionRecord, "projectID"> {
  sessionID: string
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : undefined

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

function countsFrom(value: unknown): { counts: TokenCounts; partial: boolean } | null {
  if (!isObject(value) || !whole(value.input) || !whole(value.output)) return null
  const cache = isObject(value.cache) ? value.cache : {}
  const reasoning = whole(value.reasoning) ? value.reasoning : null
  const cacheRead = whole(cache.read) ? cache.read : null
  const cacheWrite = whole(cache.write) ? cache.write : null
  const partial = reasoning === null || !isObject(value.cache) || cacheRead === null || cacheWrite === null
  return {
    partial,
    counts: {
      input: value.input,
      output: value.output,
      reasoning: reasoning ?? 0,
      cacheRead: cacheRead ?? 0,
      cacheWrite: cacheWrite ?? 0,
    },
  }
}

// The compaction event's own token object. Summary text and provider state stay out.
export function projectCompactionEvent(event: unknown): CompactionDraft | undefined {
  if (!isObject(event) || !isObject(event.data)) return undefined
  if (event.type !== "session.compaction.ended" && event.type !== "session.compaction.failed") return undefined
  const hostEventID = text(event.id)
  const sessionID = text(event.data.sessionID)
  if (!hostEventID || !sessionID || !finite(event.created)) return undefined
  const model = isObject(event.data.model) ? event.data.model : undefined
  const providerID = text(model?.providerID)
  const modelID = text(model?.id)
  const hasModel = providerID !== undefined && modelID !== undefined
  const parsed = countsFrom(event.data.tokens)
  const reason = event.data.reason === "auto" || event.data.reason === "manual" ? event.data.reason : null
  return {
    hostEventID,
    sessionID,
    sessionKey: sessionKey(sessionID),
    sourceEvent: event.type,
    reason,
    providerID: hasModel ? providerID : null,
    modelID: hasModel ? modelID : null,
    variant: hasModel ? text(model?.variant) ?? null : null,
    completedAt: event.created,
    counts: parsed?.counts ?? null,
    usageStatus: parsed ? "reported" : "missing",
    partial: parsed?.partial ?? false,
  }
}

const keyFor = (hostEventID: string) => `${PREFIX}${encodeURIComponent(hostEventID)}`

function asRecord(value: unknown): CompactionRecord | undefined {
  if (!isObject(value)) return undefined
  const item = value as Partial<CompactionRecord>
  const counts = item.counts
  const count = (entry: unknown) => typeof entry === "number" && Number.isSafeInteger(entry) && entry >= 0
  if (
    !text(item.hostEventID) ||
    (item.projectID !== null && !text(item.projectID)) ||
    (item.sourceEvent !== "session.compaction.ended" && item.sourceEvent !== "session.compaction.failed") ||
    (item.reason !== null && item.reason !== "auto" && item.reason !== "manual") ||
    (item.providerID !== null && !text(item.providerID)) ||
    (item.modelID !== null && !text(item.modelID)) ||
    (item.variant !== null && !text(item.variant)) ||
    typeof item.completedAt !== "number" || !Number.isSafeInteger(item.completedAt) || item.completedAt < 0 ||
    (item.usageStatus !== "reported" && item.usageStatus !== "missing") ||
    typeof item.partial !== "boolean" ||
    (counts !== null && (!counts || !count(counts.input) || !count(counts.output) || !count(counts.reasoning) || !count(counts.cacheRead) || !count(counts.cacheWrite)))
  ) return undefined
  return {
    hostEventID: item.hostEventID!,
    projectID: text(item.projectID) ?? null,
    sourceEvent: item.sourceEvent,
    reason: item.reason ?? null,
    providerID: item.providerID ?? null,
    modelID: item.modelID ?? null,
    variant: item.variant ?? null,
    completedAt: item.completedAt,
    usageStatus: item.usageStatus,
    partial: item.partial,
    counts: counts ? { ...counts } : null,
    // Absent on rows stored before the hash existed. Anything else is dropped
    // so a raw session id cannot ride out on this field.
    sessionKey: text(item.sessionKey) && /^[0-9a-f]{12}$/.test(item.sessionKey!) ? item.sessionKey! : null,
  }
}

export class CompactionLedger {
  private pending = Promise.resolve()
  private readonly lastPrunedAt = new Map<string | null, number>()
  private readonly storage: StorageDomain
  private readonly now: () => number
  private readonly retentionMs: number
  private readonly maxRecords: number

  constructor(storage: StorageDomain, now: () => number = Date.now, retentionMs = RETENTION_MS, maxRecords = MAX_RECORDS_PER_PROJECT) {
    this.storage = storage
    this.now = now
    this.retentionMs = Math.max(1, retentionMs)
    this.maxRecords = Math.max(1, Math.min(MAX_RECORDS_PER_PROJECT, Math.floor(maxRecords)))
  }

  ingest(record: CompactionRecord): Promise<void> {
    const write = this.pending.catch(() => {}).then(async () => {
      const existing = asRecord(await this.storage.get(keyFor(record.hostEventID)).catch(() => undefined))
      if (existing) return
      await this.storage.set(keyFor(record.hostEventID), record as unknown as Schema.Json)
      await this.pruneDaily(record.projectID)
    })
    this.pending = write.then(() => {}, () => {})
    return write
  }

  async list(projectID?: string): Promise<CompactionRecord[]> {
    const entries = await this.serialize(() => this.prune(projectID))
    const cutoff = this.now() - this.retentionMs
    return entries
      .map((entry) => asRecord(entry.value))
      .filter((record): record is CompactionRecord => record !== undefined && (projectID === undefined || record.projectID === projectID) && record.completedAt >= cutoff)
      .sort((a, b) => a.completedAt - b.completedAt || a.hostEventID.localeCompare(b.hostEventID))
  }

  // Destructive maintenance: drop every compaction row recorded without a model.
  // The summarizer model lives only on the compaction event, so nothing can
  // re-derive it later and such rows can only ever render as "unknown".
  async removeUnattributed(query: { projectID?: string } = {}) {
    return this.serialize(async () => {
      const inScope = (projectID: string | null) => query.projectID === undefined || projectID === query.projectID
      const removed = { compactions: 0, compactionTokens: 0 }
      const keys: string[] = []
      for (const { key, value } of await this.scan()) {
        const record = asRecord(value)
        if (!record || record.providerID !== null || !inScope(record.projectID)) continue
        keys.push(key)
        removed.compactions += 1
        if (record.counts) removed.compactionTokens += record.counts.input + record.counts.output
      }
      await Promise.all(keys.map((key) => this.storage.remove(key)))
      return removed
    })
  }

  // Destructive maintenance: drop every compaction row whose project the host no
  // longer registers, including rows that never got one, and rows with no model to
  // name the summarizer by.
  async removeUnlisted(known: readonly string[]) {
    return this.serialize(async () => {
      const keep = new Set(known)
      const unbound = (record: { projectID: string | null; providerID: string | null }) =>
        record.projectID === null || !keep.has(record.projectID) || record.providerID === null
      const removed = { compactions: 0, compactionTokens: 0 }
      const keys: string[] = []
      for (const { key, value } of await this.scan()) {
        const record = asRecord(value)
        if (!record || !unbound(record)) continue
        keys.push(key)
        removed.compactions += 1
        if (record.counts) removed.compactionTokens += record.counts.input + record.counts.output
      }
      await Promise.all(keys.map((key) => this.storage.remove(key)))
      return removed
    })
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.pending.catch(() => {}).then(operation)
    this.pending = task.then(() => {}, () => {})
    return task
  }

  private async scan() {
    const entries: Awaited<ReturnType<StorageDomain["scan"]>>["entries"][number][] = []
    let after: string | undefined
    while (true) {
      const page = await this.storage.scan({ prefix: PREFIX, after, limit: PAGE_SIZE })
      entries.push(...page.entries)
      if (!page.next || page.next === after) return entries
      after = page.next
    }
  }

  // Reads enforce retention and the cap themselves; a write only tidies daily.
  private async pruneDaily(projectID: string | null): Promise<void> {
    const now = this.now()
    const last = this.lastPrunedAt.get(projectID)
    if (last !== undefined && now - last < DAY_MS) return
    await this.prune(projectID)
    this.lastPrunedAt.set(projectID, now)
  }

  // Applies retention to one project's bucket, or to every bucket when unscoped
  // (the cap stays per project). Returns the entries left in storage so a read
  // needs no second scan.
  private async prune(projectID?: string | null) {
    const cutoff = this.now() - this.retentionMs
    const entries = await this.scan()
    const valid = entries.flatMap((entry) => {
      const record = asRecord(entry.value)
      return record && entry.key === keyFor(record.hostEventID) ? [{ entry, record }] : []
    })
    const counts = new Map<string | null, number>()
    const drop = new Set<string>()
    for (const { entry, record } of valid
      .filter(({ record }) => projectID === undefined || record.projectID === projectID)
      .sort((a, b) => b.record.completedAt - a.record.completedAt || a.entry.key.localeCompare(b.entry.key))) {
      const count = counts.get(record.projectID) ?? 0
      if (record.completedAt < cutoff || count >= this.maxRecords) drop.add(entry.key)
      else counts.set(record.projectID, count + 1)
    }
    await Promise.all([...drop].map((key) => this.storage.remove(key)))
    return entries.filter((entry) => !drop.has(entry.key))
  }
}
