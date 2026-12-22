import type { StorageDomain } from "@opencode/plugin/promise/storage"
import type { Schema } from "effect"
import {
  BANKED_RESETS_MAX,
  BANKED_RESET_MODEL_MAX,
  type BankedReset,
  type BankedResetKind,
  type UsageReadResult,
  type UsageSource,
  type UsageSourceID,
} from "../usage.ts"

// A derived, content-free history of banked quota resets. opencode-usage only
// publishes point-in-time inventories; this ledger diffs them per source so a
// reset that appears, disappears, or passes its expiry can be reported later.
// Quartermaster never spends a reset: a drop is labelled `used` even when the
// provider revoked it, and `[]` means checked-none while `undefined` is unknown.
const PREFIX = "quartermaster:banked-reset:v1:"
const DAY_MS = 86_400_000
export const BANKED_RESET_RETENTION_MS = 180 * DAY_MS
export const BANKED_RESET_MAX_EVENTS_PER_SOURCE = 500
export const BANKED_RESET_EXPIRY_TOLERANCE_MS = 5 * 60_000
export const BANKED_RESET_CLOCK_SKEW_MS = 5 * 60_000
const MAX_SOURCE_ID = 128

const KINDS: readonly BankedResetKind[] = ["session", "weekly", "model", "general"]

export type BankedResetEventType = "earned" | "used" | "expired"

export interface BankedResetEvent {
  /** The source snapshot's checkedAt: when the provider observation proved the change. */
  observedAt: number
  type: BankedResetEventType
  kind: BankedResetKind
  model?: string
  /** Resets gained (earned) or lost (used / expired); always positive. */
  count: number
  expiresAt: number | null
}

/** Lifetime totals within the retained history: reset counts, not event rows. */
export interface BankedResetHistoryTotals {
  earned: number
  used: number
  expired: number
}

export interface BankedResetHistory {
  /** checkedAt of the last observation that changed the inventory or events; unchanged re-observations are not written. */
  lastCheckedAt: number | null
  events: BankedResetEvent[]
  totals: BankedResetHistoryTotals
}

interface InventoryEntry {
  kind: BankedResetKind
  model?: string
  count: number
  expiresAt: number | null
}

interface StoredState {
  version: 1
  sourceID: string
  checkedAt: number
  inventory: InventoryEntry[]
  events: BankedResetEvent[]
  /** Set on read when the stored inventory was damaged: events survive, the next observation re-baselines. */
  damaged?: true
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const countOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined
const isKind = (value: unknown): value is BankedResetKind =>
  typeof value === "string" && (KINDS as readonly string[]).includes(value)
// null/undefined both mean "no expiry reported"; undefined from this helper is invalid.
const expiresAtOf = (value: unknown): number | null | undefined => {
  if (value === null || value === undefined) return null
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}
const modelOf = (kind: BankedResetKind, value: unknown): string | undefined => {
  if (kind !== "model" || typeof value !== "string") return undefined
  const model = value.trim().slice(0, BANKED_RESET_MODEL_MAX)
  return model || undefined
}
const keyFor = (sourceID: string) => `${PREFIX}${encodeURIComponent(sourceID)}`
const entryKey = (entry: InventoryEntry) => JSON.stringify([entry.kind, entry.model ?? null, entry.expiresAt])

const compareEntries = (a: InventoryEntry, b: InventoryEntry) =>
  a.kind.localeCompare(b.kind) ||
  (a.model ?? "").localeCompare(b.model ?? "") ||
  (a.expiresAt ?? -1) - (b.expiresAt ?? -1)

const compareEvents = (a: BankedResetEvent, b: BankedResetEvent) =>
  compareEntries(a, b) || a.type.localeCompare(b.type)

// Lenient like usage.ts: malformed entries are dropped; duplicate keys combine
// their counts; at most BANKED_RESETS_MAX distinct entries are retained.
function normalizeResets(value: readonly BankedReset[]): InventoryEntry[] {
  const byKey = new Map<string, InventoryEntry>()
  for (const raw of value) {
    if (!isRecord(raw) || !isKind(raw.kind)) continue
    const count = countOf(raw.count)
    if (count === undefined) continue
    const expiresAt = expiresAtOf(raw.expiresAt)
    if (expiresAt === undefined) continue
    const model = modelOf(raw.kind, raw.model)
    const entry: InventoryEntry = {
      kind: raw.kind,
      ...(model === undefined ? {} : { model }),
      count,
      expiresAt,
    }
    const key = entryKey(entry)
    const existing = byKey.get(key)
    if (!existing) {
      if (byKey.size >= BANKED_RESETS_MAX) continue
      byKey.set(key, entry)
    } else {
      const total = existing.count + count
      if (Number.isSafeInteger(total)) existing.count = total
    }
  }
  return [...byKey.values()].sort(compareEntries)
}

function asInventoryEntry(value: unknown): InventoryEntry | undefined {
  if (!isRecord(value) || !isKind(value.kind)) return undefined
  const count = countOf(value.count)
  if (count === undefined) return undefined
  const expiresAt = expiresAtOf(value.expiresAt)
  if (expiresAt === undefined) return undefined
  if (value.model !== undefined && value.kind !== "model") return undefined
  if (value.model !== undefined &&
    (typeof value.model !== "string" || value.model.length === 0 || value.model.length > BANKED_RESET_MODEL_MAX)) return undefined
  return {
    kind: value.kind,
    ...(value.model === undefined ? {} : { model: value.model as string }),
    count,
    expiresAt,
  }
}

function asEvent(value: unknown): BankedResetEvent | undefined {
  if (!isRecord(value) || !isKind(value.kind)) return undefined
  if (value.type !== "earned" && value.type !== "used" && value.type !== "expired") return undefined
  if (!whole(value.observedAt)) return undefined
  const count = countOf(value.count)
  if (count === undefined) return undefined
  const expiresAt = expiresAtOf(value.expiresAt)
  if (expiresAt === undefined) return undefined
  if (value.model !== undefined &&
    ((value.kind !== "model") || typeof value.model !== "string" || value.model.length === 0 || value.model.length > BANKED_RESET_MODEL_MAX)) return undefined
  return {
    observedAt: value.observedAt,
    type: value.type,
    kind: value.kind,
    ...(value.model === undefined ? {} : { model: value.model as string }),
    count,
    expiresAt,
  }
}

function asState(value: unknown, sourceID: string): StoredState | undefined {
  if (!isRecord(value) || value.version !== 1 || value.sourceID !== sourceID) return undefined
  if (!whole(value.checkedAt) || !Array.isArray(value.inventory) || !Array.isArray(value.events)) return undefined
  const inventory: InventoryEntry[] = []
  let damaged = false
  for (const item of value.inventory) {
    const entry = asInventoryEntry(item)
    // A damaged inventory would fabricate diffs: keep the retained events and
    // re-baseline the inventory on the next observation instead.
    if (!entry) { damaged = true; break }
    inventory.push(entry)
  }
  const events = value.events.flatMap((item) => {
    const event = asEvent(item)
    return event ? [event] : []
  })
  return {
    version: 1, sourceID, checkedAt: value.checkedAt, inventory: damaged ? [] : inventory, events,
    ...(damaged ? { damaged: true as const } : {}),
  }
}

function eventFor(entry: InventoryEntry, type: BankedResetEventType, count: number, observedAt: number): BankedResetEvent {
  return {
    observedAt,
    type,
    kind: entry.kind,
    ...(entry.model === undefined ? {} : { model: entry.model }),
    count,
    expiresAt: entry.expiresAt,
  }
}

function diffInventory(
  previous: readonly InventoryEntry[],
  current: readonly InventoryEntry[],
  observedAt: number,
): BankedResetEvent[] {
  const before = new Map(previous.map((entry) => [entryKey(entry), entry]))
  const after = new Map(current.map((entry) => [entryKey(entry), entry]))
  const events: BankedResetEvent[] = []
  for (const entry of current) {
    const prior = before.get(entryKey(entry))
    const delta = entry.count - (prior?.count ?? 0)
    if (delta > 0) events.push(eventFor(entry, "earned", delta, observedAt))
  }
  for (const entry of previous) {
    const remaining = after.get(entryKey(entry))
    const lost = entry.count - (remaining?.count ?? 0)
    if (lost <= 0) continue
    // A full disappearance at/after the reported expiry is expired; a partial
    // decrease, a removal before expiry, or a null expiry is used-or-removed.
    const expired = remaining === undefined &&
      entry.expiresAt !== null &&
      observedAt >= entry.expiresAt - BANKED_RESET_EXPIRY_TOLERANCE_MS
    events.push(eventFor(entry, expired ? "expired" : "used", lost, observedAt))
  }
  return events.sort(compareEvents)
}

function totalsOf(events: readonly BankedResetEvent[]): BankedResetHistoryTotals {
  const totals: BankedResetHistoryTotals = { earned: 0, used: 0, expired: 0 }
  for (const event of events) {
    const sum = totals[event.type] + event.count
    if (Number.isSafeInteger(sum)) totals[event.type] = sum
  }
  return totals
}

export class BankedResetLedger {
  private pending = Promise.resolve()
  private readonly storage: StorageDomain
  private readonly now: () => number
  private readonly retentionMs: number
  private readonly maxEvents: number

  constructor(
    storage: StorageDomain,
    now: () => number = Date.now,
    retentionMs = BANKED_RESET_RETENTION_MS,
    maxEvents = BANKED_RESET_MAX_EVENTS_PER_SOURCE,
  ) {
    this.storage = storage
    this.now = now
    this.retentionMs = Math.max(1, retentionMs)
    this.maxEvents = Math.max(1, Math.min(BANKED_RESET_MAX_EVENTS_PER_SOURCE, Math.floor(maxEvents)))
  }

  /**
   * Observe one usage read. Only sources with a defined `bankedResets` and a
   * valid `checkedAt` newer than the stored one change state; `undefined` is
   * ignored, `[]` is checked-none. Fail-soft: per-source storage or parse
   * failures are swallowed so routing and quota observations keep working.
   */
  record(usage: UsageReadResult | undefined, sourceIDs?: ReadonlySet<UsageSourceID>): Promise<void> {
    if (!usage || usage.status !== "ok") return Promise.resolve()
    return this.serialize(async () => {
      const now = this.now()
      for (const [rawSourceID, source] of Object.entries(usage.snapshot.sources)) {
        if (!source) continue
        const sourceID = rawSourceID as UsageSourceID
        if (sourceIDs !== undefined && !sourceIDs.has(sourceID)) continue
        try {
          await this.observeSource(sourceID, source, now)
        } catch {
          // One source's storage failure never breaks routing or another source.
        }
      }
    })
  }

  /** Per-source retained history; undefined when the source was never observed. */
  async history(sourceID: string): Promise<BankedResetHistory | undefined> {
    if (typeof sourceID !== "string" || sourceID.length === 0 || sourceID.length > MAX_SOURCE_ID) return undefined
    try {
      const state = asState(await this.storage.get(keyFor(sourceID)), sourceID)
      if (!state) return undefined
      const events = this.pruneEvents(state.events, this.now())
      return { lastCheckedAt: state.checkedAt, events, totals: totalsOf(events) }
    } catch {
      return undefined
    }
  }

  private async observeSource(sourceID: string, source: UsageSource, now: number): Promise<void> {
    if (source.bankedResets === undefined) return
    // An unauthenticated or errored read can report a hollow `[]`; only a clean
    // observation is evidence. Staleness is not gated: the clock orders it.
    if (!source.authenticated || source.error !== null) return
    const checkedAt = source.checkedAt
    // A future clock would freeze the ledger until real time catches up.
    if (!whole(checkedAt) || checkedAt > now + BANKED_RESET_CLOCK_SKEW_MS || typeof sourceID !== "string" || sourceID.length === 0 || sourceID.length > MAX_SOURCE_ID) return
    const inventory = normalizeResets(source.bankedResets)
    const key = keyFor(sourceID)
    const previous = asState(await this.storage.get(key), sourceID)
    // Same or older clock: a repeated or out-of-order snapshot changes nothing.
    if (previous && checkedAt <= previous.checkedAt) return
    const events = previous && !previous.damaged ? diffInventory(previous.inventory, inventory, checkedAt) : []
    // Nothing changed: skip the write (lastCheckedAt then only advances on change).
    if (previous && !previous.damaged && events.length === 0 &&
      JSON.stringify(previous.inventory) === JSON.stringify(inventory)) return
    const state: StoredState = {
      version: 1,
      sourceID,
      checkedAt,
      inventory,
      events: this.pruneEvents([...(previous?.events ?? []), ...events], now),
    }
    await this.storage.set(key, state as unknown as Schema.Json)
  }

  private pruneEvents(events: readonly BankedResetEvent[], now: number): BankedResetEvent[] {
    const cutoff = now - this.retentionMs
    return events.filter((event) => event.observedAt >= cutoff).slice(-this.maxEvents)
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.pending.catch(() => {}).then(operation)
    this.pending = task.then(() => {}, () => {})
    return task
  }
}
