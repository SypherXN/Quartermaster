import type { StorageDomain } from "@opencode/plugin/promise/storage"
import type { Schema } from "effect"

// A turn is one user prompt the host actually delivered to a session: a
// `session.inbox.enqueued` item of type "user" joined to the matching
// `session.inbox.delivered` by (sessionID, inboxID). Only IDs and times persist;
// prompt text, attachments and metadata never reach this module's storage.
const PREFIX = "quartermaster:turn:v1:"
const DAY_MS = 86_400_000
const RETENTION_MS = 90 * DAY_MS
const MAX_RECORDS_PER_PROJECT = 10_000
const PAGE_SIZE = 1_000
const MATCHER_CAP = 2_000

export interface TurnRecord {
  inboxID: string
  sessionID: string
  parentSessionID: string | null
  projectID: string | null
  // The session's agent when the delivery was recorded; null when the host did
  // not name one. Reports never guess it.
  agentID: string | null
  deliveredAt: number
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : undefined

const keyFor = (sessionID: string, inboxID: string) => `${PREFIX}${encodeURIComponent(JSON.stringify([sessionID, inboxID]))}`

function asRecord(value: unknown): TurnRecord | undefined {
  if (!isObject(value)) return undefined
  const inboxID = text(value.inboxID)
  const sessionID = text(value.sessionID)
  const deliveredAt = value.deliveredAt
  if (!inboxID || !sessionID || typeof deliveredAt !== "number" || !Number.isSafeInteger(deliveredAt) || deliveredAt < 0) return undefined
  for (const field of ["parentSessionID", "projectID", "agentID"] as const) {
    if (value[field] !== null && !text(value[field])) return undefined
  }
  return {
    inboxID,
    sessionID,
    parentSessionID: text(value.parentSessionID) ?? null,
    projectID: text(value.projectID) ?? null,
    agentID: text(value.agentID) ?? null,
    deliveredAt,
  }
}

export class TurnLedger {
  private pending = Promise.resolve()
  private written = 0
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

  /** Bumped by every real ingest, prune and delete; a duplicate ingest leaves it alone. */
  get revision(): number {
    return this.written
  }

  ingest(input: TurnRecord): Promise<void> {
    const record = asRecord(input)
    if (!record) return Promise.reject(new TypeError("Invalid turn record"))
    return this.serialize(async () => {
      const key = keyFor(record.sessionID, record.inboxID)
      if (asRecord(await this.storage.get(key).catch(() => undefined))) return
      await this.storage.set(key, record as unknown as Schema.Json)
      this.written += 1
      // Retention and the cap run on reads: an ingest never scans or sorts the store.
    })
  }

  async list(projectID?: string): Promise<TurnRecord[]> {
    await this.serialize(() => this.prune())
    return (await this.scan())
      .flatMap(({ key, value }) => {
        const record = asRecord(value)
        return record && key === keyFor(record.sessionID, record.inboxID) ? [record] : []
      })
      .filter((record) => projectID === undefined || record.projectID === projectID)
      .sort((a, b) => a.deliveredAt - b.deliveredAt || a.sessionID.localeCompare(b.sessionID) || a.inboxID.localeCompare(b.inboxID))
  }

  async removeProject(projectID: string) {
    return this.removeWhere((record) => record.projectID === projectID)
  }

  // Rows whose project the host no longer registers, including rows with none.
  async removeUnlisted(known: readonly string[]) {
    const keep = new Set(known)
    return this.removeWhere((record) => record.projectID === null || !keep.has(record.projectID))
  }

  private removeWhere(match: (record: TurnRecord) => boolean) {
    return this.serialize(async () => {
      const keys = (await this.scan()).flatMap(({ key, value }) => {
        const record = asRecord(value)
        return record && match(record) ? [key] : []
      })
      await Promise.all(keys.map((key) => this.storage.remove(key)))
      if (keys.length > 0) this.written += 1
      return { turns: keys.length }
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

  // Retention and the per-project cap, applied to every project in one pass.
  private async prune(): Promise<void> {
    const cutoff = this.now() - this.retentionMs
    const rows = (await this.scan()).flatMap((entry) => {
      const record = asRecord(entry.value)
      return record && entry.key === keyFor(record.sessionID, record.inboxID) ? [{ key: entry.key, record }] : []
    })
    const byProject = new Map<string | null, typeof rows>()
    for (const row of rows) {
      const group = byProject.get(row.record.projectID)
      if (group) group.push(row)
      else byProject.set(row.record.projectID, [row])
    }
    const keep = new Set<string>()
    for (const group of byProject.values()) {
      group
        .filter(({ record }) => record.deliveredAt >= cutoff)
        .sort((a, b) => b.record.deliveredAt - a.record.deliveredAt || a.key.localeCompare(b.key))
        .slice(0, this.maxRecords)
        .forEach(({ key }) => keep.add(key))
    }
    const drop = rows.filter(({ key }) => !keep.has(key))
    if (drop.length === 0) return
    await Promise.all(drop.map(({ key }) => this.storage.remove(key)))
    this.written += 1
  }
}

export interface DeliveredTurn {
  sessionID: string
  inboxID: string
  deliveredAt: number
  // From the cached session.created for this session, when this instance saw it.
  projectID: string | null
  parentSessionID: string | null
}

/**
 * Joins `session.inbox.enqueued` (user items) to `session.inbox.delivered`.
 * Bounded FIFO; a delivery whose enqueue was never seen (subscribed mid-flight,
 * evicted) yields nothing, and so do synthetic, compaction and move items.
 */
export class TurnEventMatcher {
  private readonly queued = new Map<string, true>()
  private readonly created = new Map<string, { projectID: string | null; parentID: string | null }>()

  private readonly cap: number

  constructor(cap = MATCHER_CAP) {
    this.cap = cap
  }

  observe(event: unknown): DeliveredTurn | undefined {
    if (!isObject(event) || !isObject(event.data)) return undefined
    const data = event.data
    const sessionID = text(data.sessionID)
    if (!sessionID) return undefined
    if (event.type === "session.created") {
      this.remember(this.created, sessionID, { projectID: text(data.projectID) ?? null, parentID: text(data.parentID) ?? null })
      return undefined
    }
    const inboxID = text(data.inboxID)
    if (!inboxID) return undefined
    const key = keyFor(sessionID, inboxID)
    if (event.type === "session.inbox.enqueued") {
      if (isObject(data.item) && data.item.type === "user") this.remember(this.queued, key, true)
      return undefined
    }
    if (event.type === "session.inbox.cancelled") {
      this.queued.delete(key)
      return undefined
    }
    if (event.type !== "session.inbox.delivered") return undefined
    if (!this.queued.delete(key)) return undefined
    const at = event.created
    if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) return undefined
    const known = this.created.get(sessionID)
    return { sessionID, inboxID, deliveredAt: at, projectID: known?.projectID ?? null, parentSessionID: known?.parentID ?? null }
  }

  private remember<V>(map: Map<string, V>, key: string, value: V) {
    map.delete(key)
    map.set(key, value)
    while (map.size > this.cap) map.delete(map.keys().next().value!)
  }
}
