import type { StorageDomain } from "@opencode/plugin/promise/storage"
import type { Schema } from "effect"
import { bankedResetWindows } from "../eligibility.ts"
import { freshObservationAt } from "../quota-estimates.ts"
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
export const BANKED_RESET_MAX_PRIOR_AGE_MS = 15 * 60_000
export const BANKED_RESET_WINDOW_PERSIST_INTERVAL_MS = 5 * 60_000
/** Minimum percentage-point drop before resetsAt to retain a pre-drop reading while inventory may be cached. */
export const BANKED_RESET_SHARP_DROP_POINTS = 10
/** Post-drop reading must land near empty so partial corrections are not mistaken for resets. */
export const BANKED_RESET_NEAR_EMPTY_PERCENT = 5
/** Covers opencode-usage's 6h Claude banked-reset inventory TTL plus poll/clock slack. */
export const BANKED_RESET_DROP_TTL_MS = 6 * 60 * 60_000 + 30 * 60_000
const MAX_SOURCE_ID = 128
const MAX_WINDOW_NAME = 80
const MAX_WINDOW_VALUES = 16

const KINDS: readonly BankedResetKind[] = ["session", "weekly", "model", "general"]

export type BankedResetEventType = "earned" | "used" | "expired"

export interface BankedResetWindowValue {
  /** Window name from opencode-usage (e.g. "secondary_7d", "5h", "gemini_5h"). */
  name: string
  /** Used percent (0..100) from the last clean observation before the reset disappeared; never multiplied by event.count. */
  usedPercent: number
  /** Whether the window's usedPercent dropped on the observation that recorded the disappearance. */
  dropped?: boolean
}

export interface BankedResetEvent {
  /** The source snapshot's checkedAt: when the provider observation proved the change. */
  observedAt: number
  type: BankedResetEventType
  kind: BankedResetKind
  model?: string
  /** Resets gained (earned) or lost (used / expired); always positive. */
  count: number
  expiresAt: number | null
  /**
   * Pre-removal used-percent of the quota window(s) this reset would have refreshed,
   * from the last clean, non-stale observation before this `used` event. Omitted when
   * unknown, stale, or rolled over naturally; never present on `earned` or `expired`.
   */
  windowValues?: BankedResetWindowValue[]
  /** checkedAt of the prior observation that supplied `windowValues`. */
  windowValuesAt?: number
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

interface WindowReading {
  name: string
  usedPercent: number | null
  resetsAt: number | null
}

interface StoredWindowSnapshot {
  checkedAt: number
  windows: WindowReading[]
}

/** Pre-drop window reading captured when a window fell sharply to near empty before resetsAt while resets were banked. */
interface PendingWindowDrop {
  name: string
  usedPercent: number
  resetsAt: number
  observedAt: number
  /** Set when a second qualifying drop occurs before any removal; records no figure until removal or rollover. */
  ambiguous?: true
}

interface StoredState {
  version: 1
  sourceID: string
  checkedAt: number
  inventory: InventoryEntry[]
  events: BankedResetEvent[]
  /** Set on read when the stored inventory was damaged: events survive, the next observation re-baselines. */
  damaged?: true
  /** Last clean, non-stale window snapshot captured before the next inventory change. */
  lastWindows?: StoredWindowSnapshot
  /** Persisted sharp pre-reset drops awaiting a possibly delayed/cached inventory removal. */
  pendingDrops?: PendingWindowDrop[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const isPercent = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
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

function asWindowValues(value: unknown): BankedResetWindowValue[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: BankedResetWindowValue[] = []
  for (const item of value) {
    if (result.length >= MAX_WINDOW_VALUES) break
    if (!isRecord(item)) continue
    if (typeof item.name !== "string" || item.name.length === 0 || item.name.length > MAX_WINDOW_NAME) continue
    if (!isPercent(item.usedPercent)) continue
    const dropped = typeof item.dropped === "boolean" ? item.dropped : undefined
    result.push({
      name: item.name,
      usedPercent: item.usedPercent,
      ...(dropped === undefined ? {} : { dropped }),
    })
  }
  return result.length > 0 ? result : undefined
}

function asStoredWindows(value: unknown): StoredWindowSnapshot | undefined {
  if (!isRecord(value) || !whole(value.checkedAt) || !Array.isArray(value.windows)) return undefined
  const windows: WindowReading[] = []
  for (const item of value.windows) {
    if (windows.length >= MAX_WINDOW_VALUES) break
    if (!isRecord(item)) continue
    if (typeof item.name !== "string" || item.name.length === 0 || item.name.length > MAX_WINDOW_NAME) continue
    const usedPercent = item.usedPercent === null ? null : isPercent(item.usedPercent) ? item.usedPercent : null
    const resetsAt = expiresAtOf(item.resetsAt)
    if (resetsAt === undefined) continue
    windows.push({ name: item.name, usedPercent, resetsAt })
  }
  return windows.length > 0 ? { checkedAt: value.checkedAt, windows } : undefined
}

function captureWindows(source: UsageSource, now: number): StoredWindowSnapshot | undefined {
  const at = freshObservationAt(source, now)
  if (at === undefined || !Array.isArray(source.windows) || source.windows.length === 0) return undefined
  const windows: WindowReading[] = []
  for (const window of source.windows) {
    if (windows.length >= MAX_WINDOW_VALUES) break
    if (!window || typeof window.name !== "string" || window.name.length === 0 || window.name.length > MAX_WINDOW_NAME) continue
    const usedPercent = window.state !== "unknown" && isPercent(window.usedPercent) ? window.usedPercent : null
    const resetsAt = expiresAtOf(window.resetsAt)
    windows.push({ name: window.name, usedPercent, resetsAt: resetsAt ?? null })
  }
  return windows.length > 0 ? { checkedAt: at, windows } : undefined
}

function asPendingDrops(value: unknown): PendingWindowDrop[] | undefined {
  if (!Array.isArray(value)) return undefined
  const drops: PendingWindowDrop[] = []
  for (const item of value) {
    if (drops.length >= MAX_WINDOW_VALUES) break
    if (!isRecord(item)) continue
    if (typeof item.name !== "string" || item.name.length === 0 || item.name.length > MAX_WINDOW_NAME) continue
    if (!isPercent(item.usedPercent)) continue
    if (typeof item.resetsAt !== "number" || !Number.isFinite(item.resetsAt) || item.resetsAt < 0) continue
    if (!whole(item.observedAt)) continue
    drops.push({
      name: item.name,
      usedPercent: item.usedPercent,
      resetsAt: item.resetsAt,
      observedAt: item.observedAt,
      ...(item.ambiguous === true ? { ambiguous: true as const } : {}),
    })
  }
  return drops.length > 0 ? drops : undefined
}

function mergePendingDrops(
  a: readonly PendingWindowDrop[],
  b: readonly PendingWindowDrop[],
): PendingWindowDrop[] {
  const byName = new Map<string, PendingWindowDrop>()
  for (const list of [a, b]) {
    for (const drop of list) {
      const existing = byName.get(drop.name)
      if (!existing) {
        byName.set(drop.name, drop)
        continue
      }
      // Ambiguity always wins; two distinct qualifying drops also become ambiguous.
      if (existing.ambiguous) continue
      if (drop.ambiguous) {
        byName.set(drop.name, drop)
      } else if (drop.observedAt !== existing.observedAt) {
        byName.set(drop.name, { ...existing, ambiguous: true })
      }
    }
  }
  return [...byName.values()]
}

function pickPendingDrops(
  memory: readonly PendingWindowDrop[] | undefined,
  stored: readonly PendingWindowDrop[] | undefined,
  minObservedAt: number,
  currentCheckedAt: number,
): PendingWindowDrop[] {
  const filter = (list: readonly PendingWindowDrop[] | undefined) => (list ?? []).filter((drop) =>
    drop.observedAt >= minObservedAt &&
    drop.observedAt < currentCheckedAt &&
    currentCheckedAt - drop.observedAt <= BANKED_RESET_DROP_TTL_MS &&
    currentCheckedAt < drop.resetsAt,
  )
  return mergePendingDrops(filter(stored), filter(memory))
}

function updatePendingDrops(
  active: readonly PendingWindowDrop[],
  prior: StoredWindowSnapshot | undefined,
  current: StoredWindowSnapshot | undefined,
  currentCheckedAt: number,
): PendingWindowDrop[] {
  const byName = new Map<string, PendingWindowDrop>(active.map((drop) => [drop.name, drop]))
  if (prior && current && prior.checkedAt < currentCheckedAt && currentCheckedAt - prior.checkedAt <= BANKED_RESET_MAX_PRIOR_AGE_MS) {
    const currentByName = new Map(current.windows.map((window) => [window.name, window]))
    for (const prev of prior.windows) {
      if (!isPercent(prev.usedPercent)) continue
      if (prev.resetsAt === null || !Number.isFinite(prev.resetsAt) || currentCheckedAt >= prev.resetsAt) continue
      const curr = currentByName.get(prev.name)
      if (!curr || !isPercent(curr.usedPercent)) continue
      const qualifies = prev.usedPercent - curr.usedPercent >= BANKED_RESET_SHARP_DROP_POINTS &&
        curr.usedPercent <= BANKED_RESET_NEAR_EMPTY_PERCENT
      if (!qualifies) continue
      const existing = byName.get(prev.name)
      if (existing) {
        // A second qualifying drop before removal makes this window ambiguous.
        if (!existing.ambiguous) byName.set(prev.name, { ...existing, ambiguous: true })
        continue
      }
      byName.set(prev.name, {
        name: prev.name,
        usedPercent: prev.usedPercent,
        resetsAt: prev.resetsAt,
        observedAt: prior.checkedAt,
      })
    }
  }
  return [...byName.values()]
}

function pickPriorWindows(
  memory: StoredWindowSnapshot | undefined,
  stored: StoredWindowSnapshot | undefined,
  checkedAt: number,
  minCheckedAt: number,
): StoredWindowSnapshot | undefined {
  const candidates = [memory, stored].filter(
    (item): item is StoredWindowSnapshot =>
      item !== undefined && item.checkedAt < checkedAt && item.checkedAt >= minCheckedAt,
  )
  if (candidates.length === 0) return undefined
  return candidates.reduce((best, item) => item.checkedAt > best.checkedAt ? item : best)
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
  const windowValues = value.type === "used" ? asWindowValues(value.windowValues) : undefined
  const windowValuesAt = windowValues && whole(value.windowValuesAt) && value.windowValuesAt <= value.observedAt
    ? value.windowValuesAt
    : undefined
  return {
    observedAt: value.observedAt,
    type: value.type,
    kind: value.kind,
    ...(value.model === undefined ? {} : { model: value.model as string }),
    count,
    expiresAt,
    ...(windowValues === undefined ? {} : { windowValues }),
    ...(windowValuesAt === undefined ? {} : { windowValuesAt }),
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
  const lastWindows = asStoredWindows(value.lastWindows)
  const pendingDrops = asPendingDrops(value.pendingDrops)
  return {
    version: 1, sourceID, checkedAt: value.checkedAt, inventory: damaged ? [] : inventory, events,
    ...(damaged ? { damaged: true as const } : {}),
    ...(lastWindows === undefined ? {} : { lastWindows }),
    ...(pendingDrops === undefined ? {} : { pendingDrops }),
  }
}

type WindowValueMatch = {
  windowValues: BankedResetWindowValue[]
  windowValuesAt: number
  fromPendingDrops: boolean
}

function windowValuesFor(
  entry: InventoryEntry,
  sourceID: UsageSourceID,
  prior: StoredWindowSnapshot | undefined,
  pendingDrops: readonly PendingWindowDrop[],
  currentCheckedAt: number,
  currentWindows: StoredWindowSnapshot | undefined,
): WindowValueMatch | undefined {
  // 1) Direct drop observed on the removal poll itself (requires real fall before resetsAt).
  if (prior && currentWindows && prior.checkedAt < currentCheckedAt && currentCheckedAt - prior.checkedAt <= BANKED_RESET_MAX_PRIOR_AGE_MS) {
    const matched = bankedResetWindows(entry, sourceID, prior.windows)
    const currentByName = new Map(currentWindows.windows.map((window) => [window.name, window]))
    const values: BankedResetWindowValue[] = []
    for (const prev of matched) {
      if (!isPercent(prev.usedPercent)) continue
      // Require a known, future resetsAt so natural rollovers and unknown boundaries are omitted.
      if (prev.resetsAt === null || !Number.isFinite(prev.resetsAt) || currentCheckedAt >= prev.resetsAt) continue
      const curr = currentByName.get(prev.name)
      if (!curr || !isPercent(curr.usedPercent) || !(curr.usedPercent < prev.usedPercent)) continue
      values.push({ name: prev.name, usedPercent: prev.usedPercent, dropped: true })
    }
    if (values.length > 0) {
      return { windowValues: values, windowValuesAt: prior.checkedAt, fromPendingDrops: false }
    }
  }
  // 2) Delayed removal after a sharp pre-reset drop while inventory was cached.
  if (pendingDrops.length > 0) {
    const matched = bankedResetWindows(entry, sourceID, pendingDrops).filter(
      (drop) => !drop.ambiguous && currentCheckedAt < drop.resetsAt && currentCheckedAt - drop.observedAt <= BANKED_RESET_DROP_TTL_MS,
    )
    if (matched.length > 0) {
      const latestAt = Math.max(...matched.map((drop) => drop.observedAt))
      const values = matched
        .filter((drop) => drop.observedAt === latestAt)
        .map((drop) => ({ name: drop.name, usedPercent: drop.usedPercent, dropped: true as const }))
      if (values.length > 0) {
        return { windowValues: values, windowValuesAt: latestAt, fromPendingDrops: true }
      }
    }
  }
  return undefined
}

const kindModelKey = (entry: Pick<InventoryEntry, "kind" | "model">) =>
  `${entry.kind}\n${entry.model ?? ""}`

function eventFor(
  entry: InventoryEntry,
  type: BankedResetEventType,
  count: number,
  observedAt: number,
  value?: { windowValues: BankedResetWindowValue[]; windowValuesAt: number },
): BankedResetEvent {
  return {
    observedAt,
    type,
    kind: entry.kind,
    ...(entry.model === undefined ? {} : { model: entry.model }),
    count,
    expiresAt: entry.expiresAt,
    ...(value === undefined ? {} : { windowValues: value.windowValues, windowValuesAt: value.windowValuesAt }),
  }
}

function diffInventory(
  sourceID: UsageSourceID,
  previous: readonly InventoryEntry[],
  current: readonly InventoryEntry[],
  observedAt: number,
  priorWindows: StoredWindowSnapshot | undefined,
  currentWindows: StoredWindowSnapshot | undefined,
  pendingDrops: readonly PendingWindowDrop[],
): { events: BankedResetEvent[]; consumedDropNames: Set<string> } {
  const before = new Map(previous.map((entry) => [entryKey(entry), entry]))
  const after = new Map(current.map((entry) => [entryKey(entry), entry]))
  const earnedEvents: BankedResetEvent[] = []
  const earnedKindModels = new Set<string>()
  for (const entry of current) {
    const prior = before.get(entryKey(entry))
    const delta = entry.count - (prior?.count ?? 0)
    if (delta > 0) {
      earnedEvents.push(eventFor(entry, "earned", delta, observedAt))
      earnedKindModels.add(kindModelKey(entry))
    }
  }

  const usedCandidates: { entry: InventoryEntry; lost: number; match?: WindowValueMatch }[] = []
  const expiredEvents: BankedResetEvent[] = []
  for (const entry of previous) {
    const remaining = after.get(entryKey(entry))
    const lost = entry.count - (remaining?.count ?? 0)
    if (lost <= 0) continue
    // A full disappearance at/after the reported expiry is expired; a partial
    // decrease, a removal before expiry, or a null expiry is used-or-removed.
    const expired = remaining === undefined &&
      entry.expiresAt !== null &&
      observedAt >= entry.expiresAt - BANKED_RESET_EXPIRY_TOLERANCE_MS
    if (expired) {
      expiredEvents.push(eventFor(entry, "expired", lost, observedAt))
      continue
    }
    // Re-keyed entry (e.g. Codex expiresAt null -> date) in the same observation: omit figure.
    const rekeyed = earnedKindModels.has(kindModelKey(entry))
    const match = rekeyed
      ? undefined
      : windowValuesFor(entry, sourceID, priorWindows, pendingDrops, observedAt, currentWindows)
    usedCandidates.push({ entry, lost, match })
  }

  // If two separate `used` events in one observation claim the same window, omit both figures.
  const claims = new Map<string, number>()
  for (const candidate of usedCandidates) {
    if (!candidate.match) continue
    for (const value of candidate.match.windowValues) {
      claims.set(value.name, (claims.get(value.name) ?? 0) + 1)
    }
  }
  const consumedDropNames = new Set<string>()
  const usedEvents = usedCandidates.map(({ entry, lost, match }) => {
    const conflicted = match?.windowValues.some((value) => (claims.get(value.name) ?? 0) > 1) ?? false
    const value = match && !conflicted ? match : undefined
    if (value?.fromPendingDrops) {
      for (const item of value.windowValues) consumedDropNames.add(item.name)
    }
    return eventFor(entry, "used", lost, observedAt, value)
  })

  return {
    events: [...earnedEvents, ...expiredEvents, ...usedEvents].sort(compareEvents),
    consumedDropNames,
  }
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
  private readonly lastWindows = new Map<string, StoredWindowSnapshot>()
  private readonly pendingDrops = new Map<string, PendingWindowDrop[]>()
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

  private async observeSource(sourceID: UsageSourceID, source: UsageSource, now: number): Promise<void> {
    if (source.bankedResets === undefined) return
    // An unauthenticated or errored read can report a hollow `[]`; only a clean
    // observation is evidence. Staleness is not gated: the clock orders it.
    if (!source.authenticated || source.error !== null) return
    const checkedAt = source.checkedAt
    // A future clock would freeze the ledger until real time catches up.
    if (!whole(checkedAt) || checkedAt > now + BANKED_RESET_CLOCK_SKEW_MS || typeof sourceID !== "string" || sourceID.length === 0 || sourceID.length > MAX_SOURCE_ID) return
    const inventory = normalizeResets(source.bankedResets)
    const currentWindows = captureWindows(source, now)
    const key = keyFor(sourceID)
    const previous = asState(await this.storage.get(key), sourceID)
    // Same or older clock: a repeated or out-of-order snapshot changes nothing.
    if (previous && checkedAt <= previous.checkedAt) return
    const minPriorAt = previous && !previous.damaged ? previous.checkedAt : 0
    const priorWindows = pickPriorWindows(this.lastWindows.get(sourceID), previous?.lastWindows, checkedAt, minPriorAt)
    const activeDrops = pickPendingDrops(this.pendingDrops.get(sourceID), previous?.pendingDrops, minPriorAt, checkedAt)
    const diff = previous && !previous.damaged
      ? diffInventory(sourceID, previous.inventory, inventory, checkedAt, priorWindows, currentWindows, activeDrops)
      : { events: [], consumedDropNames: new Set<string>() }
    const { events, consumedDropNames } = diff
    const hasRemoval = events.some((event) => event.type === "used" || event.type === "expired")
    const inventoryUnchanged = previous && !previous.damaged && events.length === 0 &&
      JSON.stringify(previous.inventory) === JSON.stringify(inventory)
    // Refresh the persisted window checkpoint at most once per interval while
    // resets are banked, or immediately when a sharp pre-reset drop is captured
    // so cached-inventory providers (e.g. Claude 6h TTL) survive a restart.
    // `checkedAt` stays the last inventory-change time.
    if (inventoryUnchanged) {
      const nextDrops = inventory.length > 0
        ? updatePendingDrops(activeDrops, priorWindows, currentWindows, checkedAt)
        : []
      if (currentWindows) this.lastWindows.set(sourceID, currentWindows)
      if (nextDrops.length > 0) this.pendingDrops.set(sourceID, nextDrops)
      else this.pendingDrops.delete(sourceID)
      const dropsChanged = JSON.stringify(nextDrops) !== JSON.stringify(previous.pendingDrops ?? [])
      const windowsNeedPersist = currentWindows !== undefined &&
        inventory.length > 0 &&
        (previous.lastWindows === undefined ||
          currentWindows.checkedAt - previous.lastWindows.checkedAt >= BANKED_RESET_WINDOW_PERSIST_INTERVAL_MS)
      if (!windowsNeedPersist && !dropsChanged) return
      // Re-read before checkpoint write so another ledger instance's just-recorded event is never overwritten.
      const latest = asState(await this.storage.get(key), sourceID)
      if (!latest || latest.damaged || latest.checkedAt !== previous.checkedAt ||
        JSON.stringify(latest.inventory) !== JSON.stringify(previous.inventory)) return
      const mergeClock = Math.max(checkedAt, ...(latest.pendingDrops ?? []).map((drop) => drop.observedAt + 1))
      const mergedDrops = mergePendingDrops(
        pickPendingDrops(latest.pendingDrops, undefined, minPriorAt, mergeClock),
        nextDrops,
      )
      if (mergedDrops.length > 0) this.pendingDrops.set(sourceID, mergedDrops)
      else this.pendingDrops.delete(sourceID)
      const persistedWindows = currentWindows && (!latest.lastWindows || currentWindows.checkedAt >= latest.lastWindows.checkedAt)
        ? currentWindows
        : latest.lastWindows
      const state: StoredState = {
        version: 1,
        sourceID,
        checkedAt: latest.checkedAt,
        inventory: latest.inventory,
        events: this.pruneEvents(latest.events, now),
        ...(persistedWindows === undefined ? {} : { lastWindows: persistedWindows }),
        ...(mergedDrops.length > 0 ? { pendingDrops: mergedDrops } : {}),
      }
      await this.storage.set(key, state as unknown as Schema.Json)
      return
    }
    // After a removal event, never carry an older pre-removal window snapshot or
    // older pending drop forward (even if this removal arrived stale/windowless).
    const nextDrops = hasRemoval
      ? []
      : activeDrops.filter((drop) => !consumedDropNames.has(drop.name))
    const nextWindows = hasRemoval ? currentWindows : (currentWindows ?? priorWindows)
    if (currentWindows) this.lastWindows.set(sourceID, currentWindows)
    else if (hasRemoval) this.lastWindows.delete(sourceID)
    if (nextDrops.length > 0) this.pendingDrops.set(sourceID, nextDrops)
    else this.pendingDrops.delete(sourceID)
    const state: StoredState = {
      version: 1,
      sourceID,
      checkedAt,
      inventory,
      events: this.pruneEvents([...(previous?.events ?? []), ...events], now),
      ...(nextWindows === undefined ? {} : { lastWindows: nextWindows }),
      ...(nextDrops.length > 0 ? { pendingDrops: nextDrops } : {}),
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
