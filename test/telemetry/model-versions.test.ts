import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import type { TokenTelemetryRecord } from "../../src/telemetry/types.ts"
import type { TurnRecord } from "../../src/telemetry/turns.ts"
import { TurnEventMatcher, TurnExecutionTracker, TurnLedger, type TurnCompletion } from "../../src/telemetry/turns.ts"
import { buildQuartermasterReport, type ModelVersionUsage, type QuartermasterReport } from "../../src/telemetry/report.ts"
import { snapshotFromModels, type CatalogPrice } from "../../src/telemetry/prices.ts"
import { performanceSample, summarizePerformance } from "../../src/telemetry/performance.ts"
import type { TokenLifetime, TokenRollup } from "../../src/telemetry/ledger.ts"

const E = 2_000_000_000_000
const price = (input: number, output: number, cacheRead: number, cacheWrite: number) =>
  [{ tierSize: null, input, output, cacheRead, cacheWrite, cacheReadKnown: true, cacheWriteKnown: true }] as CatalogPrice[]

const record = (id: string, overrides: Partial<TokenTelemetryRecord> = {}): TokenTelemetryRecord => ({
  hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
  hostSessionID: `session-${id}`, hostMessageID: `message-${id}`, hostProjectID: "project-a",
  parentSessionID: null, hostAgentID: "build", providerID: "claude-agent", modelID: "sonnet", variant: null,
  completedAt: E, counts: { input: 100, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  usageStatus: "reported", partial: false, ...overrides,
})
const apiPrice = (input: number, output: number, cacheRead: number, cacheWrite: number, recordedAt = E - 1) =>
  ({ recordedAt, source: "catalog" as const, prices: price(input, output, cacheRead, cacheWrite) })
const perf = (rate: number, ttft: number) =>
  ({ providerID: "claude-agent", modelID: "sonnet", variant: null, histogram: performanceSample(rate, ttft)! })

const catalog = () => snapshotFromModels([
  { providerID: "claude-agent", modelID: "sonnet", cost: [{ input: 2, output: 10, cache: { read: 0.1, write: 2.5 } }] },
])

async function report(
  records: readonly TokenTelemetryRecord[],
  options: {
    turns?: readonly TurnRecord[]
    rollups?: readonly TokenRollup[]
    lifetime?: readonly TokenLifetime[]
    since?: number
    until?: number
  } = {},
): Promise<QuartermasterReport> {
  return buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: {
      list: async () => [...records],
      listRollups: async () => [...(options.rollups ?? [])],
      listLifetime: async () => [...(options.lifetime ?? [])],
    },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    turnLedger: { list: async () => [...(options.turns ?? [])] },
    budgets: [], tokenRates: [], catalog: async () => catalog(), now: () => E + 10 * 86_400_000,
  }, { limit: 50, offset: 0, ...(options.since === undefined ? {} : { since: options.since }), ...(options.until === undefined ? {} : { until: options.until }) }, false)
}

const split = (result: QuartermasterReport, modelID: string | null) =>
  (result.modelVersions?.items ?? []).filter((item) => item.modelID === modelID)
const rowOf = (result: QuartermasterReport, providerID: string | null, modelID: string | null, servedModel: string | null) =>
  split(result, modelID).find((item) => item.providerID === providerID && item.servedModel === servedModel)
const aliasRow = (result: QuartermasterReport, value: string) =>
  result.dimensions.items.find((item) => item.dimension === "model" && item.value === value)

const additive = ["records", "observedTokens", "unknownRecords", "partialRecords", "input", "output", "cacheRead", "cacheWrite",
  "reasoning", "unknownCacheRecords", "hostCostMissing"] as const
const sumOf = (rows: readonly ModelVersionUsage[], key: (typeof additive)[number] | "hostCostUSD") =>
  rows.reduce((sum, item) => sum + ((item[key] as number | null) ?? 0), 0)

function costFixture() {
  return [
    record("a", {
      servedModel: "claude-sonnet-5-6", completedAt: E,
      counts: { input: 100, output: 50, reasoning: 10, cacheRead: 20, cacheWrite: 5 },
      hostCostUSD: 0.5, apiPrice: apiPrice(3, 15, 0.3, 3.75), performance: perf(100, 200),
    }),
    record("b", {
      servedModel: "claude-sonnet-5-5", completedAt: E + 10,
      counts: { input: 200, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      hostCostUSD: 0.25, apiPrice: apiPrice(2, 10, 0.1, 2.5), performance: perf(50, 400),
    }),
    // Before any recorded version, so nothing can be assumed for it.
    record("c", {
      completedAt: E - 10,
      counts: { input: 10, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    record("f", {
      servedModel: "claude-sonnet-5-6", completedAt: E + 30,
      counts: null, usageStatus: "missing", partial: true,
    }),
    record("d", {
      providerID: "openai", modelID: "gpt-5", completedAt: E + 40,
      counts: { input: 40, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      hostCostUSD: 1, apiPrice: apiPrice(2, 8, 0.5, 1),
    }),
    record("e", {
      providerID: null, modelID: null, completedAt: E + 50,
      counts: { input: 5, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    }),
  ]
}

test("modelVersions splits a claude-agent alias by served model without changing alias rows", async () => {
  const records = costFixture()
  const page = await report(records)

  // The alias-level dimension rows every existing consumer reads are unchanged.
  const alias = aliasRow(page, "claude-agent/sonnet")!
  assert.equal(alias.records, 4)
  assert.equal(alias.observedTokens, 395)
  assert.equal(alias.unknownRecords, 1)
  assert.equal(alias.partialRecords, 1)
  assert.equal(alias.input, 310)
  assert.equal(alias.output, 50)
  assert.equal(alias.reasoning, 10)
  assert.equal(alias.cacheRead, 20)
  assert.equal(alias.cacheWrite, 5)
  assert.equal(alias.hostCostUSD, 0.75)
  assert.equal(alias.hostCostMissing, 2)
  assert.equal(alias.cacheHitRate, null)
  assert.equal(page.dimensions.items.filter((item) => item.dimension === "model" && item.value === "claude-agent/sonnet").length, 1)

  // One row per alias and real version, plus an explicit unknown row.
  const rows = split(page, "sonnet")
  assert.deepEqual(rows.map((item) => item.servedModel), ["claude-sonnet-5-5", "claude-sonnet-5-6", null])
  assert.equal(page.modelVersions?.total, 5)
  for (const item of rows) {
    assert.equal(item.dimension, "model")
    assert.equal(item.value, "claude-agent/sonnet")
    assert.equal(item.servedModelTracked, true)
  }

  const v56 = rowOf(page, "claude-agent", "sonnet", "claude-sonnet-5-6")!
  assert.equal(v56.records, 2)
  assert.equal(v56.observedTokens, 185)
  assert.equal(v56.unknownRecords, 1)
  assert.equal(v56.partialRecords, 1)
  assert.equal(v56.input, 100)
  assert.equal(v56.output, 50)
  assert.equal(v56.reasoning, 10)
  assert.equal(v56.cacheRead, 20)
  assert.equal(v56.cacheWrite, 5)
  assert.equal(v56.unknownCacheRecords, 1)
  assert.equal(v56.hostCostUSD, 0.5)
  assert.equal(v56.hostCostMissing, 1)
  assert.equal(v56.cacheHitRate, null)

  const v55 = rowOf(page, "claude-agent", "sonnet", "claude-sonnet-5-5")!
  assert.equal(v55.records, 1)
  assert.equal(v55.observedTokens, 200)
  assert.equal(v55.hostCostUSD, 0.25)
  assert.equal(v55.cacheHitRate, null)

  const unknown = rowOf(page, "claude-agent", "sonnet", null)!
  assert.equal(unknown.records, 1)
  assert.equal(unknown.observedTokens, 10)
  assert.equal(unknown.hostCostUSD, null)
  assert.equal(unknown.hostCostMissing, 1)

  // Non-claude-agent rows are not "unknown version"; they are the plain model.
  const openai = rowOf(page, "openai", "gpt-5", null)!
  assert.equal(openai.servedModelTracked, false)
  assert.equal(openai.value, "openai/gpt-5")
  assert.equal(openai.records, 1)
  assert.equal(openai.observedTokens, 50)
  assert.equal(openai.hostCostUSD, 1)
  // Unattributed tokens stay their own null row, as in dimensions.
  const unattributed = split(page, null)[0]!
  assert.equal(unattributed.value, null)
  assert.equal(unattributed.servedModelTracked, false)
  assert.equal(unattributed.records, 1)
  assert.equal(unattributed.observedTokens, 6)
  assert.equal(unattributed.costs, null)
  assert.equal(unattributed.apiCosts, undefined)
  assert.equal(unattributed.performance, undefined)
  assert.equal(unattributed.turnCost, undefined)

  // Every additive metric of the split rows adds up to the alias row.
  for (const key of additive) assert.equal(sumOf(rows, key), alias[key], key)
  assert.equal(sumOf(rows, "hostCostUSD"), alias.hostCostUSD)

  // Component cost (configured/catalog rates) is the alias model's price on each row.
  for (const item of rows) assert.ok(item.costs && item.costs.pricedRecords + item.costs.unpricedRecords === item.records)
  assert.equal(sumOf(rows, "hostCostMissing"), alias.hostCostMissing)
  const costs = rows.map((item) => item.costs!)
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total", "pricedRecords", "unpricedRecords"] as const) {
    const expected = key === "pricedRecords" || key === "unpricedRecords" ? alias.costs![key] : (alias.costs as unknown as Record<string, number>)[key]
    assert.ok(Math.abs(costs.reduce((sum, item) => sum + item[key], 0) - expected) < 1e-12, `costs.${key}`)
  }

  // Frozen API costs use each step's recorded snapshot, split per version.
  assert.equal(v56.apiCosts?.pricedRecords, 1)
  assert.equal(v56.apiCosts?.unpricedRecords, 1)
  assert.ok(Math.abs((v56.apiCosts?.total ?? 0) - 0.00107475) < 1e-12)
  assert.equal(v55.apiCosts?.pricedRecords, 1)
  assert.ok(Math.abs((v55.apiCosts?.total ?? 0) - 0.0004) < 1e-12)
  assert.deepEqual(unknown.apiCosts, {
    currency: "USD", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0,
    pricedRecords: 0, unpricedRecords: 1, cacheUnpricedRecords: 0, partialRecords: 0,
  })
  assert.equal(alias.apiCosts?.pricedRecords, 2)
  assert.equal(alias.apiCosts?.unpricedRecords, 2)
  assert.ok(Math.abs((alias.apiCosts?.total ?? 0) - 0.00147475) < 1e-12)
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total", "pricedRecords", "unpricedRecords"] as const) {
    assert.ok(Math.abs(rows.reduce((sum, item) => sum + (item.apiCosts?.[key] ?? 0), 0) - (alias.apiCosts![key] as number)) < 1e-12, `apiCosts.${key}`)
  }

  // Speed and time-to-first-output come from each version's own histograms.
  assert.deepEqual(v56.performance, summarizePerformance(performanceSample(100, 200)))
  assert.deepEqual(v55.performance, summarizePerformance(performanceSample(50, 400)))
  assert.equal(unknown.performance?.outputTokensPerSecondSamples, 0)
  assert.equal(unknown.performance?.medianOutputTokensPerSecond, null)
  assert.equal(
    (v56.performance?.outputTokensPerSecondSamples ?? 0) + (v55.performance?.outputTokensPerSecondSamples ?? 0),
    alias.performance?.outputTokensPerSecondSamples,
  )
  assert.equal(
    (v56.performance?.observedTtftSamples ?? 0) + (v55.performance?.observedTtftSamples ?? 0),
    alias.performance?.observedTtftSamples,
  )
})

const turn = (inboxID: string, completedAt: number, completion: TurnCompletion): TurnRecord => ({
  sessionID: "s1", inboxID, parentSessionID: null, projectID: "project-a", agentID: "build", deliveredAt: completedAt - 5, completion,
})

test("turn cost per version counts a turn spanning two versions as mixed, as mixed models are", async () => {
  const records = [
    record("a", { servedModel: "claude-sonnet-5-6", completedAt: E }),
    record("b", { servedModel: "claude-sonnet-5-5", completedAt: E + 10 }),
    record("c", { completedAt: E - 10 }),
  ]
  const turns: TurnRecord[] = [
    turn("t1", E, { completedAt: E, models: ["claude-agent/sonnet"], versions: [{ model: "claude-agent/sonnet", servedModel: "claude-sonnet-5-6" }], steps: 1, fullyPriced: true, apiCostUSD: 0.2, hasUnknownModel: false }),
    // One alias, two versions -> mixed for both version rows, still one alias-level model.
    turn("t2", E + 5, { completedAt: E + 5, models: ["claude-agent/sonnet"], versions: [
      { model: "claude-agent/sonnet", servedModel: "claude-sonnet-5-5" }, { model: "claude-agent/sonnet", servedModel: "claude-sonnet-5-6" },
    ], steps: 2, fullyPriced: true, apiCostUSD: 0.5, hasUnknownModel: false }),
    // No versions and none recorded yet: falls to the unknown-version row, never guessed.
    turn("t3", E - 8, { completedAt: E - 8, models: ["claude-agent/sonnet"], steps: 1, fullyPriced: false, apiCostUSD: null, hasUnknownModel: false }),
    turn("t4", E - 7, { completedAt: E - 7, models: ["claude-agent/sonnet"], versions: [{ model: "claude-agent/sonnet", servedModel: null }], steps: 1, fullyPriced: true, apiCostUSD: 0.1, hasUnknownModel: false }),
  ]
  const page = await report(records, { turns })
  const alias = aliasRow(page, "claude-agent/sonnet")!.turnCost!
  assert.equal(alias.turns, 4)
  assert.equal(alias.pricedTurns, 3)
  assert.equal(alias.unpricedTurns, 1)
  assert.equal(alias.mixedModelTurns, 0)
  assert.ok(Math.abs((alias.avgUsd ?? 0) - (0.2 + 0.5 + 0.1) / 3) < 1e-12)

  const v56 = rowOf(page, "claude-agent", "sonnet", "claude-sonnet-5-6")!.turnCost!
  assert.equal(v56.turns, 1)
  assert.equal(v56.pricedTurns, 1)
  assert.equal(v56.unpricedTurns, 0)
  assert.equal(v56.mixedModelTurns, 1)
  assert.equal(v56.avgUsd, 0.2)
  assert.equal(v56.minUsd, 0.2)
  assert.equal(v56.maxUsd, 0.2)

  const v55 = rowOf(page, "claude-agent", "sonnet", "claude-sonnet-5-5")!.turnCost!
  assert.equal(v55.turns, 0)
  assert.equal(v55.pricedTurns, 0)
  assert.equal(v55.unpricedTurns, 0)
  assert.equal(v55.mixedModelTurns, 1)
  assert.equal(v55.avgUsd, null)

  const unknown = rowOf(page, "claude-agent", "sonnet", null)!.turnCost!
  assert.equal(unknown.turns, 2)
  assert.equal(unknown.pricedTurns, 1)
  assert.equal(unknown.unpricedTurns, 1)
  assert.equal(unknown.mixedModelTurns, 0)
  assert.equal(unknown.avgUsd, 0.1)

  // A step with no recorded version beside a recorded one also makes the turn mixed.
  const partly = await report(records, { turns: [
    turn("t5", E - 1, { completedAt: E - 1, models: ["claude-agent/sonnet"], versions: [
      { model: "claude-agent/sonnet", servedModel: null }, { model: "claude-agent/sonnet", servedModel: "claude-sonnet-5-6" },
    ], steps: 2, fullyPriced: true, apiCostUSD: 0.4, hasUnknownModel: false }),
  ] })
  for (const served of ["claude-sonnet-5-6", null]) {
    const cost = rowOf(partly, "claude-agent", "sonnet", served)!.turnCost!
    assert.equal(cost.turns, 0, String(served))
    assert.equal(cost.mixedModelTurns, 1, String(served))
  }

  // A ranged view only counts turns inside the range: t1 and t2 here.
  const ranged = await report(records, { turns, since: E, until: E + 6 })
  const ranged56 = rowOf(ranged, "claude-agent", "sonnet", "claude-sonnet-5-6")!.turnCost!
  assert.equal(ranged56.pricedTurns, 1)
  assert.equal(ranged56.mixedModelTurns, 1)
  assert.equal(ranged56.avgUsd, 0.2)
})

test("modelVersions respects date ranges and folds archived lifetime rows by their served model", async () => {
  const records = costFixture()
  const ranged = await report(records, { since: E - 15, until: E - 5 })
  // Only record c (unknown version) is inside the range.
  assert.deepEqual(split(ranged, "sonnet").map((item) => [item.servedModel, item.records]), [[null, 1]])
  assert.equal(aliasRow(ranged, "claude-agent/sonnet")?.records, 1)
  assert.equal(ranged.modelVersions?.items.some((item) => item.modelID === "gpt-5"), false)

  const lifetime: TokenLifetime = {
    projectID: "project-a", hostSessionID: null, parentSessionID: null,
    agentID: "build", providerID: "claude-agent", modelID: "sonnet", variant: null, servedModel: "claude-sonnet-5-6",
    records: 2, observedTokens: 300, unknownTokenRecords: 0, partialRecords: 0,
    input: 200, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, unknownCacheRecords: 0,
    hostCostUSD: 0.5, hostCostMissing: 0,
    apiCost: { input: 0.0004, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.0009,
      pricedRecords: 2, unpricedRecords: 0, partialRecords: 0, cacheUnpricedRecords: 0,
      pricedTokens: 300, unpricedTokens: 0, unknownTokenRecords: 0 },
    apiRecords: 2, apiUnknownRecords: 0,
    performance: performanceSample(100, 200),
    lastFoldedAt: E + 100,
  }
  // A legacy daily rollup has no served model and no record time, so it counts as old and is assumed like archived rows.
  const rollup: TokenRollup = {
    projectID: "project-a", day: 0, records: 1, observedTokens: 50, unknownTokenRecords: 0,
    slices: [{ agentID: "build", providerID: "claude-agent", modelID: "sonnet", variant: null,
      records: 1, observedTokens: 50, unknownTokenRecords: 0, partialRecords: 0,
      input: 50, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, unknownCacheRecords: 0,
      hostCostUSD: 0, hostCostMissing: 0 }],
  }
  const all = await report([], { lifetime: [lifetime], rollups: [rollup] })
  const rows = split(all, "sonnet")
  assert.deepEqual(rows.map((item) => [item.servedModel, item.records, item.assumedVersionRecords]),
    [["claude-sonnet-5-6", 2, 0], ["claude-sonnet-5-5", 1, 1]])
  const archived56 = rowOf(all, "claude-agent", "sonnet", "claude-sonnet-5-6")!
  assert.equal(archived56.observedTokens, 300)
  assert.equal(archived56.apiCosts?.pricedRecords, 2)
  assert.ok(Math.abs((archived56.apiCosts?.total ?? 0) - 0.0009) < 1e-12)
  assert.equal(archived56.performance?.outputTokensPerSecondSamples, 1)
  const archivedAssumed = rowOf(all, "claude-agent", "sonnet", "claude-sonnet-5-5")!
  assert.equal(archivedAssumed.observedTokens, 50)
  assert.equal(archivedAssumed.apiCosts?.pricedRecords, 0)
  assert.equal(archivedAssumed.apiCosts?.unpricedRecords, 1)
  const alias = aliasRow(all, "claude-agent/sonnet")!
  assert.equal(alias.records, 3)
  assert.equal(alias.observedTokens, 350)
  assert.equal(sumOf(rows, "observedTokens"), alias.observedTokens)
  // A ranged report excludes folded history entirely.
  const rangedArchived = await report([], { lifetime: [lifetime], rollups: [rollup], since: E - 1000 })
  assert.equal(rangedArchived.modelVersions?.items.length, 0)

  // An explicit claude-agent id already names its concrete model: not an unknown version.
  const explicit = await report([record("x", { modelID: "claude-opus-5-5" })])
  const explicitRow = rowOf(explicit, "claude-agent", "claude-opus-5-5", null)!
  assert.equal(explicitRow.servedModelTracked, false)
  assert.equal(explicitRow.value, "claude-agent/claude-opus-5-5")
  assert.equal(explicitRow.records, 1)

  // Once any step of an explicit id records a version, its unrecorded steps are unknown, not a total.
  const partlyRecorded = await report([
    record("y", { modelID: "claude-opus-5-5", servedModel: "claude-opus-5-5" }),
    record("z", { modelID: "claude-opus-5-5" }),
  ])
  assert.deepEqual(
    split(partlyRecorded, "claude-opus-5-5").map((item) => [item.servedModel, item.servedModelTracked, item.records]),
    [["claude-opus-5-5", true, 1], [null, true, 1]],
  )
})

class MemoryStorage implements StorageDomain {
  values = new Map<string, Schema.Json>()
  async get(key: string) { return this.values.get(key) }
  async set(key: string, value: Schema.Json) { this.values.set(key, value) }
  async remove(key: string) { this.values.delete(key) }
  async scan({ prefix, after, limit = 100 }: Parameters<StorageDomain["scan"]>[0]) {
    const keys = [...this.values.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
    const page = keys.slice(0, limit)
    return { entries: page.map((key) => ({ key, value: this.values.get(key)! })), ...(keys.length > limit && page.length ? { next: page[page.length - 1] } : {}) }
  }
}

const pricedStep = (id: string, servedModel?: string): TokenTelemetryRecord => ({
  hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
  hostSessionID: "s1", hostMessageID: `m-${id}`, hostProjectID: "project-a", parentSessionID: null,
  hostAgentID: "build", providerID: "claude-agent", modelID: "sonnet", variant: null,
  ...(servedModel === undefined ? {} : { servedModel }),
  completedAt: 100, counts: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  usageStatus: "reported", partial: false, apiPrice: apiPrice(2, 8, 0.5, 1, 100),
})

test("turn completions record versions only when a served model was observed", async () => {
  const matcher = new TurnEventMatcher()
  const tracker = new TurnExecutionTracker()
  const feed = (event: unknown) => tracker.observe(event, matcher.observe(event))
  const enqueued = (sessionID: string, inboxID: string) =>
    ({ type: "session.inbox.enqueued", created: 1, data: { sessionID, inboxID, item: { type: "user", delivery: "steer" } } })
  const delivered = (sessionID: string, inboxID: string, created: number) =>
    ({ type: "session.inbox.delivered", created, data: { sessionID, inboxID } })
  const run = (sessionID: string, inboxID: string, steps: Array<[string, string | undefined]>, at: number) => {
    feed({ id: `ex-${inboxID}`, type: "session.execution.started", created: at, data: { sessionID } })
    feed(enqueued(sessionID, inboxID))
    feed(delivered(sessionID, inboxID, at + 1))
    for (const [id, served] of steps) {
      feed({ id: `st-${id}`, type: "session.step.started", created: at + 2, data: { sessionID, assistantMessageID: `m-${id}` } })
      tracker.recordStep({ ...pricedStep(id, served), hostSessionID: sessionID })
    }
    return feed({ id: `ok-${inboxID}`, type: "session.execution.succeeded", created: at + 10, data: { sessionID } })?.completion
  }

  const single = run("s1", "u1", [["e1", "claude-sonnet-5-6"]], 100)
  assert.deepEqual(single?.models, ["claude-agent/sonnet"])
  assert.deepEqual(single?.versions, [{ model: "claude-agent/sonnet", servedModel: "claude-sonnet-5-6" }])

  const mixed = run("s2", "u2", [["e2", "claude-sonnet-5-6"], ["e3", "claude-sonnet-5-5"], ["e4", undefined]], 200)
  assert.deepEqual(mixed?.models, ["claude-agent/sonnet"])
  assert.deepEqual(mixed?.versions, [
    { model: "claude-agent/sonnet", servedModel: null },
    { model: "claude-agent/sonnet", servedModel: "claude-sonnet-5-5" },
    { model: "claude-agent/sonnet", servedModel: "claude-sonnet-5-6" },
  ])

  const legacy = run("s3", "u3", [["e5", undefined]], 300)
  assert.equal(legacy?.models.length, 1)
  assert.equal("versions" in (legacy ?? {}), false, "no observed served model keeps the old shape")
})

test("turn ledger accepts and validates version lists", async () => {
  const ledger = new TurnLedger(new MemoryStorage(), () => 1_000)
  await ledger.ingest({ sessionID: "s", inboxID: "i1", parentSessionID: null, projectID: "project-a", agentID: "build", deliveredAt: 900 })
  const completion: TurnCompletion = {
    completedAt: 950, models: ["claude-agent/sonnet"],
    versions: [{ model: "claude-agent/sonnet", servedModel: "claude-sonnet-5-6" }],
    steps: 1, fullyPriced: true, apiCostUSD: 0.42, hasUnknownModel: false,
  }
  assert.equal(await ledger.complete("s", "i1", completion), true)
  assert.deepEqual((await ledger.list())[0]?.completion, completion)

  // Older records without versions still load, and null versions are accepted inside a list.
  const nullVersion: TurnCompletion = { ...completion, versions: [{ model: "claude-agent/sonnet", servedModel: null }] }
  assert.equal(await ledger.complete("s", "missing", nullVersion), false)
  const legacy = await new TurnLedger(new MemoryStorage(), () => 1_000)
  await legacy.ingest({ sessionID: "s", inboxID: "i1", parentSessionID: null, projectID: "project-a", agentID: "build", deliveredAt: 900,
    completion: { completedAt: 950, models: ["claude-agent/sonnet"], steps: 1, fullyPriced: true, apiCostUSD: 0.42, hasUnknownModel: false } })
  assert.equal((await legacy.list())[0]?.completion?.versions, undefined)

  for (const bad of [
    { ...completion, versions: [] },
    { ...completion, versions: [{ model: "no-slash", servedModel: null }] },
    { ...completion, versions: [{ model: "claude-agent/sonnet", servedModel: "" }] },
    { ...completion, versions: [{ model: "claude-agent/sonnet", servedModel: "a" }, { model: "claude-agent/sonnet", servedModel: "a" }], steps: 2 },
    { ...completion, versions: [{ model: "openai/gpt-5", servedModel: null }] },
  ]) {
    await assert.rejects(ledger.complete("s", "i1", bad), TypeError)
  }
})

const CUTOFF = 1_797_954_508_753

test("usage with no recorded version is assumed one only at report time", async () => {
  const old = CUTOFF - 1
  const records = [
    record("s", { completedAt: old, performance: perf(100, 200), apiPrice: apiPrice(2, 10, 0.1, 2.5) }),
    record("s55", { completedAt: CUTOFF, servedModel: "claude-sonnet-5-5" }),
    record("s-late", { completedAt: CUTOFF }),
    record("o", { modelID: "opus", completedAt: old }),
    record("h", { modelID: "haiku", completedAt: old }),
    record("h55", { modelID: "haiku", completedAt: CUTOFF + 1, servedModel: "claude-haiku-5-5" }),
    record("fa", { modelID: "fable", completedAt: old }),
    record("x", { modelID: "claude-opus-5-5", completedAt: old }),
    record("api", { providerID: "anthropic", completedAt: old }),
  ]
  const stored = structuredClone(records)
  const turns: TurnRecord[] = [
    // The assumed and the recorded version are the same one: not a mixed turn.
    turn("t1", old, { completedAt: old, models: ["claude-agent/sonnet"], versions: [
      { model: "claude-agent/sonnet", servedModel: null }, { model: "claude-agent/sonnet", servedModel: "claude-sonnet-5-5" },
    ], steps: 2, fullyPriced: true, apiCostUSD: 0.2, hasUnknownModel: false }),
    turn("t2", old, { completedAt: old, models: ["claude-agent/sonnet"], steps: 1, fullyPriced: true, apiCostUSD: 0.4, hasUnknownModel: false }),
    turn("t3", CUTOFF, { completedAt: CUTOFF, models: ["claude-agent/sonnet"], steps: 1, fullyPriced: true, apiCostUSD: 0.6, hasUnknownModel: false }),
  ]
  const page = await report(records, { turns })
  const versions = (modelID: string) =>
    split(page, modelID).map((item) => `${item.providerID}:${item.servedModel}:${item.records}:${item.assumedVersionRecords}`).sort()

  assert.deepEqual(versions("sonnet"), ["anthropic:null:1:0", "claude-agent:claude-sonnet-5-5:3:2"])
  assert.deepEqual(versions("opus"), ["claude-agent:claude-opus-5-5:1:1"])
  assert.deepEqual(versions("haiku"), ["claude-agent:claude-haiku-5-5:2:1"])
  assert.deepEqual(versions("fable"), ["claude-agent:null:1:0"])
  assert.deepEqual(versions("claude-opus-5-5"), ["claude-agent:null:1:0"])

  const v55 = rowOf(page, "claude-agent", "sonnet", "claude-sonnet-5-5")!
  assert.equal(v55.apiCosts?.pricedRecords, 1)
  assert.equal(v55.performance?.outputTokensPerSecondSamples, 1)
  assert.equal(v55.costs!.pricedRecords + v55.costs!.unpricedRecords, 3)
  assert.equal(v55.turnCost!.pricedTurns, 3)
  assert.equal(v55.turnCost!.mixedModelTurns, 0)
  assert.equal(rowOf(page, "claude-agent", "sonnet", null), undefined)

  // The served models panel agrees, per item and per day.
  const served = page.servedModels!.items.filter((item) => item.modelID === "sonnet")
    .map((item) => `${item.servedModel}:${item.records}:${item.assumedVersionRecords}`).sort()
  assert.deepEqual(served, ["claude-sonnet-5-5:3:2"])
  const days = page.servedModels!.days.filter((day) => day.modelID === "sonnet" && day.servedModel === "claude-sonnet-5-5")
  assert.equal(days.reduce((sum, day) => sum + day.records, 0), 3)
  assert.equal(days.reduce((sum, day) => sum + day.assumedVersionRecords, 0), 2)

  // Alias-level rows are untouched and nothing stored is rewritten.
  assert.equal(aliasRow(page, "claude-agent/sonnet")!.records, 3)
  assert.deepEqual(records, stored)
})

test("timing from a differing timing model is not assumed a version, so no timing-only row is assumed", async () => {
  // Accounted as sonnet (old, so its version is assumed), but timed as opus.
  const timedAsOpus = { providerID: "claude-agent", modelID: "opus", variant: null, histogram: performanceSample(50, 100)! }
  const page = await report([record("d", { completedAt: CUTOFF - 1, performance: timedAsOpus })])

  assert.deepEqual(split(page, "sonnet").map((item) => [item.servedModel, item.records, item.assumedVersionRecords]),
    [["claude-sonnet-5-5", 1, 1]])
  assert.equal(split(page, "sonnet").some((item) => item.records === 0), false)
  assert.equal(rowOf(page, "claude-agent", "opus", "claude-opus-5-5"), undefined)
  assert.equal(rowOf(page, "claude-agent", "opus", null)?.performance?.outputTokensPerSecondSamples, 1)
})

test("later unrecorded usage is assumed the version last recorded for its alias by then", async () => {
  const at = (offset: number) => CUTOFF + offset
  const records = [
    record("old", { completedAt: CUTOFF - 1 }),
    record("too-early", { completedAt: at(1) }),
    record("v55", { completedAt: at(10), servedModel: "claude-sonnet-5-5" }),
    record("after55", { completedAt: at(20) }),
    // Another project's observation still dates the alias.
    record("v56", { completedAt: at(30), servedModel: "claude-sonnet-5-6", hostProjectID: "project-b" }),
    record("after56", { completedAt: at(40) }),
    record("o", { modelID: "opus", completedAt: at(40) }),
    record("fa", { modelID: "fable", completedAt: at(40) }),
    record("x", { modelID: "claude-opus-5-5", completedAt: at(40) }),
  ]
  const stored = structuredClone(records)
  const versions = (result: QuartermasterReport, modelID: string) =>
    split(result, modelID).map((item) => `${item.servedModel}:${item.records}:${item.assumedVersionRecords}`).sort()

  const page = await report(records)
  // old and after55 are 5-5 (assumed) beside v55; after56 is 5-6 (assumed) beside v56.
  assert.deepEqual(versions(page, "sonnet"), ["claude-sonnet-5-5:3:2", "claude-sonnet-5-6:2:1", "null:1:0"])
  for (const modelID of ["opus", "fable", "claude-opus-5-5"]) assert.deepEqual(versions(page, modelID), ["null:1:0"], modelID)

  // The observation that dates a record may fall outside the report range.
  assert.deepEqual(versions(await report(records, { since: at(40) }), "sonnet"), ["claude-sonnet-5-6:1:1"])
  assert.deepEqual(records, stored)
})
