import assert from "node:assert/strict"
import test from "node:test"
import {
  estimateQuotaModelRates,
  QUOTA_MODEL_RATES_MIN_POINTS,
  QUOTA_MODEL_RATES_UNSEEN_SHARE,
  type QuotaModelRateInput,
  type QuotaRatePoint,
} from "../src/quota-model-rates.ts"
import type { TokenTelemetryRecord } from "../src/telemetry/types.ts"

// The analysis is pure: quota observations in, one index per model out. These
// tests pin the accounting rules that decide the numbers, not helper names.

const T0 = Date.UTC(2026, 0, 5, 0, 0)
const MIN = 60_000
const DAY = 86_400_000

const point = (observedAt: number, percent: number, over: Partial<QuotaRatePoint> = {}): QuotaRatePoint =>
  ({ observedAt, percent, resetsAt: null, cycleBoundary: false, ...over })

// $1 per million input tokens: a record with 1M input tokens costs exactly $1,
// which keeps the quota-points-per-dollar arithmetic readable.
const priced = (input = 1) => ({
  recordedAt: T0, source: "catalog" as const,
  prices: [{ tierSize: null, input, output: 0, cacheRead: 0, cacheWrite: 0 }],
})

const record = (
  id: string,
  providerID: string | null,
  modelID: string | null,
  completedAt: number,
  over: Partial<TokenTelemetryRecord> = {},
): TokenTelemetryRecord => ({
  hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
  hostSessionID: `s-${id}`, hostMessageID: `m-${id}`, hostProjectID: null,
  parentSessionID: null, hostAgentID: null, providerID, modelID, variant: null,
  completedAt,
  counts: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  usageStatus: "reported", partial: false,
  apiPrice: priced(),
  ...over,
})

const estimate = (
  points: readonly QuotaRatePoint[],
  records: readonly TokenTelemetryRecord[],
  over: Partial<QuotaModelRateInput> = {},
) => estimateQuotaModelRates({
  sourceID: "src", windowName: "weekly", points, records,
  usageSources: { alpha: "src", beta: "src" }, ...over,
})

// The rejected variant: sum only the intervals where the counter ticked. Kept
// here so the test proves the fix, not just the good path.
function zeroDroppingPointsPerDollar(
  points: readonly QuotaRatePoint[],
  records: readonly TokenTelemetryRecord[],
): number | null {
  let quota = 0
  let dollars = 0
  for (let index = 1; index < points.length; index += 1) {
    const delta = points[index].percent - points[index - 1].percent
    if (delta <= 0) continue
    quota += delta
    for (const item of records) {
      if (item.completedAt > points[index - 1].observedAt && item.completedAt <= points[index].observedAt) dollars += 1
    }
  }
  return dollars > 0 ? quota / dollars : null
}

test("whole-number quantization: keeping zero-delta intervals recovers the true rate", () => {
  // A long single-model run: 200 intervals, ten minutes apart. True usage is one
  // quota point and one dollar per ten intervals, but the provider's whole-number
  // percent makes each interval read 0 or 1.
  const points: QuotaRatePoint[] = []
  for (let index = 0; index <= 200; index += 1) points.push(point(T0 + index * 10 * MIN, Math.floor(index / 10)))
  const records: TokenTelemetryRecord[] = []
  for (let index = 1; index <= 200; index += 1) {
    // One $1 record per interval, booked inside it.
    records.push(record(`r${index}`, "alpha", "model-a", T0 + index * 10 * MIN - MIN))
  }

  const result = estimate(points, records)
  assert.equal(result.intervals, 200, "zero-delta intervals are kept")
  assert.equal(result.models.length, 1)
  // 20 quota points over $200 is 0.1 points per dollar.
  assert.ok(Math.abs((result.models[0].pointsPerDollar ?? 0) - 0.1) < 0.001, String(result.models[0].pointsPerDollar))
  assert.ok(Math.abs((result.pooledPointsPerDollar ?? 0) - 0.1) < 0.001)

  const dropping = zeroDroppingPointsPerDollar(points, records)
  assert.ok(dropping !== null)
  // Only the 20 ticking intervals keep their dollars, so the same run reads 1.0
  // points per dollar: a tenfold overstatement.
  assert.ok(Math.abs(dropping - 1) < 0.001, String(dropping))
  assert.ok(dropping / (result.models[0].pointsPerDollar ?? 1) > 5, "dropping zeros demonstrably inflates the rate")
})

test("an interval is vetoed by a null model, missing usage, a partial record or a failed step", () => {
  const points = [point(T0, 10), point(T0 + 30 * MIN, 11)]
  const clean = record("ok", "alpha", "model-a", T0 + 10 * MIN)
  const cases: Array<[string, TokenTelemetryRecord]> = [
    ["null model", record("null-model", "alpha", null, T0 + 20 * MIN)],
    ["missing usage", record("missing", "alpha", "model-a", T0 + 20 * MIN, { usageStatus: "missing", counts: null })],
    ["partial record", record("partial", "alpha", "model-a", T0 + 20 * MIN, { partial: true })],
    ["failed step", record("failed", "alpha", "model-a", T0 + 20 * MIN, { sourceEvent: "session.step.failed" })],
  ]
  for (const [label, poisoned] of cases) {
    const result = estimate(points, [clean, poisoned])
    assert.equal(result.vetoedIntervals, 1, label)
    assert.equal(result.intervals, 0, label)
    assert.equal(result.models.length, 0, label)
    assert.equal(result.attributedPoints, 0, label)
  }
})

test("the guard band excludes the interval right after a model switch", () => {
  // Interval (T0, T0+5m]. Model alpha's last record is one minute before the
  // interval opens; model beta's first is one minute after. Without the guard the
  // interval would be charged entirely to beta.
  const points = [point(T0, 10), point(T0 + 5 * MIN, 11)]
  const records = [
    record("alpha-last", "alpha", "model-a", T0 - MIN),
    record("beta-first", "beta", "model-b", T0 + MIN),
  ]
  const guarded = estimate(points, records)
  assert.equal(guarded.mixedIntervalsExcluded, 1)
  assert.equal(guarded.mixedPointsExcluded, 1)
  assert.equal(guarded.models.length, 0)

  const unguarded = estimate(points, records, { guardMs: 0 })
  assert.equal(unguarded.models.length, 1)
  assert.equal(unguarded.models[0].model, "beta/model-b")
})

test("unseen usage above the share hides every index", () => {
  // Four intervals with records, one with none: 1/5 of eligible points unseen.
  const points: QuotaRatePoint[] = []
  const records: TokenTelemetryRecord[] = []
  for (let index = 0; index <= 5; index += 1) points.push(point(T0 + index * 30 * MIN, 10 + index))
  for (let index = 1; index <= 4; index += 1) {
    records.push(record(`r${index}`, "alpha", "model-a", T0 + index * 30 * MIN - MIN))
  }
  const result = estimate(points, records)
  assert.equal(result.unseenIntervals, 1)
  assert.equal(result.unseenPoints, 1)
  assert.equal(result.eligiblePoints, 5)
  assert.ok(Math.abs(result.unseenShare - 0.2) < 1e-9)
  assert.ok(result.unseenShare > QUOTA_MODEL_RATES_UNSEEN_SHARE)
  assert.equal(result.coverageProven, false)
  assert.ok(result.models.length > 0)
  for (const model of result.models) {
    assert.equal(model.index, null)
    assert.match(model.suppressedReason ?? "", /Coverage unproven/)
  }
})

test("a reset and a resetsAt change each cut the interval", () => {
  const points = [
    point(T0, 10),
    point(T0 + 5 * MIN, 11, { cycleBoundary: true }),
    point(T0 + 10 * MIN, 12, { resetsAt: T0 + DAY }),
  ]
  const records = [
    record("a", "alpha", "model-a", T0 + 2 * MIN),
    record("b", "alpha", "model-a", T0 + 7 * MIN),
  ]
  const result = estimate(points, records)
  assert.equal(result.cutIntervals, 2)
  assert.equal(result.intervals, 0)
  assert.equal(result.models.length, 0)
})

test("a model without a frozen API price shows tokens only", () => {
  const points = [point(T0, 10), point(T0 + 30 * MIN, 11), point(T0 + 60 * MIN, 12)]
  const records = [
    record("priced", "alpha", "model-a", T0 + 10 * MIN),
    record("unpriced", "beta", "model-b", T0 + 40 * MIN, { apiPrice: undefined }),
  ]
  const result = estimate(points, records)
  const unpriced = result.models.find((model) => model.model === "beta/model-b")
  assert.ok(unpriced)
  assert.equal(unpriced.dollars, null)
  assert.equal(unpriced.index, null)
  assert.equal(unpriced.pointsPerDollar, null)
  assert.match(unpriced.suppressedReason ?? "", /No frozen API price/)
  assert.equal(unpriced.nonCacheTokens, 1_000_000)
  assert.ok(unpriced.pointsPerMillionNonCacheTokens !== null)
  // The unpriced interval never enters the pooled ratio.
  assert.equal(result.pooledPoints, 1)
  assert.ok(Math.abs(result.pooledDollars - 1) < 1e-9)
})

test("a record whose frozen price omits cache spend does not price its model", () => {
  // Cache-heavy records are the norm here, and a catalog row with cacheReadKnown
  // false prices the input tokens but silently drops the cache dollars. Counting
  // that partial price would understate the denominator and inflate the index.
  const cacheUnknown = (input = 1) => ({
    recordedAt: T0, source: "catalog" as const,
    prices: [{ tierSize: null, input, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadKnown: false }],
  })
  const points = [point(T0, 10), point(T0 + 30 * MIN, 11), point(T0 + 60 * MIN, 12)]
  const records = [
    record("priced", "alpha", "model-a", T0 + 10 * MIN),
    record("cache-unknown", "beta", "model-b", T0 + 40 * MIN, {
      apiPrice: cacheUnknown(),
      counts: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 4_000_000, cacheWrite: 0 },
    }),
  ]
  const result = estimate(points, records)
  const row = result.models.find((model) => model.model === "beta/model-b")
  assert.ok(row)
  assert.equal(result.coverageProven, true, "the interval is attributed, so coverage is not the reason")
  assert.equal(row.dollars, null)
  assert.equal(row.pointsPerDollar, null)
  assert.equal(row.index, null)
  assert.equal(row.pricedRecords, 0)
  assert.equal(row.unpricedRecords, 1)
  assert.match(row.suppressedReason ?? "", /No frozen API price/)
  assert.match(row.suppressedReason ?? "", /cache spend included/)
  // Token counts still land, cache included: the row is useful without a rate.
  assert.equal(row.points, 1)
  assert.equal(row.tokens.cacheRead, 4_000_000)
  assert.equal(row.nonCacheTokens, 1_000_000)
  assert.ok(row.pointsPerMillionNonCacheTokens !== null)
  // Its omitted dollars stay out of the pooled ratio too.
  assert.equal(result.pooledPoints, 1)
  assert.ok(Math.abs(result.pooledDollars - 1) < 1e-9)
})

test("a window of mostly mixed-model points is not proven coverage", () => {
  // Nineteen of twenty intervals hold two models each, so their points cannot be
  // split; only one interval is clean. Coverage must read 95% unproven rather
  // than 0%, or an index built on the remaining 5% would look trustworthy.
  const points: QuotaRatePoint[] = []
  const records: TokenTelemetryRecord[] = []
  for (let index = 0; index <= 20; index += 1) points.push(point(T0 + index * 30 * MIN, 10 + index))
  for (let index = 1; index <= 19; index += 1) {
    const mid = T0 + (index - 0.5) * 30 * MIN
    records.push(record(`a${index}`, "alpha", "model-a", mid))
    records.push(record(`b${index}`, "beta", "model-b", mid))
  }
  records.push(record("clean", "alpha", "model-a", T0 + 19.5 * 30 * MIN))
  const result = estimate(points, records)
  assert.equal(result.intervals, 20)
  assert.equal(result.mixedIntervalsExcluded, 19)
  assert.equal(result.mixedPointsExcluded, 19, "the excluded points are still reported as mixed")
  assert.equal(result.eligiblePoints, 1)
  assert.ok(Math.abs(result.unseenShare - 0.95) < 1e-9)
  assert.equal(result.coverageProven, false)
  const alpha = result.models.find((model) => model.model === "alpha/model-a")
  assert.ok(alpha)
  assert.equal(alpha.index, null)
  assert.match(alpha.suppressedReason ?? "", /Coverage unproven/)
  assert.match(alpha.suppressedReason ?? "", /95% of quota points could not be attributed/)
})

test("the model gate needs 20 points over 3 days", () => {
  const build = (count: number, dayOf: (index: number) => number) => {
    const points: QuotaRatePoint[] = []
    const records: TokenTelemetryRecord[] = []
    for (let index = 0; index <= count; index += 1) {
      const at = T0 + dayOf(index) * DAY + (index % 7) * 10 * MIN
      points.push(point(at, 10 + index))
      if (index > 0) records.push(record(`r${index}`, "alpha", "model-a", at - MIN))
    }
    return estimate(points, records)
  }

  const nineteen = build(QUOTA_MODEL_RATES_MIN_POINTS - 1, (index) => Math.floor(index / 7))
  assert.equal(nineteen.models[0].points, 19)
  assert.equal(nineteen.models[0].days, 3)
  assert.equal(nineteen.models[0].index, null)
  assert.match(nineteen.models[0].suppressedReason ?? "", /Needs 20 points over 3 days/)

  const twenty = build(QUOTA_MODEL_RATES_MIN_POINTS, (index) => Math.floor(index / 7))
  assert.equal(twenty.models[0].points, 20)
  assert.equal(twenty.models[0].days, 3)
  assert.ok(twenty.models[0].index !== null)
  // One model, so its rate is the pooled rate.
  assert.ok(Math.abs((twenty.models[0].index ?? 0) - 1) < 0.001)
  assert.equal(twenty.models[0].suppressedReason, null)

  const twoDays = build(QUOTA_MODEL_RATES_MIN_POINTS, (index) => Math.floor(index / 11))
  assert.equal(twoDays.models[0].days, 2)
  assert.equal(twoDays.models[0].index, null)
  assert.match(twoDays.models[0].suppressedReason ?? "", /Needs 20 points over 3 days/)
})

test("the gate sentence rounds its point total", () => {
  const build = (start: number, step: number, count: number) => {
    const points: QuotaRatePoint[] = []
    const records: TokenTelemetryRecord[] = []
    for (let index = 0; index <= count; index += 1) {
      const at = T0 + index * 10 * MIN
      points.push(point(at, start + index * step))
      if (index > 0) records.push(record(`r${index}`, "alpha", "model-a", at - MIN))
    }
    return estimate(points, records).models[0]
  }

  // Floating-point residue: seventy one-tenth steps from 1.3 sum to 7.000000000000001.
  const artefact = build(1.3, 0.1, 70)
  assert.equal(artefact.points, 7.000000000000001)
  assert.equal(artefact.days, 1)
  assert.equal(
    artefact.suppressedReason,
    `Needs ${QUOTA_MODEL_RATES_MIN_POINTS} points over 3 days; has 7 points on 1 day.`,
  )

  // A real half point keeps its decimal.
  const half = build(0, 0.5, 15)
  assert.equal(half.points, 7.5)
  assert.equal(
    half.suppressedReason,
    `Needs ${QUOTA_MODEL_RATES_MIN_POINTS} points over 3 days; has 7.5 points on 1 day.`,
  )
})

test("the index compares a model with the pooled rate of its own source", () => {
  // Two runs, not an alternation: thirty clean alpha intervals (+1 point per $1
  // record) then thirty beta intervals (+2 points per $1 record), across three
  // days each. Pooled is 90 points over $60, so alpha reads 0.667 and beta 1.333:
  // sum over sum, never a mean of the per-model rates.
  const intervals: QuotaRatePoint[] = []
  const records: TokenTelemetryRecord[] = []
  for (let index = 0; index <= 60; index += 1) {
    const percent = index <= 30 ? 5 + index : 35 + (index - 30) * 2
    intervals.push(point(T0 + index * 150 * MIN, percent))
    // Mid-interval records keep every interval's dollars its own; a boundary
    // record would sit in the guard of the interval after it.
    if (index > 0) records.push(record(`r${index}`, index <= 30 ? "alpha" : "beta", index <= 30 ? "model-a" : "model-b", T0 + (index - 0.5) * 150 * MIN))
  }
  const result = estimate(intervals, records)
  assert.equal(result.intervals, 60, JSON.stringify({ cut: result.cutIntervals, vetoed: result.vetoedIntervals, mixed: result.mixedIntervalsExcluded, unseen: result.unseenIntervals }))
  const rows = Object.fromEntries(result.models.map((model) => [model.model, model]))
  assert.ok(result.coverageProven)
  assert.ok(Math.abs((rows["alpha/model-a"]?.index ?? 0) - 2 / 3) < 0.002, JSON.stringify({ alpha: rows["alpha/model-a"]?.index, beta: rows["beta/model-b"]?.index }))
  assert.ok(Math.abs((rows["beta/model-b"]?.index ?? 0) - 4 / 3) < 0.002)
  assert.ok(Math.abs((result.pooledPointsPerDollar ?? 0) - 1.5) < 0.002)
  assert.equal(result.cycles, 1)
})

// --- Allocated dollars of a model's own monthly allowance --------------------
// These pin the display-only dollar figure. Points are quota percent, so a window
// is 100 points; the monthly allowance's window share scales it.

const allowanceEstimate = (
  records: readonly TokenTelemetryRecord[],
  windowName: string,
  planAllowances?: Readonly<Record<string, number>>,
) => estimateQuotaModelRates({
  sourceID: "src", windowName,
  points: records.length === 1
    ? [point(T0, 10), point(T0 + 30 * MIN, 14)]
    : [point(T0, 10), point(T0 + 10 * MIN, 13), point(T0 + 20 * MIN, 19)],
  records,
  usageSources: { alpha: "src", beta: "src", "opencode-go": "src" },
  ...(planAllowances === undefined ? {} : { planAllowances }),
})

test("a single-model window reproduces usedPercent * cap * share / 100", () => {
  const records = [record("r", "alpha", "model-a", T0 + 20 * MIN)]
  for (const [windowName, share] of [["monthly", 1], ["weekly", 0.5], ["5h", 0.2]] as const) {
    const row = allowanceEstimate(records, windowName, { "alpha/model-a": 200 }).models[0]
    const usedPercent = 4 // points: 10 -> 14
    const expected = usedPercent * 200 * share / 100
    assert.ok(row.allocatedUSD !== null, windowName)
    assert.ok(Math.abs(row.allocatedUSD - expected) < 1e-9, `${windowName}: ${row.allocatedUSD} != ${expected}`)
    assert.equal(row.allocatedExact, true, "the only model in the window holds the direct identity")
    assert.equal(row.allocatedCapUSD, 200)
    assert.equal(row.allocatedCapSource, "config")
  }
})

test("a multi-model window splits by points and is not exact", () => {
  // Alpha owns 3 points, beta owns 6, both with the same monthly cap.
  const result = allowanceEstimate(
    [record("a", "alpha", "model-a", T0 + 5 * MIN), record("b", "beta", "model-b", T0 + 15 * MIN)],
    "monthly",
    { "alpha/model-a": 200, "beta/model-b": 200 },
  )
  const rows = Object.fromEntries(result.models.map((model) => [model.model, model]))
  assert.ok(Math.abs((rows["alpha/model-a"]?.allocatedUSD ?? 0) - 6) < 1e-9)
  assert.ok(Math.abs((rows["beta/model-b"]?.allocatedUSD ?? 0) - 12) < 1e-9)
  assert.equal(rows["alpha/model-a"]?.allocatedExact, false, "a shared window is an approximation")
  assert.equal(rows["beta/model-b"]?.allocatedExact, false)
  assert.ok((rows["beta/model-b"]?.allocatedUSD ?? 0) > (rows["alpha/model-a"]?.allocatedUSD ?? 0), "more points means more dollars")
})

test("an unknown window name yields no allocated value", () => {
  const row = allowanceEstimate([record("r", "alpha", "model-a", T0 + 20 * MIN)], "Requests", { "alpha/model-a": 200 }).models[0]
  assert.equal(row.allocatedUSD, null)
  assert.equal(row.allocatedExact, false)
  assert.equal(row.allocatedCapUSD, null)
  assert.equal(row.allocatedCapSource, null)
})

test("a model without a configured cap yields no value and never NaN", () => {
  const row = allowanceEstimate([record("r", "alpha", "model-a", T0 + 20 * MIN)], "monthly").models[0]
  assert.equal(row.allocatedUSD, null)
  assert.equal(row.allocatedExact, false)
  assert.equal(row.allocatedCapUSD, null)
  assert.equal(row.allocatedCapSource, null)
  assert.doesNotMatch(JSON.stringify(row), /NaN|Infinity/)
})

test("Go catalog caps have no hardcoded fallback and manual caps win", () => {
  const records = [record("r", "opencode-go", "deepseek-v4.1-flash", T0 + 20 * MIN)]
  const analyze = (over: Partial<QuotaModelRateInput> = {}) =>
    estimate([point(T0, 10), point(T0 + 30 * MIN, 14)], records, {
      sourceID: "go", windowName: "monthly", usageSources: { "opencode-go": "go" }, ...over,
    }).models[0]
  assert.equal(analyze().allocatedUSD, null)

  const goCatalogAllowances = new Map([["deepseek-v4.1-flash", 100]])
  const catalog = analyze({ goCatalogAllowances })
  assert.equal(catalog.allocatedUSD, 4, "4% of the selected tier's $100 monthly allowance")
  assert.equal(catalog.allocatedCapUSD, 100)
  assert.equal(catalog.allocatedCapSource, "catalog")
  assert.equal(analyze({ goCatalogAllowances, sourceID: "codex", usageSources: { "opencode-go": "codex" } }).allocatedUSD, null)

  const overridden = analyze({ goCatalogAllowances, planAllowances: { "opencode-go/deepseek-v4.1-flash": 150 } })
  assert.ok(Math.abs((overridden.allocatedUSD ?? 0) - 6) < 1e-9, "4% of the configured $150 cap")
  assert.equal(overridden.allocatedCapUSD, 150)
  assert.equal(overridden.allocatedCapSource, "config")
  assert.equal(analyze({ goCatalogAllowances: new Map([["deepseek-v4.1-flash", Number.MAX_VALUE]]) }).allocatedUSD, null)
  assert.equal(estimate([point(T0, 10), point(T0 + 30 * MIN, 14)], [
    record("r", "another-provider", "deepseek-v4.1-flash", T0 + 20 * MIN),
  ], { sourceID: "go", usageSources: { "another-provider": "go" }, goCatalogAllowances }).models[0].allocatedUSD, null)
})

test("a cycle with priced usage but no quota movement has no index, never NaN", () => {
  const points = [point(T0, 0), point(T0 + 10 * MIN, 0), point(T0 + 20 * MIN, 0, { cycleBoundary: true })]
  const result = estimate(points, [record("r1", "alpha", "model-a", T0 + 5 * MIN)])
  assert.deepEqual(result.models[0].cycles, [{ cycle: 1, points: 0, index: null }])
})
