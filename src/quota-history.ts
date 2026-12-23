import { setImmediate as yieldToHost } from "node:timers/promises"
import { freshObservationAt, type QuotaEstimate, type QuotaEstimateStatus, type QuotaEstimates } from "./quota-estimates.ts"
import {
  asQuotaApiValue, asQuotaApiValueSnapshot, quotaValueForWindow,
  MIN_PROOF_DELTA_PERCENT, MIN_PROOF_SPAN_MS, quotaValueFloors, RESET_DROP_PERCENT, VALUE_REASON_BASIS,
  type QuotaApiValue, type QuotaApiValueSnapshot, type QuotaValueRecovery,
} from "./quota-values.ts"
import { rawLedgerRevision } from "./telemetry/ledger.ts"
import { exclusive } from "./telemetry/lock.ts"
import type { TokenTelemetryRecord } from "./telemetry/types.ts"
import type { UsageReadResult, UsageSourceID, UsageWindow, UsageWindowState } from "./usage.ts"

/**
 * A read-only archive of observed quota windows. Every distinct fresh
 * observation is kept for 90 days, with the forecast that was generated at that
 * moment. Older observations fold into one cumulative row per series
 * (sourceID + windowName), so the archive costs one small head row, one row per
 * observation, and at most one folded row per series.
 *
 * Closed windows are a separate, never-folded family, bounded to 365 days and
 * 1000 per series by retention maintenance. When a new observation
 * suggests a boundary (a percent drop or a crossed reset deadline),
 * one small row freezes what was last seen of that window, so past windows
 * survive reset and the 90-day raw fold. Only the observations on either side
 * of a boundary are known: no start or end time is invented.
 */
export const QUOTA_HISTORY_RETENTION_MS = 90 * 86_400_000
export const QUOTA_CLOSED_WINDOW_RETENTION_MS = 365 * 86_400_000
export const QUOTA_CLOSED_WINDOWS_MAX_PER_SERIES = 1_000
export const QUOTA_HISTORY_MAX_PAGE = 1_000
export const QUOTA_HISTORY_DEFAULT_LIMIT = 200
/**
 * Bound on the raw points one on-demand model-rate analysis loads. Raw points
 * older than the 90-day retention are already folded away, so this only caps an
 * unusually dense series; the newest points are kept first.
 */
export const QUOTA_MODEL_RATES_MAX_POINTS = 5_000
// An open measurement is reused until its span or `measurementKey` changes. The
// age limit only picks up what neither sees: a refreshed price catalog, or rows
// written by another process.
const OPEN_MEASURED_MAX_AGE_MS = 5 * 60_000
const MAX_TEXT = 128
const MAX_CATALOG_CURSOR = 4_096
const HOUR_MS = 3_600_000
const PAGE_SIZE = 1_000
const MIN_ESTIMATE_SPAN_MS = 15 * 60_000
const MAX_API_VALUE_SNAPSHOTS = 4
// Readers of one account disagree: a cached reading can carry a fresh clock and
// an old percentage for several minutes after a newer one. A drop that no later
// deadline proves must therefore hold this long, unanswered, before it closes.
export const QUOTA_DROP_CONFIRM_MS = 10 * 60_000
// Reported deadlines jitter by seconds; a new cycle moves them by far more.
const SAME_DEADLINE_MS = 60_000
const NEW_DEADLINE_MS = HOUR_MS

export interface QuotaHistoryObservationValue {
  apiValue: QuotaApiValue
  apiValueSnapshots?: QuotaApiValueSnapshot[]
  commit(): void
}

export interface QuotaHistoryValueSource {
  valueFor(
    sourceID: UsageSourceID,
    windowName: string,
    at: number,
    options?: { seed?: boolean; boundary?: boolean },
  ): QuotaHistoryObservationValue | undefined
  recover?(sourceID: UsageSourceID, windowName: string, point: QuotaValueRecovery): void
}

const SERIES_PREFIX = "routing/quota-history-v1/series/"
const POINT_PREFIX = "routing/quota-history-v1/points/"
const CUMULATIVE_PREFIX = "routing/quota-history-v1/cumulative/"
const WINDOW_PREFIX = "routing/quota-history-v1/windows/"

const STATUSES: readonly QuotaEstimateStatus[] = [
  "estimated", "insufficient-history", "no-recent-usage", "stale", "cutoff-reached",
]
const STATES: readonly UsageWindowState[] = ["ok", "rate-limited", "unknown"]

export interface QuotaHistoryPoint {
  version: 1
  sourceID: string
  windowName: string
  observedAt: number
  percent: number
  state: UsageWindowState
  resetsAt: number | null
  resetEstimated: boolean
  cycleBoundary: boolean
  estimate: QuotaEstimate
  apiValue?: QuotaApiValue
  apiValueSnapshots?: QuotaApiValueSnapshot[]
  /** First durable observation of this cycle, not the provider's start time. */
  instanceAnchorAt?: number
}

/**
 * One observed boundary, not proof of a provider reset. Its evidence falls between
 * `lastObservedAt` and `nextObservedAt`; nothing finer is known. `deadlineCrossed`:
 * true means the reported reset deadline fell inside that gap (an estimated
 * deadline when `resetEstimated`); false means only the percentage dropped, which
 * a rolling window also does without any reset, so treat it as inferred.
 * `nextObservedAt` is the observation that proved the boundary; for a drop that
 * had to hold (see QUOTA_DROP_CONFIRM_MS) it is the first low reading. If that
 * observation's point failed to persist, the first durable point of the new cycle
 * may be a later one: the row is frozen the moment it is written.
 * `apiValue` is the previous durable point's value verbatim, absent when unknown.
 * The sole window amount is `finalEstimate.projectedFullUSD`: the last valid
 * pre-boundary projection, with its original observation clock. Absence means
 * unavailable, never zero. `apiValue` is compatibility metadata only.
 */
export interface QuotaHistoryWindow {
  version: 1
  sourceID: string
  windowName: string
  lastObservedAt: number
  nextObservedAt: number
  lastPercent: number
  nextPercent: number
  resetsAt: number | null
  resetEstimated: boolean
  nextResetsAt: number | null
  deadlineCrossed: boolean
  /** Set when the drop held for QUOTA_DROP_CONFIRM_MS before closing, so it is not a lone stale reading. */
  confirmed?: true
  /**
   * Upper bound on the time before the close that `lastPercent` does not cover:
   * up to a reported deadline that was crossed, otherwise up to
   * `nextObservedAt`. Usage in that span is unknown, so "used at close" can
   * understate and unused quota can overstate. Derived on read, never stored.
   */
  unobservedMs?: number
  apiValue?: QuotaApiValue
  finalEstimate?: QuotaApiValue
  instanceAnchorAt?: number
  finalEstimateReason?: string
  measured?: QuotaHistoryMeasured
}

/**
 * Dollars of priced telemetry observed over a closed window's own span, summed
 * from the ledger with the live tracker's pricing rules. `usd` is a lower bound
 * when `complete` is false; `since`/`through` are quota observation clocks, so a
 * reader can say what span the amount covers. Optional: rows written before this
 * field existed have no measurement and must keep parsing unchanged.
 */
export interface QuotaHistoryMeasured {
  usd: number
  pricedRecords: number
  unpricedRecords: number
  partialRecords: number
  complete: boolean
  since: number
  through: number
}

export interface QuotaCurrentCheckpoint {
  instanceAnchorAt: number
  observedAt: number
  apiValue?: QuotaApiValue
}

interface StatBlock {
  min: number | null
  max: number | null
  sum: number
  count: number
}

export interface QuotaHistoryApiValueTotals {
  basis: "closed-reset-segments-only"
  apiValuePoints: number
  unpricedApiValuePoints: number
  estimatedProjections: number
  projectedMinUSD: number | null
  projectedMaxUSD: number | null
  closedResetSegments: number
  closedObservedUSD: number
  closedObservedUSDComplete: boolean
  maxedSnapshots: number
}

export interface QuotaHistoryCumulative {
  sourceID: string
  windowName: string
  committedThrough: number
  observations: number
  cycleBoundaries: number
  firstObservedAt: number | null
  lastObservedAt: number | null
  percentMin: number | null
  percentMax: number | null
  percentLast: number | null
  statusCounts: Record<QuotaEstimateStatus, number>
  rate: StatBlock
  leadMs: StatBlock
  spanMs: StatBlock
  sampleCount: StatBlock
  updatedAt: number
  apiValue?: QuotaHistoryApiValueTotals
}

export interface QuotaHistoryCatalogEntry {
  sourceID: string
  windowName: string
  lastObservedAt: number
  lastPercent: number
  lastResetsAt: number | null
  lastResetEstimated: boolean
  hasCumulative: boolean
  cumulativeThrough: number | null
}

export interface QuotaHistoryMetadata {
  rawRetentionMs: number
  rawSince: number
  pageSize: number
  pointScope: "one source and window per query"
  cumulativeBasis: "lifetime before raw retention; from/to apply to raw points only"
    | "not applicable to closed-window queries"
  /** "windows": from, to and cursor apply to each row's lastObservedAt. */
  rangeAppliesTo: "points" | "windows"
  retentionMaintenance: "folds before every read; batches hourly on record"
    | "closed windows are pruned by age and per-series cap during retention maintenance; a window query never folds or deletes"
  closedRetention?: "bounded"
  closedWindowRetentionMs?: number
  maxClosedWindowsPerSeries?: number
}

export interface QuotaHistoryQuery {
  /** Default "points". "windows" needs sourceID and windowName. */
  kind?: "points" | "windows"
  sourceID?: string
  windowName?: string
  from?: number
  to?: number
  limit?: number
  cursor?: string
  catalogCursor?: string
}

export interface QuotaHistoryResult {
  status: "ok"
  catalog: QuotaHistoryCatalogEntry[]
  points: QuotaHistoryPoint[]
  /** Present only for a kind:"windows" query. */
  windows?: QuotaHistoryWindow[]
  nextCursor: string | null
  nextCatalogCursor: string | null
  cumulative: QuotaHistoryCumulative | null
  metadata: QuotaHistoryMetadata
  /**
   * A read-only, separately labelled fallback for the open window when its live
   * projection is unavailable. It is the current instance's last valid projection
   * when one exists, otherwise a projection of the latest durable matched
   * observation whose only failed threshold was span or delta and whose counts
   * prove pricing, correlation and token coverage. `partial` marks the latter.
   * It is never the mean of closed windows or a closed row's final estimate.
   */
  savedEstimate?: QuotaHistorySavedEstimate
  /**
   * The open window's measured spend from the latest durable head, independent of
   * any projection. Present only for a kind:"windows" query while the head still
   * describes an open instance: a passed reset deadline or a durable closure
   * suppresses it, exactly as the exact-clock checkpoint does. `measuredUSD` is a
   * lower bound when `measuredComplete` is false.
   */
  savedMeasurement?: QuotaHistorySavedMeasurement
}

export interface QuotaHistorySavedMeasurement {
  measuredUSD: number
  measuredSince: number
  measuredComplete: boolean
  /** The durable observation clock this measurement belongs to. */
  observedAt: number
  /** First durable observation of this cycle, not the provider's start time. */
  instanceAnchorAt: number
}

export interface QuotaHistorySavedEstimate {
  basis: "api-equivalent-not-billed"
  projectedFullUSD: number
  observedUSD: number
  quotaDeltaPercent: number
  spanMs: number
  trackingSince: number
  observedAt: number
  records: number
  pricedRecords: number
  unpricedRecords: number
  partialRecords: number
  /** True when the interval is shorter or slower than a full live projection. */
  partial: boolean
  /** The open window's measured spend, when the saved value carried it. */
  measuredUSD?: number
  measuredSince?: number
  measuredComplete?: boolean
}

/**
 * Sum priced records for one source between two observation clocks. Supplied by
 * the caller because only it holds the ledger and the pricing inputs. Returning
 * undefined (or throwing) omits the ledger measurement.
 */
export type QuotaMeasuredBetween = (
  sourceID: string,
  since: number,
  through: number,
  /**
   * Rows covering a superset of `(since, through]`: one scan shared by every
   * window in a read, or the settling scan at a close. When given, no scan runs
   * here; keep only rows after `since`. Only rows from the caller's own
   * `QuotaRecordScan` arrive here.
   */
  scanned?: readonly TokenTelemetryRecord[],
  /** The window being measured, so a multi-family source counts only its family. */
  windowName?: string,
) => Promise<QuotaHistoryMeasured | undefined>

/**
 * Raw ledger rows in `(from, through]`, read-only. Supplied by the caller
 * because only it holds the store. One status read scans once and slices the
 * result per window instead of scanning once per window. `settling` marks a
 * read whose result is saved for good, which must come from storage itself
 * rather than from rows held in memory.
 */
export type QuotaRecordScan = (from: number, through: number, settling?: boolean) => Promise<readonly TokenTelemetryRecord[]>

export type QuotaHistoryQueryResult = QuotaHistoryResult | { status: "unavailable"; reason: "storage-unavailable" }

interface Head {
  sourceID: string
  windowName: string
  lastObservedAt: number
  lastPercent: number
  lastResetsAt: number | null
  lastResetEstimated: boolean
  /** Latest valid projection in this cycle, even if later points cannot project. */
  latestEstimate?: QuotaApiValue
  instanceAnchorAt: number
  currentValue?: QuotaApiValue
  /**
   * A drop that is not yet proven; see QUOTA_DROP_CONFIRM_MS. `percent` and
   * `resetsAt` are its first reading's, `last` the clock of its latest one.
   */
  drop?: { since: number; last: number; percent: number; resetsAt: number | null }
  /**
   * Latest clock of a reading that was held or ignored. A checkpoint may be asked
   * for at it; it is not a recorded observation and no other rule reads it.
   */
  seenAt?: number
}

interface StoredCumulative extends QuotaHistoryCumulative {
  version: 1
}

type Storage = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove?(key: string): Promise<void>
  scan?(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: ReadonlyArray<{ key: string; value: unknown }>
    next?: string
  }>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown, max = MAX_TEXT): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && value.trim() === value

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const nonnegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

const encodeSeries = (sourceID: string, windowName: string) =>
  encodeURIComponent(JSON.stringify([sourceID, windowName]))
const seriesKey = (sourceID: string, windowName: string) => `${SERIES_PREFIX}${encodeSeries(sourceID, windowName)}`
const cumulativeKey = (sourceID: string, windowName: string) => `${CUMULATIVE_PREFIX}${encodeSeries(sourceID, windowName)}`
const pointPrefix = (sourceID: string, windowName: string) => `${POINT_PREFIX}${encodeSeries(sourceID, windowName)}/`
// Fixed width keeps point keys in numeric timestamp order for scan/after.
const pad = (at: number) => String(at).padStart(16, "0")
const pointKey = (sourceID: string, windowName: string, at: number) => `${pointPrefix(sourceID, windowName)}${pad(at)}`
const windowPrefix = (sourceID: string, windowName: string) => `${WINDOW_PREFIX}${encodeSeries(sourceID, windowName)}/`
// Keyed by the last observation in the closed window: one boundary, one key, so a
// retried write after any failure lands on the same row instead of adding another.
const windowKey = (sourceID: string, windowName: string, lastObservedAt: number) =>
  `${windowPrefix(sourceID, windowName)}${pad(lastObservedAt)}`

const emptyStatusCounts = (): Record<QuotaEstimateStatus, number> => ({
  estimated: 0, "insufficient-history": 0, "no-recent-usage": 0, stale: 0, "cutoff-reached": 0,
})
const emptyStat = (): StatBlock => ({ min: null, max: null, sum: 0, count: 0 })

const emptyApiValueTotals = (): QuotaHistoryApiValueTotals => ({
  basis: "closed-reset-segments-only",
  apiValuePoints: 0,
  unpricedApiValuePoints: 0,
  estimatedProjections: 0,
  projectedMinUSD: null,
  projectedMaxUSD: null,
  closedResetSegments: 0,
  closedObservedUSD: 0,
  closedObservedUSDComplete: true,
  maxedSnapshots: 0,
})

function asApiValueTotals(value: unknown): QuotaHistoryApiValueTotals | undefined {
  if (!isRecord(value) || value.basis !== "closed-reset-segments-only") return undefined
  if (!whole(value.apiValuePoints) || !whole(value.unpricedApiValuePoints) ||
    !whole(value.estimatedProjections) || !whole(value.closedResetSegments) ||
    !whole(value.maxedSnapshots) || typeof value.closedObservedUSDComplete !== "boolean") return undefined
  if (!nonnegative(value.closedObservedUSD)) return undefined
  if (!(value.projectedMinUSD === null || nonnegative(value.projectedMinUSD))) return undefined
  if (!(value.projectedMaxUSD === null || nonnegative(value.projectedMaxUSD))) return undefined
  return {
    basis: "closed-reset-segments-only",
    apiValuePoints: value.apiValuePoints,
    unpricedApiValuePoints: value.unpricedApiValuePoints,
    estimatedProjections: value.estimatedProjections,
    projectedMinUSD: value.projectedMinUSD as number | null,
    projectedMaxUSD: value.projectedMaxUSD as number | null,
    closedResetSegments: value.closedResetSegments,
    closedObservedUSD: value.closedObservedUSD,
    closedObservedUSDComplete: value.closedObservedUSDComplete,
    maxedSnapshots: value.maxedSnapshots,
  }
}

function addStat(block: StatBlock, value: number | undefined): void {
  if (value === undefined || !Number.isFinite(value)) return
  block.min = block.min === null ? value : Math.min(block.min, value)
  block.max = block.max === null ? value : Math.max(block.max, value)
  block.sum += value
  block.count += 1
}

function asEstimate(value: unknown): QuotaEstimate | undefined {
  if (!isRecord(value) || !STATUSES.includes(value.status as QuotaEstimateStatus)) return undefined
  if (!nonnegative(value.cutoffPercent) || value.cutoffPercent > 100) return undefined
  if (!whole(value.sampleCount) || !whole(value.spanMs)) return undefined
  const status = value.status as QuotaEstimateStatus
  // The estimator only attaches a rate and a cutoff to a real projection.
  // Anything else is malformed stored data, not a forecast to trust or fold.
  if (value.ratePerMinute !== undefined && !(finite(value.ratePerMinute) && value.ratePerMinute > 0)) return undefined
  if (value.cutoffAt !== undefined && !nonnegative(value.cutoffAt)) return undefined
  if (status === "estimated") {
    if (value.ratePerMinute === undefined || value.cutoffAt === undefined) return undefined
    if (value.sampleCount < 2 || value.spanMs < MIN_ESTIMATE_SPAN_MS) return undefined
  } else if (value.ratePerMinute !== undefined || value.cutoffAt !== undefined) return undefined
  const estimate: QuotaEstimate = {
    status,
    cutoffPercent: value.cutoffPercent,
    sampleCount: value.sampleCount,
    spanMs: value.spanMs,
  }
  if (value.ratePerMinute !== undefined) estimate.ratePerMinute = value.ratePerMinute as number
  if (value.cutoffAt !== undefined) estimate.cutoffAt = value.cutoffAt as number
  return estimate
}

function asPoint(value: unknown): QuotaHistoryPoint | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined
  if (!text(value.sourceID) || !text(value.windowName) || !whole(value.observedAt)) return undefined
  if (!nonnegative(value.percent) || value.percent > 100 || !STATES.includes(value.state as UsageWindowState)) return undefined
  if (!(value.resetsAt === null || whole(value.resetsAt))) return undefined
  if (typeof value.resetEstimated !== "boolean" || typeof value.cycleBoundary !== "boolean") return undefined
  const estimate = asEstimate(value.estimate)
  if (!estimate) return undefined
  const windowName = value.windowName
  // New optional fields never make an otherwise valid quota observation vanish.
  let apiValue = value.apiValue === undefined ? undefined : asQuotaApiValue(value.apiValue, windowName)
  if (apiValue && apiValue.observedAt !== value.observedAt) apiValue = undefined
  let apiValueSnapshots: QuotaApiValueSnapshot[] | undefined
  if (Array.isArray(value.apiValueSnapshots) && value.apiValueSnapshots.length <= MAX_API_VALUE_SNAPSHOTS) {
    const snapshots = value.apiValueSnapshots.map((snapshot) => asQuotaApiValueSnapshot(snapshot, windowName))
    if (snapshots.every((snapshot) => snapshot !== undefined)) apiValueSnapshots = snapshots as QuotaApiValueSnapshot[]
  }
  return {
    version: 1,
    sourceID: value.sourceID,
    windowName: value.windowName,
    observedAt: value.observedAt,
    percent: value.percent,
    state: value.state as UsageWindowState,
    resetsAt: value.resetsAt as number | null,
    resetEstimated: value.resetEstimated,
    cycleBoundary: value.cycleBoundary,
    estimate,
    ...(apiValue === undefined ? {} : { apiValue }),
    ...(apiValueSnapshots === undefined ? {} : { apiValueSnapshots }),
    ...(whole(value.instanceAnchorAt) && value.instanceAnchorAt <= value.observedAt
      ? { instanceAnchorAt: value.instanceAnchorAt } : {}),
  }
}

function asHead(value: unknown): Head | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined
  if (!text(value.sourceID) || !text(value.windowName) || !whole(value.lastObservedAt)) return undefined
  if (!nonnegative(value.lastPercent) || value.lastPercent > 100) return undefined
  if (!(value.lastResetsAt === null || whole(value.lastResetsAt))) return undefined
  if (typeof value.lastResetEstimated !== "boolean") return undefined
  // A damaged estimate only loses the estimate, never the head or the series.
  const latestEstimate = asProjection(value.latestEstimate, value.lastObservedAt, value.windowName)
  const instanceAnchorAt = whole(value.instanceAnchorAt) && value.instanceAnchorAt <= value.lastObservedAt
    ? value.instanceAnchorAt : value.lastObservedAt
  const currentValue = asQuotaApiValue(value.currentValue, value.windowName)
  const drop = value.drop
  return {
    ...(isRecord(drop) && whole(drop.since) && drop.since > value.lastObservedAt &&
      nonnegative(drop.percent) && drop.percent < value.lastPercent &&
      (drop.resetsAt === null || whole(drop.resetsAt))
      ? { drop: {
        since: drop.since, last: whole(drop.last) && drop.last >= drop.since ? drop.last : drop.since,
        percent: drop.percent, resetsAt: drop.resetsAt as number | null,
      } } : {}),
    ...(whole(value.seenAt) ? { seenAt: value.seenAt } : {}),
    sourceID: value.sourceID,
    windowName: value.windowName,
    lastObservedAt: value.lastObservedAt,
    lastPercent: value.lastPercent,
    lastResetsAt: value.lastResetsAt as number | null,
    lastResetEstimated: value.lastResetEstimated,
    ...(latestEstimate === undefined ? {} : { latestEstimate }),
    instanceAnchorAt,
    ...(currentValue?.observedAt === value.lastObservedAt ? { currentValue } : {}),
  }
}

function asProjection(value: unknown, through: number, windowName: string): QuotaApiValue | undefined {
  return quotaValueForWindow(asRecordedProjection(value, through, windowName), windowName)
}

/** Closed rows preserve what was recorded, including projections from before family attribution. */
function asRecordedProjection(value: unknown, through: number, windowName: string): QuotaApiValue | undefined {
  const projection = asQuotaApiValue(value, windowName)
  return projection?.projectionStatus === "estimated" && projection.projectedFullUSD !== null &&
    projection.observedAt <= through ? projection : undefined
}

/**
 * Turn a matched quota/usage observation into a full-window projection. Only a
 * point the tracker rejected before its coverage checks qualifies; the counts
 * must still prove pricing, correlation and token coverage, and the delta must
 * be positive. `projectedFullUSD` is reused when the value already carries one.
 *
 * The partial path is gated by `coverageProven`, which the tracker sets only when
 * every pricing/correlation/token/cache check passed. Legacy points lack it.
 */
function savedEstimateFrom(value: QuotaApiValue, partial: boolean, windowName: string): QuotaHistorySavedEstimate | undefined {
  if (value.observedUSD === null || value.quotaDeltaPercent === null || value.quotaDeltaPercent <= 0) return undefined
  // A partial interval may be shorter or slower than a live projection requires but
  // must clear the fixed proof floor. A full projection clears the live floor for
  // its own window (a long window's live floor is the same 5 min / 0.5).
  const floor = partial
    ? { spanMs: MIN_PROOF_SPAN_MS, deltaPercent: MIN_PROOF_DELTA_PERCENT }
    : quotaValueFloors(windowName)
  if (value.quotaDeltaPercent < floor.deltaPercent || value.spanMs < floor.spanMs) return undefined
  if (value.pricedRecords < 1 || value.unpricedRecords !== 0 || value.partialRecords !== 0) return undefined
  if (value.pricedRecords + value.unpricedRecords !== value.records) return undefined
  const projectedFullUSD = value.projectedFullUSD ?? value.observedUSD * 100 / value.quotaDeltaPercent
  if (!Number.isFinite(projectedFullUSD) || projectedFullUSD < 0) return undefined
  return {
    basis: "api-equivalent-not-billed",
    projectedFullUSD,
    observedUSD: value.observedUSD,
    quotaDeltaPercent: value.quotaDeltaPercent,
    spanMs: value.spanMs,
    trackingSince: value.trackingSince ?? value.observedAt,
    observedAt: value.observedAt,
    records: value.records,
    pricedRecords: value.pricedRecords,
    unpricedRecords: value.unpricedRecords,
    partialRecords: value.partialRecords,
    partial,
    ...(value.measuredUSD === undefined || value.measuredSince === undefined || value.measuredComplete === undefined
      ? {}
      : {
        measuredUSD: value.measuredUSD,
        measuredSince: value.measuredSince,
        measuredComplete: value.measuredComplete,
      }),
  }
}

// A measured total is optional and additive: a malformed one is dropped, and the
// closed row it rode in on keeps every existing figure.
function asMeasured(value: unknown, throughBound: number): QuotaHistoryMeasured | undefined {
  if (!isRecord(value)) return undefined
  if (!nonnegative(value.usd) || !whole(value.pricedRecords) || !whole(value.unpricedRecords) ||
    !whole(value.partialRecords) || typeof value.complete !== "boolean" ||
    !whole(value.since) || !whole(value.through)) return undefined
  if (value.since > value.through || value.through > throughBound) return undefined
  if (value.partialRecords > value.pricedRecords + value.unpricedRecords) return undefined
  if (value.pricedRecords === 0 && value.usd !== 0) return undefined
  if (value.complete && (value.unpricedRecords !== 0 || value.partialRecords !== 0)) return undefined
  return {
    usd: value.usd,
    pricedRecords: value.pricedRecords,
    unpricedRecords: value.unpricedRecords,
    partialRecords: value.partialRecords,
    complete: value.complete,
    since: value.since,
    through: value.through,
  }
}

// A row that contradicts its own evidence is malformed, not a window to trust.
function asWindow(value: unknown): QuotaHistoryWindow | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined
  if (!text(value.sourceID) || !text(value.windowName)) return undefined
  if (!whole(value.lastObservedAt) || !whole(value.nextObservedAt) || value.nextObservedAt <= value.lastObservedAt) return undefined
  if (!nonnegative(value.lastPercent) || value.lastPercent > 100) return undefined
  if (!nonnegative(value.nextPercent) || value.nextPercent > 100) return undefined
  if (!(value.resetsAt === null || whole(value.resetsAt))) return undefined
  if (!(value.nextResetsAt === null || whole(value.nextResetsAt))) return undefined
  if (typeof value.resetEstimated !== "boolean" || typeof value.deadlineCrossed !== "boolean") return undefined
  if (value.deadlineCrossed) {
    if (value.resetsAt === null || value.resetsAt <= value.lastObservedAt || value.resetsAt > value.nextObservedAt) return undefined
  } else if (value.nextPercent >= value.lastPercent) return undefined
  let apiValue = value.apiValue === undefined ? undefined : asQuotaApiValue(value.apiValue, value.windowName)
  if (apiValue && apiValue.observedAt !== value.lastObservedAt) apiValue = undefined
  const finalEstimate = asRecordedProjection(value.finalEstimate, value.lastObservedAt, value.windowName)
  const finalEstimateReason = finalEstimate ? undefined
    : text(value.finalEstimateReason, 160) && !/[\u0000-\u001f\u007f]/.test(value.finalEstimateReason)
      ? value.finalEstimateReason : apiValue?.reason ?? "No estimate recorded"
  const measured = asMeasured(value.measured, value.lastObservedAt)
  return {
    version: 1,
    sourceID: value.sourceID,
    windowName: value.windowName,
    lastObservedAt: value.lastObservedAt,
    nextObservedAt: value.nextObservedAt,
    lastPercent: value.lastPercent,
    nextPercent: value.nextPercent,
    resetsAt: value.resetsAt as number | null,
    resetEstimated: value.resetEstimated,
    nextResetsAt: value.nextResetsAt as number | null,
    deadlineCrossed: value.deadlineCrossed,
    ...(value.confirmed === true ? { confirmed: true as const } : {}),
    unobservedMs: (value.deadlineCrossed && !value.resetEstimated ? value.resetsAt as number : value.nextObservedAt) -
      value.lastObservedAt,
    ...(apiValue === undefined ? {} : { apiValue }),
    ...(finalEstimate === undefined ? {} : { finalEstimate }),
    ...(whole(value.instanceAnchorAt) && value.instanceAnchorAt <= value.lastObservedAt
      ? { instanceAnchorAt: value.instanceAnchorAt } : {}),
    ...(finalEstimateReason === undefined ? {} : { finalEstimateReason }),
    ...(measured === undefined ? {} : { measured }),
  }
}

// Rows saved before the reset-drop threshold closed a window on any rounding dip.
// They stay stored, but are not windows.
function servedWindow(value: unknown): QuotaHistoryWindow | undefined {
  const row = asWindow(value)
  return row && (row.deadlineCrossed || row.lastPercent - row.nextPercent >= RESET_DROP_PERCENT) ? row : undefined
}

const sameDeadline = (left: number | null, right: number | null) =>
  left !== null && right !== null && Math.abs(left - right) <= SAME_DEADLINE_MS

/**
 * Stored closes that conflicting readings produced, keyed by lastObservedAt.
 * They stay stored, but are not windows. Two shapes are provably repeats:
 * a deadline that an earlier close had already replaced comes back and closes
 * again with no more usage than before; or a drop under one deadline lands above
 * zero and the same deadline later closes from at least the old level. The
 * second shape is what a lone stale reading leaves, so it never applies to a
 * `confirmed` row. An early reset to zero under an unchanged deadline matches
 * neither.
 */
function replayedCloses(rows: readonly QuotaHistoryWindow[]): Set<number> {
  const replayed = new Set<number>()
  rows.forEach((row, index) => {
    if (row.deadlineCrossed || row.resetEstimated || row.resetsAt === null) return
    const superseded = rows.slice(0, index).some((earlier) => !earlier.resetEstimated &&
      sameDeadline(earlier.resetsAt, row.resetsAt) && row.lastPercent <= earlier.lastPercent &&
      (earlier.nextResetsAt === null || earlier.nextResetsAt - row.resetsAt! > NEW_DEADLINE_MS))
    const cameBack = row.confirmed !== true && row.nextPercent > 0 && sameDeadline(row.nextResetsAt, row.resetsAt) &&
      rows.slice(index + 1).some((later) => sameDeadline(later.resetsAt, row.resetsAt) &&
        later.lastPercent >= row.lastPercent)
    if (superseded || cameBack) replayed.add(row.lastObservedAt)
  })
  return replayed
}

function asStat(value: unknown): StatBlock | undefined {
  if (!isRecord(value)) return undefined
  if (!(value.min === null || finite(value.min)) || !(value.max === null || finite(value.max))) return undefined
  if (!finite(value.sum) || !whole(value.count)) return undefined
  return { min: value.min as number | null, max: value.max as number | null, sum: value.sum, count: value.count }
}

function asCumulative(value: unknown): QuotaHistoryCumulative | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined
  if (!text(value.sourceID) || !text(value.windowName) || !whole(value.committedThrough)) return undefined
  if (!whole(value.observations) || !whole(value.cycleBoundaries) || !whole(value.updatedAt)) return undefined
  if (!(value.firstObservedAt === null || whole(value.firstObservedAt))) return undefined
  if (!(value.lastObservedAt === null || whole(value.lastObservedAt))) return undefined
  if (!(value.percentMin === null || nonnegative(value.percentMin)) ||
    !(value.percentMax === null || nonnegative(value.percentMax)) ||
    !(value.percentLast === null || nonnegative(value.percentLast))) return undefined
  if (!isRecord(value.statusCounts)) return undefined
  const statusCounts = emptyStatusCounts()
  for (const status of STATUSES) {
    if (!whole(value.statusCounts[status])) return undefined
    statusCounts[status] = value.statusCounts[status] as number
  }
  const rate = asStat(value.rate)
  const leadMs = asStat(value.leadMs)
  const spanMs = asStat(value.spanMs)
  const sampleCount = asStat(value.sampleCount)
  if (!rate || !leadMs || !spanMs || !sampleCount) return undefined
  let apiValue: QuotaHistoryApiValueTotals | undefined
  if (value.apiValue !== undefined) {
    apiValue = asApiValueTotals(value.apiValue)
    if (!apiValue) return undefined
  }
  return {
    sourceID: value.sourceID,
    windowName: value.windowName,
    committedThrough: value.committedThrough,
    observations: value.observations,
    cycleBoundaries: value.cycleBoundaries,
    firstObservedAt: value.firstObservedAt as number | null,
    lastObservedAt: value.lastObservedAt as number | null,
    percentMin: value.percentMin as number | null,
    percentMax: value.percentMax as number | null,
    percentLast: value.percentLast as number | null,
    statusCounts,
    rate, leadMs, spanMs, sampleCount,
    updatedAt: value.updatedAt,
    ...(apiValue === undefined ? {} : { apiValue }),
  }
}

function emptyCumulative(sourceID: string, windowName: string): StoredCumulative {
  return {
    version: 1,
    sourceID,
    windowName,
    committedThrough: 0,
    observations: 0,
    cycleBoundaries: 0,
    firstObservedAt: null,
    lastObservedAt: null,
    percentMin: null,
    percentMax: null,
    percentLast: null,
    statusCounts: emptyStatusCounts(),
    rate: emptyStat(),
    leadMs: emptyStat(),
    spanMs: emptyStat(),
    sampleCount: emptyStat(),
    updatedAt: 0,
    apiValue: emptyApiValueTotals(),
  }
}

// The one place a folded point touches the cumulative row. Money is added only
// once, from the frozen value of a closed reset segment. Max snapshots and
// projected values are coverage statistics, never additive spend.
function addApiValueTotals(row: StoredCumulative, point: QuotaHistoryPoint): void {
  const totals = row.apiValue ?? emptyApiValueTotals()
  row.apiValue = totals
  if (point.apiValue) {
    totals.apiValuePoints += 1
    if (point.apiValue.observedUSD === null) totals.unpricedApiValuePoints += 1
    if (point.apiValue.projectionStatus === "estimated" && point.apiValue.projectedFullUSD !== null) {
      totals.estimatedProjections += 1
      totals.projectedMinUSD = totals.projectedMinUSD === null
        ? point.apiValue.projectedFullUSD : Math.min(totals.projectedMinUSD, point.apiValue.projectedFullUSD)
      totals.projectedMaxUSD = totals.projectedMaxUSD === null
        ? point.apiValue.projectedFullUSD : Math.max(totals.projectedMaxUSD, point.apiValue.projectedFullUSD)
    }
  }
  for (const snapshot of point.apiValueSnapshots ?? []) {
    if (snapshot.event === "maxed") {
      totals.maxedSnapshots += 1
      continue
    }
    totals.closedResetSegments += 1
    // A closed snapshot is only a complete monetary total if the snapshot itself
    // says so. This feature's frozen values are always approximate/incomplete.
    if (!snapshot.value.complete) totals.closedObservedUSDComplete = false
    if (snapshot.value.observedUSD === null) totals.closedObservedUSDComplete = false
    else totals.closedObservedUSD += snapshot.value.observedUSD
  }
}

// The one place a folded point touches the cumulative row.
function addToCumulative(row: StoredCumulative, point: QuotaHistoryPoint): void {
  row.observations += 1
  if (point.cycleBoundary) row.cycleBoundaries += 1
  row.firstObservedAt = row.firstObservedAt === null ? point.observedAt : Math.min(row.firstObservedAt, point.observedAt)
  row.lastObservedAt = row.lastObservedAt === null ? point.observedAt : Math.max(row.lastObservedAt, point.observedAt)
  row.percentMin = row.percentMin === null ? point.percent : Math.min(row.percentMin, point.percent)
  row.percentMax = row.percentMax === null ? point.percent : Math.max(row.percentMax, point.percent)
  row.percentLast = point.percent
  row.statusCounts[point.estimate.status] += 1
  addStat(row.rate, point.estimate.ratePerMinute)
  addStat(row.leadMs, point.estimate.cutoffAt === undefined ? undefined : point.estimate.cutoffAt - point.observedAt)
  addStat(row.spanMs, point.estimate.spanMs)
  addStat(row.sampleCount, point.estimate.sampleCount)
  addApiValueTotals(row, point)
}

export interface QuotaHistoryOptions {
  closedWindowRetentionMs?: number
  maxClosedWindowsPerSeries?: number
  /**
   * Changes whenever an unchanged span could measure differently: raw rows or
   * the settings that price them. Defaults to the raw ledger revision.
   */
  measurementKey?: () => string
}

export class QuotaHistory {
  private readonly storage: Storage
  private readonly clock: () => number
  private readonly measuredBetween?: QuotaMeasuredBetween
  private readonly recordScan?: QuotaRecordScan
  private readonly closedWindowRetentionMs: number
  private readonly maxClosedWindowsPerSeries: number
  private heads = new Map<string, Head>()
  // Last observation clock already valued per series, so a cached clock is seeded once.
  private seeded = new Map<string, number>()
  private pending = Promise.resolve()
  private lastCompactedAt: number | undefined
  // One entry per series; a different anchor or observation clock replaces it.
  private readonly openMeasuredCache = new Map<string, { at: number; key: string; measured: QuotaHistorySavedMeasurement }>()
  private readonly measurementKey: () => string

  constructor(
    storage: Storage,
    now: () => number = Date.now,
    measuredBetween?: QuotaMeasuredBetween,
    recordScan?: QuotaRecordScan,
    options: QuotaHistoryOptions = {},
  ) {
    this.storage = storage
    this.clock = now
    this.measuredBetween = measuredBetween
    this.recordScan = recordScan
    this.closedWindowRetentionMs = Math.max(1, options.closedWindowRetentionMs ?? QUOTA_CLOSED_WINDOW_RETENTION_MS)
    this.measurementKey = options.measurementKey ?? (() => String(rawLedgerRevision()))
    this.maxClosedWindowsPerSeries = Math.max(0, Math.floor(options.maxClosedWindowsPerSeries ?? QUOTA_CLOSED_WINDOWS_MAX_PER_SERIES))
  }

  /**
   * Record the fresh observations in one usage read. Callers must have called
   * `estimates.observe` first: the archived forecast is the one that observation
   * actually produced. `sourceIDs` limits the archive to configured sources.
   */
  record(
    usage: UsageReadResult | undefined,
    estimates: QuotaEstimates,
    now = this.clock(),
    sourceIDs?: ReadonlySet<UsageSourceID>,
    values?: QuotaHistoryValueSource,
  ): Promise<boolean> {
    if (!this.readable()) return Promise.resolve(false)
    return this.serialize(async () => {
      let changed = false
      if (usage?.status === "ok") {
        for (const [rawSourceID, source] of Object.entries(usage.snapshot.sources)) {
          if (!source) continue
          const sourceID = rawSourceID as UsageSourceID
          if (sourceIDs !== undefined && !sourceIDs.has(sourceID)) continue
          const at = freshObservationAt(source, now)
          if (at === undefined) continue
          for (const window of source.windows) {
            if (!text(window.name)) continue
            if (!nonnegative(window.usedPercent) || window.usedPercent > 100) continue
            changed = await this.append(sourceID, window, at, estimates, now, values) || changed
          }
        }
      }
      await this.maybeCompactLocked(now)
      return changed
    })
  }

  /** Fold everything older than the raw retention window. Safe to call directly. */
  compact(now = this.clock()): Promise<void> {
    if (!this.readable()) return Promise.resolve()
    return this.serialize(() => this.compactLocked(now))
  }

  private async readOpenHead(sourceID: string, windowName: string, at?: number) {
    const raw = await this.storage.get(seriesKey(sourceID, windowName))
    const head = asHead(raw)
    if (!head || head.sourceID !== sourceID || head.windowName !== windowName ||
      (at !== undefined && head.lastObservedAt !== at && head.seenAt !== at)) return undefined
    // A close can be durable before its proving point and replacement head.
    if (await this.storage.get(windowKey(sourceID, windowName, head.lastObservedAt)) !== undefined) return undefined
    // Only legacy/damaged anchors need a fallback. Never use an earlier tracker
    // bound to widen a valid cycle into its predecessor.
    const anchor = isRecord(raw) ? raw.instanceAnchorAt : undefined
    const since = whole(anchor) && anchor <= head.lastObservedAt ? anchor
      : head.currentValue?.measuredSince ?? head.currentValue?.trackingSince ?? head.lastObservedAt
    return { head, since }
  }

  // `ledgerKey` is taken before the rows are read, so a write during a scan
  // leaves the result already out of date.
  private async openMeasured(head: Head, since: number, now: number, ledgerKey: string, scan?: () => Promise<readonly TokenTelemetryRecord[]>): Promise<QuotaHistorySavedMeasurement | undefined> {
    const { sourceID, windowName, instanceAnchorAt, lastObservedAt: observedAt } = head
    // A deadline that elapsed between observations leaves an old head until the
    // next observation; do not report that old window's measurement as current.
    if (head.lastResetsAt !== null && observedAt < head.lastResetsAt && head.lastResetsAt <= now) return undefined
    if (this.measuredBetween === undefined) {
      const { measuredUSD, measuredSince, measuredComplete } = quotaValueForWindow(head.currentValue, windowName) ?? {}
      return measuredUSD === undefined || measuredSince === undefined || measuredComplete === undefined ? undefined
        : { measuredUSD, measuredSince, measuredComplete, observedAt, instanceAnchorAt }
    }
    // One observation is not a span: there is nothing to sum and no scan to run.
    if (since >= observedAt) return undefined
    const key = seriesKey(sourceID, windowName)
    const cached = this.openMeasuredCache.get(key)
    if (cached && cached.measured.instanceAnchorAt === instanceAnchorAt && cached.measured.observedAt === observedAt &&
      cached.measured.measuredSince === since && cached.key === ledgerKey &&
      now >= cached.at && now - cached.at < OPEN_MEASURED_MAX_AGE_MS) {
      return cached.measured
    }
    this.openMeasuredCache.delete(key)
    try {
      // The scan is only run on a miss, so a fully cached batch scans nothing.
      const rows = scan === undefined ? undefined : await scan()
      const found = asMeasured(rows === undefined
        ? await this.measuredBetween(sourceID, since, observedAt, undefined, windowName)
        : await this.measuredBetween(sourceID, since, observedAt, rows, windowName), observedAt)
      if (!found || found.since !== since || found.through !== observedAt) return undefined
      // ponytail: a raw range cannot distinguish idle time from rows lost to
      // retention, removeProject or removeUnlisted. Proving coverage would need
      // ledger coverage metadata; even nonempty ranges are lower bounds today.
      const measured = { measuredUSD: found.usd, measuredSince: since, measuredComplete: false, observedAt, instanceAnchorAt }
      this.openMeasuredCache.set(key, { at: now, key: ledgerKey, measured })
      return measured
    } catch {
      return undefined
    }
  }

  private async checkpointOf(head: Head, since: number, at: number, now: number, ledgerKey: string, scan?: () => Promise<readonly TokenTelemetryRecord[]>): Promise<QuotaCurrentCheckpoint> {
    const current = quotaValueForWindow(head.currentValue, head.windowName)
    let apiValue = current
    if (current && this.measuredBetween !== undefined) {
      // Never fall back to segment carry if the ledger read fails; keep the
      // rest of the durable value, including its independent projection.
      const { measuredUSD: _usd, measuredSince: _since, measuredComplete: _complete, ...value } = current
      const measured = await this.openMeasured(head, since, now, ledgerKey, scan)
      apiValue = measured ? {
        ...value, measuredUSD: measured.measuredUSD,
        measuredSince: measured.measuredSince, measuredComplete: measured.measuredComplete,
      } : value
    }
    return {
      instanceAnchorAt: head.instanceAnchorAt, observedAt: at,
      ...(apiValue === undefined ? {} : { apiValue }),
    }
  }

  /**
   * Exact-clock, read-only durable head view. Never repairs, seeds, folds or writes.
   * A one-window batch: production uses `checkpointBatches`; this stays a thin
   * delegate so there is a single implementation to keep correct.
   */
  currentCheckpoint(sourceID: string, windowName: string, at: number): Promise<QuotaCurrentCheckpoint | undefined> {
    return this.currentCheckpoints(sourceID, [windowName], at).then((found) => found.get(windowName))
  }

  /**
   * Every open window of one source at one observation clock. A one-source
   * `checkpointBatches`.
   */
  currentCheckpoints(sourceID: string, windowNames: readonly string[], at: number): Promise<Map<string, QuotaCurrentCheckpoint>> {
    return this.checkpointBatches([{ sourceID, windowNames, at }]).then(([found]) => found!)
  }

  /**
   * The open windows of several sources, one result per request. The raw ledger
   * is scanned at most once, from the earliest `since` through the latest
   * clock; each window keeps its own range, so its measured figures are
   * unchanged.
   */
  checkpointBatches(
    requests: readonly { sourceID: string; windowNames: readonly string[]; at: number }[],
  ): Promise<Map<string, QuotaCurrentCheckpoint>[]> {
    return this.serialize(async () => {
      const results = requests.map(() => new Map<string, QuotaCurrentCheckpoint>())
      // Per window: one unreadable head or failed read loses only that window,
      // which keeps the caller on its live value.
      const open: { index: number; name: string; head: Head; since: number; at: number }[] = []
      for (const [index, { sourceID, windowNames, at }] of requests.entries()) {
        for (const name of windowNames) {
          try {
            const found = await this.readOpenHead(sourceID, name, at)
            if (found) open.push({ index, name, at, ...found })
          } catch { /* this window only */ }
        }
      }
      const now = this.clock()
      const ledgerKey = this.measurementKey()
      // One scan per call, and none at all when every window is still cached.
      let shared: Promise<readonly TokenTelemetryRecord[]> | undefined
      const scan = this.recordScan === undefined ? undefined : () =>
        (shared ??= this.recordScan!(Math.min(...open.map((item) => item.since)), Math.max(...open.map((item) => item.at))))
      for (const { index, name, head, since, at } of open) {
        try {
          results[index]!.set(name, await this.checkpointOf(head, since, at, now, ledgerKey, open.length > 1 ? scan : undefined))
        } catch { /* this window only */ }
      }
      return results
    })
  }

  /**
   * The open window's saved fallback. The current instance's last valid
   * projection wins; otherwise the latest durable observation is projected only
   * when the live tracker rejected it before its coverage checks and its counts
   * are clean. Read-only and bounded: one head read, no scan.
   */
  private async savedEstimateFor(sourceID: string, windowName: string, now: number): Promise<QuotaHistorySavedEstimate | undefined> {
    try {
      const head = asHead(await this.storage.get(seriesKey(sourceID, windowName)))
      if (!head || head.sourceID !== sourceID || head.windowName !== windowName) return undefined
      // A known reset deadline that has passed means this head may describe a
      // closed window that no new observation has replaced yet. Suppress until
      // a read archives the new cycle, whether or not the source is fresh.
      if (head.lastResetsAt !== null && head.lastObservedAt < head.lastResetsAt && head.lastResetsAt <= now) return undefined
      // Any value at the head's closure key means this instance already closed,
      // even if the head write that follows it has not landed yet. A stale head
      // must not let a projection escape from a durably closed window.
      if (await this.storage.get(windowKey(sourceID, windowName, head.lastObservedAt)) !== undefined) return undefined
      const current = quotaValueForWindow(head.currentValue, windowName)
      // Legacy heads may have carried a projection across a basis change.
      if (head.currentValue?.reason === VALUE_REASON_BASIS) return undefined
      // Independent of live freshness: a stale or unavailable live value does not
      // hide a matched saved one. The UI decides which figure to show.
      if (head.latestEstimate) return savedEstimateFrom(head.latestEstimate, false, windowName)
      // Counts alone are not proof: only a value written with positive coverage
      // proof (all checks passed except span/delta) qualifies. Legacy points never do.
      if (!current || current.coverageProven !== true) return undefined
      return savedEstimateFrom(current, true, windowName)
    } catch {
      return undefined
    }
  }

  private async savedMeasurementFor(sourceID: string, windowName: string, now: number): Promise<QuotaHistorySavedMeasurement | undefined> {
    try {
      const open = await this.readOpenHead(sourceID, windowName)
      const measured = open && await this.openMeasured(open.head, open.since, now, this.measurementKey())
      return measured && { ...measured }
    } catch {
      return undefined
    }
  }

  /** Paginated raw points for one series, plus the folded lifetime summary. */
  query(input: QuotaHistoryQuery = {}): Promise<QuotaHistoryQueryResult> {
    if (!this.readable()) return Promise.resolve({ status: "unavailable", reason: "storage-unavailable" })
    return this.serialize(async () => {
      const now = this.clock()
      const limit = Math.min(QUOTA_HISTORY_MAX_PAGE, Math.max(1, Math.floor(input.limit ?? QUOTA_HISTORY_DEFAULT_LIMIT)))
      if (input.kind === "windows") {
        // Closed windows are never folded, so this read does no maintenance and
        // cannot fail because of it. It needs exactly one series.
        if (input.sourceID === undefined || input.windowName === undefined) {
          return { status: "unavailable", reason: "storage-unavailable" }
        }
        try {
          const rows = await this.windowRows(input.sourceID, input.windowName, input, limit)
          const page = rows.length > limit ? rows.slice(0, limit) : rows
          const savedEstimate = await this.savedEstimateFor(input.sourceID, input.windowName, now)
          const savedMeasurement = await this.savedMeasurementFor(input.sourceID, input.windowName, now)
          return {
            status: "ok", catalog: [], points: [], windows: page,
            nextCursor: rows.length > limit && page.length > 0 ? String(page[page.length - 1].lastObservedAt) : null,
            nextCatalogCursor: null, cumulative: null,
            ...(savedEstimate === undefined ? {} : { savedEstimate }),
            ...(savedMeasurement === undefined ? {} : { savedMeasurement }),
            metadata: {
              rawRetentionMs: QUOTA_HISTORY_RETENTION_MS,
              rawSince: now - QUOTA_HISTORY_RETENTION_MS,
              pageSize: limit,
              pointScope: "one source and window per query",
              cumulativeBasis: "not applicable to closed-window queries",
              rangeAppliesTo: "windows",
              retentionMaintenance: "closed windows are pruned by age and per-series cap during retention maintenance; a window query never folds or deletes",
              closedRetention: "bounded",
              closedWindowRetentionMs: this.closedWindowRetentionMs,
              maxClosedWindowsPerSeries: this.maxClosedWindowsPerSeries,
            },
          }
        } catch {
          return { status: "unavailable", reason: "storage-unavailable" }
        }
      }
      // A read is a retention boundary: never return a raw point older than the
      // advertised window because an hourly batch has not run yet. Fold failures
      // are answered as unavailable, never by treating a checkpoint as absent.
      try {
        await this.compactLocked(now)
        this.lastCompactedAt = now
      } catch {
        return { status: "unavailable", reason: "storage-unavailable" }
      }
      const metadata: QuotaHistoryMetadata = {
        rawRetentionMs: QUOTA_HISTORY_RETENTION_MS,
        rawSince: now - QUOTA_HISTORY_RETENTION_MS,
        pageSize: limit,
        pointScope: "one source and window per query",
        cumulativeBasis: "lifetime before raw retention; from/to apply to raw points only",
        rangeAppliesTo: "points",
        retentionMaintenance: "folds before every read; batches hourly on record",
      }
      if (input.sourceID === undefined || input.windowName === undefined) {
        const page = await this.catalogPage(input.catalogCursor, limit)
        return {
          status: "ok", catalog: page.catalog, points: [], nextCursor: null,
          nextCatalogCursor: page.nextCatalogCursor, cumulative: null, metadata,
        }
      }
      const cumulative = await this.loadCumulative(input.sourceID, input.windowName)
        .catch(() => undefined)
      if (cumulative === undefined) return { status: "unavailable", reason: "storage-unavailable" }
      const points = await this.pageRows(
        pointPrefix(input.sourceID, input.windowName), asPoint,
        (point) => pointKey(point.sourceID, point.windowName, point.observedAt),
        (point) => point.observedAt, input, limit,
      )
      const page = points.length > limit ? points.slice(0, limit) : points
      const nextCursor = points.length > limit && page.length > 0
        ? String(page[page.length - 1].observedAt)
        : null
      const savedEstimate = await this.savedEstimateFor(input.sourceID, input.windowName, now)
      return {
        status: "ok", catalog: [], points: page, nextCursor,
        nextCatalogCursor: null, cumulative, metadata,
        ...(savedEstimate === undefined ? {} : { savedEstimate }),
      }
    })
  }

  /**
   * Raw points of one series, oldest first, for the on-demand model-rate
   * analysis. Read-only: no fold, no repair, no write. When a dense series
   * exceeds QUOTA_MODEL_RATES_MAX_POINTS, the newest points win, because the
   * analysis is about the recent plan, not the oldest retained rows. Undefined
   * when the storage cannot be scanned, so the caller can report it unavailable
   * rather than show an empty analysis.
   */
  pointsFor(sourceID: string, windowName: string): Promise<QuotaHistoryPoint[] | undefined> {
    if (!this.readable()) return Promise.resolve(undefined)
    return this.serialize(async () => {
      try {
        const points: QuotaHistoryPoint[] = []
        const prefix = pointPrefix(sourceID, windowName)
        let after: string | undefined
        while (true) {
          const page = await this.scanPage(prefix, after)
          for (const entry of page.entries) {
            const point = asPoint(entry.value)
            if (!point || entry.key !== pointKey(point.sourceID, point.windowName, point.observedAt)) continue
            if (point.sourceID !== sourceID || point.windowName !== windowName) continue
            points.push(point)
          }
          if (points.length > QUOTA_MODEL_RATES_MAX_POINTS) {
            points.splice(0, points.length - QUOTA_MODEL_RATES_MAX_POINTS)
          }
          if (!page.next || page.next === after) break
          after = page.next
          await yieldToHost()
        }
        return points.sort((left, right) => left.observedAt - right.observedAt)
      } catch {
        return undefined
      }
    })
  }

  private readable(): boolean {
    return typeof this.storage.scan === "function" && typeof this.storage.remove === "function"
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.pending.catch(() => {}).then(operation)
    this.pending = task.then(() => {}, () => {})
    return task
  }

  /**
   * Up to limit + 1 served closed rows, oldest first. A replay is only visible
   * against its neighbours, so the whole series (bounded by retention) is read.
   */
  private async windowRows(
    sourceID: string, windowName: string, input: QuotaHistoryQuery, limit: number,
  ): Promise<QuotaHistoryWindow[]> {
    const rows = (await this.scanAll(windowPrefix(sourceID, windowName))).flatMap((entry) => {
      const row = servedWindow(entry.value)
      return row && entry.key === windowKey(row.sourceID, row.windowName, row.lastObservedAt) ? [row] : []
    }).sort((left, right) => left.lastObservedAt - right.lastObservedAt)
    const replayed = replayedCloses(rows)
    const cursor = input.cursor === undefined ? undefined : Number(input.cursor)
    return rows.filter((row) => !replayed.has(row.lastObservedAt) &&
      (cursor === undefined || row.lastObservedAt > cursor) &&
      (input.from === undefined || row.lastObservedAt >= input.from) &&
      (input.to === undefined || row.lastObservedAt <= input.to)).slice(0, limit + 1)
  }

  /**
   * One bounded page of rows under a series prefix, ordered by their padded
   * timestamp key. Collects limit + 1 so the caller knows whether another page
   * exists. A malformed row, or one whose key does not match its content, is
   * skipped, never deleted.
   */
  private async pageRows<T>(
    prefix: string,
    parse: (value: unknown) => T | undefined,
    keyOf: (row: T) => string,
    atOf: (row: T) => number,
    input: QuotaHistoryQuery,
    limit: number,
  ): Promise<T[]> {
    const collected: T[] = []
    const cursor = input.cursor === undefined ? undefined : Number(input.cursor)
    let after = cursor !== undefined
      ? prefix + pad(cursor)
      : input.from !== undefined && input.from > 0 ? prefix + pad(input.from - 1) : undefined
    let exhausted = false
    while (!exhausted && collected.length <= limit) {
      const page = await this.scanPage(prefix, after)
      for (const entry of page.entries) {
        const row = parse(entry.value)
        if (row === undefined || entry.key !== keyOf(row)) continue
        const at = atOf(row)
        if (input.from !== undefined && at < input.from) continue
        if (input.to !== undefined && at > input.to) { exhausted = true; break }
        collected.push(row)
        if (collected.length > limit) { exhausted = true; break }
      }
      if (!exhausted) {
        if (!page.next || page.next === after) exhausted = true
        else {
          after = page.next
          await yieldToHost()
        }
      }
    }
    return collected
  }

  /** Read-only catalog view: an unreadable or malformed row only hides the fold summary. */
  private async readCumulative(sourceID: string, windowName: string): Promise<QuotaHistoryCumulative | null> {
    try {
      const value = await this.storage.get(cumulativeKey(sourceID, windowName))
      return value === undefined ? null : this.parseCumulative(value, sourceID, windowName)
    } catch {
      return null
    }
  }

  /**
   * Compaction view: a read failure or malformed/mismatched checkpoint aborts the
   * fold. Destructive work must never run as if the checkpoint were absent.
   */
  private async loadCumulative(sourceID: string, windowName: string): Promise<QuotaHistoryCumulative | null> {
    const value = await this.storage.get(cumulativeKey(sourceID, windowName))
    if (value === undefined) return null
    const row = this.parseCumulative(value, sourceID, windowName)
    if (!row) throw new Error("Quota history cumulative row is malformed")
    return row
  }

  private parseCumulative(value: unknown, sourceID: string, windowName: string): QuotaHistoryCumulative | null {
    const row = asCumulative(value)
    if (!row || row.sourceID !== sourceID || row.windowName !== windowName) return null
    return row
  }

  private async catalogPage(
    cursor: string | undefined,
    limit: number,
  ): Promise<{ catalog: QuotaHistoryCatalogEntry[]; nextCatalogCursor: string | null }> {
    const heads = (await this.scanHeads())
      .sort((left, right) => {
        const a = encodeSeries(left.head.sourceID, left.head.windowName)
        const b = encodeSeries(right.head.sourceID, right.head.windowName)
        return a < b ? -1 : a > b ? 1 : 0
      })
    const ordered = cursor === undefined
      ? heads
      : heads.filter(({ head }) => encodeSeries(head.sourceID, head.windowName) > cursor)
    const page = ordered.slice(0, limit)
    const catalog: QuotaHistoryCatalogEntry[] = []
    for (const { head } of page) {
      const cumulative = await this.readCumulative(head.sourceID, head.windowName)
      catalog.push({
        sourceID: head.sourceID,
        windowName: head.windowName,
        lastObservedAt: head.lastObservedAt,
        lastPercent: head.lastPercent,
        lastResetsAt: head.lastResetsAt,
        lastResetEstimated: head.lastResetEstimated,
        hasCumulative: cumulative !== null,
        cumulativeThrough: cumulative?.committedThrough ?? null,
      })
    }
    const nextCatalogCursor = ordered.length > page.length && page.length > 0
      ? encodeSeries(page[page.length - 1].head.sourceID, page[page.length - 1].head.windowName)
      : null
    return { catalog, nextCatalogCursor }
  }

  // Plugin instances share storage, so one series is recorded by one at a time,
  // always from the stored head: a cached one could be behind another instance.
  private append(
    sourceID: UsageSourceID,
    window: UsageWindow,
    at: number,
    estimates: QuotaEstimates,
    now: number,
    values?: QuotaHistoryValueSource,
  ): Promise<boolean> {
    return exclusive(seriesKey(sourceID, window.name), () =>
      this.appendLocked(sourceID, window, at, estimates, now, values))
  }

  private async appendLocked(
    sourceID: UsageSourceID,
    window: UsageWindow,
    at: number,
    estimates: QuotaEstimates,
    now: number,
    values?: QuotaHistoryValueSource,
  ): Promise<boolean> {
    const windowName = window.name
    const key = seriesKey(sourceID, windowName)
    let head = asHead(await this.storage.get(key))
    if (head) this.heads.set(key, head)
    else this.heads.delete(key)
    // An out-of-order read is one older observation, not a new point.
    if (head !== undefined && at < head.lastObservedAt) return false
    // A cached snapshot re-reports the same clock: never a new point, but after a
    // restart this is the first time this process sees the observation, so the
    // tracker must still be seeded or the live value would read "not tracked yet".
    if (head !== undefined && at === head.lastObservedAt) {
      await this.seedObservation(sourceID, windowName, at, key, values)
      return false
    }

    // A crash between the point write and the head write leaves the original
    // point behind. Repair the head from the newest written point before a newer
    // observation, so a boundary is not replayed against stale metadata.
    head = await this.repairHead(sourceID, windowName, head, at, key, values)

    const existing = await this.existingPoint(sourceID, windowName, at)
    if (existing !== undefined) {
      if (existing.apiValue !== undefined) values?.recover?.(sourceID, windowName, { ...existing, apiValue: existing.apiValue })
      const recovered = this.headFromPoint(existing, head)
      await this.storage.set(key, { version: 1, ...recovered })
      this.heads.set(key, recovered)
      // The point survived a crash (or predates apiValue); value it now so the
      // tracker commits this observation instead of waiting for the next one.
      await this.seedObservation(sourceID, windowName, at, key, values)
      return false
    }

    const percent = window.usedPercent as number
    const resetsAt = window.resetsAt ?? null
    // How far this reading's deadline is past the head's; unknown is 0.
    const deadlineShift = head === undefined || head.lastResetsAt === null || resetsAt === null ||
      head.lastResetEstimated || window.resetEstimated === true ? 0 : resetsAt - head.lastResetsAt
    // A reading from a cycle the head has already left is a stale replay. Only
    // while the head's cycle is still being read (held readings count, ignored
    // ones do not), so a wrong head cannot wedge the series.
    if (head !== undefined && deadlineShift < -NEW_DEADLINE_MS &&
      at - (head.drop?.last ?? head.lastObservedAt) < QUOTA_DROP_CONFIRM_MS) {
      await this.markSeen(key, head, at)
      return false
    }
    // The stable series is source + window. A cycle boundary needs a real
    // percentage drop, the single observation that crosses the previous reset
    // deadline, or a durable closure the caller already recorded. A one-point
    // drop is rounding or a rolling window ageing out, never a boundary: the same
    // hysteresis the tracker applies, so the two cannot disagree and zero spans.
    const crossedReset = head !== undefined && head.lastResetsAt !== null &&
      head.lastObservedAt < head.lastResetsAt && head.lastResetsAt <= at
    const natural = head !== undefined && (head.lastPercent - percent >= RESET_DROP_PERCENT || crossedReset)
    const estimate = estimates.estimate(sourceID, window, now)
    if (!estimate) return false

    // A closed window is durable before the point that proves it, and that point
    // is durable before the head. A row already stored at the previous head's key
    // is a closure that happened (the observation proving it may never have become
    // a point): the next durable point is the first of the new cycle, and the row
    // is never rewritten. This must come after the out-of-order, same-clock and
    // existing-point exits above: those never close a window.
    let pending = false
    if (head !== undefined) {
      const closure = await this.closure(head, at)
      if (closure === "older") return false
      pending = closure === "pending"
    }
    const cycleBoundary = natural || pending
    // A drop from a known deadline that neither a crossed nor a later deadline
    // explains waits for a second low reading. Only a reading that is no longer
    // a drop of RESET_DROP_PERCENT from the head cancels the wait, and a crossed
    // or later deadline ends it with a close at once. No point is recorded while
    // it waits. A window that reports no deadline has nothing to compare and
    // closes at once.
    let drop: Head["drop"]
    if (head !== undefined && natural && !pending && !crossedReset && head.lastResetsAt !== null &&
      deadlineShift <= NEW_DEADLINE_MS) {
      const held = head.drop ?? { since: at, last: at, percent, resetsAt }
      if (at - held.since < QUOTA_DROP_CONFIRM_MS) {
        await this.markSeen(key, head, at, { ...held, last: Math.max(held.last, at) })
        return false
      }
      drop = held
    }
    // The new cycle began at the first low reading, not at the one confirming it.
    const startedAt = drop?.since ?? at
    // The previous durable point can hold a projection the head never saw (a seed
    // enriched it afterwards). A failed read only matters when it would freeze a
    // new row, because that row must not be built from a guess.
    const previous = head === undefined ? undefined : await this.previousPoint(head, natural && !pending)
    const settledHead = head === undefined ? undefined : this.withProjection(head, previous)
    // Value after the closure is known so the tracker closes its own segment too.
    const prepared = values?.valueFor(sourceID, windowName, at, { boundary: cycleBoundary })
    const point: QuotaHistoryPoint = {
      version: 1,
      sourceID,
      windowName,
      observedAt: at,
      percent,
      state: window.state,
      resetsAt: window.resetsAt ?? null,
      resetEstimated: window.resetEstimated === true,
      cycleBoundary,
      instanceAnchorAt: cycleBoundary ? startedAt : head?.instanceAnchorAt ?? at,
      estimate,
      ...(prepared === undefined ? {} : { apiValue: prepared.apiValue }),
      ...(prepared?.apiValueSnapshots?.length ? { apiValueSnapshots: prepared.apiValueSnapshots } : {}),
    }
    if (natural && !pending && settledHead !== undefined) {
      const next = drop === undefined ? point
        : { observedAt: drop.since, percent: drop.percent, resetsAt: drop.resetsAt }
      await this.settleWindow(settledHead, previous, next, crossedReset, drop !== undefined)
    }
    const next = this.headFromPoint(point, settledHead)
    // Point first, head second: a crash between the two leaves the point behind,
    // and the next attempt reuses it and recovers the head from it.
    await this.storage.set(pointKey(sourceID, windowName, at), point)
    await this.storage.set(key, {
      version: 1, ...next,
    })
    this.heads.set(key, next)
    prepared?.commit()
    if (prepared !== undefined) this.seeded.set(key, at)
    return true
  }

  /**
   * Keep the clock of a held or ignored reading (and the hold it belongs to) on
   * the head, leaving everything it records as observed untouched.
   */
  private async markSeen(key: string, head: Head, at: number, drop = head.drop): Promise<void> {
    const seenAt = Math.max(head.seenAt ?? at, at)
    if (seenAt === head.seenAt && drop?.last === head.drop?.last) return
    const next = { ...head, ...(drop === undefined ? {} : { drop }), seenAt }
    await this.storage.set(key, { version: 1, ...next })
    this.heads.set(key, next)
  }

  /**
   * Value an observation that is already archived (same clock after a restart, or
   * a point that survived a crash). The tracker is committed so the live window
   * has a value; existing point money stays frozen. The head checkpoints that
   * durable value before status can display it. Recovery never resumes aggregation.
   */
  private async seedObservation(
    sourceID: UsageSourceID,
    windowName: string,
    at: number,
    key: string,
    values?: QuotaHistoryValueSource,
  ): Promise<void> {
    if (values === undefined || this.seeded.get(key) === at) return
    const prepared = values.valueFor(sourceID, windowName, at, { seed: true })
    // No plan for this read: leave it unseeded so a later read retries.
    if (prepared === undefined) return
    const pointAt = pointKey(sourceID, windowName, at)
    let checkpointed = false
    try {
      const head = this.heads.get(key)
      const headValue = quotaValueForWindow(head?.currentValue, windowName)
      // Upgrade only the head: a legacy point stays frozen at the attribution
      // it was written with, even if it had no value at all.
      const replacesLegacy = head?.currentValue !== undefined && headValue === undefined
      const raw = replacesLegacy ? undefined : await this.storage.get(pointAt)
      const stored = asPoint(raw)
      let current = headValue
      if (isRecord(raw) && raw.apiValue === undefined && stored !== undefined &&
        stored.sourceID === sourceID && stored.windowName === windowName && stored.observedAt === at) {
        const enriched = {
          ...stored,
          instanceAnchorAt: stored.instanceAnchorAt ?? head?.instanceAnchorAt ?? at,
          apiValue: headValue ?? prepared.apiValue,
          ...(prepared.apiValueSnapshots?.length ? { apiValueSnapshots: prepared.apiValueSnapshots } : {}),
        }
        await this.storage.set(pointAt, enriched)
        current = enriched.apiValue
      } else if (stored?.sourceID === sourceID && stored.windowName === windowName && stored.observedAt === at) {
        current = quotaValueForWindow(stored.apiValue, windowName) ?? current
      }
      if (head && head.lastObservedAt === at) {
        // A compacted legacy point may be gone: publish an honest seed outcome,
        // not a projection reconstructed from an empty post-restart token buffer.
        current ??= prepared.apiValue
        if (headValue === undefined) {
          const next = { ...head, currentValue: current,
            ...(asProjection(current, at, windowName) ? { latestEstimate: current } : {}) }
          await this.storage.set(key, { version: 1, ...next })
          this.heads.set(key, next)
        }
        checkpointed = true
      }
    } catch {
      // Do not mark seeded: retry the checkpoint on a later same-clock read.
      // Status reads storage, so an unpersisted computed value cannot look durable.
    }
    prepared.commit()
    if (checkpointed) this.seeded.set(key, at)
  }

  /**
   * A head rebuilt from a surviving point. `prior` is the head it replaces: its
   * latest projection carries forward inside one cycle, never across a boundary.
   */
  private headFromPoint(point: QuotaHistoryPoint, prior?: Head): Head {
    // A pricing/mapping change reanchors the span on a different basis, so the
    // earlier projection is not carried into the new one. This is reason-based: a
    // point with no value at all cannot show a basis change, and keeps the carry.
    const basisChanged = point.apiValue?.reason === VALUE_REASON_BASIS
    const latestEstimate = asProjection(point.apiValue, point.observedAt, point.windowName) ??
      (point.cycleBoundary || basisChanged ? undefined : prior?.latestEstimate)
    return {
      sourceID: point.sourceID,
      windowName: point.windowName,
      lastObservedAt: point.observedAt,
      lastPercent: point.percent,
      lastResetsAt: point.resetsAt,
      lastResetEstimated: point.resetEstimated,
      instanceAnchorAt: point.instanceAnchorAt ?? (point.cycleBoundary ? point.observedAt : prior?.instanceAnchorAt ?? point.observedAt),
      ...(point.apiValue === undefined ? {} : { currentValue: point.apiValue }),
      ...(latestEstimate === undefined ? {} : { latestEstimate }),
      // Another reader may still be showing the clock it was ignored at.
      ...(point.cycleBoundary || prior?.seenAt === undefined ? {} : { seenAt: prior.seenAt }),
    }
  }

  /**
   * Whether the previous head's closure was already stored. ANY value at that key
   * counts, whatever its content: a damaged row is never overwritten and never
   * wedges the series, it only means that window closed. A failed read aborts, so
   * a transient failure cannot be mistaken for "no closure". Only a valid row for
   * this head can declare the observation older than the one that closed it.
   */
  private async closure(head: Head, at: number): Promise<"none" | "pending" | "older"> {
    const raw = await this.storage.get(windowKey(head.sourceID, head.windowName, head.lastObservedAt))
    if (raw === undefined) return "none"
    const row = asWindow(raw)
    return row !== undefined && row.sourceID === head.sourceID && row.windowName === head.windowName &&
      row.lastObservedAt === head.lastObservedAt && at < row.nextObservedAt ? "older" : "pending"
  }

  /** The durable point behind `head`, or undefined when absent, malformed or (non-strict) unreadable. */
  private async previousPoint(head: Head, strict: boolean): Promise<QuotaHistoryPoint | undefined> {
    let raw: unknown
    try {
      raw = await this.storage.get(pointKey(head.sourceID, head.windowName, head.lastObservedAt))
    } catch (error) {
      if (strict) throw error
      return undefined
    }
    const point = asPoint(raw)
    return point !== undefined && point.sourceID === head.sourceID && point.windowName === head.windowName &&
      point.observedAt === head.lastObservedAt ? point : undefined
  }

  /** The head's latest valid projection, or the newer one its durable point carries. */
  private withProjection(head: Head, previous: QuotaHistoryPoint | undefined): Head {
    const projected = asProjection(previous?.apiValue, head.lastObservedAt, head.windowName)
    return projected === undefined ? head : { ...head, latestEstimate: projected }
  }

  /**
   * Freeze the previous durable observation before advancing its point/head.
   * An unreadable store aborts (the caller read the point strictly); a missing or
   * malformed previous point leaves its value absent, because a missing value is
   * not zero. The row is never rewritten once stored.
   */
  private async settleWindow(
    head: Head,
    previous: QuotaHistoryPoint | undefined,
    point: Pick<QuotaHistoryPoint, "observedAt" | "percent" | "resetsAt">,
    deadlineCrossed: boolean,
    confirmed: boolean,
  ): Promise<void> {
    const key = windowKey(head.sourceID, head.windowName, head.lastObservedAt)
    const apiValue = quotaValueForWindow(previous?.apiValue, head.windowName)
    const finalEstimate = head.latestEstimate
    const finalEstimateReason = apiValue?.reason ?? quotaValueForWindow(head.currentValue, head.windowName)?.reason
    // The ledger is authoritative for the window's own span: sum what was
    // actually observed. Any failure just omits the field; the row is still frozen.
    let measured: QuotaHistoryMeasured | undefined
    if (this.measuredBetween !== undefined) {
      try {
        // This figure is kept for good, so ask the scan to read the store itself.
        const rows = await this.recordScan?.(head.instanceAnchorAt, head.lastObservedAt, true)
        measured = asMeasured(
          await this.measuredBetween(head.sourceID, head.instanceAnchorAt, head.lastObservedAt, rows, head.windowName),
          head.lastObservedAt,
        )
      } catch {
        measured = undefined
      }
    }
    // A live value that never measured the whole window (late reset, restart, gap)
    // also makes the ledger total a lower bound: the start it could not see is
    // absent from the ledger range too.
    if (measured !== undefined && measured.complete &&
      (head.currentValue?.measuredComplete === false || previous?.apiValue?.measuredComplete === false)) {
      measured = { ...measured, complete: false }
    }
    const row: QuotaHistoryWindow = {
      version: 1,
      sourceID: head.sourceID,
      windowName: head.windowName,
      lastObservedAt: head.lastObservedAt,
      nextObservedAt: point.observedAt,
      lastPercent: head.lastPercent,
      nextPercent: point.percent,
      resetsAt: head.lastResetsAt,
      resetEstimated: head.lastResetEstimated,
      nextResetsAt: point.resetsAt,
      deadlineCrossed,
      ...(confirmed ? { confirmed: true as const } : {}),
      instanceAnchorAt: head.instanceAnchorAt,
      ...(apiValue === undefined ? {} : { apiValue }),
      ...(finalEstimate === undefined ? {} : { finalEstimate }),
      ...(finalEstimate === undefined ? { finalEstimateReason: finalEstimateReason ?? "No estimate recorded" } : {}),
      ...(measured === undefined ? {} : { measured }),
    }
    await this.storage.set(key, row)
  }

  /** Recover from the newest point already written for this series before `at`. */
  private async repairHead(
    sourceID: string,
    windowName: string,
    head: Head | undefined,
    at: number,
    key: string,
    values?: QuotaHistoryValueSource,
  ): Promise<Head | undefined> {
    const latest = await this.latestPointBetween(sourceID, windowName, head, at)
    if (latest === undefined) return head
    const { point, recovered } = latest
    if (point.apiValue !== undefined) values?.recover?.(sourceID as UsageSourceID, windowName, { ...point, apiValue: point.apiValue })
    this.heads.set(key, recovered)
    return recovered
  }

  private async latestPointBetween(
    sourceID: string,
    windowName: string,
    prior: Head | undefined,
    at: number,
  ): Promise<{ point: QuotaHistoryPoint; recovered: Head } | undefined> {
    const prefix = pointPrefix(sourceID, windowName)
    let after = prior === undefined ? undefined : prefix + pad(prior.lastObservedAt)
    let latest: { point: QuotaHistoryPoint; recovered: Head } | undefined
    while (true) {
      const page = await this.scanPage(prefix, after)
      let done = false
      for (const entry of page.entries) {
        const point = asPoint(entry.value)
        if (!point || entry.key !== pointKey(point.sourceID, point.windowName, point.observedAt)) continue
        if (point.sourceID !== sourceID || point.windowName !== windowName) continue
        if (point.observedAt >= at) { done = true; break }
        latest = { point, recovered: this.headFromPoint(point, latest?.recovered ?? prior) }
      }
      if (done || !page.next || page.next === after) return latest
      after = page.next
      await yieldToHost()
    }
  }

  private async existingPoint(sourceID: string, windowName: string, at: number): Promise<QuotaHistoryPoint | undefined> {
    const value = await this.storage.get(pointKey(sourceID, windowName, at))
    if (value === undefined) return undefined
    const point = asPoint(value)
    if (!point || point.sourceID !== sourceID || point.windowName !== windowName || point.observedAt !== at) {
      throw new Error("Quota history point identity mismatch")
    }
    return point
  }

  private async maybeCompactLocked(now: number): Promise<void> {
    if (this.lastCompactedAt !== undefined && now - this.lastCompactedAt < HOUR_MS) return
    // Only mark success: a failed fold is retried on the next record or read.
    await this.compactLocked(now)
    this.lastCompactedAt = now
  }

  private async compactLocked(now: number): Promise<void> {
    const cutoff = now - QUOTA_HISTORY_RETENTION_MS
    const windowCutoff = now - this.closedWindowRetentionMs
    for (const { head } of await this.scanHeads()) {
      await this.foldSeries(head, cutoff, now)
      await this.pruneWindows(head, windowCutoff)
    }
  }

  private async pruneWindows(head: Head, cutoff: number): Promise<void> {
    const prefix = windowPrefix(head.sourceID, head.windowName)
    const kept: Array<{ key: string; at: number }> = []
    const removeKeys: string[] = []
    let after: string | undefined
    while (true) {
      const page = await this.scanPage(prefix, after)
      for (const entry of page.entries) {
        const row = asWindow(entry.value)
        if (!row || entry.key !== windowKey(row.sourceID, row.windowName, row.lastObservedAt)) {
          continue
        }
        if (row.lastObservedAt === head.lastObservedAt) {
          continue
        }
        if (row.lastObservedAt < cutoff) {
          removeKeys.push(entry.key)
        } else {
          kept.push({ key: entry.key, at: row.lastObservedAt })
        }
      }
      if (!page.next || page.next === after) break
      after = page.next
      await yieldToHost()
    }
    if (kept.length > this.maxClosedWindowsPerSeries) {
      kept.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key))
      const excess = kept.length - this.maxClosedWindowsPerSeries
      for (let i = 0; i < excess; i++) removeKeys.push(kept[i]!.key)
    }
    for (const key of removeKeys) {
      await this.storage.remove!(key)
    }
  }

  /**
   * Fold one series page by page. The cumulative row is written with a
   * committed-through cursor before that page's raw points are removed, so a
   * failed set or remove can only be retried: points at or below the cursor are
   * counted once and then deleted. Points at the exact cutoff stay raw, and a
   * normal 90-day catch-up never loads the whole backlog into memory.
   *
   * ponytail: folds are serialized per plugin instance and assume one writer per
   * storage domain, like the telemetry ledgers. If multiple host processes share
   * a store, upgrade the checkpoint to a transactional compare-and-set.
   */
  private async foldSeries(head: Head, cutoff: number, now: number): Promise<void> {
    const cumulative = await this.loadCumulative(head.sourceID, head.windowName)
    let committedThrough = cumulative?.committedThrough ?? 0
    const next = cumulative === null
      ? emptyCumulative(head.sourceID, head.windowName)
      : { version: 1 as const, ...cumulative }
    const prefix = pointPrefix(head.sourceID, head.windowName)
    let after: string | undefined
    while (true) {
      const page = await this.scanPage(prefix, after)
      const foldable: QuotaHistoryPoint[] = []
      const stale: QuotaHistoryPoint[] = []
      let done = false
      for (const entry of page.entries) {
        const point = asPoint(entry.value)
        if (!point || entry.key !== pointKey(point.sourceID, point.windowName, point.observedAt)) continue
        if (point.observedAt >= cutoff) { done = true; break }
        if (point.observedAt <= committedThrough) stale.push(point)
        else foldable.push(point)
      }
      if (foldable.length > 0) {
        let foldedThrough = committedThrough
        for (const point of foldable) {
          addToCumulative(next, point)
          if (point.observedAt > foldedThrough) foldedThrough = point.observedAt
        }
        next.committedThrough = foldedThrough
        next.updatedAt = now
        await this.storage.set(cumulativeKey(head.sourceID, head.windowName), next)
        committedThrough = foldedThrough
      }
      for (const point of [...foldable, ...stale]) {
        await this.storage.remove!(pointKey(point.sourceID, point.windowName, point.observedAt))
      }
      if (done || !page.next || page.next === after) return
      after = page.next
      await yieldToHost()
    }
  }

  private async scanHeads(): Promise<Array<{ key: string; head: Head }>> {
    const entries = await this.scanAll(SERIES_PREFIX)
    const heads: Array<{ key: string; head: Head }> = []
    for (const entry of entries) {
      const head = asHead(entry.value)
      if (!head || entry.key !== seriesKey(head.sourceID, head.windowName)) continue
      this.heads.set(entry.key, head)
      heads.push({ key: entry.key, head })
    }
    return heads
  }

  private async scanPage(prefix: string, after?: string) {
    return await this.storage.scan!({ prefix, ...(after === undefined ? {} : { after }), limit: PAGE_SIZE })
  }

  private async scanAll(prefix: string): Promise<Array<{ key: string; value: unknown }>> {
    const entries: Array<{ key: string; value: unknown }> = []
    let after: string | undefined
    while (true) {
      const page = await this.scanPage(prefix, after)
      entries.push(...page.entries)
      if (!page.next || page.next === after) return entries
      after = page.next
      await yieldToHost()
    }
  }
}

export function quotaHistoryQueryFromInput(input: unknown):
  | { ok: true; query: QuotaHistoryQuery }
  | { ok: false; path: string; message: string } {
  if (!isRecord(input)) return { ok: false, path: "request", message: "expected an object" }
  for (const key of Object.keys(input)) {
    if (!["kind", "sourceID", "windowName", "from", "to", "limit", "cursor", "catalogCursor"].includes(key)) {
      return { ok: false, path: key, message: "unknown field" }
    }
  }
  if (input.kind !== undefined && input.kind !== "points" && input.kind !== "windows") {
    return { ok: false, path: "kind", message: 'expected "points" or "windows"' }
  }
  if (input.kind === "windows" && (input.sourceID === undefined || input.windowName === undefined)) {
    return { ok: false, path: "kind", message: "windows require a sourceID and windowName" }
  }
  if ((input.sourceID === undefined) !== (input.windowName === undefined)) {
    return { ok: false, path: "sourceID", message: "sourceID and windowName are required together" }
  }
  if (input.sourceID === undefined && (input.from !== undefined || input.to !== undefined || input.cursor !== undefined)) {
    return { ok: false, path: "sourceID", message: "from, to and cursor require a sourceID and windowName" }
  }
  if (input.sourceID !== undefined && input.catalogCursor !== undefined) {
    return { ok: false, path: "catalogCursor", message: "catalogCursor applies only to a catalog query" }
  }
  for (const field of ["sourceID", "windowName"] as const) {
    if (input[field] !== undefined && !text(input[field])) {
      return { ok: false, path: field, message: `expected a non-empty string up to ${MAX_TEXT} characters` }
    }
  }
  for (const field of ["from", "to"] as const) {
    if (input[field] !== undefined && !whole(input[field])) {
      return { ok: false, path: field, message: "expected a non-negative safe integer timestamp" }
    }
  }
  if (typeof input.from === "number" && typeof input.to === "number" && input.from > input.to) {
    return { ok: false, path: "from", message: "from must not be after to" }
  }
  if (input.limit !== undefined && (!whole(input.limit) || input.limit < 1 || input.limit > QUOTA_HISTORY_MAX_PAGE)) {
    return { ok: false, path: "limit", message: `expected an integer from 1 to ${QUOTA_HISTORY_MAX_PAGE}` }
  }
  if (input.cursor !== undefined) {
    if (typeof input.cursor !== "string" || !/^(?:0|[1-9]\d{0,15})$/.test(input.cursor) ||
      !Number.isSafeInteger(Number(input.cursor))) {
      return { ok: false, path: "cursor", message: "expected a canonical timestamp cursor returned by this query" }
    }
  }
  if (input.catalogCursor !== undefined) {
    if (!canonicalCatalogCursor(input.catalogCursor)) {
      return { ok: false, path: "catalogCursor", message: "expected a canonical catalog cursor returned by this query" }
    }
  }
  return {
    ok: true,
    query: {
      // "points" is the default, so only the non-default kind is carried.
      ...(input.kind === "windows" ? { kind: "windows" as const } : {}),
      ...(input.sourceID === undefined ? {} : { sourceID: input.sourceID as string, windowName: input.windowName as string }),
      ...(input.from === undefined ? {} : { from: input.from as number }),
      ...(input.to === undefined ? {} : { to: input.to as number }),
      ...(input.limit === undefined ? {} : { limit: input.limit as number }),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor as string }),
      ...(input.catalogCursor === undefined ? {} : { catalogCursor: input.catalogCursor as string }),
    },
  }
}

function canonicalCatalogCursor(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CATALOG_CURSOR) return false
  try {
    const decoded = JSON.parse(decodeURIComponent(value)) as unknown
    if (!Array.isArray(decoded) || decoded.length !== 2 || !text(decoded[0]) || !text(decoded[1])) return false
    return encodeSeries(decoded[0], decoded[1]) === value
  } catch {
    return false
  }
}
