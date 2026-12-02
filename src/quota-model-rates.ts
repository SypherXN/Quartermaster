import { frozenApiCost } from "./telemetry/costs.ts"
import type { TokenTelemetryRecord } from "./telemetry/types.ts"

/**
 * On-demand "quota efficiency by model" analysis.
 *
 * It answers one question for one quota series (one provider quota source and
 * window): how many quota points does the subscription charge for this model
 * compared with what API pricing implies for the same work, relative to the
 * other models on the same plan. The answer is an index, never a dollar amount
 * of quota, and it is computed only from observations already archived by
 * QuotaHistory plus the frozen API price on each telemetry record.
 *
 * Method. Consecutive quota observations bound an interval. The quota points an
 * interval consumed are the percentage rise; its API-equivalent dollars are the
 * sum of every record's frozen price inside that interval. A model's rate is
 * points divided by dollars, summed over intervals (never a mean of per-record
 * ratios). The headline index is that rate divided by the pooled rate of the
 * whole source and window.
 *
 * Record classification looks two minutes before the interval opens, because a
 * step's record carries its host end time and providers book usage late. A
 * record in that guard can veto or mix the interval, but only records inside the
 * interval itself are summed, so no dollar is ever charged to two intervals.
 *
 * Zero-delta intervals are kept. Providers report whole-number percents, so
 * most short intervals show 0 or 1 points even while real usage accrues; a
 * model's dollars land in the intervals where the counter happened not to tick.
 * Dropping those intervals keeps the tokens but loses the dollars, which
 * inflates the rate several-fold.
 */

export const QUOTA_MODEL_RATES_GUARD_MS = 2 * 60_000
export const QUOTA_MODEL_RATES_MIN_POINTS = 20
export const QUOTA_MODEL_RATES_MIN_DAYS = 3
export const QUOTA_MODEL_RATES_UNSEEN_SHARE = 0.1
export const QUOTA_MODEL_RATES_CYCLE_RATIO = 2
/** Quota points span 0-100, so one full quota window is 100 points. */
export const QUOTA_MODEL_RATES_WINDOW_POINTS = 100

/**
 * Fraction of the monthly allowance one window represents. The Go docs state the
 * 5-hour limit is 20% and the weekly limit 50% of the monthly allowance; the
 * monthly window is the whole allowance. Any other window has no dollar share.
 */
function windowShare(windowName: string): number | undefined {
  switch (windowName) {
    case "monthly":
    case "30d":
      return 1
    case "weekly":
    case "7d":
      return 0.5
    case "5h":
    case "rolling":
      return 0.2
    default:
      return undefined
  }
}

const DAY_MS = 86_400_000

/** The durable fields of a quota observation this analysis reads. */
export interface QuotaRatePoint {
  observedAt: number
  percent: number
  resetsAt: number | null
  cycleBoundary: boolean
}

export interface QuotaModelRateInput {
  sourceID: string
  windowName: string
  points: readonly QuotaRatePoint[]
  /** Records for the whole point span. One read, bucketed in memory. */
  records: readonly TokenTelemetryRecord[]
  /** providerID -> quota sourceID, exactly as configured. */
  usageSources: Readonly<Record<string, string | undefined>>
  quotaExemptModels?: readonly string[]
  /** providerID/modelID -> monthly dollar cap, exactly as configured. Display only. */
  planAllowances?: Readonly<Record<string, number>>
  /** Go modelID -> monthly dollar cap for the explicitly selected catalog tier. Display only. */
  goCatalogAllowances?: ReadonlyMap<string, number>
  /** Records this close to the interval start may belong to the previous model. */
  guardMs?: number
}

export interface QuotaModelRateTokens {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface QuotaModelRateCycle {
  cycle: number
  points: number
  index: number | null
}

export interface QuotaModelRateRow {
  /** "providerID/modelID". */
  model: string
  providerID: string
  modelID: string
  points: number
  intervals: number
  days: number
  /** Frozen API-equivalent dollars for this model's intervals; null when any record was unpriced. */
  dollars: number | null
  pricedRecords: number
  unpricedRecords: number
  /** Quota points per frozen API dollar. */
  pointsPerDollar: number | null
  /** k_m / k_pooled: 1.6 means 1.6x what API pricing implies, relative to the plan. */
  index: number | null
  /** Rough 1/sqrt(points) band around the index. */
  band: number | null
  /** Why the index is withheld. Null when the index is shown. */
  suppressedReason: string | null
  tokens: QuotaModelRateTokens
  /** input + output + reasoning; cache reads and writes are excluded. */
  nonCacheTokens: number
  pointsPerMillionNonCacheTokens: number | null
  cycles: QuotaModelRateCycle[]
  /** True when this model's per-cycle indices differ by more than QUOTA_MODEL_RATES_CYCLE_RATIO. */
  cyclesVary: boolean
  /**
   * Dollar share of this model's monthly allowance attributed in this window.
   * Null when no usable allowance or dollar share applies.
   */
  allocatedUSD: number | null
  /**
   * True when an allocation was computed and only one attributed model has
   * positive points. This does not establish complete attribution for the window.
   */
  allocatedExact: boolean
  /** The monthly cap used to derive allocatedUSD; null when no cap applies. */
  allocatedCapUSD: number | null
  /** Where allocatedCapUSD came from: explicit configuration or the Go catalog. */
  allocatedCapSource: "config" | "catalog" | null
}

export interface QuotaModelRateCycleSummary {
  cycle: number
  points: number
  dollars: number
  pointsPerDollar: number | null
}

export interface QuotaModelRates {
  sourceID: string
  windowName: string
  guardMs: number
  /** Intervals that passed the reset, saturation and veto checks. */
  intervals: number
  attributedIntervals: number
  unseenIntervals: number
  eligiblePoints: number
  attributedPoints: number
  unseenPoints: number
  unseenShare: number
  /** False when unseenShare exceeds QUOTA_MODEL_RATES_UNSEEN_SHARE; all indices are withheld. */
  coverageProven: boolean
  pooledPoints: number
  pooledDollars: number
  pooledPointsPerDollar: number | null
  cycles: number
  cycleSummary: QuotaModelRateCycleSummary[]
  mixedIntervalsExcluded: number
  mixedPointsExcluded: number
  vetoedIntervals: number
  /** Intervals cut by a reset, a deadline crossing, saturation or a negative delta. */
  cutIntervals: number
  models: QuotaModelRateRow[]
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0

const emptyTokens = (): QuotaModelRateTokens => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 })

const dayOf = (at: number) => Math.floor(at / DAY_MS)

const addTokens = (into: QuotaModelRateTokens, counts: TokenTelemetryRecord["counts"]): void => {
  if (!counts) return
  into.input += counts.input
  into.output += counts.output
  into.reasoning += counts.reasoning
  into.cacheRead += counts.cacheRead
  into.cacheWrite += counts.cacheWrite
}

const nonCache = (tokens: QuotaModelRateTokens) => tokens.input + tokens.output + tokens.reasoning

const rate = (points: number, dollars: number): number | null =>
  Number.isFinite(points) && Number.isFinite(dollars) && dollars > 0 && points >= 0 ? points / dollars : null

const toFixed3 = (value: number) => Math.round(value * 1000) / 1000
const toFixed1 = (value: number) => Math.round(value * 10) / 10

interface IntervalRecords {
  /** Non-exempt records mapped to the source, including ambiguous (null model) ones. */
  rows: TokenTelemetryRecord[]
  vetoed: boolean
}

/**
 * True when a record can belong to this source. A record with no provider or
 * model cannot be attributed to any one plan, so it is treated as possible
 * spend on every plan and vetoes the interval: a step that consumed quota
 * invisibly must never be credited to a model.
 */
function mapsToSource(
  record: TokenTelemetryRecord,
  sourceID: string,
  usageSources: Readonly<Record<string, string | undefined>>,
  exempt: ReadonlySet<string>,
): boolean {
  if (record.providerID === null || record.modelID === null) return true
  if (usageSources[record.providerID] !== sourceID) return false
  return !exempt.has(`${record.providerID}/${record.modelID}`)
}

function unusable(record: TokenTelemetryRecord): boolean {
  return record.providerID === null || record.modelID === null ||
    record.usageStatus !== "reported" || record.partial || record.counts === null ||
    record.sourceEvent === "session.step.failed"
}

interface ModelAccumulator {
  model: string
  providerID: string
  modelID: string
  points: number
  intervals: number
  days: Set<number>
  dollars: number
  pricedRecords: number
  unpricedRecords: number
  tokens: QuotaModelRateTokens
  cycles: Map<number, { points: number; dollars: number }>
}

interface CycleAccumulator {
  points: number
  dollars: number
}

export function estimateQuotaModelRates(input: QuotaModelRateInput): QuotaModelRates {
  const guardMs = whole(input.guardMs) ? input.guardMs : QUOTA_MODEL_RATES_GUARD_MS
  const exempt = new Set(input.quotaExemptModels ?? [])
  const points = input.points
    .filter((point) => whole(point.observedAt) && finite(point.percent) && point.percent >= 0 && point.percent <= 100)
    .slice()
    .sort((left, right) => left.observedAt - right.observedAt)
  const records = input.records
    .filter((record) => whole(record.completedAt))
    .slice()
    .sort((left, right) => left.completedAt - right.completedAt || left.hostEventID.localeCompare(right.hostEventID))

  const models = new Map<string, ModelAccumulator>()
  const cycles = new Map<number, CycleAccumulator>()
  let intervals = 0
  let attributedIntervals = 0
  let unseenIntervals = 0
  let eligiblePoints = 0
  let attributedPoints = 0
  let unseenPoints = 0
  let mixedIntervalsExcluded = 0
  let mixedPointsExcluded = 0
  let vetoedIntervals = 0
  /** Points of vetoed intervals; unproven for coverage, like mixed points. */
  let vetoedPoints = 0
  let cutIntervals = 0
  let pooledPoints = 0
  let pooledDollars = 0
  let cycle = 1
  // Records are sorted once; each interval only moves forward through them.
  let start = 0

  for (let index = 1; index < points.length; index += 1) {
    const before = points[index - 1]
    const after = points[index]
    if (after.cycleBoundary) cycle += 1
    if (after.observedAt <= before.observedAt) continue
    const delta = after.percent - before.percent
    const resetChanged = before.resetsAt !== after.resetsAt
    const deadlineCrossing = before.resetsAt !== null &&
      before.observedAt < before.resetsAt && before.resetsAt <= after.observedAt
    // A boundary point starts a new cycle: the interval leading into it spans the
    // reset. A negative delta is a cut (both edge observations are suspect), and a
    // saturated window cannot attribute more points to any model.
    if (after.cycleBoundary || resetChanged || deadlineCrossing ||
      before.percent >= 100 || after.percent >= 100 || delta < 0) {
      cutIntervals += 1
      continue
    }
    const windowFrom = before.observedAt - guardMs
    const windowThrough = after.observedAt
    while (start < records.length && records[start].completedAt <= windowFrom) start += 1
    const window: TokenTelemetryRecord[] = []
    for (let cursor = start; cursor < records.length && records[cursor].completedAt <= windowThrough; cursor += 1) {
      if (mapsToSource(records[cursor], input.sourceID, input.usageSources, exempt)) window.push(records[cursor])
    }
    if (window.some(unusable)) {
      vetoedIntervals += 1
      vetoedPoints += delta
      continue
    }
    // The guard window is for classification only: a record booked just before the
    // interval opened may really belong to the previous model, so it can veto or
    // mix the interval. Dollars and tokens are summed over the interval itself, so
    // a boundary record is never charged to two intervals.
    const owned = window.filter((record) => record.completedAt > before.observedAt)
    intervals += 1
    const pairs = new Set(window.map((record) => `${record.providerID}/${record.modelID}`))
    if (pairs.size > 1) {
      // More than one model inside one interval after the guard: the usage cannot
      // be split without guessing which model moved the counter.
      mixedIntervalsExcluded += 1
      mixedPointsExcluded += delta
      continue
    }
    if (owned.length === 0) {
      // Eligible points with no records of their own: quota was spent, but not on
      // anything the ledger saw inside the interval. They count toward coverage,
      // and their zero dollars stay in the pooled ratio, which the unseen-share
      // guard keeps honest.
      unseenIntervals += 1
      unseenPoints += delta
      eligiblePoints += delta
      pooledPoints += delta
      const pool = cycles.get(cycle) ?? { points: 0, dollars: 0 }
      cycles.set(cycle, pool)
      pool.points += delta
      continue
    }
    const [model] = pairs
    const slash = model.indexOf("/")
    const providerID = model.slice(0, slash)
    const modelID = model.slice(slash + 1)
    let accumulator = models.get(model)
    if (accumulator === undefined) {
      accumulator = {
        model, providerID, modelID, points: 0, intervals: 0, days: new Set(),
        dollars: 0, pricedRecords: 0, unpricedRecords: 0, tokens: emptyTokens(), cycles: new Map(),
      }
      models.set(model, accumulator)
    }
    let dollars = 0
    let priced = true
    for (const record of owned) {
      const cost = frozenApiCost(record)
      // A frozen price that omits cache spend understates this record's dollars,
      // so the record does not price the interval: adding it would shrink the
      // denominator and inflate the rate.
      if (cost === undefined || cost.pricedRecords < 1 || cost.cacheUnpricedRecords > 0) {
        priced = false
        accumulator.unpricedRecords += 1
      } else {
        dollars += cost.total
        accumulator.pricedRecords += 1
      }
      addTokens(accumulator.tokens, record.counts)
    }
    accumulator.points += delta
    accumulator.intervals += 1
    accumulator.days.add(dayOf(after.observedAt))
    const modelCycle = accumulator.cycles.get(cycle) ?? { points: 0, dollars: 0 }
    accumulator.cycles.set(cycle, modelCycle)
    modelCycle.points += delta
    attributedIntervals += 1
    attributedPoints += delta
    eligiblePoints += delta
    if (priced) {
      accumulator.dollars += dollars
      modelCycle.dollars += dollars
      pooledPoints += delta
      pooledDollars += dollars
      const pool = cycles.get(cycle) ?? { points: 0, dollars: 0 }
      cycles.set(cycle, pool)
      pool.points += delta
      pool.dollars += dollars
    }
  }

  // Unproven means "could not be attributed to exactly one model": unseen usage,
  // mixed-model intervals and vetoed intervals all fail that test. The share is
  // over every countable point so a window made mostly of mixed intervals cannot
  // look proven on the strength of a small clean remainder.
  const consideredPoints = eligiblePoints + mixedPointsExcluded + vetoedPoints
  const unseenShare = consideredPoints > 0
    ? (unseenPoints + mixedPointsExcluded + vetoedPoints) / consideredPoints
    : 0
  const coverageProven = unseenShare <= QUOTA_MODEL_RATES_UNSEEN_SHARE
  const pooledRate = rate(pooledPoints, pooledDollars)
  const share = windowShare(input.windowName)
  const modelsInUse = [...models.values()].filter((model) => finite(model.points) && model.points > 0).length

  const cycleSummary: QuotaModelRateCycleSummary[] = [...cycles.entries()]
    .sort(([left], [right]) => left - right)
    .map(([number, entry]) => ({
      cycle: number,
      points: entry.points,
      dollars: entry.dollars,
      pointsPerDollar: rate(entry.points, entry.dollars),
    }))

  const rows: QuotaModelRateRow[] = [...models.values()]
    .sort((left, right) => right.points - left.points || left.model.localeCompare(right.model))
    .map((model) => {
      const days = model.days.size
      const dollars = model.unpricedRecords === 0 ? model.dollars : null
      const pointsPerDollar = dollars === null ? null : rate(model.points, dollars)
      const band = model.points > 0 ? 1 / Math.sqrt(model.points) : null
      const modelCycles: QuotaModelRateCycle[] = [...model.cycles.entries()]
        .sort(([left], [right]) => left - right)
        .map(([number, entry]) => {
          const summary = cycles.get(number)
          const pooled = summary === undefined ? null : rate(summary.points, summary.dollars)
          const own = rate(entry.points, entry.dollars)
          return {
            cycle: number,
            points: entry.points,
            index: own === null || pooled === null ? null : toFixed3(own / pooled),
          }
        })
      const indices = modelCycles.flatMap((entry) => entry.index === null ? [] : [entry.index])
      const cyclesVary = indices.length > 1 &&
        Math.max(...indices) / Math.min(...indices) > QUOTA_MODEL_RATES_CYCLE_RATIO
      const suppressedReason = !coverageProven
        ? `Coverage unproven: ${Math.round(unseenShare * 100)}% of quota points could not be attributed to a single model (limit ${Math.round(QUOTA_MODEL_RATES_UNSEEN_SHARE * 100)}%).`
        : dollars === null
          ? "No frozen API price for some of its records (cache spend included); token counts only."
          : pointsPerDollar === null || pooledRate === null
            ? "No priced intervals to compare against."
            : model.points < QUOTA_MODEL_RATES_MIN_POINTS || days < QUOTA_MODEL_RATES_MIN_DAYS
              ? `Needs ${QUOTA_MODEL_RATES_MIN_POINTS} points over ${QUOTA_MODEL_RATES_MIN_DAYS} days; has ${toFixed1(model.points)} points on ${days} day${days === 1 ? "" : "s"}.`
              : null
      const tokens = model.tokens
      const nonCacheTokens = nonCache(tokens)
      const index = suppressedReason === null && pointsPerDollar !== null && pooledRate !== null
        ? toFixed3(pointsPerDollar / pooledRate)
        : null
      const configuredCap = input.planAllowances?.[model.model]
      const cap = configuredCap ?? (input.sourceID === "go" && model.providerID === "opencode-go"
        ? input.goCatalogAllowances?.get(model.modelID)
        : undefined)
      const hasCap = finite(cap) && cap > 0
      const windowPoints = QUOTA_MODEL_RATES_WINDOW_POINTS
      const allocated = share === undefined || !hasCap ||
        !(finite(model.points) && model.points > 0) || !(finite(windowPoints) && windowPoints > 0)
        ? null
        : Math.round(cap * share * (model.points / windowPoints) * 1_000_000) / 1_000_000
      // A finite cap can still round to zero or overflow. Keep the model row usable.
      const allocatedUSD = finite(allocated) && allocated > 0 ? allocated : null
      const allocatedExact = allocatedUSD !== null && modelsInUse === 1
      const allocatedCapSource = allocatedUSD === null ? null : configuredCap === undefined ? "catalog" : "config"
      return {
        model: model.model,
        providerID: model.providerID,
        modelID: model.modelID,
        points: model.points,
        intervals: model.intervals,
        days,
        dollars: dollars === null ? null : Math.round(dollars * 1000) / 1000,
        pricedRecords: model.pricedRecords,
        unpricedRecords: model.unpricedRecords,
        pointsPerDollar: pointsPerDollar === null ? null : Math.round(pointsPerDollar * 1000) / 1000,
        index,
        band: index === null ? null : toFixed3(band ?? 0),
        suppressedReason,
        tokens,
        nonCacheTokens,
        pointsPerMillionNonCacheTokens: nonCacheTokens > 0 ? Math.round((model.points / nonCacheTokens) * 1_000_000 * 1000) / 1000 : null,
        cycles: modelCycles,
        cyclesVary,
        allocatedUSD,
        allocatedExact,
        allocatedCapUSD: allocatedUSD === null ? null : cap ?? null,
        allocatedCapSource,
      }
    })

  return {
    sourceID: input.sourceID,
    windowName: input.windowName,
    guardMs,
    intervals,
    attributedIntervals,
    unseenIntervals,
    eligiblePoints,
    attributedPoints,
    unseenPoints,
    unseenShare: Math.round(unseenShare * 10000) / 10000,
    coverageProven,
    pooledPoints,
    pooledDollars: Math.round(pooledDollars * 1000) / 1000,
    pooledPointsPerDollar: pooledRate === null ? null : Math.round(pooledRate * 1000) / 1000,
    cycles: cycles.size,
    cycleSummary,
    mixedIntervalsExcluded,
    mixedPointsExcluded,
    vetoedIntervals,
    cutIntervals,
    models: rows,
  }
}
