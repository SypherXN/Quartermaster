// Parsed raw token rows, kept in memory. Reading them means scanning and
// JSON-parsing the whole store, which a dashboard load did twice.
//
// One copy per storage handle. A plugin cannot tell whether two handles hold
// the same data (a copied store carries any name written into it), so a copy is
// never shared between them.
// - A write in this process only marks its key, in every copy. The next read
//   fetches each marked key from that copy's own storage, so the order in which
//   writers report cannot matter.
// - A write in another process moves that process's change marker, and the next
//   read rescans.
// - A writer with no marker (an older plugin still running, a process that died
//   or failed between its row and its marker) is picked up by the age limit. So
//   a figure that is saved for good must be read from storage, not from a copy.
// - Anything exceptional (a failed cache read, too many marked keys, no free
//   slot) falls back to a plain scan, which is what a read cost without a copy.
import { randomUUID } from "node:crypto"
import { setImmediate as yieldToHost } from "node:timers/promises"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import type { TokenTelemetryRecord } from "./types.ts"

// `writer:<day>:<process>`. A process writes only the current day's key.
const MARKER_PREFIX = "quartermaster:telemetry:change:v1:writer:"
const DAY_MS = 86_400_000
const MARKER_DAYS = 7
export const RAW_CACHE_MAX_AGE_MS = 5 * 60_000
// A copy is large: drop it once nothing has read it for a while, and never hold
// more than this many. A copy with a read in progress is never dropped.
export const RAW_CACHE_IDLE_MS = 10 * 60_000
export const RAW_CACHE_MAX_COPIES = 2
// Past this many marked keys, one scan is cheaper than fetching each.
export const RAW_CACHE_MAX_MARKED = 2_000

// The last comparison is exact: localeCompare calls some distinct ids equal.
export const compareRawRecords = (a: TokenTelemetryRecord, b: TokenTelemetryRecord) =>
  a.completedAt - b.completedAt || a.hostEventID.localeCompare(b.hostEventID) ||
  (a.hostEventID < b.hostEventID ? -1 : a.hostEventID > b.hostEventID ? 1 : 0)

// One copy of each id and price table, which most rows repeat.
interface Repeats {
  ids: Map<string, string>
  prices: Map<string, NonNullable<TokenTelemetryRecord["apiPrice"]>["prices"]>
}

interface Rows {
  byKey: Map<string, TokenTelemetryRecord>
  sorted: TokenTelemetryRecord[]
  repeats: Repeats
}

interface Copy {
  rows?: Rows | undefined
  /** Fingerprint of the folded history taken before the scan behind `rows`. */
  history?: string | undefined
  /** When the scan behind `rows` began, on the `ticks` clock. */
  filled: number
  /** Only rows from a scan begun after this tick may be served. */
  expired: number
  signature: string
  loadedAt: number
  /** Keys written in this process since they were last read. */
  marked: Set<string>
  /** Reads of one copy run one at a time, so an older fetch cannot land last. */
  queue: Promise<unknown>
  /** Reads not yet finished. */
  readers: number
  /** Dropped while a read was still running: detached as soon as it finishes. */
  dropped: boolean
  /** While this copy is being filled: its token, so the fill's own removals do not mark it. */
  filling?: symbol | undefined
  idle?: ReturnType<typeof setTimeout>
}

// On globalThis: shared by every ledger and every copy of this module. The map
// is ordered from least to most recently read.
const STATE = Symbol.for("quartermaster.raw-ledger-copies")
const shared = globalThis as { [STATE]?: { writerID: string; writes: number; ticks: number; copies: Map<StorageDomain, Copy> } }
const state = shared[STATE] ??= { writerID: randomUUID(), writes: 0, ticks: 0, copies: new Map<StorageDomain, Copy>() }

/** Index of the first row not ordered before `record`. */
function position(sorted: readonly TokenTelemetryRecord[], record: TokenTelemetryRecord): number {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (compareRawRecords(sorted[middle]!, record) < 0) low = middle + 1
    else high = middle
  }
  return low
}

function apply(rows: Rows, key: string, record: TokenTelemetryRecord | undefined): void {
  const previous = rows.byKey.get(key)
  if (previous) rows.sorted.splice(position(rows.sorted, previous), 1)
  if (record) {
    seal(record, rows.repeats)
    rows.byKey.set(key, record)
    rows.sorted.splice(position(rows.sorted, record), 0, record)
  } else rows.byKey.delete(key)
}

const REPEATED_IDS = ["hostSessionID", "parentSessionID", "hostProjectID", "hostAgentID", "providerID", "modelID", "variant", "servedModel"] as const

// Callers share these objects, so they are frozen at every depth: an edit
// throws instead of reaching later readers.
function seal(record: TokenTelemetryRecord, repeats: Repeats): void {
  const fields = record as unknown as Record<string, unknown>
  for (const field of REPEATED_IDS) {
    const value = fields[field]
    if (typeof value !== "string") continue
    const held = repeats.ids.get(value)
    if (held === undefined) repeats.ids.set(value, value)
    else fields[field] = held
  }
  if (record.apiPrice) {
    const table = JSON.stringify(record.apiPrice.prices)
    const held = repeats.prices.get(table)
    if (held) record.apiPrice.prices = held
    else {
      for (const price of record.apiPrice.prices) Object.freeze(price)
      repeats.prices.set(table, Object.freeze(record.apiPrice.prices) as typeof record.apiPrice.prices)
    }
    Object.freeze(record.apiPrice)
  }
  if (record.performance) {
    const { histogram } = record.performance
    Object.freeze(histogram.outputTokensPerSecond)
    Object.freeze(histogram.observedTtftMs)
    Object.freeze(histogram)
    Object.freeze(record.performance)
  }
  Object.freeze(record.counts)
  Object.freeze(record)
}

async function readMarkers(storage: StorageDomain) {
  const entries: Awaited<ReturnType<StorageDomain["scan"]>>["entries"][number][] = []
  let after: string | undefined
  while (true) {
    const page = await storage.scan({ prefix: MARKER_PREFIX, after, limit: 1_000 })
    entries.push(...page.entries)
    if (!page.next || page.next === after) return entries
    after = page.next
  }
}

/** What other processes have written, as far as their markers say. */
async function markerSignature(storage: StorageDomain): Promise<string> {
  return JSON.stringify((await readMarkers(storage))
    .filter((entry) => !entry.key.endsWith(`:${state.writerID}`))
    .map((entry) => [entry.key, entry.value]))
}

/** The next read of this copy scans again. */
function expire(copy: Copy): void {
  copy.expired = ++state.ticks
  copy.marked.clear()
}

/**
 * A raw row was written or removed here, or the attempt failed part way. Call
 * as soon as the storage call settles, before anything else is awaited. `fill`
 * is the token of a copy whose own fill removed this row: that copy is skipped,
 * and its published rows already leave the row out.
 */
export function markRawChanged(key: string, fill?: symbol): void {
  for (const copy of state.copies.values()) {
    if (fill !== undefined && copy.filling === fill) continue
    copy.marked.add(key)
    if (copy.marked.size > RAW_CACHE_MAX_MARKED) expire(copy)
  }
}

/** Tell other processes. Never fails the write it follows. */
export async function moveRawMarker(storage: StorageDomain, now: number): Promise<void> {
  try {
    await storage.set(`${MARKER_PREFIX}${Math.floor(now / DAY_MS)}:${state.writerID}`, { writes: ++state.writes })
  } catch {
    // Other processes catch up at the age limit.
  }
}

/**
 * Daily tidy-up. A marker from an earlier day is never written again, so
 * removing it cannot race its writer. Never fails the write that triggered it.
 */
export async function pruneRawMarkers(storage: StorageDomain, now: number): Promise<void> {
  try {
    const oldest = Math.floor(now / DAY_MS) - MARKER_DAYS
    for (const { key } of await readMarkers(storage)) {
      if (Number(key.slice(MARKER_PREFIX.length).split(":")[0]) < oldest) await storage.remove(key)
    }
  } catch {
    // Left for tomorrow.
  }
}

function detach(storage: StorageDomain, copy: Copy): void {
  clearTimeout(copy.idle)
  state.copies.delete(storage)
}

/** Forget this handle's rows, for a reload or the instance's disposal. */
export function dropRawRows(storage: StorageDomain): void {
  const copy = state.copies.get(storage)
  if (!copy) return
  // A busy copy stays registered, so later reads queue on it instead of filling a
  // second one; it is detached by its last reader. Only this handle's copy goes.
  if (copy.readers > 0) {
    copy.dropped = true
    expire(copy)
  } else detach(storage, copy)
}

/** This handle's copy, or undefined when every slot has a read in progress. */
function acquire(storage: StorageDomain): Copy | undefined {
  let copy = state.copies.get(storage)
  if (!copy) {
    if (state.copies.size >= RAW_CACHE_MAX_COPIES) {
      const spare = [...state.copies].find(([, other]) => other.readers === 0)
      if (!spare) return undefined
      detach(...spare)
    }
    copy = { filled: 0, expired: 0, signature: "", loadedAt: 0, marked: new Set(), queue: Promise.resolve(), readers: 0, dropped: false }
  }
  copy.dropped = false // A read on this handle again: the next drop waits for it.
  clearTimeout(copy.idle)
  state.copies.delete(storage)
  state.copies.set(storage, copy)
  copy.readers++
  return copy
}

function release(storage: StorageDomain, copy: Copy): void {
  if (--copy.readers > 0) return
  // A failed read or a dropped copy: nothing worth a slot.
  if (!copy.rows || copy.dropped) return detach(storage, copy)
  copy.idle = setTimeout(() => detach(storage, copy), RAW_CACHE_IDLE_MS)
  copy.idle.unref?.()
}

/** One scan of the raw store, with the folded-history fingerprint taken before it. */
export interface RawScan {
  /** Valid raw rows by key. Rows a due retention pass removed are left out. */
  rows: Map<string, TokenTelemetryRecord>
  /**
   * Fingerprint of the ledger's folded history (lifetime and rollup rows)
   * before the scan, or undefined when a fold made the pairing unusable.
   */
  history: string | undefined
}

export interface RawSource {
  /** True when this read's ledger has a retention pass that is due now. */
  maintenanceDue(): boolean
  /**
   * Scan every raw row in the store. When this read includes the ledger's
   * retention pass and it is due, the pass runs on this same scan and removed
   * rows are left out. `token` names the filling copy, so the pass does not mark
   * the copy it is filling.
   */
  scan(token?: symbol): Promise<RawScan>
  /** One row as stored now; undefined when it is gone. */
  read(key: string): Promise<TokenTelemetryRecord | undefined>
}

/** Tags an error thrown by the ledger's retention pass: never swallowed as a cache miss. */
export const RAW_MAINTENANCE_FAILURE = Symbol("quartermaster.raw-maintenance-failure")
export function markRawMaintenanceFailure<E>(error: E): E {
  if (typeof error === "object" && error !== null) (error as Record<symbol, unknown>)[RAW_MAINTENANCE_FAILURE] = true
  return error
}
const maintenanceFailed = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[RAW_MAINTENANCE_FAILURE] === true

/** A scan, sealed and in order. */
function toRows(scan: RawScan): Rows {
  const byKey = scan.rows
  const repeats: Repeats = { ids: new Map(), prices: new Map() }
  for (const record of byKey.values()) seal(record, repeats)
  return { byKey, sorted: [...byKey.values()].sort(compareRawRecords), repeats }
}

/** Rows for a read that cannot use or fill a copy: one plain scan, with due maintenance run on it. */
async function plainRows(source: RawSource): Promise<{ rows: Rows; history: string | undefined }> {
  const scan = await source.scan()
  return { rows: toRows(scan), history: scan.history }
}

/**
 * Run `use` on the store's raw rows in `compareRawRecords` order. Read-only.
 * The array may be the copy's own: take what is needed from it before returning
 * and never edit it. `history` is the folded-history fingerprint taken before
 * the scan these rows came from (the copy's fill or the fallback scan).
 */
export async function withRawRows<T>(
  storage: StorageDomain,
  now: number,
  source: RawSource,
  use: (rows: readonly TokenTelemetryRecord[], history: string | undefined) => T,
): Promise<T> {
  const asked = ++state.ticks
  const copy = acquire(storage)
  if (!copy) {
    const plain = await plainRows(source)
    return use(plain.rows.sorted, plain.history)
  }
  const result = copy.queue.then(async () => {
    let filled: { rows: Rows; history: string | undefined }
    try {
      filled = await refresh(copy, storage, now, source, asked)
    } catch (error) {
      copy.rows = undefined // What was half applied is unknown.
      throw error
    }
    return use(filled.rows.sorted, filled.history)
  }).finally(() => release(storage, copy))
  copy.queue = result.catch(() => {})
  return result
}

/** Bring the copy up to date for a read asked for at tick `asked`. */
async function refresh(copy: Copy, storage: StorageDomain, now: number, source: RawSource, asked: number): Promise<{ rows: Rows; history: string | undefined }> {
  // A due retention pass scans on its own, and its survivors replace the copy.
  const due = source.maintenanceDue()
  let usable = false
  if (!due && copy.rows !== undefined) {
    // A scan that began after this call already covers it: no marker check, so
    // callers that arrive together share one scan.
    try {
      usable = (copy.filled > asked ||
        (now >= copy.loadedAt && now - copy.loadedAt < RAW_CACHE_MAX_AGE_MS && copy.signature === await markerSignature(storage))) &&
        copy.filled > copy.expired // Checked last: it can change during the await.
    } catch {
      usable = false
    }
  }
  if (usable) {
    const rows = copy.rows!
    // Expired while reading: the next read scans again, so fetch nothing now.
    if (copy.filled > copy.expired) {
      try {
        await catchUp(copy, rows, source)
      } catch {
        copy.rows = undefined
        return plainRows(source)
      }
    }
    return { rows, history: copy.history }
  }
  copy.rows = undefined // Released before its replacement is built.
  // Before the scan, so whatever lands during it is picked up later.
  let signature: string
  try {
    signature = await markerSignature(storage)
  } catch {
    return plainRows(source)
  }
  const filled = ++state.ticks
  copy.marked.clear() // These writes have landed, so the scan reads them.
  const token = Symbol("fill")
  let scan: RawScan
  copy.filling = token
  try {
    scan = await source.scan(token)
  } catch (error) {
    // A retention failure is not a cache miss: nothing is published or retried.
    if (maintenanceFailed(error)) throw error
    return plainRows(source)
  } finally {
    copy.filling = undefined
  }
  // Published only after the scan (and any due retention pass) has succeeded.
  copy.rows = toRows(scan)
  copy.history = scan.history
  copy.filled = filled
  copy.signature = signature
  copy.loadedAt = now
  const rows = copy.rows
  // Expired by concurrent marks while scanning: the next read scans again, so fetch nothing now.
  if (copy.filled > copy.expired) {
    try {
      await catchUp(copy, rows, source)
    } catch {
      copy.rows = undefined
      return plainRows(source)
    }
  }
  return { rows, history: scan.history }
}

async function catchUp(copy: Copy, rows: Rows, source: RawSource): Promise<void> {
  if (copy.marked.size === 0) return
  // Keys marked from here on wait for the next read, so this always ends.
  const keys = [...copy.marked]
  copy.marked.clear()
  let fetched = 0
  for (const key of keys) {
    apply(rows, key, await source.read(key))
    if (++fetched % 500 === 0) await yieldToHost()
  }
}
