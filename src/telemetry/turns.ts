import type { StorageDomain } from "@opencode/plugin/promise/storage"
import type { Schema } from "effect"
import { frozenApiCost } from "./costs.ts"
import type { TokenTelemetryRecord } from "./types.ts"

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

// One model that ran a step, with the concrete model the provider reported for
// it. Absent servedModel history stays null (unknown), never inferred.
export interface TurnModelVersion {
  // "providerID/modelID" as in `models`; for claude-agent this is the alias.
  model: string
  servedModel: string | null
}

export interface TurnCompletion {
  completedAt: number
  // Sorted distinct "providerID/modelID" keys observed across the turn's steps.
  models: string[]
  // Distinct model and served-model pairs, sorted. Present only when at least
  // one step recorded a served model; older records and turns without one
  // leave it absent, and their split usage stays unknown.
  versions?: TurnModelVersion[]
  // Count of distinct terminal steps recorded in this turn.
  steps: number
  // True iff every step had a known model and a complete frozen API price.
  fullyPriced: boolean
  // Sum of frozen step API-equivalent USD costs when fullyPriced is true; null otherwise.
  apiCostUSD: number | null
  // True when at least one step had no attributed provider/model.
  hasUnknownModel: boolean
}

export interface TurnRecord {
  inboxID: string
  sessionID: string
  parentSessionID: string | null
  projectID: string | null
  // The session's agent when the delivery was recorded; null when the host did
  // not name one. Reports never guess it.
  agentID: string | null
  deliveredAt: number
  // Attached once when a clean single-delivery execution succeeds.
  completion?: TurnCompletion
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : undefined

const keyFor = (sessionID: string, inboxID: string) => `${PREFIX}${encodeURIComponent(JSON.stringify([sessionID, inboxID]))}`

function asCompletion(value: unknown): TurnCompletion | undefined {
  if (!isObject(value)) return undefined
  const completedAt = value.completedAt
  const steps = value.steps
  const fullyPriced = value.fullyPriced
  const apiCostUSD = value.apiCostUSD
  const hasUnknownModel = value.hasUnknownModel
  if (typeof completedAt !== "number" || !Number.isSafeInteger(completedAt) || completedAt < 0) return undefined
  if (typeof steps !== "number" || !Number.isSafeInteger(steps) || steps < 1) return undefined
  if (typeof fullyPriced !== "boolean" || typeof hasUnknownModel !== "boolean") return undefined
  if (!Array.isArray(value.models) || value.models.length > steps) return undefined
  const seen = new Set<string>()
  const models: string[] = []
  for (const item of value.models) {
    const name = text(item)
    const slash = name ? name.indexOf("/") : -1
    if (!name || slash <= 0 || slash === name.length - 1 || seen.has(name)) return undefined
    seen.add(name)
    models.push(name)
  }
  if (!hasUnknownModel && models.length === 0) return undefined
  if (fullyPriced) {
    if (hasUnknownModel || models.length === 0) return undefined
    if (typeof apiCostUSD !== "number" || !Number.isFinite(apiCostUSD) || apiCostUSD < 0) return undefined
  } else if (apiCostUSD !== null) {
    return undefined
  }
  models.sort()
  let versions: TurnModelVersion[] | undefined
  if (value.versions !== undefined) {
    if (!Array.isArray(value.versions) || value.versions.length === 0 || value.versions.length > steps) return undefined
    const pairs = new Set<string>()
    versions = []
    for (const item of value.versions) {
      if (!isObject(item)) return undefined
      const name = text(item.model)
      const slash = name ? name.indexOf("/") : -1
      if (!name || slash <= 0 || slash === name.length - 1) return undefined
      const served = item.servedModel
      if (served !== null && (typeof served !== "string" || served.length === 0 || served.length > 128 || /[\u0000-\u001f\u007f]/.test(served))) return undefined
      const pair = JSON.stringify([name, served])
      if (pairs.has(pair)) return undefined
      pairs.add(pair)
      versions.push({ model: name, servedModel: served })
    }
    const versionModels = new Set(versions.map((item) => item.model))
    if (versionModels.size !== models.length || models.some((model) => !versionModels.has(model))) return undefined
    versions.sort((a, b) => a.model.localeCompare(b.model) || (a.servedModel ?? "").localeCompare(b.servedModel ?? ""))
  }
  return {
    completedAt,
    models,
    ...(versions === undefined ? {} : { versions }),
    steps,
    fullyPriced,
    apiCostUSD: fullyPriced ? (apiCostUSD as number) : null,
    hasUnknownModel,
  }
}

function asRecord(value: unknown): TurnRecord | undefined {
  if (!isObject(value)) return undefined
  const inboxID = text(value.inboxID)
  const sessionID = text(value.sessionID)
  const deliveredAt = value.deliveredAt
  if (!inboxID || !sessionID || typeof deliveredAt !== "number" || !Number.isSafeInteger(deliveredAt) || deliveredAt < 0) return undefined
  for (const field of ["parentSessionID", "projectID", "agentID"] as const) {
    if (value[field] !== null && !text(value[field])) return undefined
  }
  const completion = value.completion === undefined ? undefined : asCompletion(value.completion)
  return {
    inboxID,
    sessionID,
    parentSessionID: text(value.parentSessionID) ?? null,
    projectID: text(value.projectID) ?? null,
    agentID: text(value.agentID) ?? null,
    deliveredAt,
    ...(completion === undefined ? {} : { completion }),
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
    if (!record || (input.completion !== undefined && record.completion === undefined)) {
      return Promise.reject(new TypeError("Invalid turn record"))
    }
    return this.serialize(async () => {
      const key = keyFor(record.sessionID, record.inboxID)
      if (asRecord(await this.storage.get(key).catch(() => undefined))) return
      await this.storage.set(key, record as unknown as Schema.Json)
      this.written += 1
      // Retention and the cap run on reads: an ingest never scans or sorts the store.
    })
  }

  /** Attach completion evidence once to an already-ingested turn; idempotent. */
  complete(sessionID: string, inboxID: string, input: TurnCompletion): Promise<boolean> {
    const cleanSession = text(sessionID)
    const cleanInbox = text(inboxID)
    const completion = asCompletion(input)
    if (!cleanSession || !cleanInbox || !completion) {
      return Promise.reject(new TypeError("Invalid turn completion"))
    }
    return this.serialize(async () => {
      const key = keyFor(cleanSession, cleanInbox)
      const existing = asRecord(await this.storage.get(key).catch(() => undefined))
      if (!existing || existing.completion !== undefined) return false
      await this.storage.set(key, { ...existing, completion } as unknown as Schema.Json)
      this.written += 1
      return true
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

export interface CompletedTurn {
  sessionID: string
  inboxID: string
  completion: TurnCompletion
}

interface ObservedTurnStep {
  model: string | null
  servedModel: string | null
  fullyPriced: boolean
  costUSD: number | null
}

interface PendingDelivery {
  inboxID: string | null
  tainted: boolean
}

interface ActiveExecution {
  startEventID: string | null
  inboxID: string | null
  tainted: boolean
  seenStartEvents: Set<string>
  outstandingSteps: Map<string, number>
  steps: Map<string, ObservedTurnStep>
}

/**
 * Tracks per-session executions to attribute completed steps and frozen API-equivalent
 * costs to clean single-delivery user turns. Fails closed on steer/multi-delivery,
 * unmatched/non-user deliveries, mid-flight subscribes, dropped step terminals,
 * ingest losses, and failed/interrupted/deleted executions.
 */
export class TurnExecutionTracker {
  private readonly active = new Map<string, ActiveExecution>()
  private readonly pending = new Map<string, PendingDelivery>()
  private readonly cap: number

  constructor(cap = MATCHER_CAP) {
    this.cap = cap
  }

  observe(event: unknown, matchedTurn?: DeliveredTurn): CompletedTurn | undefined {
    if (!isObject(event) || !isObject(event.data)) return undefined
    const data = event.data
    const sessionID = text(data.sessionID)
    if (!sessionID) return undefined

    switch (event.type) {
      case "session.execution.started": {
        const startEventID = text(event.id) ?? null
        const existing = this.active.get(sessionID)
        if (existing && startEventID && existing.startEventID === startEventID) return undefined
        const pending = this.pending.get(sessionID)
        this.pending.delete(sessionID)
        this.remember(this.active, sessionID, {
          startEventID,
          inboxID: pending && !pending.tainted ? pending.inboxID : null,
          tainted: pending ? pending.tainted : false,
          seenStartEvents: new Set(),
          outstandingSteps: new Map(),
          steps: new Map(),
        })
        return undefined
      }
      case "session.inbox.delivered": {
        const inboxID = text(data.inboxID)
        const current = this.active.get(sessionID)
        if (current) {
          if (inboxID && current.inboxID === inboxID) return undefined
          if (!current.tainted && current.inboxID === null && current.steps.size === 0 &&
            current.outstandingSteps.size === 0 && matchedTurn &&
            matchedTurn.sessionID === sessionID && matchedTurn.inboxID === inboxID) {
            current.inboxID = inboxID
          } else {
            current.tainted = true
          }
          return undefined
        }
        const pending = this.pending.get(sessionID)
        if (inboxID && pending && !pending.tainted && pending.inboxID === inboxID) return undefined
        if (matchedTurn && matchedTurn.sessionID === sessionID && matchedTurn.inboxID === inboxID) {
          this.remember(this.pending, sessionID, pending
            ? { inboxID: null, tainted: true }
            : { inboxID, tainted: false })
        } else {
          this.remember(this.pending, sessionID, { inboxID: null, tainted: true })
        }
        return undefined
      }
      case "session.step.started": {
        const current = this.active.get(sessionID)
        if (!current) {
          this.pending.delete(sessionID)
          return undefined
        }
        const eventID = text(event.id)
        if (eventID) {
          if (current.seenStartEvents.has(eventID)) return undefined
          current.seenStartEvents.add(eventID)
        }
        const messageID = text(data.assistantMessageID)
        if (messageID) {
          current.outstandingSteps.set(messageID, (current.outstandingSteps.get(messageID) ?? 0) + 1)
        } else {
          current.tainted = true
        }
        return undefined
      }
      case "session.execution.failed":
      case "session.execution.interrupted":
      case "session.deleted": {
        this.active.delete(sessionID)
        this.pending.delete(sessionID)
        return undefined
      }
      case "session.execution.succeeded": {
        const current = this.active.get(sessionID)
        this.active.delete(sessionID)
        this.pending.delete(sessionID)
        if (!current || current.tainted || !current.inboxID || current.steps.size === 0 || current.outstandingSteps.size > 0) {
          return undefined
        }
        const completedAt = event.created
        if (typeof completedAt !== "number" || !Number.isSafeInteger(completedAt) || completedAt < 0) return undefined
        const modelSet = new Set<string>()
        const versionSet = new Map<string, TurnModelVersion>()
        let hasServedModel = false
        let hasUnknownModel = false
        let fullyPriced = true
        let totalUSD = 0
        for (const step of current.steps.values()) {
          if (step.model === null) {
            hasUnknownModel = true
            fullyPriced = false
          } else {
            modelSet.add(step.model)
            if (step.servedModel !== null) hasServedModel = true
            versionSet.set(JSON.stringify([step.model, step.servedModel]), { model: step.model, servedModel: step.servedModel })
          }
          if (!step.fullyPriced || step.costUSD === null || !Number.isFinite(totalUSD + step.costUSD)) {
            fullyPriced = false
          } else if (fullyPriced) {
            totalUSD += step.costUSD
          }
        }
        const models = [...modelSet].sort()
        if (hasUnknownModel || models.length === 0) fullyPriced = false
        // Only a recorded served model needs the version list; without one the
        // split falls back to models with an unknown served model.
        const versions = hasServedModel
          ? [...versionSet.values()].sort((a, b) => a.model.localeCompare(b.model) || (a.servedModel ?? "").localeCompare(b.servedModel ?? ""))
          : undefined
        return {
          sessionID,
          inboxID: current.inboxID,
          completion: {
            completedAt,
            models,
            ...(versions === undefined ? {} : { versions }),
            steps: current.steps.size,
            fullyPriced,
            apiCostUSD: fullyPriced ? totalUSD : null,
            hasUnknownModel,
          },
        }
      }
      default:
        return undefined
    }
  }

  recordStep(record: TokenTelemetryRecord): void {
    const current = this.active.get(record.hostSessionID)
    if (!current) {
      this.pending.delete(record.hostSessionID)
      return
    }
    if (!current.steps.has(record.hostEventID)) {
      const open = current.outstandingSteps.get(record.hostMessageID)
      if (open !== undefined) {
        if (open <= 1) current.outstandingSteps.delete(record.hostMessageID)
        else current.outstandingSteps.set(record.hostMessageID, open - 1)
      }
    }
    const model = record.providerID && record.modelID ? `${record.providerID}/${record.modelID}` : null
    const frozen = frozenApiCost(record)
    const fullyPriced = model !== null &&
      frozen !== undefined &&
      frozen.pricedRecords === 1 &&
      frozen.unpricedRecords === 0 &&
      frozen.partialRecords === 0 &&
      frozen.cacheUnpricedRecords === 0 &&
      Number.isFinite(frozen.total) &&
      frozen.total >= 0
    current.steps.set(record.hostEventID, {
      model,
      servedModel: record.servedModel ?? null,
      fullyPriced,
      costUSD: fullyPriced ? frozen.total : null,
    })
  }

  markStepLost(sessionID: string): void {
    const current = this.active.get(sessionID)
    if (current) current.tainted = true
    this.pending.delete(sessionID)
  }

  private remember<V>(map: Map<string, V>, key: string, value: V) {
    map.delete(key)
    map.set(key, value)
    while (map.size > this.cap) map.delete(map.keys().next().value!)
  }
}
