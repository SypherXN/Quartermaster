import assert from "node:assert/strict"
import test from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { registerAgentRouting } from "../src/agent-routing.ts"
import { parseConfig } from "../src/config.ts"
import { QuotaEstimates } from "../src/quota-estimates.ts"
import {
  QUOTA_HISTORY_RETENTION_MS,
  QuotaHistory,
  quotaHistoryQueryFromInput,
  type QuotaHistoryResult,
} from "../src/quota-history.ts"
import { QUARTERMASTER_RPC, registerQuartermasterRpc } from "../src/rpc.ts"
import { QuotaValueTracker, VALUE_REASON_BASIS, VALUE_REASON_CACHE, VALUE_REASON_NEED_DELTA, VALUE_REASON_NEED_SPAN, VALUE_REASON_RESTARTED, type QuotaApiValue } from "../src/quota-values.ts"
import { TokenLedger } from "../src/telemetry/ledger.ts"
import type { UsageReadResult, UsageSnapshot, UsageSource, UsageSourceID, UsageWindow } from "../src/usage.ts"

const MIN = 60_000
const DAY = 86_400_000
const t0 = Date.now()

/** A reading that carries a snapshot, so tests can read its clock without narrowing. */
type UsageOk = Extract<UsageReadResult, { status: "ok" }>
/** The slice of an agent-routing status window these tests read. */
type StatusWindow = { apiValue?: QuotaApiValue }

function usageAt(
  at: number,
  percent: number,
  options: {
    sourceID?: UsageSourceID
    resetsAt?: number | null
    resetEstimated?: boolean
    stale?: boolean
    authenticated?: boolean
    error?: string | null
    windows?: UsageWindow[]
  } = {},
): UsageOk {
  const sourceID = options.sourceID ?? "go"
  const windows = options.windows ?? [{
    name: "weekly",
    usedPercent: percent,
    state: "ok",
    resetsAt: options.resetsAt ?? null,
    ...(options.resetEstimated === undefined ? {} : { resetEstimated: options.resetEstimated }),
  }]
  const source: UsageSource = {
    authenticated: options.authenticated ?? true,
    checkedAt: at,
    stale: options.stale ?? false,
    error: options.error ?? null,
    windows,
    nextAvailableAt: null,
    availability: "available",
  }
  const empty: UsageSource = {
    authenticated: true, checkedAt: at, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "available",
  }
  const sources: UsageSnapshot["sources"] = { go: empty, codex: empty, cursor: empty }
  sources[sourceID] = source
  return { status: "ok", snapshot: { updatedAt: at, sources } }
}

function fakeStorage(options: {
  scan?: boolean
  remove?: boolean
  pageSize?: number
  failGet?: (key: string) => boolean
  failSet?: (key: string, value: unknown) => boolean
  failScan?: (prefix: string) => boolean
} = {}) {
  const map = new Map<string, unknown>()
  const faults = { set: 0, remove: 0 }
  // Clone on get/set like a real JSON store, so callers cannot mutate a stored
  // row by holding the object they passed in.
  const storage: Record<string, unknown> = {
    get: async (key: string) => {
      if (options.failGet?.(key)) throw new Error("get failed")
      return structuredClone(map.get(key))
    },
    set: async (key: string, value: unknown) => {
      if (faults.set > 0) { faults.set -= 1; throw new Error("set failed") }
      if (options.failSet?.(key, value)) throw new Error("set failed")
      map.set(key, structuredClone(value))
    },
    remove: async (key: string) => {
      if (faults.remove > 0) { faults.remove -= 1; throw new Error("remove failed") }
      map.delete(key)
    },
    scan: async ({ prefix, after, limit }: { prefix: string; after?: string; limit?: number }) => {
      if (options.failScan?.(prefix)) throw new Error("scan failed")
      const keys = [...map.keys()]
        .filter((key) => key.startsWith(prefix) && (after === undefined || key > after))
        .sort()
      const size = Math.max(1, Math.min(limit ?? 1_000, options.pageSize ?? 1_000))
      const page = keys.slice(0, size)
      return {
        entries: page.map((key) => ({ key, value: map.get(key) })),
        ...(keys.length > page.length ? { next: page[page.length - 1] } : {}),
      }
    },
  }
  if (options.scan === false) delete storage.scan
  if (options.remove === false) delete storage.remove
  return { map, faults, storage: storage as never }
}

const seriesKeyFor = (sourceID: string, windowName: string) =>
  `routing/quota-history-v1/series/${encodeURIComponent(JSON.stringify([sourceID, windowName]))}`
const pointKeyFor = (sourceID: string, windowName: string, at: number) =>
  `routing/quota-history-v1/points/${encodeURIComponent(JSON.stringify([sourceID, windowName]))}/${String(at).padStart(16, "0")}`
const cumulativeKeyFor = (sourceID: string, windowName: string) =>
  `routing/quota-history-v1/cumulative/${encodeURIComponent(JSON.stringify([sourceID, windowName]))}`

function storedPoint(sourceID: string, windowName: string, at: number, percent = 50, estimate?: unknown) {
  return {
    version: 1,
    sourceID,
    windowName,
    observedAt: at,
    percent,
    state: "ok",
    resetsAt: null,
    resetEstimated: false,
    cycleBoundary: false,
    estimate: estimate ?? { status: "insufficient-history", cutoffPercent: 100, sampleCount: 1, spanMs: 0 },
  }
}

function seedSeries(map: Map<string, unknown>, sourceID: string, windowName: string, timestamps: number[]) {
  const last = timestamps[timestamps.length - 1]
  map.set(seriesKeyFor(sourceID, windowName), {
    version: 1, sourceID, windowName,
    lastObservedAt: last, lastPercent: 50, lastResetsAt: null, lastResetEstimated: false,
  })
  for (const at of timestamps) map.set(pointKeyFor(sourceID, windowName, at), storedPoint(sourceID, windowName, at))
}

const pointKeys = (map: Map<string, unknown>) =>
  [...map.keys()].filter((key) => key.startsWith("routing/quota-history-v1/points/"))

async function record(
  history: QuotaHistory,
  estimates: QuotaEstimates,
  usage: UsageOk,
  now = usage.snapshot.updatedAt,
): Promise<boolean> {
  estimates.observe(usage, now)
  return await history.record(usage, estimates, now)
}

test("archives the actual estimate snapshot and dedupes cached timestamps across restart", async () => {
  const { storage, map } = fakeStorage()
  const clock = { now: t0 }
  const history = new QuotaHistory(storage, () => clock.now)
  const estimates = new QuotaEstimates()
  const resetAt = t0 + 60 * MIN
  const first = usageAt(t0, 40, { resetsAt: resetAt })
  const second = usageAt(t0 + 15 * MIN, 50, { resetsAt: resetAt })

  assert.equal(await record(history, estimates, first, t0), true)
  assert.equal(await record(history, estimates, second, t0 + 15 * MIN), true)
  // The same cached checkedAt is one observation, not a second sample.
  assert.equal(await record(history, estimates, second, t0 + 15 * MIN), false)

  clock.now = t0 + 15 * MIN
  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.status, "ok")
  assert.equal(page.points.length, 2)
  const [warmup, estimated] = page.points
  assert.equal(warmup.estimate.status, "insufficient-history")
  assert.equal(warmup.estimate.sampleCount, 1)
  assert.equal(warmup.percent, 40)
  assert.equal(warmup.state, "ok")
  assert.equal(warmup.resetsAt, resetAt)
  assert.equal(warmup.resetEstimated, false)
  assert.equal(estimated.estimate.status, "estimated")
  assert.equal(estimated.estimate.cutoffPercent, 100)
  assert.equal(estimated.estimate.sampleCount, 2)
  assert.equal(estimated.estimate.spanMs, 15 * MIN)
  assert.ok(Math.abs((estimated.estimate.ratePerMinute ?? 0) - 10 / 15) < 1e-9)
  assert.equal(estimated.estimate.cutoffAt, t0 + 15 * MIN + 75 * MIN)

  // A restart reloads the persisted head, so the cached clock still dedupes.
  const restarted = new QuotaHistory(storage, () => clock.now)
  const restartedEstimates = new QuotaEstimates()
  restartedEstimates.observe(first, t0)
  restartedEstimates.observe(second, t0 + 15 * MIN)
  assert.equal(await restarted.record(second, restartedEstimates, t0 + 15 * MIN), false)
  const afterRestart = await restarted.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(afterRestart.points.length, 2)
  assert.equal(pointKeys(map).length, 2)
})

test("marks a new cycle only on a drop or a crossed deadline, not on a moving deadline or flag change", async () => {
  const { storage } = fakeStorage()
  const history = new QuotaHistory(storage, () => t0 + 73 * MIN)
  const estimates = new QuotaEstimates()
  const reset = t0 + 60 * MIN

  const steps: Array<{ at: number; percent: number; resetsAt: number | null; resetEstimated?: boolean }> = [
    { at: t0, percent: 40, resetsAt: reset },
    // Rolling deadline moves forward: same cycle.
    { at: t0 + 5 * MIN, percent: 45, resetsAt: reset + 10 * MIN },
    // A flag change alone is same cycle too.
    { at: t0 + 10 * MIN, percent: 45, resetsAt: reset + 10 * MIN, resetEstimated: true },
    // A percentage drop is a new cycle.
    { at: t0 + 15 * MIN, percent: 30, resetsAt: reset + 10 * MIN },
    // Recorded only once the drop has held: the deadline alone does not prove it.
    { at: t0 + 25 * MIN, percent: 31, resetsAt: reset + 10 * MIN },
    // The one observation that crosses the previous deadline is a new cycle.
    { at: t0 + 71 * MIN, percent: 36, resetsAt: reset + 10 * MIN },
    // Later reads still carrying that now-past deadline are not new cycles.
    { at: t0 + 72 * MIN, percent: 37, resetsAt: reset + 10 * MIN },
    { at: t0 + 73 * MIN, percent: 38, resetsAt: reset + 10 * MIN },
  ]
  const expected = [false, false, false, true, true, false, false]
  for (const step of steps) {
    await record(history, estimates, usageAt(step.at, step.percent, {
      resetsAt: step.resetsAt,
      ...(step.resetEstimated === undefined ? {} : { resetEstimated: step.resetEstimated }),
    }), step.at)
  }
  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.deepEqual(page.points.map((point) => point.cycleBoundary), expected)

  // Unknown resets stay unknown and cannot create a deadline boundary.
  const unknown = new QuotaHistory(storage, () => t0 + 5 * MIN)
  await record(unknown, estimates, usageAt(t0, 50, { sourceID: "codex", resetsAt: null }), t0)
  await record(unknown, estimates, usageAt(t0 + 5 * MIN, 55, { sourceID: "codex", resetsAt: null }), t0 + 5 * MIN)
  const unknownPage = await unknown.query({ sourceID: "codex", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(unknownPage.points.length, 2)
  assert.deepEqual(unknownPage.points.map((point) => point.resetsAt), [null, null])
  assert.deepEqual(unknownPage.points.map((point) => point.cycleBoundary), [false, false])
})

test("keeps every raw point inside 90 days and folds older ones cumulatively at the exact boundary", async () => {
  const { storage, map } = fakeStorage()
  let clock = t0
  const history = new QuotaHistory(storage, () => clock)
  const estimates = new QuotaEstimates()
  const end = t0 + 100 * DAY
  const cutoff = end - QUOTA_HISTORY_RETENTION_MS
  const points = [
    { at: t0, percent: 10 },
    { at: t0 + MIN, percent: 20 },
    { at: cutoff - 1, percent: 5 },
    { at: cutoff, percent: 40 },
    { at: end - 60 * MIN, percent: 50 },
  ]
  for (const point of points) await record(history, estimates, usageAt(point.at, point.percent), point.at)

  clock = end
  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.status, "ok")
  // The exact-cutoff observation and the recent one stay raw; everything older folded.
  assert.deepEqual(page.points.map((point) => point.observedAt), [cutoff, end - 60 * MIN])
  assert.ok(page.points.every((point) => point.observedAt >= cutoff))
  assert.equal(pointKeys(map).length, 2)
  const cumulative = page.cumulative
  assert.ok(cumulative)
  assert.equal(cumulative.observations, 3)
  assert.equal(cumulative.cycleBoundaries, 1)
  assert.equal(cumulative.committedThrough, cutoff - 1)
  assert.equal(cumulative.firstObservedAt, t0)
  assert.equal(cumulative.lastObservedAt, cutoff - 1)
  assert.equal(cumulative.percentMin, 5)
  assert.equal(cumulative.percentMax, 20)
  assert.equal(cumulative.percentLast, 5)
  assert.equal(cumulative.statusCounts["insufficient-history"], 3)

  // Re-running compaction is idempotent and folds nothing twice.
  await history.compact(end)
  await history.compact(end)
  const again = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(again.cumulative?.observations, 3)
  assert.equal(again.cumulative?.cycleBoundaries, 1)
  assert.equal(pointKeys(map).length, 2)
})

test("a failed fold write or delete retries without losing or double-counting observations", async () => {
  const setup = async () => {
    const fixture = fakeStorage()
    const history = new QuotaHistory(fixture.storage, () => t0)
    const estimates = new QuotaEstimates()
    await record(history, estimates, usageAt(t0 - 100 * DAY, 10), t0 - 100 * DAY)
    await record(history, estimates, usageAt(t0 - 99 * DAY, 20), t0 - 99 * DAY)
    return { ...fixture, history }
  }

  // The cumulative write fails before anything is removed: retry folds once.
  const writeFail = await setup()
  writeFail.faults.set = 1
  await assert.rejects(writeFail.history.compact(t0))
  assert.equal(pointKeys(writeFail.map).length, 2)
  await writeFail.history.compact(t0)
  assert.equal(pointKeys(writeFail.map).length, 0)
  const written = await writeFail.history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(written.cumulative?.observations, 2)
  assert.equal(written.points.length, 0)
  await writeFail.history.compact(t0)
  const afterRetry = await writeFail.history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(afterRetry.cumulative?.observations, 2)

  // The checkpoint lands, then a delete fails: retry removes the leftovers only.
  const removeFail = await setup()
  removeFail.faults.remove = 1
  await assert.rejects(removeFail.history.compact(t0))
  assert.equal(pointKeys(removeFail.map).length, 2)
  await removeFail.history.compact(t0)
  assert.equal(pointKeys(removeFail.map).length, 0)
  const cleaned = await removeFail.history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(cleaned.cumulative?.observations, 2)

  // A point write failure leaves the head untouched: the retry stores it once.
  const appendFail = fakeStorage()
  const history = new QuotaHistory(appendFail.storage, () => t0)
  const estimates = new QuotaEstimates()
  appendFail.faults.set = 1
  await assert.rejects(record(history, estimates, usageAt(t0, 30), t0))
  assert.equal(await record(history, estimates, usageAt(t0, 30), t0), true)
  const appended = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(appended.points.length, 1)
  assert.equal(pointKeys(appendFail.map).length, 1)
})

test("folds a large backlog incrementally page by page", async () => {
  const { storage, map } = fakeStorage({ pageSize: 1_000 })
  const history = new QuotaHistory(storage, () => t0)
  const timestamps = Array.from({ length: 2_500 }, (_, index) => t0 - 100 * DAY + index * 1_000)
  seedSeries(map, "go", "weekly", timestamps)

  await history.compact(t0)
  assert.equal(pointKeys(map).length, 0)
  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.cumulative?.observations, 2_500)
  assert.equal(page.cumulative?.committedThrough, timestamps[timestamps.length - 1])
  assert.equal(page.points.length, 0)
})

test("a fold failure on a later page retries from the last checkpoint", async () => {
  let failSecondPage = false
  const { storage, map } = fakeStorage({
    pageSize: 2,
    failSet: (_key, value) => failSecondPage && (value as { observations?: unknown }).observations === 4,
  })
  const history = new QuotaHistory(storage, () => t0)
  const timestamps = Array.from({ length: 5 }, (_, index) => t0 - 100 * DAY + index * 1_000)
  seedSeries(map, "go", "weekly", timestamps)

  failSecondPage = true
  await assert.rejects(history.compact(t0))
  // Page one committed; later raw points survive for the retry.
  assert.equal((map.get(cumulativeKeyFor("go", "weekly")) as { observations: number }).observations, 2)
  assert.equal(pointKeys(map).length, 3)

  failSecondPage = false
  await history.compact(t0)
  assert.equal(pointKeys(map).length, 0)
  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.cumulative?.observations, 5)
})

test("a transient cumulative read failure aborts folding and preserves totals", async () => {
  let fail = false
  const { storage, map } = fakeStorage({
    failGet: (key) => fail && key.startsWith("routing/quota-history-v1/cumulative/"),
  })
  const history = new QuotaHistory(storage, () => t0)
  const estimates = new QuotaEstimates()
  await record(history, estimates, usageAt(t0 - 100 * DAY, 10), t0 - 100 * DAY)
  await record(history, estimates, usageAt(t0 - 99 * DAY, 20), t0 - 99 * DAY)
  await history.compact(t0)
  const key = cumulativeKeyFor("go", "weekly")
  const folded = structuredClone(map.get(key))
  assert.equal((folded as { observations: number }).observations, 2)

  // A new expired point arrives after the fold, then the checkpoint read fails.
  await record(history, estimates, usageAt(t0 - 98 * DAY, 30), t0 - 98 * DAY)
  assert.equal(pointKeys(map).length, 1)
  fail = true
  await assert.rejects(history.compact(t0))
  assert.deepEqual(map.get(key), folded)
  assert.equal(pointKeys(map).length, 1)

  fail = false
  await history.compact(t0)
  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.cumulative?.observations, 3)
  assert.equal(pointKeys(map).length, 0)
})

test("a malformed checkpoint fails closed and never deletes raw points", async () => {
  const { storage, map } = fakeStorage()
  const history = new QuotaHistory(storage, () => t0)
  const estimates = new QuotaEstimates()
  await record(history, estimates, usageAt(t0 - 100 * DAY, 10), t0 - 100 * DAY)
  await record(history, estimates, usageAt(t0 - 99 * DAY, 20), t0 - 99 * DAY)
  const key = cumulativeKeyFor("go", "weekly")
  const malformed = { version: 1, observations: "lots" }
  map.set(key, malformed)

  await assert.rejects(history.compact(t0))
  assert.equal(pointKeys(map).length, 2)
  assert.deepEqual(map.get(key), malformed)
  // A read also refuses rather than folding against an unreadable checkpoint.
  assert.deepEqual(await history.query({ sourceID: "go", windowName: "weekly" }), {
    status: "unavailable", reason: "storage-unavailable",
  })
  assert.equal(pointKeys(map).length, 2)

  map.delete(key)
  await history.compact(t0)
  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.cumulative?.observations, 2)
})

test("a failed head write recovers the original point instead of overwriting its forecast", async () => {
  let failHead = false
  const { storage, map } = fakeStorage({
    failSet: (key) => failHead && key.startsWith("routing/quota-history-v1/series/"),
  })
  const history = new QuotaHistory(storage, () => t0)
  const estimates = new QuotaEstimates()
  const usage = usageAt(t0, 40)
  failHead = true
  await assert.rejects(record(history, estimates, usage, t0))
  assert.equal(pointKeys(map).length, 1)
  assert.equal([...map.keys()].some((key) => key.startsWith("routing/quota-history-v1/series/")), false)
  const original = structuredClone(map.get(pointKeyFor("go", "weekly", t0)))

  // A different estimator would produce a different forecast at this clock.
  const later = new QuotaEstimates()
  later.observe(usageAt(t0 - 60 * MIN, 30), t0 - 60 * MIN)
  later.observe(usage, t0)
  failHead = false
  const restarted = new QuotaHistory(storage, () => t0 + 5 * MIN)
  assert.equal(await restarted.record(usage, later, t0), false)
  assert.deepEqual(map.get(pointKeyFor("go", "weekly", t0)), original)

  // Resumed writes keep the orphan and recover the head from it.
  await record(restarted, later, usageAt(t0 + 5 * MIN, 45), t0 + 5 * MIN)
  const page = await restarted.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.points.length, 2)
  assert.deepEqual(page.points[0], original)
})

test("keeps every legitimate window and pages the catalog without eviction", async () => {
  const { storage, map } = fakeStorage()
  const history = new QuotaHistory(storage, () => t0)
  const estimates = new QuotaEstimates()
  const windows = Array.from({ length: 70 }, (_, index) => ({
    name: `window-${String(index).padStart(2, "0")}`,
    usedPercent: 10 + index % 20,
    state: "ok" as const,
    resetsAt: null,
  }))
  await record(history, estimates, usageAt(t0, 10, { windows }), t0)
  assert.equal([...map.keys()].filter((key) => key.startsWith("routing/quota-history-v1/series/")).length, 70)

  const seen = new Set<string>()
  let cursor: string | undefined
  for (let pages = 0; pages < 10; pages++) {
    const page = await history.query({
      limit: 30, ...(cursor === undefined ? {} : { catalogCursor: cursor }),
    }) as QuotaHistoryResult
    assert.equal(page.points.length, 0)
    for (const entry of page.catalog) seen.add(entry.windowName)
    cursor = page.nextCatalogCursor ?? undefined
    if (cursor === undefined) break
  }
  assert.equal(seen.size, 70)
  const last = await history.query({ sourceID: "go", windowName: "window-69" }) as QuotaHistoryResult
  assert.equal(last.points.length, 1)
  assert.equal(last.points[0].percent, 10 + 69 % 20)
})

test("malformed archived forecasts are omitted without deletion or poisoning", async () => {
  const { storage, map } = fakeStorage()
  const history = new QuotaHistory(storage, () => t0)
  const seeded: Array<{ at: number; estimate: unknown }> = [
    { at: t0 - 5 * MIN, estimate: { status: "estimated", cutoffPercent: 100, sampleCount: 2, spanMs: 15 * MIN, ratePerMinute: 0, cutoffAt: t0 + MIN } },
    { at: t0 - 4 * MIN, estimate: { status: "estimated", cutoffPercent: 100, sampleCount: 2, spanMs: 15 * MIN, cutoffAt: t0 + MIN } },
    { at: t0 - 3 * MIN, estimate: { status: "estimated", cutoffPercent: 100, sampleCount: 1, spanMs: 0, ratePerMinute: 1, cutoffAt: t0 + MIN } },
    { at: t0 - 2 * MIN, estimate: { status: "insufficient-history", cutoffPercent: 100, sampleCount: 1, spanMs: 0, ratePerMinute: 1 } },
    { at: t0 - MIN, estimate: { status: "insufficient-history", cutoffPercent: 101, sampleCount: 1, spanMs: 0 } },
  ]
  for (const entry of seeded) map.set(pointKeyFor("go", "weekly", entry.at), storedPoint("go", "weekly", entry.at, 50, entry.estimate))
  map.set(seriesKeyFor("go", "weekly"), {
    version: 1, sourceID: "go", windowName: "weekly",
    lastObservedAt: t0 - MIN, lastPercent: 50, lastResetsAt: null, lastResetEstimated: false,
  })

  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.points.length, 0)
  assert.equal(pointKeys(map).length, seeded.length)
  assert.equal(map.has(cumulativeKeyFor("go", "weekly")), false)

  // A valid point's extra fields are dropped from the whitelisted output.
  const valid = storedPoint("go", "weekly", t0 - 10 * MIN)
  map.set(pointKeyFor("go", "weekly", t0 - 10 * MIN), { ...valid, secret: "x", estimate: { ...valid.estimate, secret: "y" } })
  const clean = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(clean.points.length, 1)
  assert.deepEqual(Object.keys(clean.points[0]).sort(), [
    "cycleBoundary", "estimate", "observedAt", "percent", "resetEstimated", "resetsAt", "sourceID", "state", "version", "windowName",
  ].sort())
  assert.deepEqual(Object.keys(clean.points[0].estimate).sort(), ["cutoffPercent", "sampleCount", "spanMs", "status"])
})

test("one row per observation, no blob rewrite, and no sampling cap", async () => {
  const { storage, map } = fakeStorage()
  const history = new QuotaHistory(storage, () => t0)
  const estimates = new QuotaEstimates()
  for (let index = 0; index < 200; index++) {
    const at = t0 + index * MIN
    await record(history, estimates, usageAt(at, 10 + index * 0.1), at)
  }
  assert.equal(pointKeys(map).length, 200)
  assert.equal([...map.keys()].filter((key) => key.startsWith("routing/quota-history-v1/series/")).length, 1)
  assert.equal([...map.keys()].filter((key) => key.startsWith("routing/quota-history-v1/cumulative/")).length, 0)
  // Every stored value is a single observation or one small head row.
  for (const value of map.values()) assert.ok(JSON.stringify(value).length < 2_000)

  const page = await history.query({ sourceID: "go", windowName: "weekly", limit: 1_000 }) as QuotaHistoryResult
  assert.equal(page.points.length, 200)
  assert.equal(page.nextCursor, null)
  assert.equal(page.metadata.rawRetentionMs, QUOTA_HISTORY_RETENTION_MS)
})

test("paginates points by series with canonical cursors and applies ranges without losing order", async () => {
  const { storage } = fakeStorage()
  let clock = t0
  const history = new QuotaHistory(storage, () => clock)
  const estimates = new QuotaEstimates()
  const at = (index: number) => t0 + index * MIN
  for (let index = 0; index < 5; index++) await record(history, estimates, usageAt(at(index), 10 + index), at(index))
  clock = at(4)

  const first = await history.query({ sourceID: "go", windowName: "weekly", limit: 2 }) as QuotaHistoryResult
  assert.deepEqual(first.points.map((point) => point.observedAt), [at(0), at(1)])
  assert.equal(first.nextCursor, String(at(1)))

  const second = await history.query({ sourceID: "go", windowName: "weekly", limit: 2, cursor: first.nextCursor! }) as QuotaHistoryResult
  assert.deepEqual(second.points.map((point) => point.observedAt), [at(2), at(3)])
  assert.equal(second.nextCursor, String(at(3)))

  const third = await history.query({ sourceID: "go", windowName: "weekly", limit: 2, cursor: second.nextCursor! }) as QuotaHistoryResult
  assert.deepEqual(third.points.map((point) => point.observedAt), [at(4)])
  assert.equal(third.nextCursor, null)

  const ranged = await history.query({ sourceID: "go", windowName: "weekly", from: at(1), to: at(3) }) as QuotaHistoryResult
  assert.deepEqual(ranged.points.map((point) => point.observedAt), [at(1), at(2), at(3)])
  const early = await history.query({ sourceID: "go", windowName: "weekly", to: at(1) }) as QuotaHistoryResult
  assert.deepEqual(early.points.map((point) => point.observedAt), [at(0), at(1)])
  const late = await history.query({ sourceID: "go", windowName: "weekly", from: at(3) }) as QuotaHistoryResult
  assert.deepEqual(late.points.map((point) => point.observedAt), [at(3), at(4)])

  // Catalog scope never scans the raw history; another window is simply empty.
  const catalog = await history.query() as QuotaHistoryResult
  assert.equal(catalog.points.length, 0)
  assert.equal(catalog.catalog.length, 1)
  assert.equal(catalog.catalog[0].lastObservedAt, at(4))
  const other = await history.query({ sourceID: "go", windowName: "daily" }) as QuotaHistoryResult
  assert.equal(other.points.length, 0)
  assert.equal(other.catalog.length, 0)
})

test("stale, unauthenticated, errored, future and absent observations never create or delete points", async () => {
  const { storage } = fakeStorage()
  const history = new QuotaHistory(storage, () => t0)
  const estimates = new QuotaEstimates()
  await record(history, estimates, usageAt(t0, 40), t0)

  const rejected = [
    usageAt(t0 + MIN, 50, { stale: true }),
    usageAt(t0 + MIN, 50, { authenticated: false }),
    usageAt(t0 + MIN, 50, { error: "authentication failed" }),
    usageAt(t0 + 2 * MIN, 50),
    usageAt(t0 - 6 * MIN, 50),
    usageAt(t0 + MIN, 50, { windows: [{ name: "weekly", usedPercent: null, state: "unknown", resetsAt: null }] }),
  ]
  for (const usage of rejected) {
    estimates.observe(usage, usage.snapshot.updatedAt)
    assert.equal(await history.record(usage, estimates, t0), false)
  }
  // Future and too-old checkedAt values are judged against the observation clock.
  assert.equal(await record(history, estimates, usageAt(t0 + 2 * MIN, 50), t0), false)

  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.points.length, 1)

  // A usage read without a fresh go source must not erase the archived point.
  await record(history, estimates, usageAt(t0 + MIN, 50, { sourceID: "codex" }), t0 + MIN)
  const survived = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(survived.points.length, 1)
})

test("history is the archived forecast, never rewritten by later observations", async () => {
  const { storage } = fakeStorage()
  const history = new QuotaHistory(storage, () => t0 + 30 * MIN)
  const estimates = new QuotaEstimates()
  await record(history, estimates, usageAt(t0, 40), t0)
  await record(history, estimates, usageAt(t0 + 15 * MIN, 50), t0 + 15 * MIN)
  const original = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  const archived = structuredClone(original.points[1])

  await record(history, estimates, usageAt(t0 + 20 * MIN, 55), t0 + 20 * MIN)
  await record(history, estimates, usageAt(t0 + 25 * MIN, 60), t0 + 25 * MIN)
  const later = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.deepEqual(later.points[1], archived)
  assert.ok((later.points[3].estimate.ratePerMinute ?? 0) > (archived.estimate.ratePerMinute ?? 0))
})

test("query input validation rejects malformed bounds, cursors and filters", () => {
  const catalogCursor = encodeURIComponent(JSON.stringify(["go", "weekly"]))
  assert.equal(quotaHistoryQueryFromInput({ catalogCursor }).ok, true)
  const valid = quotaHistoryQueryFromInput({ sourceID: "go", windowName: "weekly", from: 1, to: 2, limit: 10, cursor: "1" })
  assert.equal(valid.ok, true)
  assert.equal(quotaHistoryQueryFromInput({}).ok, true)
  for (const invalid of [
    null, [], { extra: 1 }, { sourceID: "go" }, { windowName: "weekly" },
    { from: 1 }, { to: 1 }, { cursor: "1" },
    { sourceID: " ", windowName: "weekly" }, { sourceID: "go", windowName: "weekly", from: -1 },
    { sourceID: "go", windowName: "weekly", from: 2, to: 1 },
    { sourceID: "go", windowName: "weekly", limit: 0 },
    { sourceID: "go", windowName: "weekly", limit: 1_001 },
    { sourceID: "go", windowName: "weekly", limit: 1.5 },
    { sourceID: "go", windowName: "weekly", cursor: "01" },
    { sourceID: "go", windowName: "weekly", cursor: "-1" },
    { sourceID: "go", windowName: "weekly", cursor: "1.0" },
    { sourceID: "go", windowName: "weekly", cursor: "" },
    { sourceID: "go", windowName: "weekly", cursor: 1 },
    { sourceID: "go", windowName: "weekly", catalogCursor },
    { catalogCursor: "not-a-cursor" },
    { catalogCursor: encodeURIComponent(JSON.stringify(["go"])) },
    { catalogCursor: JSON.stringify(["go", "weekly"]) },
    { catalogCursor: 1 },
  ]) {
    assert.equal(quotaHistoryQueryFromInput(invalid).ok, false, JSON.stringify(invalid))
  }
})

test("the RPC validates quota history input and merges routing results", async () => {
  const calls: unknown[] = []
  const routing = {
    quotaHistory: async (query: unknown) => {
      calls.push(query)
      return {
        status: "ok",
        catalog: [],
        points: [],
        nextCursor: null,
        nextCatalogCursor: null,
        cumulative: null,
        metadata: { rawRetentionMs: QUOTA_HISTORY_RETENTION_MS, rawSince: 0, pageSize: 200,
          pointScope: "one source and window per query",
          cumulativeBasis: "lifetime before raw retention; from/to apply to raw points only",
          rangeAppliesTo: "points" },
      }
    },
  }
  const fixture = rpcFixture(routing)
  await fixture.register()
  const result = await fixture.client().quotaHistory({ sourceID: "go", windowName: "weekly", limit: 5 })
  assert.equal(result.apiVersion, 1)
  assert.equal(result.status, "ok")
  assert.deepEqual(calls, [{ sourceID: "go", windowName: "weekly", limit: 5 }])
  const catalogCursor = encodeURIComponent(JSON.stringify(["go", "weekly"]))
  await fixture.client().quotaHistory({ catalogCursor, limit: 5 })
  assert.deepEqual(calls[1], { catalogCursor, limit: 5 })

  for (const invalid of [
    { sourceID: "go" }, { windowName: "weekly" }, { extra: true }, { from: 5 }, { cursor: "1" },
    { sourceID: "go", windowName: "weekly", from: -1 },
    { sourceID: "go", windowName: "weekly", from: 5, to: 4 },
    { sourceID: "go", windowName: "weekly", limit: 0 },
    { sourceID: "go", windowName: "weekly", cursor: "abc" },
    { sourceID: "go", windowName: "weekly", catalogCursor },
    { catalogCursor: "not-a-cursor" },
  ]) {
    await assert.rejects(fixture.client().quotaHistory(invalid), { code: "invalid_input" })
  }

  const absent = rpcFixture(undefined)
  await absent.register()
  assert.deepEqual(await absent.client().quotaHistory({ sourceID: "go", windowName: "weekly" }), {
    apiVersion: 1, status: "unavailable", reason: "not-configured",
  })
})

test("the router records the archive and a storage without scan/remove degrades gracefully", async () => {
  const usage = usageAt(t0, 50, { sourceID: "codex", resetsAt: t0 + 30 * MIN })
  const config = parseConfig({ usageSources: { openai: "codex" } })
  const tracker = new QuotaValueTracker(config)
  const full = fakeStorage()
  const routing = await registerAgentRouting({
    model: { list: async () => ({ data: [{ providerID: "openai", id: "model-a", enabled: true }] }) },
    storage: full.storage,
    rpc: () => ({ status: async () => usage }),
    agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
  } as never, config, usage, undefined, undefined, tracker)
  assert.ok(routing)
  try {
    const status = await routing.status() as { status: string; sources: Record<string, { windows: Array<{ usedPercent: number; apiValue?: { trackingSince: number | null; observedUSD: number | null } }> }> }
    assert.equal(status.status, "ok")
    assert.equal(status.sources.openai.windows[0].usedPercent, 50)
    assert.equal(status.sources.openai.windows[0].apiValue?.trackingSince, t0)
    const page = await routing.quotaHistory({ sourceID: "codex", windowName: "weekly" })
    assert.equal(page.status, "ok")
    if (page.status === "ok") {
      assert.equal(page.points.length, 1)
      assert.equal(page.points[0].observedAt, t0)
      assert.equal(page.points[0].percent, 50)
      assert.ok(page.points[0].estimate)
      assert.equal(page.points[0].apiValue?.trackingSince, t0)
      assert.equal(page.points[0].apiValue?.observedUSD, null)
    }
  } finally {
    await routing.dispose()
  }
  // The same router with a storage domain that cannot scan/remove must still route.
  const narrow = fakeStorage({ scan: false, remove: false })
  const narrowed = await registerAgentRouting({
    model: { list: async () => ({ data: [{ providerID: "openai", id: "model-a", enabled: true }] }) },
    storage: narrow.storage,
    rpc: () => ({ status: async () => usage }),
    agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
  } as never, config, usage)
  assert.ok(narrowed)
  try {
    const status = await narrowed.status() as { status: string }
    assert.equal(status.status, "ok")
    assert.deepEqual(await narrowed.quotaHistory({ sourceID: "codex", windowName: "weekly" }), {
      status: "unavailable", reason: "storage-unavailable",
    })
  } finally {
    await narrowed.dispose()
  }
})

function rpcFixture(routing: unknown) {
  let handlers: Record<string, (input: unknown, call: never) => unknown> | undefined
  const rpc = Object.assign(
    (definition: { id: string }) => {
      if (!handlers || definition.id !== QUARTERMASTER_RPC.id) throw new Error("RPC service missing")
      return new Proxy({}, {
        get: (_target, name: string) => (input: unknown, options?: { signal?: AbortSignal }) => handlers![name](input, {
          signal: options?.signal ?? new AbortController().signal,
          error: (code: string, message: string, data: unknown) => { throw Object.assign(new Error(message), { code, data }) },
        } as never),
      }) as never
    },
    {
      register: async (_definition: unknown, methods: typeof handlers) => {
        handlers = methods
        return { dispose: async () => {} }
      },
    },
  )
  const ctx = { rpc, model: { list: async () => ({ data: [] }) } }
  return {
    register: () => registerQuartermasterRpc(ctx as unknown as Pick<Context, "rpc" | "model">, parseConfig({}), routing as never),
    client: () => ctx.rpc(QUARTERMASTER_RPC) as unknown as Record<string, (input: unknown, options?: { signal?: AbortSignal }) => Promise<Record<string, unknown>>>,
  }
}

test("rolls closed segment amounts, projections and max statistics into the cumulative row once", async () => {
  const { storage } = fakeStorage()
  const p1 = t0 - 100 * DAY
  const p2 = t0 - 99 * DAY
  const api = (observedAt: number, observedUSD: number | null, projected: number | null) => ({
    currency: "USD" as const,
    basis: "api-equivalent-not-billed" as const,
    observedUSD,
    projectedFullUSD: projected,
    projectionStatus: projected === null ? "unavailable" as const : "estimated" as const,
    reason: projected === null ? "API prices unavailable" : null,
    trackingSince: observedAt - 20 * MIN,
    observedAt,
    spanMs: 20 * MIN,
    quotaDeltaPercent: 10,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0,
    complete: false as const,
  })
  const resetSnapshot = { event: "reset" as const, segmentID: "qseg:old", capturedAt: p2, value: api(p1, 12.5, 125) }
  const maxSnapshot = { event: "maxed" as const, segmentID: "qseg:new", capturedAt: p2, value: api(p2, 20, 200) }
  const ready = (value: ReturnType<typeof api>, snapshots: Array<typeof resetSnapshot | typeof maxSnapshot>) => ({
    apiValue: value, apiValueSnapshots: snapshots, commit: () => {},
  })
  const values = {
    valueFor: (_sourceID: string, _windowName: string, at: number) => {
      if (at === p1) return ready(api(p1, 10, 100), [])
      if (at === p2) return ready(api(p2, 20, 200), [resetSnapshot, maxSnapshot])
      return undefined
    },
  }
  const history = new QuotaHistory(storage, () => t0)
  const estimates = new QuotaEstimates()
  const first = usageAt(p1, 40)
  const second = usageAt(p2, 50)
  estimates.observe(first, p1)
  await history.record(first, estimates, p1, undefined, values)
  estimates.observe(second, p2)
  await history.record(second, estimates, p2, undefined, values)

  await history.compact(t0)
  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  const totals = page.cumulative?.apiValue
  assert.ok(totals)
  assert.equal(totals.closedResetSegments, 1)
  assert.equal(totals.closedObservedUSD, 12.5)
  // The frozen snapshot is approximate (complete:false), so a numeric subtotal
  // never advertises a complete closed-segment total.
  assert.equal(totals.closedObservedUSDComplete, false)
  assert.equal(totals.maxedSnapshots, 1)
  assert.equal(totals.apiValuePoints, 2)
  assert.equal(totals.estimatedProjections, 2)
  assert.equal(totals.projectedMinUSD, 100)
  assert.equal(totals.projectedMaxUSD, 200)
  // Retrying the fold does not add the closed segment amount twice.
  await history.compact(t0)
  const again = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(again.cumulative?.apiValue?.closedObservedUSD, 12.5)
})

test("a newer observation after a failed head write repairs the head instead of replaying a boundary", async () => {
  let failHead = false
  const { storage } = fakeStorage({
    failSet: (key) => failHead && key.startsWith("routing/quota-history-v1/series/"),
  })
  const history = new QuotaHistory(storage, () => t0 + 5 * MIN)
  const estimates = new QuotaEstimates()
  const value = (observedAt: number, observedUSD: number) => ({
    currency: "USD" as const,
    basis: "api-equivalent-not-billed" as const,
    observedUSD,
    projectedFullUSD: observedUSD * 10,
    projectionStatus: "estimated" as const,
    reason: null,
    trackingSince: observedAt - 20 * MIN,
    observedAt,
    spanMs: 20 * MIN,
    quotaDeltaPercent: 10,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0,
    complete: false as const,
  })
  const values = {
    valueFor: (_sourceID: string, _windowName: string, at: number) => ({
      apiValue: value(at, at === t0 - 10 * MIN ? 0.5 : at === t0 ? 1 : 2),
      apiValueSnapshots: [],
      commit: () => {},
    }),
  }

  const previous = usageAt(t0 - 10 * MIN, 50)
  estimates.observe(previous, t0 - 10 * MIN)
  await history.record(previous, estimates, t0 - 10 * MIN, undefined, values)

  failHead = true
  const orphan = usageAt(t0, 40)
  estimates.observe(orphan, t0)
  await assert.rejects(history.record(orphan, estimates, t0, undefined, values))
  failHead = false

  const newer = usageAt(t0 + 5 * MIN, 45)
  estimates.observe(newer, t0 + 5 * MIN)
  assert.equal(await history.record(newer, estimates, t0 + 5 * MIN, undefined, values), true)

  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.points.length, 3)
  assert.deepEqual(page.points.map((point) => point.cycleBoundary), [false, true, false])
  assert.equal(page.points[1].apiValue?.observedUSD, 1)
  assert.equal(page.points[2].apiValue?.observedUSD, 2)
})

test("drops a malformed archived api value without deleting or poisoning the archive", async () => {
  const { storage, map } = fakeStorage()
  const history = new QuotaHistory(storage, () => t0)
  const estimates = new QuotaEstimates()
  await record(history, estimates, usageAt(t0, 40), t0)
  const at = t0 - 5 * MIN
  map.set(pointKeyFor("go", "weekly", at), {
    ...storedPoint("go", "weekly", at),
    apiValue: {
      currency: "EUR", basis: "api-equivalent-not-billed", observedUSD: 1,
      projectedFullUSD: 10, projectionStatus: "estimated", reason: null,
      trackingSince: at - MIN, observedAt: at, spanMs: MIN, quotaDeltaPercent: 5,
      records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false,
    },
  })
  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.points.length, 2)
  const malformed = page.points.find((point) => point.observedAt === at)
  assert.ok(malformed)
  assert.equal(malformed.apiValue, undefined)
  assert.equal(map.has(pointKeyFor("go", "weekly", at)), true)
  assert.equal(page.cumulative, null)
})

test("head repair runs before lazy valuation so a reset is not replayed", async () => {
  let failHead = false
  const { storage } = fakeStorage({
    failSet: (key) => failHead && key.startsWith("routing/quota-history-v1/series/"),
  })
  const config = parseConfig({
    usageSources: { openai: "codex" },
    tokenRates: [{
      providerID: "openai", modelID: "m", inputPerMillion: 10, outputPerMillion: 20,
      currency: "USD", source: "test", asOf: 1,
    }],
  })
  const tracker = new QuotaValueTracker(config)
  const history = new QuotaHistory(storage, () => t0 + 25 * MIN)
  const estimates = new QuotaEstimates()
  const observe = async (at: number, percent: number) => {
    const usage = usageAt(at, percent, { sourceID: "codex" })
    estimates.observe(usage, at)
    const plan = await tracker.prepare(usage, at, new Map())
    return history.record(usage, estimates, at, undefined, plan)
  }
  await observe(t0, 20)
  tracker.addTokenRecord({
    hostContractVersion: "2.0.18", hostEventID: "event", sourceEvent: "session.step.ended",
    hostSessionID: "s", hostMessageID: "m", hostProjectID: "p", parentSessionID: null,
    hostAgentID: null, providerID: "openai", modelID: "m", variant: null,
    completedAt: t0 + 5 * MIN, counts: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported", partial: false,
  } as never)
  await observe(t0 + 10 * MIN, 25)
  failHead = true
  await assert.rejects(observe(t0 + 16 * MIN, 2))
  failHead = false
  await observe(t0 + 21 * MIN, 5)

  const page = await history.query({ sourceID: "codex", windowName: "weekly" }) as QuotaHistoryResult
  const resets = page.points.flatMap((point) => point.apiValueSnapshots ?? []).filter((snapshot) => snapshot.event === "reset")
  assert.equal(resets.length, 1)
  const last = page.points[page.points.length - 1]
  assert.equal(last.observedAt, t0 + 21 * MIN)
  assert.equal(last.apiValueSnapshots?.length ?? 0, 0)
  assert.equal(last.apiValue?.trackingSince, t0 + 16 * MIN)
})

test("status suppresses frozen dollars when a newer observation could not be archived", async () => {
  let failPoints = false
  const { storage } = fakeStorage({
    failSet: (key) => failPoints && key.startsWith("routing/quota-history-v1/points/"),
  })
  const config = parseConfig({ usageSources: { openai: "codex" } })
  const tracker = new QuotaValueTracker(config)
  const now = Date.now()
  const firstAt = now - 2_000
  const secondAt = now - 1_000
  const rawUsage = (at: number, percent: number) => ({
    schemaVersion: 1,
    updatedAt: new Date(at).toISOString(),
    models: { go: {} },
    sources: Object.fromEntries(["go", "codex", "cursor"].map((id) => [id, {
      authenticated: true, checkedAt: new Date(at).toISOString(), stale: false, error: null,
      windows: id === "codex" ? [{ name: "weekly", usedPercent: percent, state: "ok", resetsAt: null }] : [],
      nextAvailableAt: null, availability: "available",
    }])),
  })
  let rawAt = firstAt
  let rawPercent = 50
  let current = usageAt(firstAt, 50, { sourceID: "codex" })
  const routing = await registerAgentRouting({
    model: { list: async () => ({ data: [{ providerID: "openai", id: "model-a", enabled: true }] }) },
    storage,
    rpc: () => ({ status: async () => rawUsage(rawAt, rawPercent) }),
    agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
  } as never, config, current, undefined, undefined, tracker)
  assert.ok(routing)
  try {
    const first = await routing.status() as { sources: Record<string, { windows: Array<{ apiValue?: { observedAt: number } }> }> }
    assert.equal(first.sources.openai.windows[0].apiValue?.observedAt, firstAt)

    rawAt = secondAt
    rawPercent = 55
    current = usageAt(secondAt, 55, { sourceID: "codex" })
    failPoints = true
    await routing.refresh()
    const second = await routing.status() as { sources: Record<string, { windows: Array<{ usedPercent: number; apiValue?: unknown }> }> }
    assert.equal(second.sources.openai.windows[0].usedPercent, 55)
    assert.equal(second.sources.openai.windows[0].apiValue, undefined)
  } finally {
    await routing.dispose()
  }
})

test("status marks dollars held from an earlier reading without restamping them", async () => {
  const { storage } = fakeStorage()
  const config = parseConfig({ usageSources: { openai: "codex" } })
  const now = Date.now()
  const [firstAt, secondAt] = [now - 2_000, now - 1_000]
  const resetsAt = now + DAY
  const rawUsage = (at: number, percent: number) => ({
    schemaVersion: 1,
    updatedAt: new Date(at).toISOString(),
    models: { go: {} },
    sources: Object.fromEntries(["go", "codex", "cursor"].map((id) => [id, {
      authenticated: true, checkedAt: new Date(at).toISOString(), stale: false, error: null,
      windows: id === "codex" ? [{ name: "weekly", usedPercent: percent, state: "ok", resetsAt: new Date(resetsAt).toISOString() }] : [],
      nextAvailableAt: null, availability: "available",
    }])),
  })
  let raw = rawUsage(firstAt, 50)
  const routing = await registerAgentRouting({
    model: { list: async () => ({ data: [{ providerID: "openai", id: "model-a", enabled: true }] }) },
    storage,
    rpc: () => ({ status: async () => raw }),
    agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
  } as never, config, usageAt(firstAt, 50, { sourceID: "codex", resetsAt }), undefined, undefined, new QuotaValueTracker(config))
  assert.ok(routing)
  type Status = { sources: Record<string, { checkedAt: number; windows: Array<{ apiValue?: { observedAt: number }; apiValueHeldFrom?: number }> }> }
  try {
    const first = (await routing.status() as Status).sources.openai!.windows[0]!
    assert.equal(first.apiValue?.observedAt, firstAt)
    assert.equal("apiValueHeldFrom" in first, false)

    // An unproven drop under the same deadline is held, not recorded.
    raw = rawUsage(secondAt, 10)
    await routing.refresh()
    const source = (await routing.status() as Status).sources.openai!
    assert.equal(source.checkedAt, secondAt)
    assert.equal(source.windows[0]!.apiValue?.observedAt, firstAt)
    assert.equal(source.windows[0]!.apiValueHeldFrom, firstAt)
  } finally {
    await routing.dispose()
  }
})

const claudeWindows = (percent: number): UsageWindow[] => [
  { name: "5h", usedPercent: percent, state: "ok", resetsAt: null },
  { name: "7d", usedPercent: 47, state: "ok", resetsAt: null },
]

function claudeFixture(storage: never) {
  const config = parseConfig({ usageSources: { "claude-agent": "claude-agent" } })
  // A fresh set of objects over the same storage is a plugin restart.
  const start = () => {
    const tracker = new QuotaValueTracker(config)
    const history = new QuotaHistory(storage, () => t0)
    const estimates = new QuotaEstimates()
    const observe = async (at: number, percent: number, now = at) => {
      const usage = usageAt(at, percent, { sourceID: "claude-agent", windows: claudeWindows(percent) })
      estimates.observe(usage, now)
      const plan = await tracker.prepare(usage, now, new Map())
      return history.record(usage, estimates, now, new Set(["claude-agent"]), plan)
    }
    return { tracker, history, observe }
  }
  return { start }
}

test("a restarted process seeds a window from the observation clock already in the archive", async () => {
  const { storage, map } = fakeStorage()
  const fixture = claudeFixture(storage)
  const first = fixture.start()
  assert.equal(await first.observe(t0, 10), true)
  const stored = structuredClone(map.get(pointKeyFor("claude-agent", "5h", t0))) as { apiValue?: unknown }
  assert.ok(stored.apiValue, "the first process archived a value")

  // Restart: the usage source re-reports the same checkedAt, so no new point is written.
  const second = fixture.start()
  assert.equal(second.tracker.latestValue("claude-agent", "5h"), undefined)
  assert.equal(await second.observe(t0, 10, t0 + 3 * MIN), false)
  for (const name of ["5h", "7d"]) {
    assert.equal(second.tracker.latestValue("claude-agent", name)?.observedAt, t0, `${name} is valued after restart`)
  }
  assert.equal(pointKeys(map).length, 2, "no duplicate point")
  assert.deepEqual(map.get(pointKeyFor("claude-agent", "5h", t0)), stored, "an archived value is never rewritten")

  // The seed is committed but uncorroborated: the token buffer was not live at the
  // seeded clock, so the next fresh observation reanchors (reason: restarted)
  // instead of pairing the full quota delta with an undercounted spend.
  assert.equal(second.tracker.latestValue("claude-agent", "5h")?.reason, VALUE_REASON_RESTARTED)
  assert.equal(await second.observe(t0 + 5 * MIN, 11), true)
  assert.equal(await second.observe(t0 + 10 * MIN, 12), true)
  const page = await second.history.query({ sourceID: "claude-agent", windowName: "5h" }) as QuotaHistoryResult
  assert.equal(page.points.length, 3)
  assert.equal(page.points[1].apiValue?.reason, VALUE_REASON_RESTARTED)
  assert.equal(page.points[1].apiValue?.trackingSince, t0 + 5 * MIN)
  assert.equal(page.points[1].apiValue?.spanMs, 0)
  assert.equal(page.points[2].apiValue?.trackingSince, t0 + 5 * MIN)
  assert.equal(page.points[2].apiValue?.spanMs, 5 * MIN)
})

test("a cached clock is seeded once and never rewrites the point on later reads", async () => {
  const { storage, map } = fakeStorage()
  const fixture = claudeFixture(storage)
  const first = fixture.start()
  await first.observe(t0, 10)
  const second = fixture.start()
  await second.observe(t0, 10, t0 + MIN)
  const before = structuredClone(map.get(pointKeyFor("claude-agent", "7d", t0)))
  const latest = second.tracker.latestValue("claude-agent", "7d")
  await second.observe(t0, 10, t0 + 2 * MIN)
  await second.observe(t0, 10, t0 + 3 * MIN)
  assert.deepEqual(map.get(pointKeyFor("claude-agent", "7d", t0)), before)
  assert.deepEqual(second.tracker.latestValue("claude-agent", "7d"), latest)
})

test("an archived point written before values existed gains its apiValue and the tracker is committed", async () => {
  const { storage, map } = fakeStorage()
  for (const name of ["5h", "7d"]) seedSeries(map, "claude-agent", name, [t0])
  const { tracker, history, observe } = claudeFixture(storage).start()
  assert.equal(await observe(t0, 50), false)
  for (const name of ["5h", "7d"]) {
    assert.equal(tracker.latestValue("claude-agent", name)?.observedAt, t0)
  }
  const page = await history.query({ sourceID: "claude-agent", windowName: "5h" }) as QuotaHistoryResult
  assert.equal(page.points.length, 1)
  assert.equal(page.points[0].apiValue?.observedAt, t0)
  assert.equal(page.points[0].apiValue?.trackingSince, t0)
})

test("a point that survived a crash is reused and still commits the tracker", async () => {
  const { storage, map } = fakeStorage()
  for (const name of ["5h", "7d"]) {
    seedSeries(map, "claude-agent", name, [t0 - 10 * MIN])
    // The point landed but the head write never did.
    map.set(pointKeyFor("claude-agent", name, t0), storedPoint("claude-agent", name, t0))
  }
  const { tracker, history, observe } = claudeFixture(storage).start()
  assert.equal(await observe(t0, 50), false)
  for (const name of ["5h", "7d"]) {
    assert.equal(tracker.latestValue("claude-agent", name)?.observedAt, t0)
  }
  const page = await history.query({ sourceID: "claude-agent", windowName: "7d" }) as QuotaHistoryResult
  assert.equal(page.points.length, 2)
  assert.equal(page.points[1].observedAt, t0)
  assert.equal(page.points[1].apiValue?.observedAt, t0)
  // The reused point is a seed, so the next observation reanchors rather than
  // trusting a buffer that was not live when that point was written.
  assert.equal(await observe(t0 + 5 * MIN, 51), true)
  const next = await history.query({ sourceID: "claude-agent", windowName: "7d" }) as QuotaHistoryResult
  assert.equal(next.points[2].apiValue?.trackingSince, t0 + 5 * MIN)
  assert.equal(next.points[2].apiValue?.reason, VALUE_REASON_RESTARTED)
})

test("a window with no plan this read stays unseeded and is valued on the next read", async () => {
  const { storage, map } = fakeStorage()
  for (const name of ["5h", "7d"]) seedSeries(map, "claude-agent", name, [t0])
  const config = parseConfig({ usageSources: { "claude-agent": "claude-agent" } })
  const tracker = new QuotaValueTracker(config)
  const history = new QuotaHistory(storage, () => t0)
  const estimates = new QuotaEstimates()
  const usage = usageAt(t0, 50, { sourceID: "claude-agent", windows: claudeWindows(50) })
  estimates.observe(usage, t0)
  await history.record(usage, estimates, t0, new Set(["claude-agent"]), undefined)
  assert.equal(tracker.latestValue("claude-agent", "5h"), undefined)
  await history.record(usage, estimates, t0, new Set(["claude-agent"]), await tracker.prepare(usage, t0, new Map()))
  assert.equal(tracker.latestValue("claude-agent", "5h")?.observedAt, t0)
})

test("a same-clock seed never rewrites a stored apiValue and is not repeated on later reads", async () => {
  const { storage, map } = fakeStorage()
  seedSeries(map, "go", "weekly", [t0])
  const apiValue = (observedUSD: number) => ({
    currency: "USD" as const,
    basis: "api-equivalent-not-billed" as const,
    observedUSD,
    projectedFullUSD: observedUSD * 10,
    projectionStatus: "estimated" as const,
    reason: null,
    trackingSince: t0 - 20 * MIN,
    observedAt: t0,
    spanMs: 20 * MIN,
    quotaDeltaPercent: 10,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0,
    complete: false as const,
  })
  map.set(pointKeyFor("go", "weekly", t0), { ...storedPoint("go", "weekly", t0), apiValue: apiValue(5) })
  const before = structuredClone(map.get(pointKeyFor("go", "weekly", t0)))
  let seeds = 0
  let commits = 0
  const values = {
    valueFor: (_sourceID: string, _windowName: string, _at: number, options?: { seed?: boolean }) => {
      if (options?.seed === true) seeds += 1
      return { apiValue: apiValue(7), apiValueSnapshots: [], commit: () => { commits += 1 } }
    },
  }
  const history = new QuotaHistory(storage, () => t0)
  const estimates = new QuotaEstimates()
  const usage = usageAt(t0, 50)
  estimates.observe(usage, t0)
  for (let read = 0; read < 3; read += 1) {
    assert.equal(await history.record(usage, estimates, t0 + read * MIN, undefined, values), false)
  }
  assert.equal(seeds, 1, "the cached clock is seeded exactly once")
  assert.equal(commits, 1, "the tracker is committed exactly once")
  assert.deepEqual(map.get(pointKeyFor("go", "weekly", t0)), before, "the stored point is not rewritten")
  assert.equal(pointKeys(map).length, 1, "no duplicate point")
})

// ---- closed-window archive ----
const windowKeyFor = (sourceID: string, windowName: string, at: number) =>
  `routing/quota-history-v1/windows/${encodeURIComponent(JSON.stringify([sourceID, windowName]))}/${String(at).padStart(16, "0")}`
const windowKeys = (map: Map<string, unknown>) =>
  [...map.keys()].filter((key) => key.startsWith("routing/quota-history-v1/windows/"))

test("one durable current checkpoint retains its observed anchor through moves, restarts and compaction", async () => {
  const { storage, map } = fakeStorage()
  const { record: rec, windows } = windowHarness(storage)
  let history = new QuotaHistory(storage, () => t0 + DAY)
  for (let i = 0; i < 20; i++) {
    const at = t0 + i * MIN
    await rec(history, at, 40 + i, { resetsAt: t0 + DAY + i * MIN, resetEstimated: i % 2 === 0 })
    const before = structuredClone([...map])
    const current = await history.currentCheckpoint("go", "weekly", at)
    assert.equal(current?.instanceAnchorAt, t0)
    assert.equal(current?.apiValue?.observedAt, at)
    assert.deepEqual([...map], before, "checkpoint reads never persist or maintain")
    history = new QuotaHistory(storage, () => t0 + DAY)
  }
  assert.equal([...map.keys()].filter((key) => key.startsWith("routing/quota-history-v1/series/")).length, 1)
  assert.equal(await history.currentCheckpoint("codex", "weekly", t0 + 19 * MIN), undefined)
  assert.equal(await history.currentCheckpoint("go", "weekly", t0), undefined)
  await rec(history, t0 + 20 * MIN, 1, { resetsAt: t0 + 2 * DAY })
  const row = (await windows(history)).windows![0]
  assert.equal(row.instanceAnchorAt, t0)
  assert.equal((await history.currentCheckpoint("go", "weekly", t0 + 20 * MIN))?.instanceAnchorAt, t0 + 20 * MIN)
  const frozen = structuredClone(map.get(windowKeyFor("go", "weekly", t0 + 19 * MIN)))
  await history.compact(t0 + 100 * DAY)
  assert.equal(pointKeys(map).length, 0)
  assert.equal((await history.currentCheckpoint("go", "weekly", t0 + 20 * MIN))?.apiValue?.observedAt, t0 + 20 * MIN)
  assert.deepEqual(map.get(windowKeyFor("go", "weekly", t0 + 19 * MIN)), frozen)
})

test("checkpoint visibility follows durable head writes and pending closures through rebound repair", async () => {
  for (const stage of ["windows", "points", "series"]) {
    let fail = false
    const { storage, map } = fakeStorage({ failSet: (key) => fail && key.startsWith(`routing/quota-history-v1/${stage}/`) })
    const { record: rec, windows } = windowHarness(storage)
    let history = new QuotaHistory(storage, () => t0 + DAY)
    await rec(history, t0, 50)
    fail = true
    await assert.rejects(rec(history, t0 + MIN, 2))
    assert.equal(await history.currentCheckpoint("go", "weekly", t0 + MIN), undefined, stage)
    if (stage === "points") assert.equal(await history.currentCheckpoint("go", "weekly", t0), undefined, "closed before point")
    fail = false
    history = new QuotaHistory(storage, () => t0 + DAY)
    await rec(history, t0 + 2 * MIN, 60) // rebound: row, point and repair are separate durable checkpoints
    const expectedAnchor = stage === "series" ? t0 + MIN : stage === "points" ? t0 + 2 * MIN : t0
    assert.equal((await history.currentCheckpoint("go", "weekly", t0 + 2 * MIN))?.instanceAnchorAt, expectedAnchor)
    assert.equal((await windows(history)).windows!.length, stage === "windows" ? 0 : 1)
    assert.equal(windowKeys(map).length, stage === "windows" ? 0 : 1)
  }
})

test("checkpoint seed failures retry, corrupt optional money is stripped, and legacy frozen rows are never upgraded", async () => {
  let fail = false
  const { storage, map } = fakeStorage({ failSet: (key) => fail && key.startsWith("routing/quota-history-v1/series/") })
  seedSeries(map, "go", "weekly", [t0])
  const { record: rec, windows } = windowHarness(storage)
  const history = new QuotaHistory(storage, () => t0 + DAY)
  fail = true
  await rec(history, t0, 50)
  assert.equal((await history.currentCheckpoint("go", "weekly", t0))?.apiValue, undefined)
  fail = false
  await rec(history, t0, 50)
  assert.equal((await history.currentCheckpoint("go", "weekly", t0))?.apiValue?.projectedFullUSD, usdAt(t0) * 10)
  const head = map.get(seriesKeyFor("go", "weekly")) as Record<string, unknown>
  map.set(seriesKeyFor("go", "weekly"), { ...head, currentValue: { ...apiAt(t0, 0), observedAt: t0 + 1 } })
  assert.equal((await history.currentCheckpoint("go", "weekly", t0))?.apiValue, undefined)
  const old = { version: 1, sourceID: "go", windowName: "weekly", lastObservedAt: t0 - MIN, nextObservedAt: t0,
    lastPercent: 50, nextPercent: 10, resetsAt: null, nextResetsAt: null, resetEstimated: false, deadlineCrossed: false }
  map.set(windowKeyFor("go", "weekly", t0 - MIN), old)
  const row = (await windows(history)).windows![0]
  assert.equal(row.instanceAnchorAt, undefined)
  assert.equal(row.finalEstimateReason, "No estimate recorded")
  assert.deepEqual(map.get(windowKeyFor("go", "weekly", t0 - MIN)), old)
})

test("two overlapping current windows recover without repricing; closure freezes the last valid projection", async (t) => {
  let now = t0
  t.mock.method(Date, "now", () => now)
  const config = parseConfig({ fetchApiPrices: false, usageSources: { openai: "codex", other: "go" }, tokenRates: [
    { providerID: "openai", modelID: "m", inputPerMillion: 1, outputPerMillion: 1, currency: "USD", source: "test", asOf: 1 },
    { providerID: "other", modelID: "m", inputPerMillion: 1, outputPerMillion: 1, currency: "USD", source: "test", asOf: 1 },
  ] })
  const { storage, map } = fakeStorage()
  let tracker = new QuotaValueTracker(config, t0)
  let history = new QuotaHistory(storage, () => now)
  const estimates = new QuotaEstimates()
  const data = (at: number, short: number, long: number) => usageAt(at, short, { sourceID: "codex", windows: [
    { name: "5h", usedPercent: short, state: "ok", resetsAt: null },
    { name: "7d", usedPercent: long, state: "ok", resetsAt: null },
  ] })
  const observe = async (at: number, short: number, long: number) => {
    now = at
    const usage = data(at, short, long)
    estimates.observe(usage, at)
    await history.record(usage, estimates, at, undefined, await tracker.prepare(usage, at, new Map()))
  }
  const token = (id: string, at: number, provider = "openai", input = 1_000_000) => ({
    hostEventID: id, completedAt: at, providerID: provider, modelID: "m", variant: null,
    counts: { input, output: 0, cacheRead: 0, cacheWrite: 0 }, partial: false, usageStatus: "reported",
  } as never)
  await observe(t0, 20, 30)
  tracker.addTokenRecord(token("one", t0 + 5 * MIN))
  tracker.addTokenRecord(token("other-source", t0 + 5 * MIN, "other", 9_000_000))
  await observe(t0 + 10 * MIN, 25, 32)
  await observe(t0 + 20 * MIN, 30, 34)
  const short = (await history.currentCheckpoint("codex", "5h", now))!
  const long = (await history.currentCheckpoint("codex", "7d", now))!
  assert.equal(short.apiValue?.projectedFullUSD, 10)
  assert.equal(long.apiValue?.projectedFullUSD, 25)
  assert.equal(short.instanceAnchorAt, t0)
  assert.equal(long.instanceAnchorAt, t0)
  tracker = new QuotaValueTracker(config, now + 1)
  history = new QuotaHistory(storage, () => now)
  config.tokenRates![0].inputPerMillion = 10 // Must not reprice the recovered clock.
  const routing = await registerAgentRouting({
    model: { list: async () => ({ data: [] }) }, storage,
    rpc: () => ({ status: async () => { throw new Error("not needed") } }),
    agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
  } as never, config, data(now, 30, 34), undefined, undefined, tracker)
  try {
    const status = await routing!.status() as any
    // The routing gateway now measures from the ledger, but this fixture's ledger
    // is empty, so the durable projection is unchanged and the measurement is a
    // zero lower bound for the span (never "complete").
    const statusValue = status.sources.openai.windows[0].apiValue
    assert.equal(statusValue.projectedFullUSD, short.apiValue?.projectedFullUSD)
    assert.equal(statusValue.observedUSD, short.apiValue?.observedUSD)
    assert.equal(statusValue.observedAt, short.apiValue?.observedAt)
    assert.equal(statusValue.measuredUSD, 0, "an empty ledger reports a zero lower bound")
    assert.equal(statusValue.measuredComplete, false)
    assert.equal(status.sources.openai.windows[0].instanceAnchorAt, t0)
    // Both windows of the source resolve through one batched read; each still carries its own value.
    const longValue = status.sources.openai.windows[1].apiValue
    assert.equal(status.sources.openai.windows[1].name, "7d")
    assert.equal(longValue.projectedFullUSD, long.apiValue?.projectedFullUSD)
    assert.equal(longValue.observedAt, long.apiValue?.observedAt)
    assert.equal(longValue.measuredUSD, 0)
    assert.equal(status.sources.openai.windows[1].instanceAnchorAt, t0)
    now += 6 * MIN
    assert.equal((await routing!.status() as any).sources.openai.windows[0].apiValue, undefined)
  } finally { await routing!.dispose() }
  await observe(t0 + 27 * MIN, 32, 35)
  assert.equal((await history.currentCheckpoint("codex", "5h", now))?.apiValue?.reason, VALUE_REASON_RESTARTED)
  await observe(t0 + 30 * MIN, 1, 36)
  const key = windowKeyFor("codex", "5h", t0 + 27 * MIN)
  const frozen = structuredClone(map.get(key))
  assert.deepEqual((frozen as any).finalEstimate, short.apiValue)
  assert.equal((await history.currentCheckpoint("codex", "5h", now))?.instanceAnchorAt, now)
  assert.equal((await history.currentCheckpoint("codex", "7d", now))?.instanceAnchorAt, t0)
  tracker.addTokenRecord(token("late", t0 + 10 * MIN, "openai", 100_000_000))
  tracker.removeTokenRecords([token("one", t0 + 5 * MIN)])
  config.tokenRates![0].inputPerMillion = 100
  await observe(t0 + 35 * MIN, 2, 37)
  assert.deepEqual(map.get(key), frozen)
  assert.equal((await history.currentCheckpoint("codex", "5h", now))?.apiValue?.observedUSD, null)
})

// Distinct per observation minute, so a row can prove which point it copied.
const usdAt = (at: number) => Math.floor(at / MIN) % 997 + 1
const apiAt = (observedAt: number, observedUSD: number) => ({
  currency: "USD" as const,
  basis: "api-equivalent-not-billed" as const,
  observedUSD,
  projectedFullUSD: observedUSD * 10,
  projectionStatus: "estimated" as const,
  reason: null,
  trackingSince: observedAt - 20 * MIN,
  observedAt,
  spanMs: 20 * MIN,
  quotaDeltaPercent: 10,
  records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0,
  complete: false as const,
})
const unavailableAt = (at: number): QuotaApiValue => ({
  ...apiAt(at, 1), projectedFullUSD: null, projectionStatus: "unavailable", reason: "API prices unavailable",
})
const maxedAt = (at: number) => ({ event: "maxed" as const, segmentID: `qseg:${at}`, capturedAt: at, value: apiAt(at, usdAt(at)) })
// A matched observation the live tracker rejected before its coverage checks:
// short span (or slow delta), positive quota delta, clean record counts.
const partialAt = (observedAt: number, observedUSD: number, over: Partial<QuotaApiValue> = {}): QuotaApiValue => ({
  ...apiAt(observedAt, observedUSD),
  projectedFullUSD: null,
  projectionStatus: "unavailable",
  reason: VALUE_REASON_NEED_SPAN,
  quotaDeltaPercent: 2,
  spanMs: 5 * MIN,
  trackingSince: observedAt - 5 * MIN,
  coverageProven: true,
  ...over,
})

function windowHarness(storage: never, snapshots: Record<number, unknown[]> = {}, apiValues: Record<number, QuotaApiValue> = {}) {
  const estimates = new QuotaEstimates()
  const values = {
    valueFor: (_sourceID: string, _windowName: string, at: number) => ({
      apiValue: apiValues[at] ?? apiAt(at, usdAt(at)), apiValueSnapshots: snapshots[at] ?? [], commit: () => {},
    }),
  }
  const record = (history: QuotaHistory, at: number, percent: number, options: Parameters<typeof usageAt>[2] = {}) => {
    const usage = usageAt(at, percent, options)
    estimates.observe(usage, at)
    return history.record(usage, estimates, at, undefined, values as never)
  }
  const windows = async (history: QuotaHistory, extra: Record<string, unknown> = {}) => {
    const page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly", ...extra }) as QuotaHistoryResult
    assert.equal(page.status, "ok")
    return page
  }
  return { record, windows, storage }
}

test("stored closures that only rounded down are not served as closed windows", async () => {
  const { storage, map } = fakeStorage()
  const row = (at: number, lastPercent: number, nextPercent: number, deadlineCrossed = false) =>
    map.set(windowKeyFor("go", "weekly", at), {
      version: 1, sourceID: "go", windowName: "weekly", lastObservedAt: at, nextObservedAt: at + 1,
      lastPercent, nextPercent, resetsAt: deadlineCrossed ? at + 1 : null, resetEstimated: false,
      nextResetsAt: null, deadlineCrossed,
    })
  row(t0, 38.77, 38)
  row(t0 + MIN, 39.02, 39)
  row(t0 + 2 * MIN, 40, 38)
  row(t0 + 3 * MIN, 1, 0, true)
  const page = await new QuotaHistory(storage, () => t0 + 60 * MIN)
    .query({ kind: "windows", sourceID: "go", windowName: "weekly", limit: 2 }) as QuotaHistoryResult
  assert.deepEqual(page.windows!.map((entry) => entry.lastObservedAt), [t0 + 2 * MIN, t0 + 3 * MIN])
  assert.equal(page.nextCursor, null)
  assert.equal(map.size, 4, "hidden rows are never deleted")
})

test("family windows do not reuse pre-split projections when an open window closes", async () => {
  const sourceID = "antigravity"
  const windowName = "gemini_weekly"
  const oldAt = t0 - 60 * MIN
  const oldValue = apiAt(oldAt, 7)
  const oldClosed = {
    version: 1, sourceID, windowName, lastObservedAt: oldAt, nextObservedAt: oldAt + MIN,
    lastPercent: 50, nextPercent: 10, resetsAt: null, resetEstimated: false, nextResetsAt: null,
    deadlineCrossed: false, apiValue: oldValue, finalEstimate: oldValue,
  }
  const oldKey = windowKeyFor(sourceID, windowName, oldAt)
  const resetAt = t0 + MIN
  for (const candidate of [
    apiAt(t0, 30),
    { ...apiAt(t0, 30), family: "claude_gpt" },
    partialAt(t0, 30),
  ]) {
    const legacy = { ...candidate, measuredUSD: 30, measuredSince: t0 - 20 * MIN, measuredComplete: false }
    const { storage, map } = fakeStorage()
    map.set(oldKey, oldClosed)
    map.set(seriesKeyFor(sourceID, windowName), {
      version: 1, sourceID, windowName, lastObservedAt: t0, lastPercent: 50, lastResetsAt: null,
      lastResetEstimated: false, instanceAnchorAt: t0 - 20 * MIN, currentValue: legacy,
      ...(legacy.projectionStatus === "estimated" ? { latestEstimate: legacy } : {}),
    })
    map.set(pointKeyFor(sourceID, windowName, t0), { ...storedPoint(sourceID, windowName, t0), apiValue: legacy })
    const history = new QuotaHistory(storage, () => resetAt)
    const read = () => history.query({ kind: "windows", sourceID, windowName }) as Promise<QuotaHistoryResult>
    const open = await read()
    assert.equal(open.savedEstimate, undefined)
    assert.equal(open.savedMeasurement, undefined)
    const checkpoint = await history.currentCheckpoint(sourceID, windowName, t0)
    assert.equal(checkpoint?.instanceAnchorAt, t0 - 20 * MIN, "only the money is suppressed")
    assert.equal(checkpoint.apiValue, undefined)

    const reset = usageAt(resetAt, 1, { sourceID, windows: [{ name: windowName, usedPercent: 1, state: "ok", resetsAt: null }] })
    await record(history, new QuotaEstimates(), reset)
    const rows = (await read()).windows!
    assert.equal(rows.length, 2)
    const newlyClosed = rows.find((row) => row.lastObservedAt === t0)
    assert.ok(newlyClosed)
    assert.equal(newlyClosed.finalEstimate, undefined)
    assert.equal(newlyClosed.finalEstimateReason, "No estimate recorded")
    assert.equal(newlyClosed.apiValue, undefined)
    assert.deepEqual(rows.find((row) => row.lastObservedAt === oldAt), { ...oldClosed, unobservedMs: MIN })
    assert.deepEqual(map.get(oldKey), oldClosed, "already-closed rows aren't changed")
  }
})

test("a saved partial estimate is exposed when the live value and closed windows are absent", async () => {
  const { storage } = fakeStorage()
  const at = t0 + 5 * MIN
  const { record: rec, windows } = windowHarness(storage, {}, {
    [t0]: partialAt(t0, 0, { trackingSince: t0, spanMs: 0, quotaDeltaPercent: 0 }),
    [at]: partialAt(at, 1.234),
  })
  const history = new QuotaHistory(storage, () => at + MIN)
  await rec(history, t0, 20)
  await rec(history, at, 22)

  const page = await windows(history)
  assert.deepEqual(page.windows, [], "no closed window and so no average")
  assert.deepEqual(page.savedEstimate, {
    basis: "api-equivalent-not-billed",
    projectedFullUSD: 61.7,
    observedUSD: 1.234,
    quotaDeltaPercent: 2,
    spanMs: 5 * MIN,
    trackingSince: t0,
    observedAt: at,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0,
    partial: true,
  })
  // The same series read as points carries the same fallback.
  const points = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(points.savedEstimate?.projectedFullUSD, 61.7)
})

test("a saved fallback also projects a slow interval whose delta is below the live threshold", async () => {
  const { storage } = fakeStorage()
  const at = t0 + 20 * MIN
  const { record: rec, windows } = windowHarness(storage, {}, {
    [t0]: partialAt(t0, 0, { trackingSince: t0, spanMs: 0, quotaDeltaPercent: 0 }),
    [at]: partialAt(at, 0.5, {
      reason: VALUE_REASON_NEED_DELTA, quotaDeltaPercent: 0.5, spanMs: 20 * MIN, trackingSince: t0,
    }),
  })
  const history = new QuotaHistory(storage, () => at + MIN)
  await rec(history, t0, 20)
  await rec(history, at, 20.5)
  assert.equal((await windows(history)).savedEstimate?.projectedFullUSD, 100)
  assert.equal((await windows(history)).savedEstimate?.partial, true)
})

test("a saved fallback prefers the current instance's last valid projection across a restart", async () => {
  const { storage } = fakeStorage()
  const { record: rec, windows } = windowHarness(storage, {}, {
    [t0 + 5 * MIN]: apiAt(t0 + 5 * MIN, 3),
    [t0 + 10 * MIN]: partialAt(t0 + 10 * MIN, 0, {
      trackingSince: t0 + 10 * MIN, spanMs: 0, quotaDeltaPercent: 0, reason: VALUE_REASON_RESTARTED,
    }),
  })
  const history = new QuotaHistory(storage, () => t0 + 11 * MIN)
  await rec(history, t0, 20)
  await rec(history, t0 + 5 * MIN, 30)
  await rec(history, t0 + 10 * MIN, 30)

  const page = await windows(history)
  assert.equal(page.savedEstimate?.projectedFullUSD, 30, "the last valid projection, not the restart observation")
  assert.equal(page.savedEstimate?.partial, false)
  assert.equal(page.savedEstimate?.observedAt, t0 + 5 * MIN)
})

test("a real tracker proves only fully covered short samples, and RPC carries the saved estimate", async () => {
  const config = parseConfig({ usageSources: { openai: "codex" }, tokenRates: [{
    providerID: "openai", modelID: "m", inputPerMillion: 10, outputPerMillion: 20,
    currency: "USD", source: "test", asOf: 1,
  }] })
  const run = async (cache: number) => {
    const { storage } = fakeStorage()
    const tracker = new QuotaValueTracker(config)
    const estimates = new QuotaEstimates()
    const history = new QuotaHistory(storage, () => t0 + 10 * MIN)
    const observe = async (at: number, percent: number) => {
      // A non-long window keeps the live gate above the proof floor.
      const usage = usageAt(at, percent, { sourceID: "codex", windows: [
        { name: "daily", usedPercent: percent, state: "ok", resetsAt: null },
      ] })
      estimates.observe(usage, at)
      await history.record(usage, estimates, at, undefined, await tracker.prepare(usage, at, new Map()))
    }
    await observe(t0, 20)
    tracker.addTokenRecord({
      hostContractVersion: "2.0.18", hostEventID: "e", sourceEvent: "session.step.ended",
      hostSessionID: "s", hostMessageID: "e", hostProjectID: "p", parentSessionID: null,
      hostAgentID: null, providerID: "openai", modelID: "m", variant: null, completedAt: t0 + MIN,
      counts: { input: 100_000, output: 0, reasoning: 0, cacheRead: cache, cacheWrite: 0 },
      usageStatus: "reported", partial: false,
    } as never)
    await observe(t0 + 5 * MIN, 22)
    return history.query({ kind: "windows", sourceID: "codex", windowName: "daily" }) as Promise<QuotaHistoryResult>
  }
  const clean = await run(0)
  assert.equal(clean.savedEstimate?.partial, true)
  assert.equal(clean.savedEstimate?.observedUSD, 1)
  assert.equal(clean.savedEstimate?.projectedFullUSD, 50)
  assert.equal((await run(5_000)).savedEstimate, undefined, "cache-priced work is not proven")

  const { storage } = fakeStorage()
  const history = new QuotaHistory(storage, () => t0)
  const fixture = rpcFixture({ quotaHistory: (input: never) => history.query(input) })
  await fixture.register()
  await history.record(usageAt(t0, 20), new QuotaEstimates(), t0, undefined, {
    valueFor: () => ({ apiValue: partialAt(t0, 1, {
      observedAt: t0, trackingSince: t0 - 5 * MIN,
      measuredUSD: 1, measuredSince: t0, measuredComplete: true,
    }), commit() {} }),
  } as never)
  const result = await fixture.client().quotaHistory({ kind: "windows", sourceID: "go", windowName: "weekly" }) as unknown as QuotaHistoryResult
  assert.equal(result.savedEstimate?.projectedFullUSD, 50)
  assert.deepEqual(result.savedMeasurement, {
    measuredUSD: 1, measuredSince: t0, measuredComplete: true,
    observedAt: t0, instanceAnchorAt: t0,
  })
})

// Drives a real tracker through two observations with one priced (or not) record.
function trackedHarness(over: { rate?: number } = {}) {
  const config = parseConfig({ usageSources: { openai: "codex" }, tokenRates: [{
    providerID: "openai", modelID: "m", inputPerMillion: over.rate ?? 10, outputPerMillion: 20,
    currency: "USD", source: "test", asOf: 1,
  }] })
  const { storage, map } = fakeStorage()
  const tracker = new QuotaValueTracker(config)
  const estimates = new QuotaEstimates()
  let clock = t0
  const history = new QuotaHistory(storage, () => clock)
  const observe = async (at: number, percent: number) => {
    clock = at
    const usage = usageAt(at, percent, { sourceID: "codex" })
    estimates.observe(usage, at)
    await history.record(usage, estimates, at, undefined, await tracker.prepare(usage, at, new Map()))
  }
  const token = (id: string, at: number, input: number, modelID = "m", cacheRead = 0) => tracker.addTokenRecord({
    hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
    hostSessionID: "s", hostMessageID: id, hostProjectID: "p", parentSessionID: null,
    hostAgentID: null, providerID: "openai", modelID, variant: null, completedAt: at,
    counts: { input, output: 0, reasoning: 0, cacheRead, cacheWrite: 0 },
    usageStatus: "reported", partial: false,
  } as never)
  const saved = async () =>
    (await history.query({ kind: "windows", sourceID: "codex", windowName: "weekly" }) as QuotaHistoryResult).savedEstimate
  return { config, map, history, observe, token, saved, tracker }
}

test("a one-point wobble closes no window in history or the tracker", async () => {
  const run = trackedHarness()
  await run.observe(t0, 50)
  run.token("a", t0 + MIN, 100_000)
  await run.observe(t0 + 5 * MIN, 51)
  // A multi-step descent of one point per read: rounding or rolling expiry, never
  // a cycle boundary.
  for (const [index, percent] of [50, 49, 48, 47].entries()) {
    await run.observe(t0 + (10 + index * 5) * MIN, percent)
  }
  assert.equal(windowKeys(run.map).length, 0, "no inferred reset row")
  const page = await run.history.query({ sourceID: "codex", windowName: "weekly" }) as QuotaHistoryResult
  assert.deepEqual(page.points.map((point) => point.cycleBoundary), [false, false, false, false, false, false])
  assert.equal(page.points.some((point) => (point.apiValueSnapshots?.length ?? 0) > 0), false)
  assert.equal(run.tracker.latestValue("codex", "weekly")?.trackingSince, t0, "the tracker kept its anchor")

  // A real two-point drop is one boundary in both layers.
  await run.observe(t0 + 30 * MIN, 45)
  assert.equal(windowKeys(run.map).length, 1)
  const closed = await run.history.query({ kind: "windows", sourceID: "codex", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(closed.windows?.length, 1)
  assert.equal(closed.windows?.[0].deadlineCrossed, false)
  assert.equal(run.tracker.latestValue("codex", "weekly")?.trackingSince, t0 + 30 * MIN)
})

test("history closes a window on a crossed deadline even with a one-point drop", async () => {
  const { storage, map } = fakeStorage()
  const { record: rec, windows } = windowHarness(storage)
  const history = new QuotaHistory(storage, () => t0 + 20 * MIN)
  await rec(history, t0, 50, { resetsAt: t0 + 10 * MIN })
  await rec(history, t0 + 11 * MIN, 49, { resetsAt: null })
  assert.equal(windowKeys(map).length, 1)
  const rows = (await windows(history)).windows!
  assert.equal(rows.length, 1)
  assert.equal(rows[0].deadlineCrossed, true)
  assert.equal(rows[0].nextPercent, 49)
})

test("a short-window point drops a 5-15 minute estimated value without deleting the point", async () => {
  const { storage, map } = fakeStorage()
  const at = t0 + 10 * MIN
  const value = { ...apiAt(at, 2), spanMs: 10 * MIN, trackingSince: at - 10 * MIN }
  map.set(pointKeyFor("go", "daily", at), { ...storedPoint("go", "daily", at), apiValue: value })
  const history = new QuotaHistory(storage, () => at + MIN)
  const page = await history.query({ sourceID: "go", windowName: "daily" }) as QuotaHistoryResult
  assert.equal(page.points.length, 1)
  assert.equal(page.points[0].apiValue, undefined, "a short floor rejects the value")
  assert.equal(map.get(pointKeyFor("go", "daily", at)) !== undefined, true, "the point itself is kept")
})

test("short-sample proof needs 5 minutes and 0.5 points, and unpriced or late work is not accepted", async () => {
  // Valid minimum: exactly 5 minutes and 0.5 points.
  const min = trackedHarness()
  await min.observe(t0, 20)
  min.token("a", t0 + MIN, 100_000)
  await min.observe(t0 + 5 * MIN, 20.5)
  assert.equal((await min.saved())?.projectedFullUSD, 200)
  // A late record for the frozen clock never rewrites the persisted point or the fallback.
  const pointBefore = structuredClone(min.map.get(pointKeyFor("codex", "weekly", t0 + 5 * MIN)))
  min.token("late", t0 + 2 * MIN, 900_000)
  await min.observe(t0 + 5 * MIN, 20.5)
  assert.deepEqual(min.map.get(pointKeyFor("codex", "weekly", t0 + 5 * MIN)), pointBefore)
  assert.equal((await min.saved())?.projectedFullUSD, 200)

  for (const [label, span, percent, model] of [
    ["span below floor", 4, 22, "m"],
    ["delta below floor", 10, 20.4, "m"],
    ["unpriced work", 10, 22, "unpriced"],
  ] as const) {
    const run = trackedHarness()
    await run.observe(t0, 20)
    run.token("a", t0 + MIN, 100_000, model)
    await run.observe(t0 + span * MIN, percent)
    assert.equal(await run.saved(), undefined, label)
  }
})

test("a parsed proof below the absolute floors is dropped", async () => {
  for (const over of [{ quotaDeltaPercent: 0.4 }, { spanMs: 4 * MIN, trackingSince: t0 + MIN }] as const) {
    const { storage } = fakeStorage()
    const at = t0 + 5 * MIN
    const { record: rec, windows } = windowHarness(storage, {}, {
      [t0]: partialAt(t0, 0, { trackingSince: t0, spanMs: 0, quotaDeltaPercent: 0 }),
      [at]: partialAt(at, 1, over),
    })
    const history = new QuotaHistory(storage, () => at + MIN)
    await rec(history, t0, 20)
    await rec(history, at, 22)
    assert.equal((await windows(history)).savedEstimate, undefined)
  }
})

test("a saved estimate is suppressed once the head's reset deadline has passed", async () => {
  const { storage } = fakeStorage()
  const at = t0 + 5 * MIN
  const { record: rec } = windowHarness(storage, {}, {
    [t0]: partialAt(t0, 0, { trackingSince: t0, spanMs: 0, quotaDeltaPercent: 0 }),
    [at]: partialAt(at, 1),
  })
  const first = new QuotaHistory(storage, () => at + MIN)
  await rec(first, t0, 20, { resetsAt: t0 + 10 * MIN })
  await rec(first, at, 22, { resetsAt: t0 + 10 * MIN })
  const read = (history: QuotaHistory) =>
    history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as Promise<QuotaHistoryResult>
  assert.equal((await read(first)).savedEstimate?.projectedFullUSD, 50)
  // No new observation has been archived, but the deadline is behind the query clock.
  assert.equal((await read(new QuotaHistory(storage, () => t0 + 10 * MIN))).savedEstimate, undefined)
  assert.equal((await read(new QuotaHistory(storage, () => t0 + 30 * MIN))).savedEstimate, undefined)
  const later = at + MIN
  const stale = windowHarness(storage, {}, {
    [later]: partialAt(later, 1, { trackingSince: t0, spanMs: later - t0, quotaDeltaPercent: 2 }),
  })
  await stale.record(first, later, 22, { resetsAt: at })
  assert.equal((await read(new QuotaHistory(storage, () => later + MIN))).savedEstimate?.projectedFullUSD, 50,
    "a deadline already past when observed does not mark a new reset")
})

test("a pricing basis change clears the carried projection, even when a gap coincides", async () => {
  const projectThenSkip = async (changeRate: boolean) => {
    const run = trackedHarness()
    await run.observe(t0, 20)
    run.token("a", t0 + MIN, 100_000)
    await run.observe(t0 + 10 * MIN, 25)
    await run.observe(t0 + 20 * MIN, 30)
    assert.equal((await run.saved())?.projectedFullUSD, 10)
    if (changeRate) run.config.tokenRates![0].inputPerMillion = 20
    // 20 minutes later exceeds the 15-minute gap limit: the gap and basis coincide.
    await run.observe(t0 + 40 * MIN, 31)
    return run
  }
  const basis = await projectThenSkip(true)
  assert.equal(await basis.saved(), undefined, "an estimate on the old basis is gone")
  const gap = await projectThenSkip(false)
  assert.equal((await gap.saved())?.projectedFullUSD, 10, "a gap alone keeps the instance's last valid projection")
})

test("a saved fallback coexists with a live projection as the same frozen value", async () => {
  const { storage } = fakeStorage()
  const at = t0 + 20 * MIN
  const { record: rec, windows } = windowHarness(storage, {}, {
    [t0]: partialAt(t0, 0, { trackingSince: t0, spanMs: 0, quotaDeltaPercent: 0 }),
    [at]: apiAt(at, 2),
  })
  const history = new QuotaHistory(storage, () => at + MIN)
  await rec(history, t0, 20)
  await rec(history, at, 30)
  const saved = (await windows(history)).savedEstimate
  assert.equal(saved?.projectedFullUSD, 20)
  assert.equal(saved?.partial, false)
})

// Isolation holds once the reanchoring observation is archived; until then the head
// is unchanged, and only an elapsed reset deadline (tested separately) suppresses it.
test("after a restart or reset is archived, a saved fallback does not borrow the earlier interval", async () => {
  for (const reset of [false, true]) {
    const { storage } = fakeStorage()
    const { record: rec, windows } = windowHarness(storage, {}, {
      [t0]: partialAt(t0, 0, { trackingSince: t0, spanMs: 0, quotaDeltaPercent: 0 }),
      [t0 + 5 * MIN]: partialAt(t0 + 5 * MIN, 2),
      [t0 + 10 * MIN]: partialAt(t0 + 10 * MIN, 0, {
        trackingSince: t0 + 10 * MIN, spanMs: 0, quotaDeltaPercent: 0, reason: VALUE_REASON_RESTARTED,
      }),
    })
    const history = new QuotaHistory(storage, () => t0 + 11 * MIN)
    await rec(history, t0, 20)
    await rec(history, t0 + 5 * MIN, 22)
    // A restart or a percentage drop reanchors; the earlier clean interval is a
    // different span and must not be reused.
    await rec(history, t0 + 10 * MIN, reset ? 2 : 22)
    assert.equal((await windows(history)).savedEstimate, undefined, reset ? "reset" : "restart")
  }
})

test("a saved fallback rejects coverage, count and threshold failures", async () => {
  for (const [label, over] of [
    ["legacy point without proof", { coverageProven: undefined }],
    ["coverage reason", { reason: VALUE_REASON_CACHE }],
    ["unpriced work", { records: 2, pricedRecords: 1, unpricedRecords: 1 }],
    ["partial counts", { partialRecords: 1 }],
    ["zero delta", { quotaDeltaPercent: 0 }],
    ["no priced work", { records: 0, pricedRecords: 0, unpricedRecords: 0, observedUSD: null }],
  ] as const) {
    const { storage } = fakeStorage()
    const at = t0 + 5 * MIN
    const { record: rec, windows } = windowHarness(storage, {}, {
      [t0]: partialAt(t0, 0, { trackingSince: t0, spanMs: 0, quotaDeltaPercent: 0 }),
      [at]: partialAt(at, 1, over),
    })
    const history = new QuotaHistory(storage, () => at + MIN)
    await rec(history, t0, 20)
    await rec(history, at, 22)
    assert.equal((await windows(history)).savedEstimate, undefined, label)
  }

  // Counts that do not add up are malformed, so the stored value is never a candidate.
  const { storage, map } = fakeStorage()
  seedSeries(map, "go", "weekly", [t0])
  const head = map.get(seriesKeyFor("go", "weekly")) as Record<string, unknown>
  map.set(seriesKeyFor("go", "weekly"), { ...head, currentValue: { ...partialAt(t0, 1), records: 3 } })
  const history = new QuotaHistory(storage, () => t0 + MIN)
  const page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.savedEstimate, undefined, "unmatched counts")
})

test("a failed previous-point read aborts closure; absent or malformed values stay absent", async () => {
  for (const mode of ["read-failure", "missing", "malformed"] as const) {
    let fail = false
    const { storage, map } = fakeStorage({ failGet: (key) => fail && key === pointKeyFor("go", "weekly", t0) })
    const { record: rec, windows } = windowHarness(storage)
    const history = new QuotaHistory(storage, () => t0 + MIN)
    await rec(history, t0, 70)
    const previous = structuredClone(map.get(pointKeyFor("go", "weekly", t0))) as Record<string, unknown>
    const head = structuredClone(map.get(seriesKeyFor("go", "weekly")))
    if (mode === "read-failure") {
      fail = true
      await assert.rejects(rec(history, t0 + MIN, 2))
      assert.equal(windowKeys(map).length, 0)
      assert.equal(pointKeys(map).length, 1)
      assert.deepEqual(map.get(seriesKeyFor("go", "weekly")), head)
      fail = false
    } else if (mode === "missing") map.delete(pointKeyFor("go", "weekly", t0))
    else map.set(pointKeyFor("go", "weekly", t0), { ...previous, apiValue: { observedUSD: 0 } })
    await rec(history, t0 + MIN, 2)
    const row = (await windows(history)).windows![0]
    if (mode === "read-failure") assert.deepEqual(row.apiValue, previous.apiValue)
    else assert.equal("apiValue" in row, false, mode)
  }
})

test("max alone closes nothing and never decides the window number", async () => {
  const { storage, map } = fakeStorage()
  const hit = t0 + MIN
  const reset = t0 + 3 * MIN
  const { record: rec, windows } = windowHarness(storage, {
    [hit]: [maxedAt(hit)],
    [hit + MIN]: [maxedAt(hit + MIN)], // a restarted tracker reports the limit again
  })
  let history = new QuotaHistory(storage, () => reset)
  await rec(history, t0, 80, { resetsAt: reset })
  await rec(history, hit, 100, { resetsAt: reset })
  history = new QuotaHistory(storage, () => reset)
  await rec(history, hit + MIN, 100, { resetsAt: reset })
  assert.equal(windowKeys(map).length, 0, "reaching the limit, even twice, is not a window boundary")
  await rec(history, reset, 10)
  const rows = (await windows(history)).windows!
  assert.equal(rows.length, 1)
  assert.equal("maxed" in rows[0], false)
  // The number is the last valid estimate before the boundary, not the one at the limit.
  assert.deepEqual(rows[0].finalEstimate, apiAt(hit + MIN, usdAt(hit + MIN)))
  assert.notEqual(rows[0].finalEstimate?.projectedFullUSD, apiAt(hit, usdAt(hit)).projectedFullUSD)
})

test("a projection on a point that survived a failed head write is recovered before a newer reset", async () => {
  let fail = false
  const { storage, map } = fakeStorage({ failSet: (key) => fail && key.startsWith("routing/quota-history-v1/series/") })
  const hit = t0 + MIN
  const { record: rec, windows } = windowHarness(storage)
  let history = new QuotaHistory(storage, () => t0 + 3 * MIN)
  await rec(history, t0, 90)
  fail = true
  await assert.rejects(rec(history, hit, 100))
  fail = false
  history = new QuotaHistory(storage, () => t0 + 3 * MIN)
  await rec(history, t0 + 2 * MIN, 2)
  const rows = (await windows(history)).windows!
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].apiValue, apiAt(hit, usdAt(hit)))
  assert.deepEqual(rows[0].finalEstimate, apiAt(hit, usdAt(hit)))
  assert.equal(windowKeys(map).length, 1)
})

test("a row survives a failed boundary point and a newer retry without being rewritten", async () => {
  let fail = false
  const { storage, map } = fakeStorage({ failSet: (key) => fail && key.startsWith("routing/quota-history-v1/points/") })
  const { record: rec, windows } = windowHarness(storage)
  let history = new QuotaHistory(storage, () => t0 + 3 * MIN)
  await rec(history, t0, 50)
  fail = true
  await assert.rejects(rec(history, t0 + MIN, 2))
  const frozen = structuredClone(map.get(windowKeyFor("go", "weekly", t0)))
  fail = false
  history = new QuotaHistory(storage, () => t0 + 3 * MIN)
  // Definition: a window is closed once its closing row is stored, even if the
  // observation that proved it never became a point. That 2% read is history, so
  // the rebound is the first durable point of the next cycle and the row is frozen.
  assert.equal(await rec(history, t0 + 2 * MIN, 55), true)
  await rec(history, t0 + 3 * MIN, 60)
  assert.deepEqual(map.get(windowKeyFor("go", "weekly", t0)), frozen)
  assert.deepEqual((await windows(history)).windows, [{ ...frozen as object, unobservedMs: MIN }])
  assert.equal((frozen as { nextObservedAt: number }).nextObservedAt, t0 + MIN, "the failed observation proved it")
  const points = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.deepEqual(points.points.map((point) => [point.observedAt, point.cycleBoundary]),
    [[t0, false], [t0 + 2 * MIN, true], [t0 + 3 * MIN, false]])
})

test("50% then a failed 2% then 1% closes exactly one window and the next point is the new cycle", async () => {
  let fail = false
  const { storage, map } = fakeStorage({ failSet: (key) => fail && key.startsWith("routing/quota-history-v1/points/") })
  const { record: rec, windows } = windowHarness(storage)
  let history = new QuotaHistory(storage, () => t0 + 5 * MIN)
  await rec(history, t0, 50)
  fail = true
  await assert.rejects(rec(history, t0 + MIN, 2))
  fail = false
  history = new QuotaHistory(storage, () => t0 + 5 * MIN)
  assert.equal(await rec(history, t0 + 2 * MIN, 1), true)
  assert.equal(await rec(history, t0 + 3 * MIN, 3), true)
  assert.equal(windowKeys(map).length, 1)
  const row = (await windows(history)).windows![0]
  assert.equal(row.lastObservedAt, t0)
  assert.equal(row.nextPercent, 2)
  const points = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.deepEqual(points.points.map((point) => point.cycleBoundary), [false, true, false])
})

test("closed-window queries page and range by lastObservedAt, skip malformed rows, and never compact", async () => {
  const { storage, map } = fakeStorage({ pageSize: 1 })
  const { record: rec, windows } = windowHarness(storage)
  const history = new QuotaHistory(storage, () => t0 + 100 * DAY)
  for (const [i, percent] of [90, 80, 70, 60].entries()) await rec(history, t0 + i * MIN, percent)
  const original = structuredClone(map)
  const first = (original.get(windowKeyFor("go", "weekly", t0))) as Record<string, unknown>
  const badKey = windowKeyFor("go", "weekly", t0 - 1)
  map.set(badKey, { ...first, lastObservedAt: t0 - 1, nextObservedAt: t0 - 2 })
  const wrongKey = windowKeyFor("go", "weekly", t0 - 2)
  map.set(wrongKey, first)
  // Poison the fold checkpoint: window queries must not even try compaction.
  map.set(cumulativeKeyFor("go", "weekly"), { version: 1, broken: true })
  const before = structuredClone(map)
  const one = await windows(history, { limit: 1 })
  assert.equal(one.windows?.length, 1)
  assert.equal(one.windows?.[0].lastObservedAt, t0)
  assert.equal(one.nextCursor, String(t0))
  const two = await windows(history, { limit: 1, cursor: one.nextCursor })
  assert.equal(two.windows?.[0].lastObservedAt, t0 + MIN)
  assert.equal(two.nextCursor, String(t0 + MIN))
  const three = await windows(history, { limit: 1, cursor: two.nextCursor })
  assert.equal(three.windows?.[0].lastObservedAt, t0 + 2 * MIN)
  assert.equal(three.nextCursor, null)
  assert.deepEqual((await windows(history, { from: t0 + MIN, to: t0 + MIN })).windows, two.windows)
  assert.deepEqual((await windows(history, { from: t0 + 3 * MIN })).windows, [])
  assert.deepEqual((await windows(history, { cursor: String(Number.MAX_SAFE_INTEGER) })).windows, [])
  assert.deepEqual(map, before, "no maintenance, mutation, or deletion")
})

test("windows RPC validates kind and bounds and uses the existing method", async () => {
  const query = { kind: "windows", sourceID: "go", windowName: "weekly", from: 1, to: 2, limit: 1, cursor: "0" }
  assert.deepEqual(quotaHistoryQueryFromInput(query), { ok: true, query })
  assert.deepEqual(quotaHistoryQueryFromInput({ kind: "points" }), { ok: true, query: {} })
  const { storage } = fakeStorage()
  const history = new QuotaHistory(storage, () => t0)
  const fixture = rpcFixture({ quotaHistory: (input: never) => history.query(input) })
  await fixture.register()
  const result = await fixture.client().quotaHistory(query)
  assert.equal(result.apiVersion, 1)
  assert.equal(result.status, "ok")
  assert.deepEqual(result.windows, [])
  for (const invalid of [
    { kind: "windows" }, { kind: "windows", sourceID: "go" },
    { ...query, kind: "closed" }, { ...query, kind: null },
    { ...query, from: 3 }, { ...query, to: NaN },
    { ...query, from: Number.MAX_SAFE_INTEGER + 1 },
    { ...query, limit: 1_001 }, { ...query, cursor: "01" },
    { ...query, cursor: "9007199254740992" }, { ...query, catalogCursor: "x" },
  ]) {
    assert.equal(quotaHistoryQueryFromInput(invalid).ok, false)
    await assert.rejects(fixture.client().quotaHistory(invalid), { code: "invalid_input" })
  }
})

test("closed windows use the previous durable value even when the tracker restarts at reset", async () => {
  const { storage, map } = fakeStorage()
  const fixture = claudeFixture(storage)
  const first = fixture.start()
  await first.observe(t0, 80)
  const previous = structuredClone(map.get(pointKeyFor("claude-agent", "5h", t0))) as { apiValue: unknown }
  const second = fixture.start()
  await second.observe(t0 + MIN, 2)
  const page = await second.history.query({ kind: "windows", sourceID: "claude-agent", windowName: "5h" }) as QuotaHistoryResult
  assert.equal(page.windows?.length, 1)
  assert.deepEqual(page.windows?.[0].apiValue, previous.apiValue)
  assert.equal(page.windows?.[0].deadlineCrossed, false)
  assert.deepEqual(map.get(pointKeyFor("claude-agent", "5h", t0)), previous)
})

test("window scan failure returns unavailable rather than an empty archive", async () => {
  const { storage } = fakeStorage({ failScan: (prefix) => prefix.startsWith("routing/quota-history-v1/windows/") })
  assert.deepEqual(await new QuotaHistory(storage).query({ kind: "windows", sourceID: "go", windowName: "weekly" }), {
    status: "unavailable", reason: "storage-unavailable",
  })
})

test("a closed window survives a restart and the 90-day fold exactly once, with its evidence", async () => {
  const { storage, map } = fakeStorage()
  let clock = t0
  const old = t0 - 100 * DAY
  const { record: rec, windows } = windowHarness(storage)
  let history = new QuotaHistory(storage, () => clock)
  await rec(history, old, 40, { resetsAt: old + 60 * MIN })
  assert.equal(windowKeys(map).length, 0, "the first observation closes nothing")
  // A bare percentage drop: inferred, a rolling window does this without any reset.
  assert.equal(await rec(history, old + 10 * MIN, 30, { resetsAt: old + 60 * MIN }), false, "held, not yet proven")
  history = new QuotaHistory(storage, () => clock) // restart keeps the held drop
  assert.equal(await rec(history, old + 20 * MIN, 30, { resetsAt: old + 60 * MIN }), true)
  assert.equal(await rec(history, old + 20 * MIN, 30, { resetsAt: old + 60 * MIN }), false)
  assert.equal(await rec(history, old + 30 * MIN, 35, { resetsAt: old + 60 * MIN }), true)
  // The reported deadline falls between two observations with no drop: real evidence.
  assert.equal(await rec(history, old + 70 * MIN, 36, { resetsAt: old + 120 * MIN, resetEstimated: true }), true)
  assert.equal(await rec(history, old + 71 * MIN, 37, { resetsAt: old + 120 * MIN, resetEstimated: true }), true)
  assert.equal(windowKeys(map).length, 2)

  const before = await windows(history)
  assert.deepEqual(before.points, [])
  assert.deepEqual(before.catalog, [])
  assert.equal(before.cumulative, null)
  assert.equal(before.nextCursor, null)
  assert.equal(before.metadata.rangeAppliesTo, "windows")
  assert.equal(before.metadata.closedRetention, "bounded")
  assert.equal(before.metadata.closedWindowRetentionMs, 365 * 86_400_000)
  assert.equal(before.metadata.maxClosedWindowsPerSeries, 1_000)
  assert.match(before.metadata.retentionMaintenance, /pruned by age and per-series cap/)
  const [inferred, crossed] = before.windows!
  assert.deepEqual(inferred, {
    version: 1, sourceID: "go", windowName: "weekly",
    lastObservedAt: old, nextObservedAt: old + 10 * MIN,
    instanceAnchorAt: old,
    lastPercent: 40, nextPercent: 30,
    resetsAt: old + 60 * MIN, resetEstimated: false, nextResetsAt: old + 60 * MIN,
    deadlineCrossed: false,
    confirmed: true,
    unobservedMs: 10 * MIN,
    apiValue: apiAt(old, usdAt(old)),
    finalEstimate: apiAt(old, usdAt(old)),
  })
  assert.equal(crossed.deadlineCrossed, true)
  assert.equal(crossed.unobservedMs, 30 * MIN, "a crossed reported deadline ends the uncovered span")
  assert.equal(crossed.resetEstimated, false, "the closed window's own deadline was not estimated")
  assert.equal(crossed.lastObservedAt, old + 30 * MIN)
  assert.equal(crossed.nextObservedAt, old + 70 * MIN)
  assert.equal(crossed.resetsAt, old + 60 * MIN)
  assert.equal(crossed.nextResetsAt, old + 120 * MIN)
  assert.equal(crossed.nextPercent, 36)
  assert.equal(crossed.apiValue?.observedUSD, usdAt(old + 30 * MIN))

  // Everything raw is now older than 90 days: points fold, closed windows stay.
  const rows = windowKeys(map).map((key) => structuredClone(map.get(key)))
  const points = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(points.points.length, 0)
  assert.equal(points.cumulative?.observations, 5)
  assert.equal("windows" in points, false, "the default points response is unchanged")
  assert.equal(pointKeys(map).length, 0)
  assert.deepEqual(windowKeys(map).map((key) => map.get(key)), rows)
  clock += DAY
  await history.compact(clock)
  assert.deepEqual((await windows(history)).windows, before.windows)
})

test("a failed row, point or head write around a boundary retries onto exactly one frozen row", async () => {
  for (const failing of ["windows", "points", "series"] as const) {
    let fail = false
    const { storage, map } = fakeStorage({
      failSet: (key) => fail && key.startsWith(`routing/quota-history-v1/${failing}/`),
    })
    const { record: rec, windows } = windowHarness(storage)
    const history = new QuotaHistory(storage, () => t0 + 30 * MIN)
    await rec(history, t0, 50)
    fail = true
    await assert.rejects(rec(history, t0 + 10 * MIN, 20), () => true, failing)
    fail = false
    // The row is durable ahead of the point and the point ahead of the head.
    assert.equal(windowKeys(map).length, failing === "windows" ? 0 : 1, failing)
    assert.equal(pointKeys(map).length, failing === "series" ? 2 : 1, failing)

    // A restart retries the same observation, then carries on.
    const restarted = new QuotaHistory(storage, () => t0 + 30 * MIN)
    await rec(restarted, t0 + 10 * MIN, 20)
    await rec(restarted, t0 + 15 * MIN, 25)
    await rec(restarted, t0 + 15 * MIN, 25)
    assert.equal(windowKeys(map).length, 1, failing)
    const page = await windows(restarted)
    assert.equal(page.windows?.length, 1, failing)
    assert.equal(page.windows?.[0].lastObservedAt, t0, failing)
    assert.equal(page.windows?.[0].nextObservedAt, t0 + 10 * MIN, failing)
    assert.equal(page.windows?.[0].apiValue?.observedUSD, usdAt(t0), "frozen at the previous point, not the new one")
    assert.equal(pointKeys(map).length, 3, failing)
  }
})

test("the window number is the latest valid pre-boundary projection, not the first max or observed subtotal", async () => {
  for (const crash of [false, true]) {
    let fail = false
    const { storage, map } = fakeStorage({ failSet: (key) => fail && key.startsWith("routing/quota-history-v1/series/") })
    const hit = t0 + MIN
    const lastEstimateAt = t0 + 2 * MIN
    const finalAt = t0 + 3 * MIN
    const projections: Record<number, QuotaApiValue> = {
      [t0]: apiAt(t0, 3), [hit]: apiAt(hit, 5),
      [lastEstimateAt]: apiAt(lastEstimateAt, 8), [finalAt]: unavailableAt(finalAt),
      [t0 + 4 * MIN]: apiAt(t0 + 4 * MIN, 999), // must not select a post-reset estimate
    }
    const { record: rec, windows } = windowHarness(storage, { [hit]: [{ ...maxedAt(hit), value: projections[hit] }] }, projections)
    let history = new QuotaHistory(storage, () => t0 + 5 * MIN)
    await rec(history, t0, 80)
    await rec(history, hit, 100)
    fail = crash
    if (crash) await assert.rejects(rec(history, lastEstimateAt, 100))
    else await rec(history, lastEstimateAt, 100)
    fail = false
    history = new QuotaHistory(storage, () => t0 + 5 * MIN)
    await rec(history, finalAt, 100)
    assert.deepEqual((map.get(seriesKeyFor("go", "weekly")) as { latestEstimate: unknown }).latestEstimate,
      projections[lastEstimateAt], "survives head repair and an unavailable final point")
    await rec(history, t0 + 4 * MIN, 2)
    const row = (await windows(history)).windows![0]
    assert.equal(row.apiValue?.projectionStatus, "unavailable", "compatibility metadata remains the final point")
    assert.deepEqual(row.finalEstimate, projections[lastEstimateAt])
    assert.equal(row.finalEstimate?.projectedFullUSD, 80)
    assert.equal(row.finalEstimate?.observedAt, lastEstimateAt)
    assert.notEqual(row.finalEstimate?.projectedFullUSD, projections[hit].projectedFullUSD, "not the estimate at the limit")
    const frozen = structuredClone(map.get(windowKeyFor("go", "weekly", finalAt)))
    projections[lastEstimateAt] = apiAt(lastEstimateAt, 99)
    await rec(history, t0 + 4 * MIN, 2)
    await history.compact(t0 + 100 * DAY)
    assert.deepEqual(map.get(windowKeyFor("go", "weekly", finalAt)), frozen, "no repricing or folding mutation")
  }
})

test("a cycle with no valid projection stays unavailable and cannot borrow the prior cycle's estimate", async () => {
  const { storage, map } = fakeStorage()
  const { record: rec, windows } = windowHarness(storage, {}, {
    [t0]: apiAt(t0, 10),
    [t0 + MIN]: unavailableAt(t0 + MIN), [t0 + 2 * MIN]: unavailableAt(t0 + 2 * MIN),
  })
  const history = new QuotaHistory(storage, () => t0 + 3 * MIN)
  await rec(history, t0, 50)
  await rec(history, t0 + MIN, 10)
  await rec(history, t0 + 2 * MIN, 20)
  assert.equal("latestEstimate" in (map.get(seriesKeyFor("go", "weekly")) as object), false)
  await rec(history, t0 + 3 * MIN, 2)
  const rows = (await windows(history)).windows!
  assert.equal(rows[0].finalEstimate?.projectedFullUSD, 100)
  assert.equal("finalEstimate" in rows[1], false, "unavailable, never zero or previous-cycle projection")
})

test("a real tracker closes its segment at a durable boundary when the reset point failed and the percentage rebounds", async () => {
  let fail = false
  const { storage, map } = fakeStorage({ failSet: (key) => fail && key.startsWith("routing/quota-history-v1/points/") })
  const config = parseConfig({ usageSources: { openai: "codex" }, tokenRates: [{
    providerID: "openai", modelID: "m", inputPerMillion: 10, outputPerMillion: 20,
    currency: "USD", source: "test", asOf: 1,
  }] })
  const tracker = new QuotaValueTracker(config)
  const estimates = new QuotaEstimates()
  const history = new QuotaHistory(storage, () => t0 + 20 * MIN)
  const observe = async (at: number, percent: number) => {
    const usage = usageAt(at, percent, { sourceID: "codex" })
    estimates.observe(usage, at)
    return history.record(usage, estimates, at, undefined, await tracker.prepare(usage, at, new Map()))
  }
  const token = (id: string, at: number, input: number) => tracker.addTokenRecord({
    hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
    hostSessionID: "s", hostMessageID: id, hostProjectID: "p", parentSessionID: null,
    hostAgentID: null, providerID: "openai", modelID: "m", variant: null,
    completedAt: at, counts: { input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported", partial: false,
  } as never)
  await observe(t0, 20)
  token("old", t0 + 5 * MIN, 1_000_000)
  await observe(t0 + 10 * MIN, 40)
  await observe(t0 + 16 * MIN, 50)
  const last = tracker.latestValue("codex", "weekly")!
  assert.equal(last.projectionStatus, "estimated")
  fail = true
  await assert.rejects(observe(t0 + 17 * MIN, 2))
  const key = windowKeyFor("codex", "weekly", t0 + 16 * MIN)
  const frozen = structuredClone(map.get(key))
  fail = false
  // 50% -> failed 2% -> 60% inside the 15-minute gap: the 60% read is the first
  // durable point of the new cycle. The tracker must not carry the old segment.
  token("new", t0 + 18 * MIN, 2_000_000)
  await observe(t0 + 19 * MIN, 60)
  const current = tracker.latestValue("codex", "weekly")!
  assert.equal(current.trackingSince, t0 + 19 * MIN)
  assert.equal(current.observedUSD, null, "the interval before the boundary belongs to neither segment")
  assert.deepEqual(map.get(key), frozen)
  const points = await history.query({ sourceID: "codex", windowName: "weekly" }) as QuotaHistoryResult
  const first = points.points[points.points.length - 1]
  assert.equal(first.observedAt, t0 + 19 * MIN)
  assert.equal(first.cycleBoundary, true)
  const resets = (first.apiValueSnapshots ?? []).filter((snapshot) => snapshot.event === "reset")
  assert.equal(resets.length, 1, "exactly one reset snapshot")
  assert.deepEqual(resets[0].value, last)
  const head = map.get(seriesKeyFor("codex", "weekly")) as Record<string, unknown>
  assert.equal("latestEstimate" in head, false, "no estimate carried over from the old cycle")
  const page = await history.query({ kind: "windows", sourceID: "codex", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.windows?.length, 1)
  assert.equal(page.windows?.[0].nextObservedAt, t0 + 17 * MIN)
  assert.deepEqual(page.windows?.[0].finalEstimate, last)
  assert.equal(windowKeys(map).length, 1)
})

test("a same-clock legacy seed checkpoints its frozen point value on the existing head", async () => {
  for (const boundary of [false, true]) {
    const { storage, map } = fakeStorage()
    seedSeries(map, "go", "weekly", [t0])
    const headBefore = structuredClone(map.get(seriesKeyFor("go", "weekly")))
    const next = t0 + MIN
    const { record: rec, windows } = windowHarness(storage, {}, { [next]: unavailableAt(next) })
    const history = new QuotaHistory(storage, () => t0 + 5 * MIN)
    // The stored point predates values: persist its value and checkpoint together.
    assert.equal(await rec(history, t0, 50), false)
    assert.deepEqual(map.get(seriesKeyFor("go", "weekly")), { ...(headBefore as object), instanceAnchorAt: t0,
      currentValue: apiAt(t0, usdAt(t0)), latestEstimate: apiAt(t0, usdAt(t0)) })
    assert.deepEqual((map.get(pointKeyFor("go", "weekly", t0)) as { apiValue: unknown }).apiValue, apiAt(t0, usdAt(t0)))

    // A newer clock is an ordinary advance. Its own value is unavailable, so the
    // last valid estimate is the one the seed gave the previous durable point.
    assert.equal(await rec(history, next, boundary ? 10 : 60), true)
    if (boundary) {
      assert.deepEqual((await windows(history)).windows![0].finalEstimate, apiAt(t0, usdAt(t0)))
    } else {
      assert.deepEqual((map.get(seriesKeyFor("go", "weekly")) as { latestEstimate: unknown }).latestEstimate, apiAt(t0, usdAt(t0)))
    }
  }
})

test("a boundary point that failed with no value plan is valued on retry and does not wedge", async () => {
  let fail = false
  const { storage, map } = fakeStorage({ failSet: (key) => fail && key.startsWith("routing/quota-history-v1/points/") })
  const { record: rec, windows } = windowHarness(storage)
  const history = new QuotaHistory(storage, () => t0 + 5 * MIN)
  await rec(history, t0, 50)
  // The failed attempt has no plan at all (usage for the tracker was unavailable).
  const bare = new QuotaEstimates()
  const failed = usageAt(t0 + MIN, 10)
  bare.observe(failed, t0 + MIN)
  fail = true
  await assert.rejects(history.record(failed, bare, t0 + MIN))
  fail = false
  assert.equal(windowKeys(map).length, 1)
  assert.equal(await rec(history, t0 + 2 * MIN, 12), true, "the retry is not blocked by missing recovery evidence")
  const points = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(points.points[1].cycleBoundary, true)
  assert.deepEqual(points.points[1].apiValue, apiAt(t0 + 2 * MIN, usdAt(t0 + 2 * MIN)))
  assert.equal((await windows(history)).windows?.length, 1)
})

test("a damaged row at the closure key is neither rewritten nor wedges the series", async () => {
  for (const percent of [60, 10]) {
    const { storage, map } = fakeStorage()
    seedSeries(map, "go", "weekly", [t0])
    const damaged = { version: 1, sourceID: "go", windowName: "weekly", lastObservedAt: t0, nextPercent: "bad" }
    map.set(windowKeyFor("go", "weekly", t0), structuredClone(damaged))
    const { record: rec, windows } = windowHarness(storage)
    const history = new QuotaHistory(storage, () => t0 + 5 * MIN)
    assert.equal(await rec(history, t0 + MIN, percent), true, `percent ${percent}`)
    assert.equal(await rec(history, t0 + 2 * MIN, percent + 1), true, `percent ${percent}`)
    assert.deepEqual(map.get(windowKeyFor("go", "weekly", t0)), damaged, "touched nothing")
    assert.deepEqual((await windows(history)).windows, [], "a damaged row is skipped by reads")
    const points = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
    assert.deepEqual(points.points.map((point) => point.cycleBoundary), [false, true, false])
  }
  // A failed read of the key is not "no closure": it aborts rather than guessing.
  const { storage, map } = fakeStorage({ failGet: (key) => key === windowKeyFor("go", "weekly", t0) })
  seedSeries(map, "go", "weekly", [t0])
  const { record: rec } = windowHarness(storage)
  await assert.rejects(rec(new QuotaHistory(storage, () => t0), t0 + MIN, 10))
  assert.equal(pointKeys(map).length, 1)
})

test("the first durable point of a new cycle starts its own estimate, not the closed window's", async () => {
  let fail = false
  const { storage, map } = fakeStorage({ failSet: (key) => fail && key.startsWith("routing/quota-history-v1/points/") })
  const boundary = t0 + MIN
  const rebound = t0 + 2 * MIN
  const { record: rec, windows } = windowHarness(storage, {}, { [rebound]: unavailableAt(rebound) })
  const history = new QuotaHistory(storage, () => t0 + 4 * MIN)
  await rec(history, t0, 80, { resetsAt: boundary })
  fail = true
  await assert.rejects(rec(history, boundary, 100))
  fail = false
  await rec(history, rebound, 100)
  assert.equal("latestEstimate" in (map.get(seriesKeyFor("go", "weekly")) as object), false)
  await rec(history, t0 + 3 * MIN, 2)
  const rows = (await windows(history)).windows!
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0].finalEstimate, apiAt(t0, usdAt(t0)))
  assert.equal("finalEstimate" in rows[1], false, "the failed point's estimate is not history, and the old one is not borrowed")
})


test("a closed window persists measured spend from the ledger dependency", async () => {
  const { storage } = fakeStorage()
  const calls: Array<[string, number, number]> = []
  const history = new QuotaHistory(storage, () => t0 + 20 * MIN, async (sourceID, since, through) => {
    calls.push([sourceID, since, through])
    return { usd: 12.5, pricedRecords: 3, unpricedRecords: 0, partialRecords: 0, complete: true, since, through }
  })
  const estimates = new QuotaEstimates()
  await record(history, estimates, usageAt(t0, 10), t0)
  await record(history, estimates, usageAt(t0 + 10 * MIN, 20), t0 + 10 * MIN)
  assert.equal(await record(history, estimates, usageAt(t0 + 20 * MIN, 10), t0 + 20 * MIN), true)

  const page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.status, "ok")
  assert.equal(page.windows?.length, 1)
  assert.deepEqual(page.windows?.[0].measured, {
    usd: 12.5, pricedRecords: 3, unpricedRecords: 0, partialRecords: 0,
    complete: true, since: t0, through: t0 + 10 * MIN,
  })
  assert.deepEqual(calls, [["go", t0, t0 + 10 * MIN]], "measured covers the window interval, once per close")
})

test("one read scans the ledger once for every open window and keeps each window's start", async () => {
  const { storage, map } = fakeStorage()
  const now = t0 + 20 * MIN
  const seed = (windowName: string, anchor: number) => map.set(seriesKeyFor("go", windowName), {
    version: 1, sourceID: "go", windowName,
    lastObservedAt: now, lastPercent: 20, lastResetsAt: null, lastResetEstimated: false,
    instanceAnchorAt: anchor,
    currentValue: { ...apiAt(now, usdAt(now)), measuredUSD: 1, measuredSince: anchor, measuredComplete: false },
  })
  seed("weekly", t0)
  seed("monthly", t0 - 10 * MIN)
  const scans: Array<[number, number]> = []
  const calls: Array<[number, number, number]> = []
  const measuredBetween = async (_sourceID: string, since: number, through: number, scanned?: readonly unknown[]) => {
    calls.push([since, through, scanned?.length ?? -1])
    return { usd: 2, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false, since, through }
  }
  const recordScan = async (from: number, through: number) => {
    scans.push([from, through])
    return [{ completedAt: from + 1 }, { completedAt: through - 1 }, { completedAt: through + 1 }] as never
  }
  const history = new QuotaHistory(storage, () => now, measuredBetween, recordScan)
  const checkpoints = await history.currentCheckpoints("go", ["weekly", "monthly"], now)

  assert.equal(scans.length, 1, "one ledger scan for the whole batch")
  assert.deepEqual(scans[0], [t0 - 10 * MIN, now], "from the earliest window start through the shared clock")
  assert.deepEqual(calls.map(([since]) => since), [t0, t0 - 10 * MIN], "each window keeps its own start")
  assert.deepEqual(calls.map(([, , rows]) => rows), [3, 3], "both windows read the shared rows")
  assert.equal(checkpoints.get("weekly")?.apiValue?.measuredSince, t0)
  assert.equal(checkpoints.get("monthly")?.apiValue?.measuredSince, t0 - 10 * MIN)
  assert.equal(checkpoints.get("weekly")?.apiValue?.measuredUSD, 2)

  await history.currentCheckpoints("go", ["weekly", "monthly"], now)
  assert.equal(scans.length, 1, "a fully cached batch scans nothing")
})

test("one unreadable or failing window loses only itself from a batch", async () => {
  const bad = seriesKeyFor("go", "monthly")
  const { storage, map } = fakeStorage({ failGet: (key) => key === bad })
  const now = t0 + 20 * MIN
  for (const name of ["weekly", "monthly", "daily"]) map.set(seriesKeyFor("go", name), {
    version: 1, sourceID: "go", windowName: name,
    lastObservedAt: now, lastPercent: 20, lastResetsAt: null, lastResetEstimated: false,
    instanceAnchorAt: t0,
    currentValue: { ...apiAt(now, usdAt(now)), measuredUSD: 1, measuredSince: t0, measuredComplete: false },
  })
  // A batch hands every window the shared rows; an unshared read means the batch was bypassed.
  const measuredBetween = async (_sourceID: string, since: number, through: number, scanned?: readonly unknown[]) => {
    if (scanned === undefined) throw new Error("unexpected unshared read")
    return { usd: 3, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false, since, through }
  }
  const history = new QuotaHistory(storage, () => now, measuredBetween, async () => [{ completedAt: now - MIN }] as never)
  const found = await history.currentCheckpoints("go", ["weekly", "monthly", "daily"], now)
  assert.deepEqual([...found.keys()].sort(), ["daily", "weekly"], "only the unreadable head is lost")
  assert.equal(found.get("weekly")?.apiValue?.measuredUSD, 3)
  assert.equal(found.get("daily")?.instanceAnchorAt, t0)
  // The single-window delegate answers from the same implementation.
  assert.equal((await history.currentCheckpoint("go", "monthly", now)), undefined)
  assert.equal((await history.currentCheckpoint("go", "weekly", now))?.instanceAnchorAt, t0)
})

test("a measured failure or a malformed result omits the field and keeps the closed row", async () => {
  for (const measuredBetween of [
    async () => { throw new Error("ledger unavailable") },
    async (_sourceID: string, since: number, through: number) => ({
      usd: -1, pricedRecords: 0, unpricedRecords: 0, partialRecords: 0, complete: true, since, through,
    }),
  ]) {
    const { storage } = fakeStorage()
    const history = new QuotaHistory(storage, () => t0 + 20 * MIN, measuredBetween)
    const estimates = new QuotaEstimates()
    await record(history, estimates, usageAt(t0, 10), t0)
    await record(history, estimates, usageAt(t0 + 10 * MIN, 20), t0 + 10 * MIN)
    await record(history, estimates, usageAt(t0 + 20 * MIN, 10), t0 + 20 * MIN)
    const page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
    assert.equal(page.windows?.length, 1, "the row is still frozen")
    assert.equal(page.windows?.[0].measured, undefined, "only the measurement is omitted")
    assert.equal(page.windows?.[0].lastObservedAt, t0 + 10 * MIN)
  }
})

test("the open window saved estimate carries measured spend additively", async () => {
  const { storage, map } = fakeStorage()
  map.set(seriesKeyFor("go", "weekly"), {
    version: 1, sourceID: "go", windowName: "weekly",
    lastObservedAt: t0 + 10 * MIN, lastPercent: 20, lastResetsAt: null, lastResetEstimated: false,
    instanceAnchorAt: t0,
    latestEstimate: {
      currency: "USD", basis: "api-equivalent-not-billed", complete: false,
      projectionStatus: "estimated", observedUSD: 1, projectedFullUSD: 60, reason: null,
      trackingSince: t0, observedAt: t0 + 10 * MIN, spanMs: 10 * MIN, quotaDeltaPercent: 2,
      records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0,
      measuredUSD: 1.5, measuredSince: t0, measuredComplete: false,
    },
  })
  const history = new QuotaHistory(storage, () => t0 + 20 * MIN)
  const page = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.savedEstimate?.projectedFullUSD, 60)
  assert.equal(page.savedEstimate?.measuredUSD, 1.5)
  assert.equal(page.savedEstimate?.measuredSince, t0)
  assert.equal(page.savedEstimate?.measuredComplete, false)
})

// A durable value that measured spend but cannot project: no coverage proof, so
// savedEstimate has no candidate and only the measurement survives.
const measuredOnlyAt = (observedAt: number, measuredUSD = 1.5, measuredSince = t0): QuotaApiValue => ({
  ...apiAt(observedAt, 1),
  projectedFullUSD: null,
  projectionStatus: "unavailable",
  reason: VALUE_REASON_NEED_SPAN,
  quotaDeltaPercent: 2,
  spanMs: 5 * MIN,
  trackingSince: observedAt - 5 * MIN,
  measuredUSD,
  measuredSince,
  measuredComplete: false,
})

test("a durable measured spend is exposed without any projection", async () => {
  const { storage } = fakeStorage()
  const at = t0 + 10 * MIN
  const { record: rec } = windowHarness(storage, {}, {
    [t0]: measuredOnlyAt(t0, 0),
    [at]: measuredOnlyAt(at),
  })
  const history = new QuotaHistory(storage, () => at + MIN)
  await rec(history, t0, 20)
  await rec(history, at, 25)

  const page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.windows?.length, 0, "no closed window")
  assert.equal(page.savedEstimate, undefined, "no projection to save")
  assert.deepEqual(page.savedMeasurement, {
    measuredUSD: 1.5, measuredSince: t0, measuredComplete: false,
    observedAt: at, instanceAnchorAt: t0,
  })
  // The measurement belongs to the windows read, not to every query.
  const points = await history.query({ sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(points.savedMeasurement, undefined)
})

test("a durable measured spend is suppressed once the head's reset deadline has passed", async () => {
  const { storage } = fakeStorage()
  const at = t0 + 5 * MIN
  const { record: rec } = windowHarness(storage, {}, {
    [t0]: measuredOnlyAt(t0),
    [at]: measuredOnlyAt(at),
  })
  const first = new QuotaHistory(storage, () => at + MIN)
  await rec(first, t0, 20, { resetsAt: t0 + 10 * MIN })
  await rec(first, at, 22, { resetsAt: t0 + 10 * MIN })
  const read = (clock: number) =>
    new QuotaHistory(storage, () => clock).query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as Promise<QuotaHistoryResult>
  assert.equal((await read(at + MIN)).savedMeasurement?.measuredUSD, 1.5)
  assert.equal((await read(t0 + 10 * MIN)).savedMeasurement, undefined, "deadline crossed")
})

test("a durable measured spend is suppressed while its window's close is persisted", async () => {
  const { storage, map } = fakeStorage()
  const at = t0 + 10 * MIN
  const { record: rec } = windowHarness(storage, {}, {
    [t0]: measuredOnlyAt(t0),
    [at]: measuredOnlyAt(at, 2),
  })
  const history = new QuotaHistory(storage, () => at + MIN)
  await rec(history, t0, 50)
  const openHead = structuredClone(map.get(seriesKeyFor("go", "weekly")))
  // A two-point drop closes the t0 window; pretend the head write after that
  // close never landed, exactly the crash state the closure guard covers.
  await rec(history, at, 1)
  map.set(seriesKeyFor("go", "weekly"), openHead)

  const page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.windows?.length, 1)
  assert.equal(page.savedMeasurement, undefined, "a durable close wins over the stale head")
})

test("a measured value survives a tracking-basis change while its projection does not", async () => {
  const { storage } = fakeStorage()
  const at = t0 + 10 * MIN
  const next = t0 + 20 * MIN
  const { record: rec } = windowHarness(storage, {}, {
    [t0]: measuredOnlyAt(t0),
    [at]: { ...measuredOnlyAt(at), reason: VALUE_REASON_BASIS },
    [next]: { ...apiAt(next, 2), measuredUSD: 2, measuredSince: t0, measuredComplete: false },
  })
  const history = new QuotaHistory(storage, () => next + MIN)
  await rec(history, t0, 20)
  await rec(history, at, 25)

  const basis = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(basis.savedEstimate, undefined, "a carried projection does not cross the basis change")
  assert.deepEqual(basis.savedMeasurement, {
    measuredUSD: 1.5, measuredSince: t0, measuredComplete: false,
    observedAt: at, instanceAnchorAt: t0,
  }, "measured dollars stay a lower bound, as live status shows them")

  // The next clean observation may project again; the measurement follows it too.
  await rec(history, next, 35)
  const after = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(after.savedEstimate?.projectedFullUSD, 20)
  assert.equal(after.savedMeasurement?.observedAt, next)
})

test("a saved projection is suppressed when the close is durable but the head is stale", async () => {
  const { storage, map } = fakeStorage()
  const at = t0 + 10 * MIN
  const { record: rec } = windowHarness(storage, {}, {
    [t0]: apiAt(t0, 3),
    [at]: apiAt(at, 4),
  })
  const history = new QuotaHistory(storage, () => at + MIN)
  await rec(history, t0, 20)
  const staleHead = structuredClone(map.get(seriesKeyFor("go", "weekly")))
  // A two-point drop closes the t0 window; pretend the head write after that
  // close never landed, exactly the crash state the closure guard covers.
  await rec(history, at, 1)
  map.set(seriesKeyFor("go", "weekly"), staleHead)

  const page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.windows?.length, 1)
  assert.equal(page.savedEstimate, undefined, "the closed window's projection must not escape")
  assert.equal(page.savedMeasurement, undefined)
})


test("a closed row inherits an incomplete live measurement", async () => {
  const { storage, map } = fakeStorage()
  const headAt = t0 + 10 * MIN
  map.set(seriesKeyFor("go", "weekly"), {
    version: 1, sourceID: "go", windowName: "weekly",
    lastObservedAt: headAt, lastPercent: 90, lastResetsAt: null, lastResetEstimated: false,
    instanceAnchorAt: t0,
    currentValue: {
      currency: "USD", basis: "api-equivalent-not-billed", complete: false,
      projectionStatus: "unavailable", observedUSD: 1, projectedFullUSD: null,
      reason: "Need 15 minutes of fresh observations", trackingSince: t0, observedAt: headAt,
      spanMs: 10 * MIN, quotaDeltaPercent: 5, records: 1, pricedRecords: 1,
      unpricedRecords: 0, partialRecords: 0,
      measuredUSD: 1, measuredSince: t0, measuredComplete: false,
    },
  })
  const history = new QuotaHistory(storage, () => t0 + 20 * MIN, async (sourceID, since, through) => ({
    usd: 9, pricedRecords: 2, unpricedRecords: 0, partialRecords: 0, complete: true, since, through,
  }))
  const estimates = new QuotaEstimates()
  assert.equal(await record(history, estimates, usageAt(t0 + 20 * MIN, 40), t0 + 20 * MIN), true)
  const page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.windows?.length, 1)
  assert.equal(page.windows?.[0].measured?.usd, 9)
  assert.equal(page.windows?.[0].measured?.complete, false, "the ledger total is still a lower bound")
})

// ---- open-window measured spend from the ledger ----

// A fake ledger: priced records completedAt in (since, through]. It reports the
// same span and `complete` a close would, so an open read can be compared to it.
function fakeLedger(spend: Array<{ at: number; usd: number }>, calls?: Array<[number, number]>) {
  return async (_sourceID: string, since: number, through: number) => {
    calls?.push([since, through])
    const rows = spend.filter((row) => row.at > since && row.at <= through)
    return {
      usd: rows.reduce((sum, row) => sum + row.usd, 0),
      pricedRecords: rows.length,
      unpricedRecords: 0,
      partialRecords: 0,
      complete: true,
      since,
      through,
    }
  }
}

const measuredHead = (sourceID: string, windowName: string, at: number, instanceAnchorAt: number) => ({
  version: 1, sourceID, windowName, lastObservedAt: at, lastPercent: 50,
  lastResetsAt: null, lastResetEstimated: false, instanceAnchorAt,
  currentValue: measuredOnlyAt(at),
})

test("the open measurement spans the whole cycle across a mid-window re-anchor", async () => {
  const { storage, map } = fakeStorage()
  const config = parseConfig({
    usageSources: { openai: "codex" },
    tokenRates: [{
      providerID: "openai", modelID: "m", inputPerMillion: 10, outputPerMillion: 20,
      currency: "USD", source: "test", asOf: 1,
    }],
  })
  const spend = [{ at: t0 + 5 * MIN, usd: 10 }]
  const estimates = new QuotaEstimates()
  let clock = t0
  const history = new QuotaHistory(storage, () => clock, fakeLedger(spend))
  const observe = async (tracker: QuotaValueTracker, at: number, percent: number) => {
    clock = at
    const usage = usageAt(at, percent, { sourceID: "codex" })
    estimates.observe(usage, at)
    return history.record(usage, estimates, at, undefined, await tracker.prepare(usage, at, new Map()))
  }

  const before = new QuotaValueTracker(config)
  await observe(before, t0, 20)
  before.addTokenRecord({
    hostContractVersion: "2.0.18", hostEventID: "early", sourceEvent: "session.step.ended",
    hostSessionID: "s", hostMessageID: "early", hostProjectID: "p", parentSessionID: null,
    hostAgentID: null, providerID: "openai", modelID: "m", variant: null, completedAt: t0 + 5 * MIN,
    counts: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported", partial: false,
  } as never)
  await observe(before, t0 + 10 * MIN, 30)
  assert.equal(before.latestValue("codex", "weekly")?.measuredUSD, 10, "the live carry saw the earlier spend")

  // A restart: a fresh tracker has an empty buffer, so its carried measurement
  // restarts at zero even though the window and its spend did not.
  const after = new QuotaValueTracker(config)
  await observe(after, t0 + 20 * MIN, 35)

  const head = map.get(seriesKeyFor("codex", "weekly")) as {
    currentValue?: QuotaApiValue; instanceAnchorAt?: number; lastObservedAt?: number
  }
  assert.equal(head.instanceAnchorAt, t0, "no boundary, so the cycle anchor survives the restart")
  assert.equal(head.lastObservedAt, t0 + 20 * MIN)
  assert.equal(head.currentValue?.measuredUSD, 0, "the in-memory carry restarted at the re-anchor")

  clock = t0 + 20 * MIN
  const page = await history.query({ kind: "windows", sourceID: "codex", windowName: "weekly" }) as QuotaHistoryResult
  assert.deepEqual(page.savedMeasurement, {
    measuredUSD: 10, measuredSince: t0, measuredComplete: false,
    observedAt: t0 + 20 * MIN, instanceAnchorAt: t0,
  })
  const checkpoint = await history.currentCheckpoint("codex", "weekly", t0 + 20 * MIN)
  assert.equal(checkpoint?.apiValue?.measuredUSD, 10, "live status reads the same ledger total")
  assert.equal(checkpoint?.apiValue?.projectedFullUSD, head.currentValue?.projectedFullUSD,
    "the projection is untouched by the measurement")
})

test("a ledger span longer than retained data never reports complete", async () => {
  const { storage, map } = fakeStorage()
  const at = t0
  map.set(seriesKeyFor("go", "weekly"), measuredHead("go", "weekly", at, at - 100 * DAY))
  const history = new QuotaHistory(storage, () => at + MIN, async (_sourceID, since, through) => ({
    usd: 5, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: true, since, through,
  }))
  const page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(page.savedMeasurement?.measuredUSD, 5)
  assert.equal(page.savedMeasurement?.measuredSince, at - 100 * DAY)
  // The ledger cannot prove rows older than its retained window were not removed,
  // so even a `complete` callback result is a lower bound for an open window.
  assert.equal(page.savedMeasurement?.measuredComplete, false)
})

test("an empty ledger range stays a zero lower bound that is never complete", async () => {
  const { storage, map } = fakeStorage()
  const at = t0
  map.set(seriesKeyFor("go", "weekly"), measuredHead("go", "weekly", at, at - 30 * MIN))
  const history = new QuotaHistory(storage, () => at + MIN, async (_sourceID, since, through) => ({
    usd: 0, pricedRecords: 0, unpricedRecords: 0, partialRecords: 0, complete: false, since, through,
  }))
  const page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  // Zero is kept because the UI renders an incomplete zero as "No priced spend
  // measured", never as a dollar figure; the triple pins the span it covers.
  assert.deepEqual(page.savedMeasurement, {
    measuredUSD: 0, measuredSince: at - 30 * MIN, measuredComplete: false,
    observedAt: at, instanceAnchorAt: at - 30 * MIN,
  })
  const checkpoint = await history.currentCheckpoint("go", "weekly", at)
  assert.equal(checkpoint?.apiValue?.measuredUSD, 0)
  assert.equal(checkpoint?.apiValue?.measuredComplete, false)
  assert.equal(checkpoint?.apiValue?.observedAt, at, "the observation itself survives")
})

test("an unchanged head reuses its measurement until the age limit", async () => {
  const { storage, map } = fakeStorage()
  const at = t0
  map.set(seriesKeyFor("go", "weekly"), measuredHead("go", "weekly", at, at - 30 * MIN))
  const calls: Array<[number, number]> = []
  let clock = at
  const history = new QuotaHistory(storage, () => clock, fakeLedger([{ at: at - MIN, usd: 3 }], calls))
  const read = () => history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as Promise<QuotaHistoryResult>

  const first = await read()
  assert.equal(first.savedMeasurement?.measuredUSD, 3)
  assert.equal(calls.length, 1)
  await read()
  assert.equal(calls.length, 1, "an unchanged head is served from the cache")

  // The page polls every 30 s: elapsed time alone must not rescan.
  clock = at + 4 * MIN
  await read()
  assert.equal(calls.length, 1)

  // The age limit picks up what no revision sees, such as a new price catalog.
  clock = at + 5 * MIN
  await read()
  assert.equal(calls.length, 2)
})

test("a row written or removed by another ledger instance is measured on the next read", async () => {
  const { storage, map } = fakeStorage()
  const at = t0
  map.set(seriesKeyFor("go", "weekly"), measuredHead("go", "weekly", at, at - 30 * MIN))
  const reader = new TokenLedger(storage as never)
  let scans = 0
  const history = new QuotaHistory(storage, () => at, async (_sourceID, since, through) => {
    scans++
    const rows = await reader.recordsBetween(since, through)
    return { usd: rows.length, pricedRecords: rows.length, unpricedRecords: 0, partialRecords: 0, complete: false, since, through }
  })
  const measured = async () => (await history.currentCheckpoint("go", "weekly", at))?.apiValue?.measuredUSD
  const collector = new TokenLedger(storage as never, { now: () => at })
  const row = (id: string) => ({
    hostContractVersion: "2.0.18", sourceEvent: "session.step.ended",
    hostEventID: id, hostMessageID: id, hostSessionID: "s", hostProjectID: "p",
    parentSessionID: null, hostAgentID: null, providerID: "p", modelID: "m", variant: null,
    completedAt: at - MIN, counts: { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported", partial: false, hostCostUSD: null,
  }) as const

  assert.equal(await measured(), 0)
  await collector.ingest(row("one"))
  assert.equal(await measured(), 1)
  assert.equal(await measured(), 1)
  assert.equal(scans, 2, "nothing changed, so nothing is rescanned")
  await collector.removeProject("p")
  assert.equal(await measured(), 0)
})

test("several sources that miss together share one ledger scan", async () => {
  const { storage, map } = fakeStorage()
  const now = t0 + 20 * MIN
  const seed = (sourceID: string, observedAt: number, anchor: number) => map.set(seriesKeyFor(sourceID, "weekly"), {
    ...measuredHead(sourceID, "weekly", observedAt, anchor),
  })
  seed("go", now, t0)
  seed("codex", now - MIN, t0 - 10 * MIN)
  const scans: Array<[number, number]> = []
  const calls: Array<[string, number, number]> = []
  const history = new QuotaHistory(storage, () => now, async (sourceID, since, through, scanned) => {
    assert.ok(scanned, "every window reads the shared rows")
    calls.push([sourceID, since, through])
    return { usd: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false, since, through }
  }, async (from, through) => {
    scans.push([from, through])
    return []
  })
  const requests = [
    { sourceID: "go", windowNames: ["weekly"], at: now },
    { sourceID: "codex", windowNames: ["weekly"], at: now - MIN },
  ]
  const found = await history.checkpointBatches(requests)

  assert.deepEqual(scans, [[t0 - 10 * MIN, now]])
  assert.deepEqual(calls, [["go", t0, now], ["codex", t0 - 10 * MIN, now - MIN]], "each window keeps its own range")
  assert.deepEqual(found.map((batch) => batch.get("weekly")?.apiValue?.measuredUSD), [1, 1])
  await history.checkpointBatches(requests)
  assert.equal(scans.length, 1)
})

test("the open measurement equals the close-time total without further spend", async () => {
  const { storage } = fakeStorage()
  const spend = [{ at: t0 + 5 * MIN, usd: 10 }]
  let clock = t0
  const history = new QuotaHistory(storage, () => clock, fakeLedger(spend))
  const config = parseConfig({ usageSources: { openai: "codex" } })
  const tracker = new QuotaValueTracker(config)
  const estimates = new QuotaEstimates()
  const observe = async (at: number, percent: number) => {
    clock = at
    const usage = usageAt(at, percent, { sourceID: "codex" })
    estimates.observe(usage, at)
    return history.record(usage, estimates, at, undefined, await tracker.prepare(usage, at, new Map()))
  }

  await observe(t0, 20)
  await observe(t0 + 10 * MIN, 30)
  const open = await history.query({ kind: "windows", sourceID: "codex", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(open.savedMeasurement?.measuredUSD, 10)

  // A two-point drop closes the t0..t0+10 window with no new spend in between.
  await observe(t0 + 20 * MIN, 1)
  const closed = await history.query({ kind: "windows", sourceID: "codex", windowName: "weekly" }) as QuotaHistoryResult
  assert.equal(closed.windows?.length, 1)
  assert.equal(closed.windows?.[0].measured?.usd, 10)
  assert.equal(closed.windows?.[0].measured?.usd, open.savedMeasurement?.measuredUSD,
    "the open figure and the frozen close agree")
})

test("the router measures each Antigravity family from the mixed ledger, at checkpoint and close", async (t) => {
  const { storage, map } = fakeStorage()
  const providerID = "google-agy-acp"
  const sourceID = "antigravity"
  const names = ["gemini_weekly", "claude_gpt_weekly"]
  const gemini = "gemini-4-neon"
  const claude = "claude-opus-5-5"
  const config = parseConfig({
    fetchApiPrices: false,
    usageSources: { [providerID]: sourceID },
    tokenRates: [gemini, claude].map((modelID) => ({
      providerID, modelID, inputPerMillion: modelID === gemini ? 10 : 30,
      outputPerMillion: 0, currency: "USD", source: "test", asOf: 1,
    })),
  })
  let now = t0
  t.mock.method(Date, "now", () => now)
  const reading = (usedPercent: number) => usageAt(now, usedPercent, {
    sourceID, windows: names.map((name) => ({ name, usedPercent, state: "ok", resetsAt: null })),
  })
  let current = reading(0)
  const tracker = new QuotaValueTracker(config)
  const start = (storage: never, tracker: QuotaValueTracker) => registerAgentRouting({
    model: { list: async () => ({ data: [] }) },
    storage,
    rpc: () => ({ status: async () => {
      assert.equal(current.status, "ok")
      const checkedAt = new Date(now).toISOString()
      return {
        schemaVersion: 1, updatedAt: checkedAt, models: { go: {} },
        sources: Object.fromEntries(Object.entries(current.snapshot.sources).map(([id, source]) => [id, { ...source, checkedAt }])),
      }
    } }),
  } as never, config, current, undefined, undefined, tracker)
  const routing = await start(storage, tracker)
  assert.ok(routing)
  try {
    const ledger = new TokenLedger(storage)
    for (const [index, modelID] of [gemini, gemini, claude].entries()) {
      const row = {
        hostContractVersion: "2.0.18", sourceEvent: "session.step.ended",
        hostEventID: `agy-${index}`, hostMessageID: `agy-${index}`, hostSessionID: "s",
        hostProjectID: "p", parentSessionID: null, hostAgentID: null, providerID, modelID, variant: null,
        completedAt: t0 + MIN, counts: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        usageStatus: "reported", partial: false, hostCostUSD: null,
      } as const
      await ledger.ingest(row)
      // Simulate one live record; the other rows are visible only in the ledger.
      if (index === 0) tracker.addTokenRecord(row)
    }
    now = t0 + 5 * MIN
    current = reading(10)
    await routing.refresh()
    const open = (await routing.status()).sources[providerID].windows
    assert.deepEqual(open.map((window: StatusWindow) => window.apiValue?.measuredUSD), [20, 30])
    assert.deepEqual(open.map((window: StatusWindow) => window.apiValue?.family), ["gemini", "claude_gpt"])
    assert.equal(open[0].apiValue?.projectedFullUSD, 100, "the marked projection still works")

    await t.test("same-clock upgrade checkpoints new attribution without rewriting legacy points", async () => {
      const upgraded = fakeStorage()
      for (const [key, value] of map) upgraded.map.set(key, structuredClone(value))
      const frozen = names.map((name, index) => {
        const legacy = { ...apiAt(now, 50), ...(index === 0 ? {} : { family: "gemini" }) }
        const headKey = seriesKeyFor(sourceID, name)
        const pointKey = pointKeyFor(sourceID, name, now)
        const point = { ...storedPoint(sourceID, name, now, 10), apiValue: legacy }
        upgraded.map.set(pointKey, structuredClone(point))
        upgraded.map.set(headKey, { ...(map.get(headKey) as object), currentValue: legacy, latestEstimate: legacy })
        return { headKey, pointKey, point }
      })
      const restarted = await start(upgraded.storage, new QuotaValueTracker(config, now))
      assert.ok(restarted)
      try {
        const windows = (await restarted.status()).sources[providerID].windows
        assert.deepEqual(windows.map((window: StatusWindow) => window.apiValue?.measuredUSD), [20, 30])
        assert.deepEqual(windows.map((window: StatusWindow) => window.apiValue?.reason), [VALUE_REASON_RESTARTED, VALUE_REASON_RESTARTED])
        for (const [index, { headKey, pointKey, point }] of frozen.entries()) {
          const head = upgraded.map.get(headKey) as { currentValue?: QuotaApiValue; latestEstimate?: QuotaApiValue }
          assert.equal(head.currentValue?.family, ["gemini", "claude_gpt"][index])
          assert.equal(head.currentValue?.observedAt, now)
          assert.equal(head.latestEstimate, undefined)
          assert.deepEqual(upgraded.map.get(pointKey), point)
        }
      } finally {
        await restarted.dispose()
      }
    })

    now += MIN
    current = reading(0)
    await routing.refresh()
    for (const [index, windowName] of names.entries()) {
      const closed = await routing.quotaHistory({ kind: "windows", sourceID, windowName })
      assert.equal(closed.status, "ok")
      assert.equal(closed.windows?.length, 1)
      assert.equal(closed.windows?.[0].measured?.usd, [20, 30][index])
      assert.equal(closed.windows?.[0].measured?.pricedRecords, [2, 1][index])
      assert.equal(closed.windows?.[0].finalEstimate?.projectedFullUSD, index === 0 ? 100 : undefined)
    }
  } finally {
    await routing.dispose()
  }
})

test("prunes closed quota windows past closedWindowRetentionMs and maxClosedWindowsPerSeries while keeping recent windows", async () => {
  const { storage } = fakeStorage()
  const DAY = 86_400_000
  let clock = t0
  const history = new QuotaHistory(storage, () => clock, undefined, undefined, {
    closedWindowRetentionMs: 120 * DAY,
    maxClosedWindowsPerSeries: 2,
  })
  const estimates = new QuotaEstimates()
  const closeAt = async (at: number) => {
    clock = at
    await record(history, estimates, usageAt(at, 50), at)
    clock = at + MIN
    await record(history, estimates, usageAt(at + MIN, 10), at + MIN)
  }

  // Create 3 closed windows: w1 (at t0), w2 (at t0 + 10d), w3 (at t0 + 20d).
  await closeAt(t0)
  await closeAt(t0 + 10 * DAY)
  await closeAt(t0 + 20 * DAY)

  // Trigger compaction at t0 + 22d: cap of 2 keeps w2 and w3, prunes w1.
  clock = t0 + 22 * DAY
  await history.query({ kind: "points", sourceID: "go", windowName: "weekly" })
  let page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.deepEqual(page.windows?.map((w) => w.lastObservedAt), [t0 + 10 * DAY, t0 + 20 * DAY])

  // Advance past closedWindowRetentionMs for w2 (t0 + 135d > t0 + 10d + 120d), but within for w3.
  clock = t0 + 135 * DAY
  await history.query({ kind: "points", sourceID: "go", windowName: "weekly" })
  page = await history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult
  assert.deepEqual(page.windows?.map((w) => w.lastObservedAt), [t0 + 20 * DAY])
})

test("pruneWindows preserves a pending closure row matching head.lastObservedAt and skips malformed closed-window rows", async () => {
  const { map, storage } = fakeStorage()
  let clock = t0
  const history = new QuotaHistory(storage, () => clock, undefined, undefined, {
    closedWindowRetentionMs: 10 * DAY,
    maxClosedWindowsPerSeries: 1,
  })
  const estimates = new QuotaEstimates()
  await record(history, estimates, usageAt(t0, 50), t0)

  const windowKeyFor = (sourceID: string, windowName: string, at: number) =>
    `routing/quota-history-v1/windows/${encodeURIComponent(JSON.stringify([sourceID, windowName]))}/${String(at).padStart(16, "0")}`
  // Simulate an interrupted settleWindow whose closed row has lastObservedAt === head.lastObservedAt (t0)
  // alongside an older closed window (t0 - 20d) and a malformed closed-window entry.
  const pendingKey = windowKeyFor("go", "weekly", t0)
  const oldKey = windowKeyFor("go", "weekly", t0 - 20 * DAY)
  const badKey = windowKeyFor("go", "weekly", t0 - 5 * DAY)
  map.set(pendingKey, {
    version: 1,
    sourceID: "go",
    windowName: "weekly",
    instanceAnchorAt: t0,
    lastObservedAt: t0,
    nextObservedAt: t0 + MIN,
    lastPercent: 50,
    nextPercent: 10,
    resetsAt: null,
    resetEstimated: false,
    nextResetsAt: null,
    deadlineCrossed: false,
  })
  map.set(oldKey, {
    version: 1,
    sourceID: "go",
    windowName: "weekly",
    instanceAnchorAt: t0 - 21 * DAY,
    lastObservedAt: t0 - 20 * DAY,
    nextObservedAt: t0 - 20 * DAY + MIN,
    lastPercent: 40,
    nextPercent: 10,
    resetsAt: null,
    resetEstimated: false,
    nextResetsAt: null,
    deadlineCrossed: false,
  })
  map.set(badKey, { corrupted: true })

  clock = t0 + 30 * DAY
  await history.query({ kind: "points", sourceID: "go", windowName: "weekly" })

  assert.equal(map.has(oldKey), false, "expired closed window is pruned")
  assert.equal(map.has(pendingKey), true, "pending closure row matching head.lastObservedAt is preserved")
  assert.equal(map.has(badKey), true, "malformed closed-window row is skipped without deletion")
})

/** Two plugin instances on one store, each with its own recorder and forecast state. */
function twoInstances() {
  const { storage, map } = fakeStorage()
  const instances = [0, 1].map(() => ({ history: new QuotaHistory(storage, () => t0 + DAY), estimates: new QuotaEstimates() }))
  const read = (instance: number, at: number, percent: number, resetsAt: number | null) =>
    record(instances[instance]!.history, instances[instance]!.estimates, usageAt(at, percent, { resetsAt }), at)
  const served = async () => (await instances[0]!.history.query({ kind: "windows", sourceID: "go", windowName: "weekly" }) as QuotaHistoryResult).windows!
  return { storage, map, read, served }
}

test("a stale reader replaying a superseded cycle cannot close it again", async () => {
  const { map, read, served } = twoInstances()
  const old = t0 + 3 * DAY
  await read(0, t0, 100, old)
  // The reset is real; the second instance keeps serving the old cycle for nine minutes.
  for (let i = 1; i <= 9; i++) {
    const sliding = t0 + i * MIN + 7 * DAY
    await Promise.all([read(0, t0 + i * MIN, 0, sliding), read(1, t0 + i * MIN + 8, 100, old)])
  }
  assert.equal(windowKeys(map).length, 1)
  const [row] = await served()
  assert.deepEqual([row!.lastPercent, row!.nextPercent, row!.resetsAt], [100, 0, old])
})

test("lower readings under an unchanged deadline close nothing while a higher one keeps answering", async () => {
  const { map, read } = twoInstances()
  const deadline = t0 + DAY
  await read(0, t0, 84, deadline)
  for (let i = 1; i <= 30; i += 2) {
    await read(1, t0 + i * MIN, 24, deadline)
    await read(0, t0 + (i + 1) * MIN, 84, deadline)
  }
  assert.equal(windowKeys(map).length, 0)
})

test("an early reset that keeps its deadline closes once after it holds, dated to its first reading", async () => {
  const { map, read, served } = twoInstances()
  const deadline = t0 + DAY
  await read(0, t0, 94, deadline)
  assert.equal(await read(0, t0 + MIN, 0, deadline), false)
  assert.equal(await read(1, t0 + 6 * MIN, 1, deadline), false)
  assert.equal(windowKeys(map).length, 0)
  assert.equal(await read(1, t0 + 11 * MIN, 2, deadline), true)
  const [row] = await served()
  assert.deepEqual([row!.lastObservedAt, row!.nextObservedAt, row!.lastPercent, row!.nextPercent], [t0, t0 + MIN, 94, 0])
})

test("stored replayed closes are hidden without hiding early resets or deleting rows", async () => {
  const { storage, map } = fakeStorage()
  const d = t0 + 3 * DAY
  const e = t0 + 9 * DAY
  const f = t0 + 20 * DAY
  const rows: Array<[number, number, number, number | null, number | null]> = [
    // lastPercent, nextPercent, resetsAt, nextResetsAt
    [1, 100, 0, d, d + 4 * DAY],      // the real close
    [2, 100, 0, d, d + 4 * DAY + 1],  // the same superseded cycle again
    [3, 100, 0, d, null],             // and again
    [4, 84, 24, e, e],                // a lower reading; the level comes back
    [5, 70, 24, e, e],                // likewise
    [6, 94, 0, e, e],                 // early reset to zero, deadline unchanged
    [7, 89, 0, f, f + 3 * DAY],       // early reset that moved the deadline
    [8, 50, 20, f + 3 * DAY, f + 3 * DAY], // a partial drop that nothing contradicts
  ]
  for (const [minute, lastPercent, nextPercent, resetsAt, nextResetsAt] of rows) {
    const at = t0 + minute * MIN
    map.set(windowKeyFor("go", "weekly", at), {
      version: 1, sourceID: "go", windowName: "weekly", lastObservedAt: at, nextObservedAt: at + 1_000,
      lastPercent, nextPercent, resetsAt, nextResetsAt, resetEstimated: false, deadlineCrossed: false,
    })
  }
  const history = new QuotaHistory(storage, () => t0 + DAY)
  const query = (extra: object) =>
    history.query({ kind: "windows", sourceID: "go", windowName: "weekly", ...extra }) as Promise<QuotaHistoryResult>
  const minutes = (result: QuotaHistoryResult) => result.windows!.map((row) => (row.lastObservedAt - t0) / MIN)
  assert.deepEqual(minutes(await query({})), [1, 6, 7, 8])
  const first = await query({ limit: 2 })
  assert.deepEqual(minutes(first), [1, 6])
  assert.deepEqual(minutes(await query({ limit: 2, cursor: first.nextCursor! })), [7, 8])
  assert.equal(windowKeys(map).length, rows.length)
})
test("a held drop first seen above zero stays listed after the window refills and closes again", async () => {
  const { map, read, served, storage } = twoInstances()
  const deadline = t0 + DAY
  await read(0, t0, 94, deadline)
  await read(0, t0 + MIN, 30, deadline)
  await read(1, t0 + 11 * MIN, 31, deadline)
  await read(0, t0 + 20 * MIN, 95, deadline)
  await read(0, deadline + MIN, 0, deadline + 7 * DAY)
  assert.equal(windowKeys(map).length, 2)
  const rows = await served()
  assert.deepEqual(rows.map((row) => [row.lastPercent, row.nextPercent, row.confirmed]), [[94, 30, true], [95, 0, undefined]])
  const history = new QuotaHistory(storage, () => t0 + DAY)
  const query = (extra: object) =>
    history.query({ kind: "windows", sourceID: "go", windowName: "weekly", limit: 1, ...extra }) as Promise<QuotaHistoryResult>
  const first = await query({})
  assert.equal(first.windows![0]!.confirmed, true)
  assert.equal((await query({ cursor: first.nextCursor! })).windows![0]!.lastPercent, 95)
})

test("a checkpoint is served at a held reading's clock and at an ignored one", async () => {
  const { storage, map } = fakeStorage()
  const { record: rec, windows } = windowHarness(storage)
  const history = new QuotaHistory(storage, () => t0 + DAY)
  const deadline = t0 + 3 * DAY
  const at = (minute: number) => history.currentCheckpoint("go", "weekly", t0 + minute * MIN)
  await rec(history, t0, 94, { resetsAt: deadline })

  assert.equal(await rec(history, t0 + MIN, 30, { resetsAt: deadline }), false)
  const held = await at(1)
  assert.equal(held?.instanceAnchorAt, t0)
  assert.equal(held?.observedAt, t0 + MIN)
  assert.deepEqual(held?.apiValue, apiAt(t0, usdAt(t0)), "the head's value, still dated to its own reading")
  assert.deepEqual(await at(0), { instanceAnchorAt: t0, observedAt: t0, apiValue: apiAt(t0, usdAt(t0)) })
  assert.equal(await at(5), undefined, "a clock no reading had")

  // An earlier deadline: ignored, but its reader still gets the current cycle.
  assert.equal(await rec(history, t0 + 2 * MIN, 100, { resetsAt: deadline - DAY }), false)
  assert.equal((await at(2))?.instanceAnchorAt, t0)
  // A newer recorded reading keeps the ignored reader's clock answerable.
  assert.equal(await rec(history, t0 + 3 * MIN, 95, { resetsAt: deadline }), true)
  assert.deepEqual((await at(2))?.apiValue, apiAt(t0 + 3 * MIN, usdAt(t0 + 3 * MIN)))
  assert.equal((await windows(history)).windows!.length, 0)
  // A close ends it.
  await rec(history, t0 + 4 * MIN, 0, { resetsAt: deadline + DAY })
  assert.equal(await at(2), undefined)
  assert.equal(windowKeys(map).length, 1)
})

test("a held newer cycle still counts as being read against an older deadline", async () => {
  const { map, read } = twoInstances()
  const deadline = t0 + 3 * DAY
  await read(0, t0, 40, deadline)
  await read(0, t0 + 5 * MIN, 2, deadline)
  assert.equal(await read(1, t0 + 11 * MIN, 100, deadline - DAY), false)
  assert.equal(await read(0, t0 + 15 * MIN, 3, deadline), true, "the hold survived and confirms")
  assert.equal(windowKeys(map).length, 1)
})

test("a crossed or later deadline ends a held drop with one close dated to that reading", async () => {
  for (const crossed of [true, false]) {
    const { map, read, served } = twoInstances()
    const deadline = crossed ? t0 + 4 * MIN : t0 + DAY
    await read(0, t0, 94, deadline)
    assert.equal(await read(0, t0 + MIN, 3, deadline), false)
    assert.equal(await read(1, t0 + 5 * MIN, 4, crossed ? deadline + DAY : deadline + 2 * 3_600_000), true)
    const [row] = await served()
    assert.deepEqual([row!.lastPercent, row!.nextPercent, row!.nextObservedAt, row!.deadlineCrossed, row!.confirmed],
      [94, 4, t0 + 5 * MIN, crossed, undefined])
    // No hold is left behind to confirm a second close.
    await read(0, t0 + 20 * MIN, 5, crossed ? deadline + DAY : deadline + 2 * 3_600_000)
    assert.equal(windowKeys(map).length, 1)
  }
})