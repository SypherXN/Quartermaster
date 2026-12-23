import assert from "node:assert/strict"
import test from "node:test"
import { parseConfig } from "../src/config.ts"
import {
  asQuotaApiValue,
  isLongWindow,
  LONG_WINDOW_MIN_DELTA_PERCENT,
  LONG_WINDOW_MIN_SPAN_MS,
  measureSpend,
  priceRecord,
  MIN_VALUE_SPAN_MS,
  QuotaValueTracker,
  quotaValueFloors,
  VALUE_REASON_BASIS,
  VALUE_REASON_CACHE,
  VALUE_REASON_GAP,
  VALUE_REASON_LIMIT,
  VALUE_REASON_NEED_SPAN,
  VALUE_REASON_NEED_SPAN_LONG,
  VALUE_REASON_NO_PRICES,
  VALUE_REASON_NON_USD,
  VALUE_REASON_RESTARTED,
  VALUE_REASON_STALE,
  VALUE_REASON_TOKENS,
  type QuotaApiValue,
} from "../src/quota-values.ts"
import {
  pricesFromModels, quotaPricesFromModels, readPriceTable, readQuotaPriceTable, resetPriceCache, selectPrice,
  snapshotFromModels, type CatalogModelLike, type PriceTable,
} from "../src/telemetry/prices.ts"
import { frozenApiCost } from "../src/telemetry/costs.ts"
import type { TokenTelemetryRecord } from "../src/telemetry/types.ts"
import type { ModelsDevPrices } from "../src/telemetry/models-dev.ts"
import type { UsageReadResult, UsageSnapshot, UsageSource, UsageSourceID, UsageWindow } from "../src/usage.ts"

const MIN = 60_000
const t0 = Date.now()

function usage(at: number, percent: number, options: {
  resetsAt?: number | null
  state?: UsageWindow["state"]
  windows?: UsageWindow[]
  stale?: boolean
  authenticated?: boolean
  error?: string | null
  sourceID?: UsageSourceID
} = {}): UsageReadResult {
  const windows = options.windows ?? [{
    name: "weekly", usedPercent: percent, state: options.state ?? "ok", resetsAt: options.resetsAt ?? null,
  }]
  const source: UsageSource = {
    authenticated: options.authenticated ?? true, checkedAt: at, stale: options.stale ?? false,
    error: options.error ?? null, windows,
    nextAvailableAt: null, availability: "available",
  }
  const empty: UsageSource = {
    authenticated: true, checkedAt: at, stale: false, error: null, windows: [],
    nextAvailableAt: null, availability: "available",
  }
  const sources: UsageSnapshot["sources"] = { go: empty, codex: empty, cursor: empty }
  sources[options.sourceID ?? "codex"] = source
  return { status: "ok", snapshot: { updatedAt: at, sources } }
}

function tokenRecord(
  id: string,
  at: number,
  input: number,
  output: number,
  options: Partial<TokenTelemetryRecord> & { cacheRead?: number; cacheWrite?: number } = {},
): TokenTelemetryRecord {
  return {
    hostContractVersion: "2.0.18",
    hostEventID: id,
    sourceEvent: "session.step.ended",
    hostSessionID: "s",
    hostMessageID: "m",
    hostProjectID: "p",
    parentSessionID: null,
    hostAgentID: null,
    providerID: "openai",
    modelID: "m",
    variant: null,
    completedAt: at,
    counts: { input, output, reasoning: 0, cacheRead: options.cacheRead ?? 0, cacheWrite: options.cacheWrite ?? 0 },
    usageStatus: "reported",
    partial: false,
    hostCostUSD: 999,
    ...options,
  }
}

function rateConfig(currency = "USD") {
  return parseConfig({
    usageSources: { openai: "codex" },
    tokenRates: [{
      providerID: "openai", modelID: "m", inputPerMillion: 10, outputPerMillion: 20,
      currency, source: "test", asOf: 1,
    }],
  })
}

const catalogRow = (input: number, output: number, cacheRead = 0.5, cacheWrite = 1, tierSize?: number) => ({
  input,
  output,
  cache: { read: cacheRead, write: cacheWrite },
  ...(tierSize === undefined ? {} : { tier: { type: "context", size: tierSize } }),
})
const catalogModel = (
  providerID: string,
  modelID: string,
  name: string,
  cost?: ReturnType<typeof catalogRow>[],
): CatalogModelLike => ({ providerID, modelID, name, ...(cost === undefined ? {} : { cost }) })

function quotaCatalog(): CatalogModelLike[] {
  return [
    catalogModel("openai", "gpt-6-luna", "GPT-6 Luna"),
    catalogModel("openai", "gpt-6.1-sol", "GPT-6.1 Sol"),
    catalogModel("openai", "gpt-6-astra", "GPT-6 Astra"),
    catalogModel("opencode", "gpt-6-luna", "GPT-6 Luna", [catalogRow(10, 20)]),
    catalogModel("opencode", "gpt-6.1-sol", "GPT-6.1 Sol", [catalogRow(12, 24, 0.6, 1.2, 200_000)]),
    catalogModel("opencode", "gpt-6-astra", "GPT-6 Astra", [catalogRow(8, 16)]),
    catalogModel("claude-agent", "opus", "Opus 5.5"),
    catalogModel("claude-agent", "sonnet", "Sonnet 5.5"),
    catalogModel("claude-agent", "haiku", "Haiku 5.5"),
    catalogModel("opencode", "claude-opus-5-5", "Claude Opus 5.5", [catalogRow(3, 4, 0.3, 0.5)]),
    catalogModel("opencode", "claude-sonnet-5-5", "Claude Sonnet 5.5", [catalogRow(1, 2, 0.1, 0.2)]),
    catalogModel("opencode", "claude-haiku-5-5", "Claude Haiku 5.5", [catalogRow(0.5, 1, 0.05, 0.1)]),
  ]
}

const QUOTA_ALIASES = [
  ["openai/gpt-6-luna", "opencode/gpt-6-luna"],
  ["openai/gpt-6.1-sol", "opencode/gpt-6.1-sol"],
  ["openai/gpt-6-astra", "opencode/gpt-6-astra"],
  ["claude-agent/opus", "opencode/claude-opus-5-5"],
  ["claude-agent/sonnet", "opencode/claude-sonnet-5-5"],
  ["claude-agent/haiku", "opencode/claude-haiku-5-5"],
] as const

// Catalog route IDs differ from the upstream model IDs ordinary cost reports see.
function routeCatalog(): CatalogModelLike[] {
  return [
    { providerID: "openai", id: "gpt-6-luna", modelID: "gpt-6-luna-upstream", name: "GPT-6 Luna" },
    { providerID: "openai", id: "gpt-6.1-sol", modelID: "gpt-6.1-sol-upstream", name: "GPT-6.1 Sol" },
    { providerID: "openai", id: "gpt-6-astra", modelID: "gpt-6-astra-upstream", name: "GPT-6 Astra" },
    {
      providerID: "opencode", id: "gpt-6-luna", modelID: "gpt-6-luna-upstream", name: "GPT-6 Luna",
      cost: [catalogRow(10, 20, 2, 4), catalogRow(12, 24, 3, 6, 200_000)],
    },
    {
      providerID: "opencode", id: "gpt-6.1-sol", modelID: "gpt-6.1-sol-upstream", name: "GPT-6.1 Sol",
      cost: [catalogRow(12, 24, 0.6, 1.2, 200_000)],
    },
    { providerID: "opencode", id: "gpt-6-astra", modelID: "gpt-6-astra-upstream", name: "GPT-6 Astra", cost: [catalogRow(8, 16)] },
    { providerID: "claude-agent", id: "opus", modelID: "claude-opus-5-5", name: "Opus 5.5" },
    { providerID: "claude-agent", id: "sonnet", modelID: "claude-sonnet-5-5", name: "Sonnet 5.5" },
    { providerID: "claude-agent", id: "haiku", modelID: "claude-haiku-5-5", name: "Haiku 5.5" },
    {
      providerID: "opencode", id: "claude-opus-5-5", modelID: "claude-opus-upstream-5-5",
      name: "Claude Opus 5.5", cost: [catalogRow(3, 4, 0.3, 0.5)],
    },
    {
      providerID: "opencode", id: "claude-sonnet-5-5", modelID: "claude-sonnet-upstream-5-5",
      name: "Claude Sonnet 5.5", cost: [catalogRow(1, 2, 0.1, 0.2)],
    },
    {
      providerID: "opencode", id: "claude-haiku-5-5", modelID: "claude-haiku-upstream-5-5",
      name: "Claude Haiku 5.5", cost: [catalogRow(0.5, 1, 0.05, 0.1)],
    },
  ]
}

async function anchored(config = rateConfig(), prices: PriceTable = new Map()) {
  const tracker = new QuotaValueTracker(config)
  const plan = await tracker.prepare(usage(t0, 20), t0, prices)
  plan?.valueFor("codex", "weekly", t0)?.commit()
  return { tracker, prices, config }
}

function valueAt(tracker: QuotaValueTracker, at: number, percent: number, prices: PriceTable = new Map(), options: Parameters<typeof usage>[2] = {}): Promise<QuotaApiValue | undefined> {
  const sourceID = options.sourceID ?? "codex"
  return tracker.prepare(usage(at, percent, options), at, prices).then((plan) => {
    const prepared = plan?.valueFor(sourceID, "weekly", at)
    prepared?.commit()
    return prepared?.apiValue
  })
}

async function advance(
  tracker: QuotaValueTracker,
  prices: PriceTable,
  at: number,
  percent: number,
  options: Parameters<typeof usage>[2] = {},
): Promise<QuotaApiValue | undefined> {
  return valueAt(tracker, at, percent, prices, options)
}

test("prices observed work and projects from the quota delta, not the absolute percentage", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 500_000))
  await advance(tracker, prices, t0 + 10 * MIN, 25)

  const value = await valueAt(tracker, t0 + 20 * MIN, 30, prices)
  assert.equal(value?.observedUSD, 20)
  assert.equal(value?.projectedFullUSD, 200)
  assert.equal(value?.projectionStatus, "estimated")
  assert.equal(value?.quotaDeltaPercent, 10)
  assert.equal(value?.spanMs, 20 * MIN)
  assert.equal(value?.trackingSince, t0)
  assert.equal(value?.records, 1)
  assert.equal(value?.pricedRecords, 1)
  assert.equal(value?.complete, false)

  // Same spend with a smaller delta projects a larger full allowance.
  const smaller = await anchored()
  smaller.tracker.addTokenRecord(tokenRecord("e2", t0 + 5 * MIN, 1_000_000, 500_000))
  await advance(smaller.tracker, smaller.prices, t0 + 10 * MIN, 22)
  const halfDelta = await valueAt(smaller.tracker, t0 + 20 * MIN, 25, smaller.prices)
  assert.equal(halfDelta?.projectedFullUSD, 400)
})

test("catalog pricing uses positive rows only, respects long-context tiers, and keeps zero rows unpriced", async () => {
  const config = parseConfig({ usageSources: { openai: "codex" } })
  const prices: PriceTable = new Map([["openai/m", [
    { tierSize: null, input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1, cacheReadKnown: true },
    { tierSize: 2_000, input: 10, output: 20, cacheRead: 5, cacheWrite: 10, cacheReadKnown: true },
  ]]])
  const tracker = new QuotaValueTracker(config)
  await tracker.prepare(usage(t0, 20), t0, prices).then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  // 3,000 input+cache-read selects the 2,000-token tier.
  tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 2_500, 500, { cacheRead: 500 }))
  await advance(tracker, prices, t0 + 10 * MIN, 25)
  const long = await valueAt(tracker, t0 + 20 * MIN, 30, prices)
  assert.ok((long?.observedUSD ?? 0) > 0)
  const expected = (2_500 * 10 + 500 * 20 + 500 * 5) / 1_000_000
  assert.ok(Math.abs((long?.observedUSD ?? 0) - expected) < 1e-12)

  const zero = new Map([["openai/m", [
    { tierSize: null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadKnown: true },
  ]]]) as PriceTable
  const zeroTracker = new QuotaValueTracker(config)
  await zeroTracker.prepare(usage(t0, 20), t0, zero).then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  zeroTracker.addTokenRecord(tokenRecord("e2", t0 + 5 * MIN, 1_000, 1_000))
  await advance(zeroTracker, zero, t0 + 10 * MIN, 25)
  const unpriced = await valueAt(zeroTracker, t0 + 20 * MIN, 30, zero)
  assert.equal(unpriced?.observedUSD, null)
  assert.equal(unpriced?.pricedRecords, 0)
  assert.equal(unpriced?.unpricedRecords, 1)
  assert.equal(unpriced?.projectionStatus, "unavailable")
  assert.equal(unpriced?.reason, VALUE_REASON_NO_PRICES)

  const missing = new QuotaValueTracker(config)
  await missing.prepare(usage(t0, 20), t0, new Map()).then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  missing.addTokenRecord(tokenRecord("e3", t0 + 5 * MIN, 1_000, 1_000))
  await advance(missing, new Map(), t0 + 10 * MIN, 25)
  const noRow = await valueAt(missing, t0 + 20 * MIN, 30)
  assert.equal(noRow?.observedUSD, null)
  assert.equal(noRow?.reason, VALUE_REASON_NO_PRICES)
})

test("keeps a known subtotal but suppresses projection on cache, partial, missing and non-USD pricing", async () => {
  const cache = await anchored()
  cache.tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0, { cacheRead: 10_000 }))
  await advance(cache.tracker, cache.prices, t0 + 10 * MIN, 25)
  const cacheValue = await valueAt(cache.tracker, t0 + 20 * MIN, 30, cache.prices)
  assert.equal(cacheValue?.observedUSD, 10)
  assert.equal(cacheValue?.projectionStatus, "unavailable")
  assert.equal(cacheValue?.reason, VALUE_REASON_CACHE)

  const config = parseConfig({ usageSources: { openai: "codex" } })
  const unknownCache: PriceTable = new Map([["openai/m", [
    { tierSize: null, input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1, cacheReadKnown: false },
  ]]])
  const catalog = new QuotaValueTracker(config)
  await catalog.prepare(usage(t0, 20), t0, unknownCache).then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  catalog.addTokenRecord(tokenRecord("e2", t0 + 5 * MIN, 1_000_000, 0, { cacheRead: 10_000 }))
  await advance(catalog, unknownCache, t0 + 10 * MIN, 25)
  const cacheGap = await valueAt(catalog, t0 + 20 * MIN, 30, unknownCache)
  assert.equal(cacheGap?.observedUSD, 1.005)
  assert.equal(cacheGap?.reason, VALUE_REASON_CACHE)

  const partial = await anchored()
  partial.tracker.addTokenRecord(tokenRecord("e3", t0 + 5 * MIN, 1_000_000, 0, { partial: true }))
  await advance(partial.tracker, partial.prices, t0 + 10 * MIN, 25)
  const partialValue = await valueAt(partial.tracker, t0 + 20 * MIN, 30, partial.prices)
  assert.equal(partialValue?.observedUSD, 10)
  assert.equal(partialValue?.partialRecords, 1)
  assert.equal(partialValue?.reason, VALUE_REASON_TOKENS)

  const absent = await anchored()
  absent.tracker.addTokenRecord(tokenRecord("e4", t0 + 5 * MIN, 1_000, 0, {
    counts: null, usageStatus: "missing",
  } as never))
  await advance(absent.tracker, absent.prices, t0 + 10 * MIN, 25)
  const missingValue = await valueAt(absent.tracker, t0 + 20 * MIN, 30, absent.prices)
  assert.equal(missingValue?.observedUSD, null)
  assert.equal(missingValue?.unpricedRecords, 1)
  assert.equal(missingValue?.reason, VALUE_REASON_TOKENS)

  const foreign = await anchored(rateConfig("EUR"))
  foreign.tracker.addTokenRecord(tokenRecord("e5", t0 + 5 * MIN, 1_000_000, 0))
  await advance(foreign.tracker, foreign.prices, t0 + 10 * MIN, 25)
  const foreignValue = await valueAt(foreign.tracker, t0 + 20 * MIN, 30, foreign.prices)
  assert.equal(foreignValue?.observedUSD, null)
  assert.equal(foreignValue?.reason, VALUE_REASON_NON_USD)
})

test("values each window independently across mapped providers and never sums nested windows", async () => {
  const config = parseConfig({
    usageSources: { openai: "codex", other: "codex" },
    quotaExemptModels: ["other/exempt"],
    tokenRates: [
      { providerID: "openai", modelID: "m", inputPerMillion: 10, outputPerMillion: 20, currency: "USD", source: "test", asOf: 1 },
      { providerID: "other", modelID: "x", inputPerMillion: 5, outputPerMillion: 5, currency: "USD", source: "test", asOf: 1 },
    ],
  })
  const tracker = new QuotaValueTracker(config)
  const windows = [
    { name: "weekly", usedPercent: 30, state: "ok" as const, resetsAt: null },
    { name: "daily", usedPercent: 25, state: "ok" as const, resetsAt: null },
  ]
  await tracker.prepare(usage(t0, 20, { windows: windows.map((window) => ({ ...window, usedPercent: 20 })) }), t0, new Map())
    .then((plan) => { for (const name of ["weekly", "daily"]) plan?.valueFor("codex", name, t0)?.commit() })
  tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0))
  tracker.addTokenRecord(tokenRecord("e2", t0 + 6 * MIN, 1_000_000, 0, { providerID: "other", modelID: "x" }))
  tracker.addTokenRecord(tokenRecord("e3", t0 + 7 * MIN, 5_000_000, 0, { providerID: "other", modelID: "exempt" }))
  const mid = [
    { name: "weekly", usedPercent: 25, state: "ok" as const, resetsAt: null },
    { name: "daily", usedPercent: 22, state: "ok" as const, resetsAt: null },
  ]
  await tracker.prepare(usage(t0 + 10 * MIN, 0, { windows: mid }), t0 + 10 * MIN, new Map())
    .then((plan) => { for (const name of ["weekly", "daily"]) plan?.valueFor("codex", name, t0 + 10 * MIN)?.commit() })
  const plan = await tracker.prepare(usage(t0 + 20 * MIN, 30, { windows }), t0 + 20 * MIN, new Map())
  const weekly = plan?.valueFor("codex", "weekly", t0 + 20 * MIN)
  const daily = plan?.valueFor("codex", "daily", t0 + 20 * MIN)
  weekly?.commit()
  daily?.commit()
  assert.equal(weekly?.apiValue.observedUSD, 15)
  assert.equal(daily?.apiValue.observedUSD, 15)
  assert.equal(weekly?.apiValue.records, 2)
  assert.equal(weekly?.apiValue.projectedFullUSD, 150)
  assert.equal(daily?.apiValue.projectedFullUSD, 300)
})

test("a reset snapshots the previous observation value and excludes the uncertain boundary interval", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 500_000))
  await advance(tracker, prices, t0 + 10 * MIN, 25)
  const before = await tracker.prepare(usage(t0 + 20 * MIN, 30), t0 + 20 * MIN, prices)
  const previous = before?.valueFor("codex", "weekly", t0 + 20 * MIN)
  previous?.commit()
  assert.equal(previous?.apiValue.observedUSD, 20)

  // Work in the uncertain gap is attributable to neither segment.
  tracker.addTokenRecord(tokenRecord("e2", t0 + 25 * MIN, 5_000_000, 0))
  const resetPlan = await tracker.prepare(usage(t0 + 30 * MIN, 2), t0 + 30 * MIN, prices)
  const reset = resetPlan?.valueFor("codex", "weekly", t0 + 30 * MIN)
  reset?.commit()
  assert.equal(reset?.apiValueSnapshots.length, 1)
  assert.equal(reset?.apiValueSnapshots[0].event, "reset")
  assert.equal(reset?.apiValueSnapshots[0].value.observedUSD, 20)
  assert.equal(reset?.apiValueSnapshots[0].value.projectedFullUSD, 200)
  assert.equal(reset?.apiValue.trackingSince, t0 + 30 * MIN)
  assert.equal(reset?.apiValue.observedUSD, null)

  tracker.addTokenRecord(tokenRecord("e3", t0 + 40 * MIN, 700_000, 0))
  const next = await valueAt(tracker, t0 + 45 * MIN, 5, prices)
  assert.equal(next?.observedUSD, 7)
  assert.equal(next?.trackingSince, t0 + 30 * MIN)
})

test("saves a max transition once, handles first-seen max, and keeps reset+max segment IDs distinct", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0))
  await advance(tracker, prices, t0 + 10 * MIN, 60)
  const maxPlan = await tracker.prepare(usage(t0 + 20 * MIN, 100), t0 + 20 * MIN, prices)
  const maxed = maxPlan?.valueFor("codex", "weekly", t0 + 20 * MIN)
  maxed?.commit()
  assert.equal(maxed?.apiValueSnapshots.filter((snapshot) => snapshot.event === "maxed").length, 1)
  assert.equal(maxed?.apiValueSnapshots[0].value.observedUSD, 10)
  const again = await tracker.prepare(usage(t0 + 25 * MIN, 100), t0 + 25 * MIN, prices)
  assert.equal(again?.valueFor("codex", "weekly", t0 + 25 * MIN)?.apiValueSnapshots.length, 0)
  again?.valueFor("codex", "weekly", t0 + 25 * MIN)?.commit()

  const firstMax = new QuotaValueTracker(rateConfig())
  const firstPlan = await firstMax.prepare(usage(t0, 100), t0, new Map())
  const first = firstPlan?.valueFor("codex", "weekly", t0)
  first?.commit()
  assert.equal(first?.apiValueSnapshots.length, 1)
  assert.equal(first?.apiValueSnapshots[0].event, "maxed")
  assert.equal(first?.apiValueSnapshots[0].value.observedUSD, null)
  assert.equal(first?.apiValue.reason !== null, true)

  const resetMax = await anchored()
  resetMax.tracker.addTokenRecord(tokenRecord("e2", t0 + 5 * MIN, 1_000_000, 0))
  await advance(resetMax.tracker, resetMax.prices, t0 + 10 * MIN, 25, { resetsAt: t0 + 25 * MIN })
  const prior = await resetMax.tracker.prepare(usage(t0 + 20 * MIN, 30, { resetsAt: t0 + 25 * MIN }), t0 + 20 * MIN, resetMax.prices)
  prior?.valueFor("codex", "weekly", t0 + 20 * MIN)?.commit()
  const both = await resetMax.tracker.prepare(usage(t0 + 30 * MIN, 100, { resetsAt: null }), t0 + 30 * MIN, resetMax.prices)
  const bothValue = both?.valueFor("codex", "weekly", t0 + 30 * MIN)
  bothValue?.commit()
  assert.deepEqual(bothValue?.apiValueSnapshots.map((snapshot) => snapshot.event), ["reset", "maxed"])
  assert.notEqual(bothValue?.apiValueSnapshots[0].segmentID, bothValue?.apiValueSnapshots[1].segmentID)
})

test("a new tracker anchors on the first fresh quota and ignores persisted history", async () => {
  const first = await anchored()
  first.tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0))
  await valueAt(first.tracker, t0 + 20 * MIN, 30, first.prices)

  const restarted = new QuotaValueTracker(first.config)
  restarted.addTokenRecord(tokenRecord("e2", t0 + 25 * MIN, 1_000_000, 0))
  const plan = await restarted.prepare(usage(t0 + 30 * MIN, 35), t0 + 30 * MIN, first.prices)
  const value = plan?.valueFor("codex", "weekly", t0 + 30 * MIN)
  value?.commit()
  assert.equal(value?.apiValue.trackingSince, t0 + 30 * MIN)
  assert.equal(value?.apiValue.observedUSD, null)
  assert.equal(value?.apiValueSnapshots.length, 0)
})

test("mapping, pricing and record-limit changes reanchor with an explicit warning", async () => {
  const mapping = await anchored()
  mapping.tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0))
  await advance(mapping.tracker, mapping.prices, t0 + 10 * MIN, 25)
  const prior = await mapping.tracker.prepare(usage(t0 + 20 * MIN, 30), t0 + 20 * MIN, mapping.prices)
  prior?.valueFor("codex", "weekly", t0 + 20 * MIN)?.commit()
  mapping.config.usageSources.extra = "codex"
  const changed = await mapping.tracker.prepare(usage(t0 + 30 * MIN, 32), t0 + 30 * MIN, mapping.prices)
  const changedValue = changed?.valueFor("codex", "weekly", t0 + 30 * MIN)
  changedValue?.commit()
  assert.equal(changedValue?.apiValueSnapshots.length, 0)
  assert.equal(changedValue?.apiValue.reason, VALUE_REASON_BASIS)
  assert.equal(changedValue?.apiValue.trackingSince, t0 + 30 * MIN)

  const repriced = await anchored()
  await advance(repriced.tracker, repriced.prices, t0 + 10 * MIN, 25)
  const repricedPlan = await repriced.tracker.prepare(usage(t0 + 20 * MIN, 30), t0 + 20 * MIN, new Map([["openai/m", [
    { tierSize: null, input: 2, output: 2, cacheRead: 0, cacheWrite: 0, cacheReadKnown: true, cacheWriteKnown: true },
  ]]]))
  const repricedValue = repricedPlan?.valueFor("codex", "weekly", t0 + 20 * MIN)
  repricedValue?.commit()
  assert.equal(repricedValue?.apiValueSnapshots.length, 0)
  assert.equal(repricedValue?.apiValue.reason, VALUE_REASON_BASIS)

  const saturated = await anchored()
  await advance(saturated.tracker, saturated.prices, t0 + 10 * MIN, 21)
  for (let index = 0; index <= 10_000; index++) {
    saturated.tracker.addTokenRecord(tokenRecord(`limit-${index}`, t0 + MIN, 1_000, 0))
  }
  const overflow = await saturated.tracker.prepare(usage(t0 + 20 * MIN, 22), t0 + 20 * MIN, new Map())
  const overflowValue = overflow?.valueFor("codex", "weekly", t0 + 20 * MIN)
  overflowValue?.commit()
  assert.equal(overflowValue?.apiValue.reason, VALUE_REASON_LIMIT)
  assert.equal(overflowValue?.apiValue.trackingSince, t0 + 20 * MIN)
})

test("a token-rate change for an unmapped provider does not reanchor another source", async () => {
  const { tracker, prices, config } = await anchored()
  await advance(tracker, prices, t0 + 10 * MIN, 25)
  ;(config.tokenRates ??= []).push({
    providerID: "claude", modelID: "m", inputPerMillion: 5, outputPerMillion: 5,
    currency: "USD", source: "test", asOf: 1,
  })
  const unaffected = await tracker.prepare(usage(t0 + 20 * MIN, 30), t0 + 20 * MIN, prices)
  const unaffectedValue = unaffected?.valueFor("codex", "weekly", t0 + 20 * MIN)
  unaffectedValue?.commit()
  assert.notEqual(unaffectedValue?.apiValue.reason, VALUE_REASON_BASIS, "an unrelated provider's rate cannot reanchor this source")
  assert.equal(unaffectedValue?.apiValue.trackingSince, t0)

  config.tokenRates[0] = { ...config.tokenRates[0], inputPerMillion: 11 }
  const repriced = await tracker.prepare(usage(t0 + 30 * MIN, 32), t0 + 30 * MIN, prices)
  const repricedValue = repriced?.valueFor("codex", "weekly", t0 + 30 * MIN)
  repricedValue?.commit()
  assert.equal(repricedValue?.apiValue.reason, VALUE_REASON_BASIS, "the mapped provider's own rate still reanchors")
  assert.equal(repricedValue?.apiValue.trackingSince, t0 + 30 * MIN)
})

test("saves a real reset after a gap or stale read from the frozen previous value and allocates no gap work", async () => {
  const gap = await anchored()
  gap.tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0))
  await advance(gap.tracker, gap.prices, t0 + 10 * MIN, 25)
  // Work inside the uncertain boundary interval must not be priced anywhere.
  gap.tracker.addTokenRecord(tokenRecord("gap-work", t0 + 20 * MIN, 5_000_000, 0))
  const gapPlan = await gap.tracker.prepare(usage(t0 + 30 * MIN, 2), t0 + 30 * MIN, gap.prices)
  const afterGap = gapPlan?.valueFor("codex", "weekly", t0 + 30 * MIN)
  afterGap?.commit()
  assert.equal(afterGap?.apiValue.reason, VALUE_REASON_GAP)
  assert.equal(afterGap?.apiValue.trackingSince, t0 + 30 * MIN)
  assert.equal(afterGap?.apiValue.observedUSD, null)
  assert.equal(afterGap?.apiValueSnapshots.length, 1)
  assert.equal(afterGap?.apiValueSnapshots[0].event, "reset")
  assert.equal(afterGap?.apiValueSnapshots[0].value.observedAt, t0 + 10 * MIN)
  assert.equal(afterGap?.apiValueSnapshots[0].value.observedUSD, 10)

  const stale = await anchored()
  stale.tracker.addTokenRecord(tokenRecord("e2", t0 + 5 * MIN, 1_000_000, 0))
  await advance(stale.tracker, stale.prices, t0 + 10 * MIN, 25)
  await stale.tracker.prepare(usage(t0 + 15 * MIN, 25, { stale: true }), t0 + 15 * MIN, stale.prices)
  const stalePlan = await stale.tracker.prepare(usage(t0 + 16 * MIN, 2), t0 + 16 * MIN, stale.prices)
  const staleValue = stalePlan?.valueFor("codex", "weekly", t0 + 16 * MIN)
  staleValue?.commit()
  assert.equal(staleValue?.apiValue.reason, VALUE_REASON_STALE)
  assert.equal(staleValue?.apiValue.trackingSince, t0 + 16 * MIN)
  assert.equal(staleValue?.apiValue.observedUSD, null)
  assert.equal(staleValue?.apiValueSnapshots.length, 1)
  assert.equal(staleValue?.apiValueSnapshots[0].event, "reset")
  assert.equal(staleValue?.apiValueSnapshots[0].value.observedAt, t0 + 10 * MIN)
  assert.equal(staleValue?.apiValueSnapshots[0].value.observedUSD, 10)
})

test("removes deleted or excluded records from valuation", async () => {
  const config = parseConfig({ usageSources: { openai: "codex" }, quotaExemptModels: ["openai/m", "openai/exempt"] })
  const tracker = new QuotaValueTracker(config)
  await tracker.prepare(usage(t0, 20), t0, new Map()).then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  const record = tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0)
  tracker.addTokenRecord(record)
  tracker.addTokenRecord(tokenRecord("e2", t0 + 6 * MIN, 1_000_000, 0, { modelID: "exempt" }))
  await advance(tracker, new Map(), t0 + 10 * MIN, 25)
  const excluded = await valueAt(tracker, t0 + 20 * MIN, 30)
  assert.equal(excluded?.records, 0)

  const open = new QuotaValueTracker(rateConfig())
  await open.prepare(usage(t0, 20), t0, new Map()).then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  open.addTokenRecord(record)
  open.removeTokenRecords([record])
  await advance(open, new Map(), t0 + 10 * MIN, 25)
  const removed = await valueAt(open, t0 + 20 * MIN, 30)
  assert.equal(removed?.records, 0)
  assert.equal(removed?.observedUSD, null)
})

test("recovery resyncs an in-process anchor and does not replay a reset snapshot", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0))
  await advance(tracker, prices, t0 + 10 * MIN, 25)
  const prior = await tracker.prepare(usage(t0 + 20 * MIN, 30, { resetsAt: t0 + 25 * MIN }), t0 + 20 * MIN, prices)
  prior?.valueFor("codex", "weekly", t0 + 20 * MIN)?.commit()

  prior?.recover("codex", "weekly", {
    percent: 2,
    observedAt: t0 + 30 * MIN,
    resetsAt: null,
    state: "ok",
    apiValue: {
      currency: "USD", basis: "api-equivalent-not-billed", observedUSD: 10,
      projectedFullUSD: null, projectionStatus: "unavailable", reason: "Need 5 minutes of fresh observations",
      trackingSince: t0 + 30 * MIN, observedAt: t0 + 30 * MIN, spanMs: 0, quotaDeltaPercent: 0,
      records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false,
    },
  })
  tracker.addTokenRecord(tokenRecord("e2", t0 + 40 * MIN, 700_000, 0))
  const plan = await tracker.prepare(usage(t0 + 45 * MIN, 5), t0 + 45 * MIN, prices)
  const value = plan?.valueFor("codex", "weekly", t0 + 45 * MIN)
  value?.commit()
  assert.equal(value?.apiValueSnapshots.length, 0)
  assert.equal(value?.apiValue.trackingSince, t0 + 30 * MIN)
  assert.equal(value?.apiValue.observedUSD, 7)
})

test("flags unknown catalog cache-write pricing instead of pricing it as free", async () => {
  const config = parseConfig({ usageSources: { openai: "codex" } })
  const missingWrite = pricesFromModels([{
    providerID: "openai", modelID: "m", cost: [{ input: 1, output: 2, cache: { read: 0.5 } }],
  }])
  const tracker = new QuotaValueTracker(config)
  await tracker.prepare(usage(t0, 20), t0, missingWrite).then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0, { cacheWrite: 1_000 }))
  await advance(tracker, missingWrite, t0 + 8 * MIN, 24)
  const unknownWrite = await valueAt(tracker, t0 + 16 * MIN, 30, missingWrite)
  assert.equal(unknownWrite?.observedUSD, 1)
  assert.equal(unknownWrite?.reason, VALUE_REASON_CACHE)

  const explicitZero = pricesFromModels([{
    providerID: "openai", modelID: "m", cost: [{ input: 1, output: 2, cache: { read: 0.5, write: 0 } }],
  }])
  const known = new QuotaValueTracker(config)
  await known.prepare(usage(t0, 20), t0, explicitZero).then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  known.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0, { cacheWrite: 1_000 }))
  await advance(known, explicitZero, t0 + 8 * MIN, 24)
  const knownWrite = await valueAt(known, t0 + 16 * MIN, 30, explicitZero)
  assert.equal(knownWrite?.observedUSD, 1)
  assert.equal(knownWrite?.reason, null)
  assert.equal(knownWrite?.projectionStatus, "estimated")
})

test("invalidates a span on a long observation gap or a missing/stale source, but not on a cached clock", async () => {
  const gap = await anchored()
  gap.tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0))
  const gapValue = await valueAt(gap.tracker, t0 + 16 * MIN, 30, gap.prices)
  assert.equal(gapValue?.reason, VALUE_REASON_GAP)
  assert.equal(gapValue?.trackingSince, t0 + 16 * MIN)
  assert.equal(gapValue?.observedUSD, null)

  const stale = await anchored()
  stale.tracker.addTokenRecord(tokenRecord("e2", t0 + 5 * MIN, 1_000_000, 0))
  const stalePlan = await stale.tracker.prepare(usage(t0 + 10 * MIN, 25, { stale: true }), t0 + 10 * MIN, stale.prices)
  assert.equal(stalePlan?.valueFor("codex", "weekly", t0 + 10 * MIN), undefined)
  const staleValue = await valueAt(stale.tracker, t0 + 11 * MIN, 25, stale.prices)
  assert.equal(staleValue?.reason, VALUE_REASON_STALE)
  assert.equal(staleValue?.trackingSince, t0 + 11 * MIN)

  const missing = await anchored()
  missing.tracker.addTokenRecord(tokenRecord("e3", t0 + 5 * MIN, 1_000_000, 0))
  await missing.tracker.prepare(usage(t0 + 10 * MIN, 0, { windows: [] }), t0 + 10 * MIN, missing.prices)
  const missingValue = await valueAt(missing.tracker, t0 + 11 * MIN, 25, missing.prices)
  assert.equal(missingValue?.reason, VALUE_REASON_STALE)
  assert.equal(missingValue?.trackingSince, t0 + 11 * MIN)

  const cached = await anchored()
  cached.tracker.addTokenRecord(tokenRecord("e4", t0 + 5 * MIN, 1_000_000, 0))
  await cached.tracker.prepare(usage(t0, 20), t0, cached.prices)
  const cachedValue = await valueAt(cached.tracker, t0 + 10 * MIN, 25, cached.prices)
  assert.equal(cachedValue?.trackingSince, t0)
  assert.notEqual(cachedValue?.reason, VALUE_REASON_GAP)
  assert.notEqual(cachedValue?.reason, VALUE_REASON_STALE)
})

test("keeps overflow invalidation per series until each window reanchors", async () => {
  const config = parseConfig({ usageSources: { openai: "codex" } })
  const tracker = new QuotaValueTracker(config)
  const windows20 = [
    { name: "weekly", usedPercent: 20, state: "ok" as const, resetsAt: null },
    { name: "daily", usedPercent: 20, state: "ok" as const, resetsAt: null },
  ]
  const windows25 = windows20.map((window) => ({ ...window, usedPercent: 25 }))
  for (const window of windows20) {
    await tracker.prepare(usage(t0, 20, { windows: windows20 }), t0, new Map())
      .then((plan) => plan?.valueFor("codex", window.name, t0)?.commit())
  }
  for (const window of windows25) {
    await tracker.prepare(usage(t0 + 10 * MIN, 25, { windows: windows25 }), t0 + 10 * MIN, new Map())
      .then((plan) => plan?.valueFor("codex", window.name, t0 + 10 * MIN)?.commit())
  }
  for (let index = 0; index <= 10_000; index++) {
    tracker.addTokenRecord(tokenRecord(`limit-${index}`, t0 + MIN, 1_000, 0))
  }
  const flagged = await tracker.prepare(usage(t0 + 20 * MIN, 30, { windows: windows20.map((window) => ({ ...window, usedPercent: 30 })) }), t0 + 20 * MIN, new Map())
  flagged?.valueFor("codex", "weekly", t0 + 20 * MIN)?.commit()

  const nextWindows = windows20.map((window) => ({ ...window, usedPercent: 31 }))
  const next = await tracker.prepare(usage(t0 + 30 * MIN, 31, { windows: nextWindows }), t0 + 30 * MIN, new Map())
  const weekly = next?.valueFor("codex", "weekly", t0 + 30 * MIN)
  const daily = next?.valueFor("codex", "daily", t0 + 30 * MIN)
  weekly?.commit()
  daily?.commit()
  assert.equal(weekly?.apiValue.trackingSince, t0 + 20 * MIN)
  assert.equal(daily?.apiValue.trackingSince, t0 + 30 * MIN)
  assert.equal(daily?.apiValue.reason, VALUE_REASON_LIMIT)
})

test("derives quota prices for the six verified equivalents without changing report prices", async () => {
  const models = quotaCatalog()
  const direct = pricesFromModels(models)
  const quota = quotaPricesFromModels(models)
  for (const [sourceKey, targetKey] of QUOTA_ALIASES) {
    assert.equal(direct.has(sourceKey), false, sourceKey)
    assert.deepEqual(quota.get(sourceKey), direct.get(targetKey), sourceKey)
  }
  // Ordinary cost reporting keeps its subscription/unpriced semantics.
  assert.equal(direct.has("openai/gpt-6-luna"), false)
  assert.equal(quota.has("opencode/gpt-6-luna"), true)
  const snapshot = snapshotFromModels(models)
  assert.equal(snapshot.prices.has("openai/gpt-6-luna"), false)
  assert.equal(snapshot.quotaPrices?.has("openai/gpt-6-luna"), true)
  // Cache metadata and context tiers survive the copy.
  assert.deepEqual(quota.get("opencode/gpt-6.1-sol")?.[0], direct.get("opencode/gpt-6.1-sol")?.[0])
  assert.equal(quota.get("opencode/gpt-6.1-sol")?.[0].tierSize, 200_000)
  assert.equal(quota.get("opencode/gpt-6.1-sol")?.[0].cacheWriteKnown, true)
})

test("the shared catalog cache exposes separate report and quota tables", async () => {
  resetPriceCache()
  try {
    const list = async () => ({ data: quotaCatalog() })
    const report = await readPriceTable(list)
    const quota = await readQuotaPriceTable(list)
    assert.equal(report.has("openai/gpt-6-luna"), false)
    assert.equal(quota.has("openai/gpt-6-luna"), true)
    assert.equal(report.has("opencode/gpt-6-luna"), true)
  } finally {
    resetPriceCache()
  }
})

test("uses catalog route ids for quota aliases while ordinary reports keep upstream ids", () => {
  const models = routeCatalog()
  const quota = quotaPricesFromModels(models)
  assert.equal(quota.get("claude-agent/opus")?.[0].input, 3)
  assert.equal(quota.get("openai/gpt-6-luna")?.[0].input, 10)
  assert.equal(quota.has("claude-agent/claude-opus-5-5"), false)
  assert.equal(quota.has("openai/gpt-6-luna-upstream"), false)

  const report = pricesFromModels(models)
  assert.equal(report.has("opencode/claude-opus-upstream-5-5"), true)
  assert.equal(report.has("opencode/claude-opus-5-5"), false)
  assert.equal(report.has("opencode/gpt-6-luna-upstream"), true)
  assert.equal(report.has("opencode/gpt-6-luna"), false)

  // An upstream-only match must not borrow prices: the route id is the alias.
  const sourceDrift = routeCatalog().map((model) =>
    model.providerID === "claude-agent" && model.id === "opus" ? { ...model, id: "opus-6" } : model)
  assert.equal(quotaPricesFromModels(sourceDrift).has("claude-agent/opus-6"), false)
  const targetDrift = routeCatalog().map((model) =>
    model.providerID === "opencode" && model.id === "claude-opus-5-5" ? { ...model, id: "claude-opus-next" } : model)
  assert.equal(quotaPricesFromModels(targetDrift).has("claude-agent/opus"), false)
})

test("google-agy-acp Claude models copy opencode target prices only when source name matches and target exists", () => {
  const targets = [
    catalogModel("opencode", "claude-opus-5-5", "Claude Opus 5.5", [catalogRow(5, 25)]),
    catalogModel("opencode", "claude-sonnet-5-5", "Claude Sonnet 5.5", [catalogRow(3, 15)]),
  ]
  const acpModels = [
    catalogModel("google-agy-acp", "claude-opus-5-5-low", "Claude Opus 5.5 (Low)"),
    catalogModel("google-agy-acp", "claude-opus-5-5-medium", "Claude Opus 5.5 (Medium)"),
    catalogModel("google-agy-acp", "claude-opus-5-5-high", "Claude Opus 5.5 (High)"),
    catalogModel("google-agy-acp", "claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)"),
    catalogModel("google-agy-acp", "claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"),
    catalogModel("google-agy-acp", "claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"),
  ]
  const quota = quotaPricesFromModels([...targets, ...acpModels])
  for (const tier of ["low", "medium", "high"]) {
    assert.equal(quota.get(`google-agy-acp/claude-opus-5-5-${tier}`)?.[0].input, 5)
    assert.equal(quota.get(`google-agy-acp/claude-sonnet-5-5-${tier}`)?.[0].input, 3)
  }

  const wrongName = quotaPricesFromModels([
    ...targets,
    ...acpModels.map((model) => ({ ...model, name: `${model.name} Renamed` })),
  ])
  for (const model of acpModels) {
    assert.equal(wrongName.has(`google-agy-acp/${model.modelID}`), false)
  }

  const missingTarget = quotaPricesFromModels(acpModels)
  for (const model of acpModels) {
    assert.equal(missingTarget.has(`google-agy-acp/${model.modelID}`), false)
  }
})

test("google-agy-acp Gemini models copy the catalog's opencode list prices by base model and skip unpriced ones", () => {
  const targets = [
    catalogModel("opencode", "gemini-4-neon", "Gemini 4 Neon", [catalogRow(3, 15, 0.15, 0)]),
    catalogModel("opencode", "gemini-4-hydrogen", "Gemini 4 Hydrogen", [catalogRow(1.5, 7.5, 0.075, 0)]),
  ]
  const ids = ["neon-medium", "neon-high", "neon-xhigh", "hydrogen-low", "hydrogen-medium"]
  const heliumIds = ["low", "medium", "high", "xhigh"].map((effort) => `gemini-helium-${effort}`)
  const acpModels = [
    ...ids.map((id) => catalogModel("google-agy-acp", `gemini-4-${id}`, id)),
    ...heliumIds.map((id) => catalogModel("google-agy-acp", id, id)),
  ]
  const unpriced = [
    catalogModel("google-agy-acp", "gemini-4-carbon-high", "carbon"),
    catalogModel("google-agy-acp", "orchestrator", "Orchestrator"),
  ]
  const quota = quotaPricesFromModels([...targets, ...acpModels, ...unpriced])
  for (const id of ids) {
    const rows = quota.get(`google-agy-acp/gemini-4-${id}`)
    assert.equal(rows?.[0].input, id.startsWith("neon") ? 3 : 1.5)
    assert.equal(rows?.[0].cacheWrite, 0)
  }
  for (const id of heliumIds) {
    const rows = quota.get(`google-agy-acp/${id}`)
    assert.deepEqual([rows?.[0].input, rows?.[0].output, rows?.[0].cacheRead, rows?.[0].cacheWrite], [1.5, 7.5, 0.075, 0])
  }
  for (const model of unpriced) assert.equal(quota.has(`google-agy-acp/${model.modelID}`), false)
  const missingTarget = quotaPricesFromModels(acpModels)
  for (const model of acpModels) assert.equal(missingTarget.has(`google-agy-acp/${model.modelID}`), false)
})

test("prices every token component and selects short/long context tiers from the derived table", async () => {
  const models = routeCatalog()
  const quota = quotaPricesFromModels(models)
  const config = parseConfig({ usageSources: { openai: "codex" } })
  const valueFor = async (input: number, output: number, cacheRead: number, cacheWrite: number) => {
    const tracker = new QuotaValueTracker(config)
    await tracker.prepare(usage(t0, 20), t0, quota)
      .then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
    tracker.addTokenRecord(tokenRecord("event", t0 + 5 * MIN, input, output, {
      providerID: "openai", modelID: "gpt-6-luna", cacheRead, cacheWrite,
    }))
    await advance(tracker, quota, t0 + 8 * MIN, 24)
    return valueAt(tracker, t0 + 16 * MIN, 30, quota)
  }
  const short = await valueFor(100_000, 50_000, 10_000, 5_000)
  assert.ok(Math.abs((short?.observedUSD ?? 0) - 2.04) < 1e-12)
  const long = await valueFor(250_000, 50_000, 10_000, 5_000)
  assert.ok(Math.abs((long?.observedUSD ?? 0) - 4.26) < 1e-12)
})

test("requires the source alias and target metadata before borrowing prices", async () => {
  const models = quotaCatalog()
  const noSource = quotaPricesFromModels(models.filter((model) => !(model.providerID === "openai" && model.modelID === "gpt-6-luna")))
  assert.equal(noSource.has("openai/gpt-6-luna"), false)

  const wrongAlias = quotaPricesFromModels(models.map((model) =>
    model.providerID === "claude-agent" && model.modelID === "opus" ? { ...model, name: "Opus 5.6" } : model))
  assert.equal(wrongAlias.has("claude-agent/opus"), false)

  const wrongTargetName = quotaPricesFromModels(models.map((model) =>
    model.providerID === "opencode" && model.modelID === "claude-sonnet-5-5" ? { ...model, name: "Sonnet 5.5" } : model))
  assert.equal(wrongTargetName.has("claude-agent/sonnet"), false)

  const noTarget = quotaPricesFromModels(models.filter((model) => !(model.providerID === "opencode" && model.modelID === "claude-haiku-5-5")))
  assert.equal(noTarget.has("claude-agent/haiku"), false)

  const zeroTarget = quotaPricesFromModels(models.map((model) =>
    model.providerID === "opencode" && model.modelID === "gpt-6-astra" ? { ...model, cost: [catalogRow(0, 0, 0, 0)] } : model))
  assert.equal(zeroTarget.has("openai/gpt-6-astra"), false)

  // No fuzzy matches for fast/free/Go variants or other alias generations.
  const extras = [...models,
    catalogModel("openai", "gpt-6-luna-fast", "GPT-6 Luna Fast"),
    catalogModel("claude-agent", "opus-fast", "Opus 5.5 Fast"),
    catalogModel("opencode-go", "gpt-6-luna", "GPT-6 Luna"),
    catalogModel("openai-compatible", "gpt-6-luna", "GPT-6 Luna"),
  ]
  const extraQuota = quotaPricesFromModels(extras)
  assert.equal(extraQuota.has("openai/gpt-6-luna-fast"), false)
  assert.equal(extraQuota.has("claude-agent/opus-fast"), false)
  assert.equal(extraQuota.has("opencode-go/gpt-6-luna"), false)
  assert.equal(extraQuota.has("openai-compatible/gpt-6-luna"), false)
})

test("a direct positive source price wins and a zero source row falls back", async () => {
  const models = quotaCatalog()
  const directWins = models.map((model) =>
    model.providerID === "openai" && model.modelID === "gpt-6-luna" ? { ...model, cost: [catalogRow(9, 18)] } : model)
  const quota = quotaPricesFromModels(directWins)
  assert.equal(quota.get("openai/gpt-6-luna")?.[0].input, 9)

  const zeroSource = models.map((model) =>
    model.providerID === "openai" && model.modelID === "gpt-6.1-sol" ? { ...model, cost: [catalogRow(0, 0, 0, 0)] } : model)
  const fallback = quotaPricesFromModels(zeroSource)
  assert.equal(fallback.get("openai/gpt-6.1-sol")?.[0].input, 12)
})

test("values all six subscription aliases through the derived quota table", async () => {
  const models = quotaCatalog()
  const quota = quotaPricesFromModels(models)
  const mappings = [
    { sourceProvider: "openai", sourceID: "codex", sourceModel: "gpt-6-luna", rate: 10 },
    { sourceProvider: "openai", sourceID: "codex", sourceModel: "gpt-6.1-sol", rate: 12 },
    { sourceProvider: "openai", sourceID: "codex", sourceModel: "gpt-6-astra", rate: 8 },
    { sourceProvider: "claude-agent", sourceID: "claude-agent", sourceModel: "opus", rate: 3 },
    { sourceProvider: "claude-agent", sourceID: "claude-agent", sourceModel: "sonnet", rate: 1 },
    { sourceProvider: "claude-agent", sourceID: "claude-agent", sourceModel: "haiku", rate: 0.5 },
  ] as const
  for (const mapping of mappings) {
    const config = parseConfig({ usageSources: { [mapping.sourceProvider]: mapping.sourceID } })
    const tracker = new QuotaValueTracker(config)
    await tracker.prepare(usage(t0, 20, { sourceID: mapping.sourceID }), t0, quota)
      .then((plan) => plan?.valueFor(mapping.sourceID, "weekly", t0)?.commit())
    tracker.addTokenRecord(tokenRecord(`event-${mapping.sourceModel}`, t0 + 5 * MIN, 1_000_000, 0, {
      providerID: mapping.sourceProvider, modelID: mapping.sourceModel, variant: "thinking",
    }))
    await advance(tracker, quota, t0 + 8 * MIN, 24, { sourceID: mapping.sourceID })
    const value = await valueAt(tracker, t0 + 16 * MIN, 30, quota, { sourceID: mapping.sourceID })
    assert.equal(value?.observedUSD, mapping.rate, mapping.sourceModel)
    assert.equal(value?.projectionStatus, "estimated", mapping.sourceModel)
  }
})

test("a target price change reanchors quota tracking without a synthetic reset", async () => {
  const models = quotaCatalog()
  const before = quotaPricesFromModels(models)
  const after = quotaPricesFromModels(models.map((model) =>
    model.providerID === "opencode" && model.modelID === "gpt-6-luna" ? { ...model, cost: [catalogRow(20, 40)] } : model))
  const config = parseConfig({ usageSources: { openai: "codex" } })
  const tracker = new QuotaValueTracker(config)
  await tracker.prepare(usage(t0, 20), t0, before).then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  await advance(tracker, before, t0 + 8 * MIN, 24)
  const changed = await tracker.prepare(usage(t0 + 16 * MIN, 30), t0 + 16 * MIN, after)
  const value = changed?.valueFor("codex", "weekly", t0 + 16 * MIN)
  value?.commit()
  assert.equal(value?.apiValue.reason, VALUE_REASON_BASIS)
  assert.equal(value?.apiValueSnapshots.length, 0)
  assert.equal(value?.apiValue.trackingSince, t0 + 16 * MIN)
})

test("a models.dev price change reanchors without a synthetic reset", async () => {
  const models: CatalogModelLike[] = [
    { providerID: "openai", id: "gpt-6-luna", modelID: "upstream-luna", name: "GPT-6 Luna" },
  ]
  const row = (input: number) => ({
    tierSize: null, input, output: 20, cacheRead: 1, cacheReadKnown: true, cacheWrite: 2, cacheWriteKnown: true,
  })
  const api = (input: number): ModelsDevPrices => ({
    openai: new Map([["gpt-6-luna", [row(input)]]]),
    anthropicByName: new Map(),
  })
  const before = quotaPricesFromModels(models, api(10))
  const after = quotaPricesFromModels(models, api(20))
  const config = parseConfig({ usageSources: { openai: "codex" } })
  const tracker = new QuotaValueTracker(config)
  await tracker.prepare(usage(t0, 20), t0, before)
    .then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  await advance(tracker, before, t0 + 8 * MIN, 24)
  const changed = await tracker.prepare(usage(t0 + 16 * MIN, 30), t0 + 16 * MIN, after)
  const value = changed?.valueFor("codex", "weekly", t0 + 16 * MIN)
  value?.commit()
  assert.equal(value?.apiValue.reason, VALUE_REASON_BASIS)
  assert.equal(value?.apiValueSnapshots.length, 0)
  assert.equal(value?.apiValue.trackingSince, t0 + 16 * MIN)
})

test("prices opencode jev-1.13 from the opencode host catalog and freezes that snapshot", () => {
  // The host route id is `jev-1.13`; the upstream model id is only what ordinary
  // cost reporting keys on, so the quota table must normalize the route id.
  const models: CatalogModelLike[] = [{
    providerID: "opencode", id: "jev-1.13", modelID: "jev-1.13-upstream", name: "Jev 1.13",
    limit: { context: 400_000 },
    cost: [catalogRow(2, 8, 0.2, 0.5), catalogRow(4, 16, 0.4, 1, 200_000)],
  }]
  // An unrelated API-vendor price must not replace the opencode host price.
  const decoy: ModelsDevPrices = {
    openai: new Map([["jev-1.13", [{ tierSize: null, input: 999, output: 999, cacheRead: 999, cacheWrite: 999 }]]]),
    anthropicByName: new Map(),
  }
  const quota = quotaPricesFromModels(models, decoy)
  const rows = quota.get("opencode/jev-1.13")
  assert.equal(rows?.length, 2)
  assert.equal(quota.has("opencode/jev-1.13-upstream"), false)
  assert.equal(pricesFromModels(models).has("opencode/jev-1.13-upstream"), true)

  // Host input/output/cache and both context tiers survive.
  assert.deepEqual(rows?.[0], {
    tierSize: null, input: 2, output: 8, cacheRead: 0.2, cacheReadKnown: true, cacheWrite: 0.5, cacheWriteKnown: true,
  })
  assert.equal(selectPrice(rows, 150_000)?.input, 2)
  assert.equal(selectPrice(rows, 250_000)?.input, 4)
  assert.equal(selectPrice(rows, 250_000)?.cacheWrite, 1)

  // The first durable write freezes those host prices; a later catalog change
  // does not reprice the stored record.
  const record = tokenRecord("jev", t0, 100_000, 100_000, {
    providerID: "opencode", modelID: "jev-1.13", cacheRead: 50_000, cacheWrite: 50_000,
    apiPrice: { recordedAt: t0, source: "catalog", prices: rows!.map((row) => ({ ...row })) },
  })
  const frozen = frozenApiCost(record)
  assert.equal(frozen?.pricedRecords, 1)
  assert.ok(Math.abs((frozen?.cacheRead ?? 0) - 0.01) < 1e-12)
  assert.ok(Math.abs((frozen?.cacheWrite ?? 0) - 0.025) < 1e-12)
  assert.ok(Math.abs((frozen?.total ?? 0) - 1.035) < 1e-12)

  const repriced = quotaPricesFromModels(models.map((model) => ({ ...model, cost: [catalogRow(40, 80)] })))
  assert.equal(repriced.get("opencode/jev-1.13")?.[0].input, 40)
  assert.equal(frozenApiCost(record)?.total, frozen?.total)
})

const window5h7d = (at: number): UsageWindow[] => [
  { name: "5h", usedPercent: 0, state: "ok", resetsAt: at + 5 * 60 * MIN },
  { name: "7d", usedPercent: 47, state: "ok", resetsAt: at + 7 * 24 * 60 * MIN },
]

test("a configured source with no mapped records still gets a value, and an unconfigured source is never valued", async () => {
  const config = parseConfig({ usageSources: { "claude-agent": "claude-agent" } })
  const tracker = new QuotaValueTracker(config)
  // An unmapped provider's work belongs to no tracked source and must not count.
  tracker.addTokenRecord(tokenRecord("other", t0 + MIN, 1_000_000, 0, { providerID: "anthropic", modelID: "opus" }))
  const plan = await tracker.prepare(usage(t0, 0, { sourceID: "claude-agent", windows: window5h7d(t0) }), t0, new Map())
  const five = plan?.valueFor("claude-agent", "5h", t0)
  const seven = plan?.valueFor("claude-agent", "7d", t0)
  five?.commit()
  seven?.commit()
  assert.ok(five && seven, "every reported window of a configured source is valued")
  assert.equal(five.apiValue.records, 0)
  assert.equal(five.apiValue.observedUSD, null)
  assert.equal(tracker.latestValue("claude-agent", "5h")?.observedAt, t0)
  assert.equal(tracker.latestValue("claude-agent", "7d")?.observedAt, t0)
  // The codex source is not in usageSources, so it is not tracked at all.
  assert.equal(plan?.valueFor("codex", "weekly", t0), undefined)
})

test("a real zero rate is a priced zero, an all-zero catalog row stays unpriced, and a sub-cent amount stays positive", async () => {
  const zeroRate = parseConfig({
    usageSources: { openai: "codex" },
    tokenRates: [{ providerID: "openai", modelID: "m", inputPerMillion: 0, outputPerMillion: 0, currency: "USD", source: "test", asOf: 1 }],
  })
  const zero = await anchored(zeroRate)
  zero.tracker.addTokenRecord(tokenRecord("z1", t0 + 5 * MIN, 1_000_000, 1_000_000))
  await advance(zero.tracker, zero.prices, t0 + 10 * MIN, 25)
  const priced = await valueAt(zero.tracker, t0 + 20 * MIN, 30, zero.prices)
  assert.equal(priced?.observedUSD, 0)
  assert.equal(priced?.pricedRecords, 1)
  assert.equal(priced?.unpricedRecords, 0)

  const config = parseConfig({ usageSources: { openai: "codex" } })
  const marker = new Map([["openai/m", [
    { tierSize: null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadKnown: true, cacheWriteKnown: true },
  ]]]) as PriceTable
  const unpriced = await anchored(config, marker)
  unpriced.tracker.addTokenRecord(tokenRecord("z2", t0 + 5 * MIN, 1_000_000, 1_000_000))
  await advance(unpriced.tracker, marker, t0 + 10 * MIN, 25)
  const none = await valueAt(unpriced.tracker, t0 + 20 * MIN, 30, marker)
  assert.equal(none?.observedUSD, null)
  assert.equal(none?.pricedRecords, 0)
  assert.equal(none?.unpricedRecords, 1)
  assert.equal(none?.reason, VALUE_REASON_NO_PRICES)

  // A cheap real call is a positive sub-cent dollar amount, never a rounded-away zero.
  const cheap = new Map([["openai/m", [
    { tierSize: null, input: 0.05, output: 0.2, cacheRead: 0.01, cacheWrite: 0.01, cacheReadKnown: true, cacheWriteKnown: true },
  ]]]) as PriceTable
  const small = await anchored(config, cheap)
  small.tracker.addTokenRecord(tokenRecord("z3", t0 + 5 * MIN, 2_000, 500))
  await advance(small.tracker, cheap, t0 + 10 * MIN, 25)
  const tiny = await valueAt(small.tracker, t0 + 20 * MIN, 30, cheap)
  assert.ok((tiny?.observedUSD ?? 0) > 0 && (tiny?.observedUSD ?? 1) < 0.005)
  assert.equal(tiny?.pricedRecords, 1)
})

test("steady five-minute observations carry the anchor past the projection gate", async () => {
  // A non-long window keeps the 15-minute gate; a weekly one now projects from 5.
  const tracker = new QuotaValueTracker(rateConfig())
  const prices: PriceTable = new Map()
  const daily = (percent: number): UsageWindow => ({ name: "daily", usedPercent: percent, state: "ok", resetsAt: null })
  const observe = async (at: number, percent: number) => {
    const plan = await tracker.prepare(usage(at, percent, { windows: [daily(percent)] }), at, prices)
    const prepared = plan?.valueFor("codex", "daily", at)
    prepared?.commit()
    return prepared?.apiValue
  }
  await observe(t0, 20)
  tracker.addTokenRecord(tokenRecord("s1", t0 + 2 * MIN, 1_000_000, 0))
  let last: QuotaApiValue | undefined
  const seen: string[] = []
  for (let minute = 5; minute <= 20; minute += 5) {
    last = await observe(t0 + minute * MIN, 20 + minute / 5)
    seen.push(`${minute}:${last?.projectionStatus}`)
    assert.equal(last?.trackingSince, t0, "a steady cadence never reanchors")
  }
  assert.deepEqual(seen, ["5:unavailable", "10:unavailable", "15:estimated", "20:estimated"])
  assert.equal(last?.spanMs, 20 * MIN)
  assert.equal(last?.projectedFullUSD, 10 * 100 / 4)
})

test("a one-point drop keeps the anchor and a two-point drop resets", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0))
  await advance(tracker, prices, t0 + 10 * MIN, 25)

  // Rounding or a rolling window ageing out: the span survives the wobble.
  const wobble = await tracker.prepare(usage(t0 + 20 * MIN, 24), t0 + 20 * MIN, prices)
  const wobbleValue = wobble?.valueFor("codex", "weekly", t0 + 20 * MIN)
  wobbleValue?.commit()
  assert.equal(wobbleValue?.apiValue.trackingSince, t0)
  assert.equal(wobbleValue?.apiValueSnapshots.length, 0)

  // A real drop freezes the prior segment and reanchors.
  const reset = await tracker.prepare(usage(t0 + 30 * MIN, 22), t0 + 30 * MIN, prices)
  const resetValue = reset?.valueFor("codex", "weekly", t0 + 30 * MIN)
  resetValue?.commit()
  assert.equal(resetValue?.apiValue.trackingSince, t0 + 30 * MIN)
  assert.deepEqual(resetValue?.apiValueSnapshots.map((snapshot) => snapshot.event), ["reset"])
})

test("a crossed reset deadline resets even when the drop is one point", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 0))
  const prior = await tracker.prepare(usage(t0 + 10 * MIN, 25, { resetsAt: t0 + 20 * MIN }), t0 + 10 * MIN, prices)
  prior?.valueFor("codex", "weekly", t0 + 10 * MIN)?.commit()

  const at = t0 + 24 * MIN
  // One point down and inside the gap limit, but the known deadline fell inside.
  const plan = await tracker.prepare(usage(at, 24, { resetsAt: null }), at, prices)
  const value = plan?.valueFor("codex", "weekly", at)
  value?.commit()
  assert.equal(value?.apiValue.trackingSince, at)
  assert.deepEqual(value?.apiValueSnapshots.map((snapshot) => snapshot.event), ["reset"])
})

test("a long-named window projects from a five-minute span that a short window rejects", async () => {
  const prices: PriceTable = new Map()
  const run = async (name: string) => {
    const tracker = new QuotaValueTracker(rateConfig())
    const windows = (percent: number): UsageWindow[] => [{ name, usedPercent: percent, state: "ok", resetsAt: null }]
    await tracker.prepare(usage(t0, 20, { windows: windows(20) }), t0, prices)
      .then((plan) => plan?.valueFor("codex", name, t0)?.commit())
    tracker.addTokenRecord(tokenRecord("e1", t0 + 2 * MIN, 1_000_000, 0))
    const plan = await tracker.prepare(usage(t0 + 5 * MIN, 21, { windows: windows(21) }), t0 + 5 * MIN, prices)
    const value = plan?.valueFor("codex", name, t0 + 5 * MIN)
    value?.commit()
    return value?.apiValue
  }

  const long = await run("weekly")
  assert.equal(long?.projectionStatus, "estimated")
  assert.equal(long?.spanMs, 5 * MIN)
  assert.equal(long?.quotaDeltaPercent, 1)
  assert.equal(long?.projectedFullUSD, 10 * 100 / 1)

  const short = await run("daily")
  assert.equal(short?.projectionStatus, "unavailable")
  assert.equal(short?.reason, VALUE_REASON_NEED_SPAN)
})

test("a long window names its own five-minute span floor", async () => {
  const tracker = new QuotaValueTracker(rateConfig())
  const prices: PriceTable = new Map()
  const weekly = (percent: number): UsageWindow[] => [{ name: "weekly", usedPercent: percent, state: "ok", resetsAt: null }]
  await tracker.prepare(usage(t0, 20, { windows: weekly(20) }), t0, prices)
    .then((plan) => plan?.valueFor("codex", "weekly", t0)?.commit())
  const plan = await tracker.prepare(usage(t0 + 2 * MIN, 20, { windows: weekly(20) }), t0 + 2 * MIN, prices)
  const value = plan?.valueFor("codex", "weekly", t0 + 2 * MIN)
  value?.commit()
  assert.equal(value?.apiValue.reason, VALUE_REASON_NEED_SPAN_LONG)
  assert.equal(VALUE_REASON_NEED_SPAN_LONG, "Need 5 minutes of fresh observations")
})

test("a one-point-per-read descent cannot hide consumed quota from the projection", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("e1", t0 + 2 * MIN, 1_000_000, 0))
  // A rolling window ageing out one point per read: every step stays under the
  // hysteresis threshold, so the anchor must not slide down with lastPercent.
  for (let step = 1; step <= 10; step++) {
    await valueAt(tracker, t0 + step * 5 * MIN, 20 - step, prices)
  }
  const at = t0 + 55 * MIN
  const plan = await tracker.prepare(usage(at, 21), at, prices)
  const prepared = plan?.valueFor("codex", "weekly", at)
  prepared?.commit()
  const value = prepared?.apiValue
  // ~11 points were consumed from the lowest reading (10) back up to 21.
  assert.equal(value?.quotaDeltaPercent, 11)
  assert.equal(value?.trackingSince, t0)
  assert.equal(prepared?.apiValueSnapshots.length, 0)
  assert.ok(Math.abs((value?.projectedFullUSD ?? 0) - 10 * 100 / 11) < 1e-9)
})

test("known ceiling: a sub-two-point reset with no resetsAt keeps the anchor", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("e1", t0 + 2 * MIN, 1_000_000, 0))
  await valueAt(tracker, t0 + 10 * MIN, 20, prices)
  // One point down with no deadline is indistinguishable from rounding, so it is
  // not detected until the percent climbs past the old anchor. That is the ceiling.
  const at = t0 + 20 * MIN
  const plan = await tracker.prepare(usage(at, 19), at, prices)
  const prepared = plan?.valueFor("codex", "weekly", at)
  prepared?.commit()
  assert.equal(prepared?.apiValue.trackingSince, t0)
  assert.equal(prepared?.apiValueSnapshots.length, 0)
  assert.equal(prepared?.apiValue.quotaDeltaPercent, 0)
})

test("only exact long window names get the short floor and its reason", async () => {
  for (const name of ["7 days", "Monthly limit", "week"]) {
    assert.equal(quotaValueFloors(name).spanMs, MIN_VALUE_SPAN_MS, name)
    const tracker = new QuotaValueTracker(rateConfig())
    const prices: PriceTable = new Map()
    const windows = (percent: number): UsageWindow[] => [{ name, usedPercent: percent, state: "ok", resetsAt: null }]
    await tracker.prepare(usage(t0, 20, { windows: windows(20) }), t0, prices)
      .then((plan) => plan?.valueFor("codex", name, t0)?.commit())
    tracker.addTokenRecord(tokenRecord("e1", t0 + 2 * MIN, 1_000_000, 0))
    const plan = await tracker.prepare(usage(t0 + 5 * MIN, 21, { windows: windows(21) }), t0 + 5 * MIN, prices)
    const value = plan?.valueFor("codex", name, t0 + 5 * MIN)
    value?.commit()
    assert.equal(value?.apiValue.projectionStatus, "unavailable", name)
    assert.equal(value?.apiValue.reason, VALUE_REASON_NEED_SPAN, name)
  }
})

test("prefixed weekly and monthly windows get the long floor", () => {
  for (const name of ["gemini_weekly", "claude_gpt_weekly", "gemini_monthly", "claude_gpt_7d", "gemini_30d", "secondary_7d"]) {
    assert.equal(isLongWindow(name), true, name)
    assert.equal(quotaValueFloors(name).spanMs, LONG_WINDOW_MIN_SPAN_MS, name)
    assert.equal(quotaValueFloors(name).deltaPercent, LONG_WINDOW_MIN_DELTA_PERCENT, name)
  }
  for (const name of ["gemini_5h", "claude_gpt_5h", "gemini_daily"]) {
    assert.equal(isLongWindow(name), false, name)
    assert.equal(quotaValueFloors(name).spanMs, MIN_VALUE_SPAN_MS, name)
  }
})

test("Codex tier windows both count GPT spend while only the weekly tier gets the long floor", async () => {
  const modelID = "gpt-5.1-codex"
  const config = parseConfig({
    usageSources: { openai: "codex" },
    tokenRates: [{
      providerID: "openai", modelID, inputPerMillion: 10, outputPerMillion: 0, currency: "USD", source: "test", asOf: 1,
    }],
  })
  const prices: PriceTable = new Map()
  const tracker = new QuotaValueTracker(config)
  const names = ["primary_5h", "secondary_7d"]
  const windows = (usedPercent: number): UsageWindow[] =>
    names.map((name) => ({ name, usedPercent, state: "ok", resetsAt: null }))
  const first = await tracker.prepare(usage(t0, 0, { windows: windows(0) }), t0, prices)
  for (const name of names) first?.valueFor("codex", name, t0)?.commit()

  const record = tokenRecord("codex-gpt", t0 + 2 * MIN, 1_000_000, 0, { modelID })
  tracker.addTokenRecord(record)
  const at = t0 + 5 * MIN
  const next = await tracker.prepare(usage(at, 0.5, { windows: windows(0.5) }), at, prices)
  for (const name of names) {
    const measured = measureSpend([record], "codex", config, prices, name)
    assert.equal(measured.pricedRecords, 1, name)
    assert.equal(measured.usd, 10, name)
    next?.valueFor("codex", name, at)?.commit()
    const value = tracker.latestValue("codex", name)
    assert.equal(value?.records, 1, name)
    assert.equal(value?.observedUSD, 10, name)
    assert.equal(value?.family, undefined, name)
  }
  assert.equal(tracker.latestValue("codex", "primary_5h")?.reason, VALUE_REASON_NEED_SPAN)
  assert.equal(tracker.latestValue("codex", "secondary_7d")?.projectedFullUSD, 2_000)
})

test("quota pricing bills reasoning as output and picks tiers by the whole prompt, above the size", () => {
  const base = tokenRecord("r1", t0, 100_000, 1_000_000)
  const record = (cacheWrite: number) =>
    ({ ...base, counts: { ...base.counts!, reasoning: 500_000, cacheRead: 50_000, cacheWrite } })
  const row = (tierSize: number | null, input: number, output: number) =>
    ({ tierSize, input, output, cacheRead: 0, cacheWrite: 0 })
  const prices: PriceTable = new Map([[`${base.providerID}/${base.modelID}`, [row(null, 1, 2), row(200_000, 10, 20)]]])
  const usd = (cacheWrite: number) => priceRecord(record(cacheWrite), new Map(), prices)?.usd
  // 100k input + 50k read + 50k write sits on the tier size; one more token is above it.
  assert.equal(usd(50_000), 0.1 + 3)
  assert.equal(usd(50_001), 1 + 30)
  const rates = new Map([[JSON.stringify([base.providerID, base.modelID, base.variant ?? null]), {
    providerID: base.providerID!, modelID: base.modelID!, inputPerMillion: 1, outputPerMillion: 2,
    currency: "USD", source: "test", asOf: 1,
  }]])
  assert.equal(priceRecord(record(0), rates, undefined)?.usd, 0.1 + 3)
})

test("Claude per-model weekly windows value only their own model", async () => {
  const rate = (modelID: string, inputPerMillion: number) =>
    ({ providerID: "claude-agent", modelID, inputPerMillion, outputPerMillion: 0, currency: "USD", source: "test", asOf: 1 })
  const config = parseConfig({
    usageSources: { "claude-agent": "claude-agent" },
    tokenRates: [rate("claude-opus-5", 20), rate("claude-sonnet-5", 10)],
  })
  const records = [["o1", "claude-opus-5"], ["s1", "claude-sonnet-5"]].map(([id, modelID]) =>
    tokenRecord(id, t0 + 5 * MIN, 1_000_000, 0, { providerID: "claude-agent", modelID }))
  const spend = (name: string) => measureSpend(records, "claude-agent", config, new Map(), name).usd
  assert.deepEqual(["7d_opus", "7d_sonnet", "7d"].map(spend), [20, 10, 30])
  assert.equal(quotaValueFloors("7d_opus").spanMs, quotaValueFloors("7d").spanMs)
})

test("family-scoped valuation counts only its own models' spend", async () => {
  const config = parseConfig({
    usageSources: { "google-agy-acp": "antigravity" },
    tokenRates: [
      { providerID: "google-agy-acp", modelID: "gemini-4-neon-high", inputPerMillion: 10, outputPerMillion: 0, currency: "USD", source: "test", asOf: 1 },
      { providerID: "google-agy-acp", modelID: "claude-opus-5-5", inputPerMillion: 20, outputPerMillion: 0, currency: "USD", source: "test", asOf: 1 },
    ],
  })
  const gemini = tokenRecord("g1", t0 + 5 * MIN, 1_000_000, 0, { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" })
  const claude = tokenRecord("c1", t0 + 6 * MIN, 1_000_000, 0, { providerID: "google-agy-acp", modelID: "claude-opus-5-5" })
  const records = [gemini, claude]

  assert.equal(measureSpend(records, "antigravity", config, new Map(), "gemini_weekly").usd, 10)
  assert.equal(measureSpend(records, "antigravity", config, new Map(), "claude_gpt_weekly").usd, 20)
  // A window without a family keeps the previous whole-source total.
  assert.equal(measureSpend(records, "antigravity", config, new Map()).usd, 30)

  const tracker = new QuotaValueTracker(config)
  const windows = (percent: number): UsageWindow[] => [
    { name: "gemini_weekly", usedPercent: percent, state: "ok", resetsAt: null },
    { name: "claude_gpt_weekly", usedPercent: percent, state: "ok", resetsAt: null },
  ]
  await tracker.prepare(usage(t0, 10, { sourceID: "antigravity", windows: windows(10) }), t0, new Map())
    .then((plan) => {
      for (const name of ["gemini_weekly", "claude_gpt_weekly"]) plan?.valueFor("antigravity", name, t0)?.commit()
    })
  tracker.addTokenRecord(gemini)
  tracker.addTokenRecord(claude)
  const plan = await tracker.prepare(usage(t0 + 10 * MIN, 20, { sourceID: "antigravity", windows: windows(20) }), t0 + 10 * MIN, new Map())
  const geminiValue = plan?.valueFor("antigravity", "gemini_weekly", t0 + 10 * MIN)
  const claudeValue = plan?.valueFor("antigravity", "claude_gpt_weekly", t0 + 10 * MIN)
  geminiValue?.commit()
  claudeValue?.commit()
  assert.equal(geminiValue?.apiValue.observedUSD, 10, "gemini window ignores claude spend")
  assert.equal(geminiValue?.apiValue.records, 1)
  assert.equal(claudeValue?.apiValue.observedUSD, 20, "claude window ignores gemini spend")
  assert.equal(claudeValue?.apiValue.records, 1)
  const scoped = geminiValue!.apiValue
  assert.equal(asQuotaApiValue(scoped, "gemini_weekly")?.family, "gemini", "the marker survives encoding and decoding")
  const { family: _family, ...legacy } = scoped
  plan?.recover("antigravity", "gemini_weekly", {
    observedAt: scoped.observedAt, percent: 20, resetsAt: null, state: "ok",
    apiValue: { ...legacy, observedUSD: 30, measuredUSD: 30 },
  })
  assert.deepEqual(tracker.latestValue("antigravity", "gemini_weekly"), scoped, "repair cannot import a legacy whole-source value")
})

test("maxed snapshots count transitions per segment, so a 100-99-100 wobble fires twice", async () => {
  const { tracker, prices } = await anchored()
  const events: string[] = []
  for (const [at, percent] of [[t0 + 5 * MIN, 100], [t0 + 10 * MIN, 99], [t0 + 15 * MIN, 100]] as const) {
    const plan = await tracker.prepare(usage(at, percent), at, prices)
    const value = plan?.valueFor("codex", "weekly", at)
    value?.commit()
    for (const snapshot of value?.apiValueSnapshots ?? []) events.push(`${snapshot.event}:${snapshot.segmentID}`)
  }
  assert.deepEqual(events, [`maxed:qseg:${t0}`, `maxed:qseg:${t0}`], "a transition count, not distinct segments")
})

test("re-reading the same observation clock replays the committed value without drift", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("d1", t0 + 2 * MIN, 1_000_000, 0))
  const first = await tracker.prepare(usage(t0 + 10 * MIN, 25), t0 + 10 * MIN, prices)
  const committed = first?.valueFor("codex", "weekly", t0 + 10 * MIN)
  committed?.commit()
  // A late-persisted record that completed inside the span must not rewrite a value already published.
  tracker.addTokenRecord(tokenRecord("d2", t0 + 5 * MIN, 1_000_000, 0))
  const again = await tracker.prepare(usage(t0 + 10 * MIN, 25), t0 + 10 * MIN + 30_000, prices)
  const replay = again?.valueFor("codex", "weekly", t0 + 10 * MIN)
  assert.deepEqual(replay?.apiValue, committed?.apiValue)
  assert.equal(replay?.apiValueSnapshots.length, 0)
  replay?.commit()
  assert.deepEqual(tracker.latestValue("codex", "weekly"), committed?.apiValue)
})

test("a restart seed does not anchor a span, so work completed before the buffer was live cannot bias the projection low", async () => {
  const prices: PriceTable = new Map()
  // The cached quota clock t0 predates this process, so the explicit seed is
  // uncorroborated: work completed between t0 and process start is in the ledger
  // but never reaches the live-fed buffer.
  const restarted = new QuotaValueTracker(rateConfig())
  const processStart = t0 + 3 * MIN
  restarted.addTokenRecord(tokenRecord("after-start", t0 + 4 * MIN, 1_000_000, 0))
  const seedPlan = await restarted.prepare(usage(t0, 20), processStart, prices)
  const seeded = seedPlan?.valueFor("codex", "weekly", t0, { seed: true })
  assert.equal(seeded?.apiValue.reason, VALUE_REASON_RESTARTED)
  assert.equal(seeded?.apiValue.projectedFullUSD, null)
  seeded?.commit()
  assert.deepEqual(restarted.latestValue("codex", "weekly"), seeded?.apiValue)

  // Re-reading the cached clock replays the seed and must not consume the pending restart.
  const replayPlan = await restarted.prepare(usage(t0, 20), processStart + MIN, prices)
  const replay = replayPlan?.valueFor("codex", "weekly", t0)
  assert.deepEqual(replay?.apiValue, seeded?.apiValue)
  replay?.commit()

  // The seed was committed unanchored, so the next fresh observation re-anchors
  // instead of projecting from a span whose start the buffer cannot vouch for.
  // (The "after-start" record above was already pruned by the first prepare, so
  // this test pins the marker and re-anchor, not a would-be $100 projection; the
  // startedAt test below exercises the actual low-projection bias.)
  const next = await valueAt(restarted, t0 + 15 * MIN, 30, prices)
  assert.equal(next?.projectionStatus, "unavailable")
  assert.equal(next?.projectedFullUSD, null)
  assert.equal(next?.reason, VALUE_REASON_RESTARTED)
  assert.equal(next?.trackingSince, t0 + 15 * MIN)

  // The following observations anchor on the live buffer and project normally.
  restarted.addTokenRecord(tokenRecord("after-anchor", t0 + 20 * MIN, 1_000_000, 0))
  await valueAt(restarted, t0 + 25 * MIN, 35, prices)
  const settled = await valueAt(restarted, t0 + 35 * MIN, 40, prices)
  assert.equal(settled?.projectionStatus, "estimated")
  assert.equal(settled?.trackingSince, t0 + 15 * MIN)
  assert.equal(settled?.observedUSD, 10)
  assert.equal(settled?.projectedFullUSD, 100)
})

test("a first new-clock observation older than process start is uncorroborated without a seed flag", async () => {
  const prices: PriceTable = new Map()
  const processStart = t0 + 3 * MIN
  // Same sequence for both trackers: the first observation (t0 + 1m) predates
  // process start; the live buffer only receives work after start.
  const run = async (tracker: QuotaValueTracker) => {
    // First prepare runs with an empty states map and prunes the buffer.
    const first = await valueAt(tracker, t0 + MIN, 20, prices)
    // Work that completed before start is missing; only this later record is live.
    tracker.addTokenRecord(tokenRecord("live", t0 + 4 * MIN, 1_000_000, 0))
    const second = await valueAt(tracker, t0 + 16 * MIN, 30, prices)
    return { first, second }
  }

  // Without a start clock the span anchors at t0 + 1m and pairs the full 10% delta
  // with only the partial record set, projecting the allowance low ($100).
  const naive = await run(new QuotaValueTracker(rateConfig()))
  assert.notEqual(naive.first?.reason, VALUE_REASON_RESTARTED)
  assert.equal(naive.second?.projectionStatus, "estimated")
  assert.equal(naive.second?.projectedFullUSD, 100)

  const restarted = await run(new QuotaValueTracker(rateConfig(), processStart))
  assert.equal(restarted.first?.reason, VALUE_REASON_RESTARTED)
  assert.equal(restarted.first?.projectedFullUSD, null)
  assert.equal(restarted.second?.projectionStatus, "unavailable")
  assert.equal(restarted.second?.projectedFullUSD, null)
  assert.equal(restarted.second?.reason, VALUE_REASON_RESTARTED)
  assert.equal(restarted.second?.trackingSince, t0 + 16 * MIN)
})

test("a default-constructed tracker never marks a first observation as restarted", async () => {
  const tracker = new QuotaValueTracker(rateConfig())
  const first = await valueAt(tracker, t0 - 60 * MIN, 20)
  assert.notEqual(first?.reason, VALUE_REASON_RESTARTED)
  assert.equal(first?.trackingSince, t0 - 60 * MIN)

  // A first observation at or after the supplied start clock is not marked either.
  const live = new QuotaValueTracker(rateConfig(), t0)
  const fresh = await valueAt(live, t0, 20)
  assert.notEqual(fresh?.reason, VALUE_REASON_RESTARTED)
})

test("a price change for one source does not reanchor another source's windows", async () => {
  const config = parseConfig({ usageSources: { openai: "codex", "opencode-go": "go" } })
  const both = (at: number, percent: number): UsageReadResult => {
    const source = (usedPercent: number): UsageSource => ({
      authenticated: true, checkedAt: at, stale: false, error: null, nextAvailableAt: null, availability: "available",
      windows: [{ name: "weekly", usedPercent, state: "ok", resetsAt: null }],
    })
    return { status: "ok", snapshot: { updatedAt: at, sources: {
      go: source(percent), codex: source(percent),
      cursor: { authenticated: true, checkedAt: at, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "available" },
    } } }
  }
  const row = (input: number) => [{ tierSize: null, input, output: input, cacheRead: 0, cacheWrite: 0, cacheReadKnown: true, cacheWriteKnown: true }]
  const before = new Map([["openai/m", row(1)], ["opencode-go/m", row(1)]]) as PriceTable
  const after = new Map([["openai/m", row(1)], ["opencode-go/m", row(2)]]) as PriceTable
  const tracker = new QuotaValueTracker(config)
  const observe = async (at: number, percent: number, prices: PriceTable) => {
    const plan = await tracker.prepare(both(at, percent), at, prices)
    const go = plan?.valueFor("go", "weekly", at)
    const codex = plan?.valueFor("codex", "weekly", at)
    go?.commit()
    codex?.commit()
    return { go: go?.apiValue, codex: codex?.apiValue }
  }
  await observe(t0, 20, before)
  await observe(t0 + 5 * MIN, 22, before)
  const changed = await observe(t0 + 10 * MIN, 24, after)
  assert.equal(changed.go?.reason, VALUE_REASON_BASIS)
  assert.equal(changed.go?.trackingSince, t0 + 10 * MIN)
  assert.equal(changed.codex?.trackingSince, t0, "the unchanged source keeps its anchor")
  assert.notEqual(changed.codex?.reason, VALUE_REASON_BASIS)
})

test("a recorded boundary closes the frozen segment and reanchors even when the percentage rebounds", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("e1", t0 + 5 * MIN, 1_000_000, 500_000))
  await advance(tracker, prices, t0 + 10 * MIN, 25)
  await advance(tracker, prices, t0 + 20 * MIN, 30)
  const frozen = tracker.latestValue("codex", "weekly")
  assert.equal(frozen?.observedUSD, 20)

  tracker.addTokenRecord(tokenRecord("e2", t0 + 25 * MIN, 2_000_000, 0))
  const plan = await tracker.prepare(usage(t0 + 30 * MIN, 40), t0 + 30 * MIN, prices)
  // Without the option a rising percentage is the same segment.
  const same = plan?.valueFor("codex", "weekly", t0 + 30 * MIN)
  assert.equal(same?.apiValueSnapshots.length, 0)
  assert.equal(same?.apiValue.trackingSince, t0)
  // Nothing was committed, so the same plan can still be valued across the boundary.
  const closed = plan?.valueFor("codex", "weekly", t0 + 30 * MIN, { boundary: true })
  assert.equal(closed?.apiValueSnapshots.filter((snapshot) => snapshot.event === "reset").length, 1)
  assert.deepEqual(closed?.apiValueSnapshots[0].value, frozen)
  assert.equal(closed?.apiValue.trackingSince, t0 + 30 * MIN)
  assert.equal(closed?.apiValue.observedUSD, null, "the interval before the boundary is attributable to neither segment")
  closed?.commit()

  // The next observation is a normal one in the new segment: no second reset.
  tracker.addTokenRecord(tokenRecord("e3", t0 + 35 * MIN, 1_000_000, 0))
  const next = await valueAt(tracker, t0 + 40 * MIN, 45, prices)
  assert.equal(next?.trackingSince, t0 + 30 * MIN)
  assert.equal(next?.observedUSD, 10)
})

test("a recorded boundary is ignored for a series with no state", async () => {
  const fresh = new QuotaValueTracker(parseConfig({ usageSources: { openai: "codex" } }))
  const first = (await fresh.prepare(usage(t0, 50), t0, new Map()))
    ?.valueFor("codex", "weekly", t0, { boundary: true })
  assert.equal(first?.apiValueSnapshots.length, 0, "no state means nothing to close")
  assert.equal(first?.apiValue.trackingSince, t0)
})


test("measured spend carries across a re-anchor and resets at a cycle boundary", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("m1", t0 + 5 * MIN, 1_000_000, 500_000))
  const first = await advance(tracker, prices, t0 + 10 * MIN, 25)
  assert.equal(first?.measuredUSD, 20)
  assert.equal(first?.measuredSince, t0)
  assert.equal(first?.measuredComplete, false, "the window was already in use when tracking began")

  // A gap longer than the observation interval re-anchors but keeps the dollars.
  const carried = await advance(tracker, prices, t0 + 30 * MIN, 30)
  assert.equal(carried?.measuredUSD, 20)
  assert.equal(carried?.measuredSince, t0)
  assert.equal(carried?.measuredComplete, false, "the re-anchor did not see the gap")

  tracker.addTokenRecord(tokenRecord("m2", t0 + 35 * MIN, 1_000_000, 0))
  const resumed = await advance(tracker, prices, t0 + 40 * MIN, 35)
  assert.equal(resumed?.measuredUSD, 30)
  assert.equal(resumed?.measuredSince, t0)

  const reset = await advance(tracker, prices, t0 + 50 * MIN, 0, { resetsAt: t0 + 50 * MIN })
  assert.equal(reset?.measuredUSD, 0, "a reset starts a new window")
  assert.equal(reset?.measuredSince, t0 + 50 * MIN)
  assert.equal(reset?.measuredComplete, true)

  tracker.addTokenRecord(tokenRecord("m3", t0 + 55 * MIN, 1_000_000, 0))
  const next = await advance(tracker, prices, t0 + 60 * MIN, 5)
  assert.equal(next?.measuredUSD, 10)
  assert.equal(next?.measuredComplete, true)
})

test("measured spend reports a lost carry after a restart instead of pretending it covers the window", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("r1", t0 + 5 * MIN, 1_000_000, 0))
  await advance(tracker, prices, t0 + 10 * MIN, 25)

  const restartedAt = t0 + 20 * MIN
  const restarted = new QuotaValueTracker(rateConfig(), restartedAt)
  const value = await valueAt(restarted, restartedAt, 25, prices)
  assert.equal(value?.measuredUSD, 0, "carry from before the restart is gone")
  assert.equal(value?.measuredSince, restartedAt)
  assert.equal(value?.measuredComplete, false)
})

test("measured fields parse additively and a contradicting triple is dropped", () => {
  const base = {
    currency: "USD", basis: "api-equivalent-not-billed", complete: false,
    projectionStatus: "estimated", observedUSD: 1, projectedFullUSD: 10, reason: null,
    trackingSince: 0, observedAt: 3_600_000, spanMs: 3_600_000, quotaDeltaPercent: 10,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0,
  }
  const parsed = asQuotaApiValue({ ...base, measuredUSD: 1.5, measuredSince: 0, measuredComplete: true }, "5h")
  assert.equal(parsed?.measuredUSD, 1.5)
  assert.equal(parsed?.measuredSince, 0)
  assert.equal(parsed?.measuredComplete, true)

  const dropped = asQuotaApiValue({ ...base, measuredUSD: 1.5, measuredSince: 4_000_000, measuredComplete: true }, "5h")
  assert.equal(dropped?.measuredUSD, undefined, "a measured clock after the observation is dropped")
  assert.equal(dropped?.observedUSD, 1, "the observation itself survives")
  assert.equal(dropped?.projectedFullUSD, 10)
})


test("measured spend is incomplete when a config rate leaves cache tokens unpriced", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("cache1", t0 + 5 * MIN, 1_000_000, 0, { cacheRead: 10_000 }))
  const value = await advance(tracker, prices, t0 + 10 * MIN, 25)
  assert.equal(value?.observedUSD, 10)
  assert.equal(value?.measuredComplete, false, "cache spend is missing under a config rate")

  const spend = measureSpend(
    [tokenRecord("cache2", t0 + 5 * MIN, 1_000_000, 0, { cacheRead: 10_000 })],
    "codex", rateConfig(), new Map(),
  )
  assert.equal(spend.cacheIncomplete, true)
  assert.equal(spend.complete, false)
})

test("a reset first observed above zero percent is not a complete measurement", async () => {
  const { tracker, prices } = await anchored()
  await advance(tracker, prices, t0 + 10 * MIN, 90)
  const reset = await advance(tracker, prices, t0 + 20 * MIN, 40)
  assert.equal(reset?.measuredUSD, 0)
  assert.equal(reset?.measuredSince, t0 + 20 * MIN)
  assert.equal(reset?.measuredComplete, false, "the window already burned quota before it was observed")
})

test("recovery keeps the frozen measured dollars as carry", async () => {
  const { tracker, prices } = await anchored()
  const recovered: QuotaApiValue = {
    currency: "USD", basis: "api-equivalent-not-billed", observedUSD: 1, projectedFullUSD: null,
    projectionStatus: "unavailable", reason: VALUE_REASON_NEED_SPAN,
    trackingSince: t0, observedAt: t0 + 10 * MIN, spanMs: 10 * MIN, quotaDeltaPercent: 5,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false,
    measuredUSD: 2.5, measuredSince: t0, measuredComplete: true,
  }
  const plan = await tracker.prepare(usage(t0 + 10 * MIN, 25), t0 + 10 * MIN, prices)
  plan?.recover("codex", "weekly", {
    percent: 25, observedAt: t0 + 10 * MIN, resetsAt: null, state: "ok", apiValue: recovered,
  })
  tracker.addTokenRecord(tokenRecord("r1", t0 + 15 * MIN, 100_000, 0))
  const value = await valueAt(tracker, t0 + 20 * MIN, 30, prices)
  assert.equal(value?.measuredUSD, 3.5, "the recovered 2.5 is kept and the new 1 is added")
  assert.equal(value?.measuredSince, t0)
  assert.equal(value?.measuredComplete, false, "the recovered span is never claimed complete")
})

test("a non-reset re-anchor counts records completed in the unobserved gap", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("g1", t0 + 5 * MIN, 1_000_000, 0))
  const first = await advance(tracker, prices, t0 + 10 * MIN, 25)
  assert.equal(first?.measuredUSD, 10)
  tracker.addTokenRecord(tokenRecord("g2", t0 + 20 * MIN, 1_000_000, 0))
  const gap = await advance(tracker, prices, t0 + 30 * MIN, 30)
  assert.equal(gap?.measuredUSD, 20, "the record in the unobserved gap is kept")
  assert.equal(gap?.measuredComplete, false)
})



test("recovery does not double-count dollars the live buffer still holds", async () => {
  const { tracker, prices } = await anchored()
  tracker.addTokenRecord(tokenRecord("d1", t0 + 5 * MIN, 1_000_000, 0))
  const first = await advance(tracker, prices, t0 + 10 * MIN, 25)
  assert.equal(first?.measuredUSD, 10)
  const recovered: QuotaApiValue = {
    currency: "USD", basis: "api-equivalent-not-billed", observedUSD: 10, projectedFullUSD: null,
    projectionStatus: "unavailable", reason: VALUE_REASON_NEED_SPAN,
    trackingSince: t0, observedAt: t0 + 10 * MIN, spanMs: 10 * MIN, quotaDeltaPercent: 5,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false,
    measuredUSD: 10, measuredSince: t0, measuredComplete: true,
  }
  const plan = await tracker.prepare(usage(t0 + 10 * MIN, 25), t0 + 10 * MIN, prices)
  plan?.recover("codex", "weekly", {
    percent: 25, observedAt: t0 + 10 * MIN, resetsAt: null, state: "ok", apiValue: recovered,
  })
  const value = await valueAt(tracker, t0 + 20 * MIN, 30, prices)
  assert.equal(value?.measuredUSD, 10, "the buffer record is counted once, not twice")
})

test("recovery preserves carried measured spend alongside a buffered segment without double-counting or cross-family attribution", async () => {
  const config = parseConfig({
    usageSources: { "google-agy-acp": "antigravity", openai: "codex" },
    tokenRates: [
      { providerID: "google-agy-acp", modelID: "gemini-4-neon-high", inputPerMillion: 10, outputPerMillion: 0, currency: "USD", source: "test", asOf: 1 },
      { providerID: "google-agy-acp", modelID: "claude-opus-5-5", inputPerMillion: 20, outputPerMillion: 0, currency: "USD", source: "test", asOf: 1 },
      { providerID: "openai", modelID: "gpt-5.4", inputPerMillion: 10, outputPerMillion: 0, currency: "USD", source: "test", asOf: 1 },
    ],
  })
  const tracker = new QuotaValueTracker(config)
  const prices = new Map()
  const t1 = t0 + 30 * MIN
  const t2 = t1 + 10 * MIN
  const t3 = t2 + 10 * MIN

  const multiUsage = (at: number, geminiPct: number, claudePct: number, codexPct: number): UsageReadResult => ({
    status: "ok",
    snapshot: {
      updatedAt: at,
      sources: {
        go: { authenticated: true, checkedAt: at, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "available" },
        cursor: { authenticated: true, checkedAt: at, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "available" },
        antigravity: {
          authenticated: true,
          checkedAt: at,
          stale: false,
          error: null,
          nextAvailableAt: null,
          availability: "available",
          windows: [
            { name: "gemini_weekly", usedPercent: geminiPct, state: "ok", resetsAt: null },
            { name: "claude_gpt_weekly", usedPercent: claudePct, state: "ok", resetsAt: null },
          ],
        },
        codex: {
          authenticated: true,
          checkedAt: at,
          stale: false,
          error: null,
          nextAvailableAt: null,
          availability: "available",
          windows: [{ name: "weekly", usedPercent: codexPct, state: "ok", resetsAt: null }],
        },
      },
    },
  })

  // Anchor all three series at t0.
  const p0 = await tracker.prepare(multiUsage(t0, 10, 10, 10), t0, prices)
  p0?.valueFor("antigravity", "gemini_weekly", t0)?.commit()
  p0?.valueFor("antigravity", "claude_gpt_weekly", t0)?.commit()
  p0?.valueFor("codex", "weekly", t0)?.commit()

  // Segment 1 (t0..t1): gemini spends $5, then a gap re-anchors at t1 carrying $5.
  tracker.addTokenRecord(tokenRecord("g-s1", t0 + 5 * MIN, 500_000, 0, { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }))
  const p1 = await tracker.prepare(multiUsage(t1, 15, 10, 10), t1, prices)
  const g1 = p1?.valueFor("antigravity", "gemini_weekly", t1)
  g1?.commit()
  p1?.valueFor("antigravity", "claude_gpt_weekly", t1)?.commit()
  p1?.valueFor("codex", "weekly", t1)?.commit()
  assert.equal(g1?.apiValue.measuredUSD, 5)
  assert.equal(g1?.apiValue.trackingSince, t1)

  // Segment 2 (t1..t2): gemini spends $3 (buffered) and codex spends $10 (buffered); claude has $0 in buffer.
  tracker.addTokenRecord(tokenRecord("g-s2", t1 + 5 * MIN, 300_000, 0, { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }))
  tracker.addTokenRecord(tokenRecord("x-s2", t1 + 7 * MIN, 1_000_000, 0, { providerID: "openai", modelID: "gpt-5.4" }))

  const geminiRecovered: QuotaApiValue = {
    family: "gemini",
    currency: "USD", basis: "api-equivalent-not-billed",
    observedUSD: 3, measuredUSD: 8, measuredSince: t0, measuredComplete: false,
    projectedFullUSD: null, projectionStatus: "unavailable", reason: VALUE_REASON_RESTARTED,
    trackingSince: t1, observedAt: t2, spanMs: t2 - t1, quotaDeltaPercent: 2,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false,
  }
  // claude_gpt_weekly has carried spend ($7) and no buffered claude records in (t1, t2],
  // even though gemini and codex records exist in the buffer during (t1, t2].
  const claudeRecovered: QuotaApiValue = {
    family: "claude_gpt",
    currency: "USD", basis: "api-equivalent-not-billed",
    observedUSD: null, measuredUSD: 7, measuredSince: t0, measuredComplete: false,
    projectedFullUSD: null, projectionStatus: "unavailable", reason: VALUE_REASON_RESTARTED,
    trackingSince: t1, observedAt: t2, spanMs: t2 - t1, quotaDeltaPercent: 1,
    records: 0, pricedRecords: 0, unpricedRecords: 0, partialRecords: 0, complete: false,
  }

  const p2 = await tracker.prepare(multiUsage(t2, 17, 11, 20), t2, prices)
  p2?.recover("antigravity", "gemini_weekly", {
    percent: 17, observedAt: t2, resetsAt: null, state: "ok", apiValue: geminiRecovered,
  })
  p2?.recover("antigravity", "claude_gpt_weekly", {
    percent: 11, observedAt: t2, resetsAt: null, state: "ok", apiValue: claudeRecovered,
  })
  p2?.valueFor("codex", "weekly", t2)?.commit()

  // New work after recovery: gemini +$2, claude +$4, codex +$1.
  tracker.addTokenRecord(tokenRecord("g-s3", t2 + 5 * MIN, 200_000, 0, { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }))
  tracker.addTokenRecord(tokenRecord("c-s3", t2 + 6 * MIN, 200_000, 0, { providerID: "google-agy-acp", modelID: "claude-opus-5-5" }))
  tracker.addTokenRecord(tokenRecord("x-s3", t2 + 7 * MIN, 100_000, 0, { providerID: "openai", modelID: "gpt-5.4" }))

  const p3 = await tracker.prepare(multiUsage(t3, 20, 15, 25), t3, prices)
  const g3 = p3?.valueFor("antigravity", "gemini_weekly", t3)
  const c3 = p3?.valueFor("antigravity", "claude_gpt_weekly", t3)
  const x3 = p3?.valueFor("codex", "weekly", t3)
  g3?.commit()
  c3?.commit()
  x3?.commit()

  assert.equal(g3?.apiValue.observedUSD, 5, "gemini segment sums only buffered $3 + new $2")
  assert.equal(g3?.apiValue.measuredUSD, 10, "gemini keeps carried $5 + buffered $3 + new $2 without double-counting")
  assert.equal(g3?.apiValue.measuredSince, t0)
  assert.equal(g3?.apiValue.measuredComplete, false)

  assert.equal(c3?.apiValue.observedUSD, 4, "claude segment counts only its own $4")
  assert.equal(c3?.apiValue.measuredUSD, 11, "claude keeps carried $7 despite gemini/codex records in the same interval")
  assert.equal(c3?.apiValue.measuredSince, t0)

  assert.equal(x3?.apiValue.observedUSD, 11, "codex counts only its own $10 + $1")
  assert.equal(x3?.apiValue.measuredUSD, 11)
})

test("recovery followed by changed prices reanchors on the frozen subtotal without drift or cross-family attribution", async () => {
  const config = parseConfig({
    usageSources: { "google-agy-acp": "antigravity" },
  })
  const tracker = new QuotaValueTracker(config)
  const oldPrices: PriceTable = new Map([
    ["google-agy-acp/gemini-4-neon-high", [{ tierSize: null, input: 10, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadKnown: true, cacheWriteKnown: true }]],
    ["google-agy-acp/claude-opus-5-5", [{ tierSize: null, input: 20, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadKnown: true, cacheWriteKnown: true }]],
  ])
  const newPrices: PriceTable = new Map([
    ["google-agy-acp/gemini-4-neon-high", [{ tierSize: null, input: 20, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadKnown: true, cacheWriteKnown: true }]],
    ["google-agy-acp/claude-opus-5-5", [{ tierSize: null, input: 20, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadKnown: true, cacheWriteKnown: true }]],
  ])
  const t1 = t0 + 30 * MIN
  const t2 = t1 + 10 * MIN
  const t3 = t2 + 10 * MIN
  const t4 = t3 + 10 * MIN

  const agyUsage = (at: number, geminiPct: number, claudePct: number): UsageReadResult => ({
    status: "ok",
    snapshot: {
      updatedAt: at,
      sources: {
        go: { authenticated: true, checkedAt: at, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "available" },
        codex: { authenticated: true, checkedAt: at, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "available" },
        cursor: { authenticated: true, checkedAt: at, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "available" },
        antigravity: {
          authenticated: true,
          checkedAt: at,
          stale: false,
          error: null,
          nextAvailableAt: null,
          availability: "available",
          windows: [
            { name: "gemini_weekly", usedPercent: geminiPct, state: "ok", resetsAt: null },
            { name: "claude_gpt_weekly", usedPercent: claudePct, state: "ok", resetsAt: null },
          ],
        },
      },
    },
  })

  const p0 = await tracker.prepare(agyUsage(t0, 10, 10), t0, oldPrices)
  p0?.valueFor("antigravity", "gemini_weekly", t0)?.commit()
  p0?.valueFor("antigravity", "claude_gpt_weekly", t0)?.commit()

  // Segment 1 (t0..t1): gemini spends $5 under oldPrices, then gap reanchors at t1.
  tracker.addTokenRecord(tokenRecord("gp-s1", t0 + 5 * MIN, 500_000, 0, { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }))
  const p1 = await tracker.prepare(agyUsage(t1, 15, 10), t1, oldPrices)
  p1?.valueFor("antigravity", "gemini_weekly", t1)?.commit()
  p1?.valueFor("antigravity", "claude_gpt_weekly", t1)?.commit()

  // Segment 2 (t1..t2): gemini spends $3 and claude spends $4 under oldPrices (still in buffer).
  tracker.addTokenRecord(tokenRecord("gp-s2", t1 + 5 * MIN, 300_000, 0, { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }))
  tracker.addTokenRecord(tokenRecord("cp-s2", t1 + 6 * MIN, 200_000, 0, { providerID: "google-agy-acp", modelID: "claude-opus-5-5" }))

  const geminiRecovered: QuotaApiValue = {
    family: "gemini",
    currency: "USD", basis: "api-equivalent-not-billed",
    observedUSD: 3, measuredUSD: 8, measuredSince: t0, measuredComplete: false,
    projectedFullUSD: null, projectionStatus: "unavailable", reason: VALUE_REASON_RESTARTED,
    trackingSince: t1, observedAt: t2, spanMs: t2 - t1, quotaDeltaPercent: 2,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false,
  }
  const claudeRecovered: QuotaApiValue = {
    family: "claude_gpt",
    currency: "USD", basis: "api-equivalent-not-billed",
    observedUSD: 4, measuredUSD: 4, measuredSince: t0, measuredComplete: false,
    projectedFullUSD: null, projectionStatus: "unavailable", reason: VALUE_REASON_RESTARTED,
    trackingSince: t1, observedAt: t2, spanMs: t2 - t1, quotaDeltaPercent: 2,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false,
  }

  // Newly eligible spend in (t2, t3] under newPrices: gemini +$2 (100k @ $20/M), claude +$2 (100k @ $20/M).
  tracker.addTokenRecord(tokenRecord("gp-s3", t2 + 5 * MIN, 100_000, 0, { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }))
  tracker.addTokenRecord(tokenRecord("cp-s3", t2 + 6 * MIN, 100_000, 0, { providerID: "google-agy-acp", modelID: "claude-opus-5-5" }))

  // Recover while preparing with newPrices (simulating repairHead + append across a price change).
  const p3 = await tracker.prepare(agyUsage(t3, 20, 14), t3, newPrices)
  p3?.recover("antigravity", "gemini_weekly", {
    percent: 17, observedAt: t2, resetsAt: null, state: "ok", apiValue: geminiRecovered,
  })
  p3?.recover("antigravity", "claude_gpt_weekly", {
    percent: 12, observedAt: t2, resetsAt: null, state: "ok", apiValue: claudeRecovered,
  })
  const g3 = p3?.valueFor("antigravity", "gemini_weekly", t3)
  const c3 = p3?.valueFor("antigravity", "claude_gpt_weekly", t3)
  g3?.commit()
  c3?.commit()

  assert.equal(g3?.apiValue.reason, VALUE_REASON_BASIS)
  assert.equal(g3?.apiValue.measuredUSD, 10, "gemini keeps frozen $8 + newly eligible $2 despite repriced buffer")
  assert.equal(g3?.apiValue.measuredSince, t0)
  assert.equal(c3?.apiValue.reason, VALUE_REASON_BASIS)
  assert.equal(c3?.apiValue.measuredUSD, 6, "claude keeps frozen $4 + newly eligible $2 without cross-family bleed")

  // Next segment under newPrices: gemini +$1 (50k @ $20/M).
  tracker.addTokenRecord(tokenRecord("gp-s4", t3 + 5 * MIN, 50_000, 0, { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }))
  const p4 = await tracker.prepare(agyUsage(t4, 21, 14), t4, newPrices)
  const g4 = p4?.valueFor("antigravity", "gemini_weekly", t4)
  g4?.commit()
  assert.equal(g4?.apiValue.observedUSD, 1)
  assert.equal(g4?.apiValue.measuredUSD, 11)
})

test("recovery with missing segment buffer followed by reanchor does not double-count observedUSD", async () => {
  const config = parseConfig({
    usageSources: { "google-agy-acp": "antigravity" },
    tokenRates: [
      { providerID: "google-agy-acp", modelID: "gemini-4-neon-high", inputPerMillion: 10, outputPerMillion: 0, currency: "USD", source: "test", asOf: 1 },
      { providerID: "google-agy-acp", modelID: "claude-opus-5-5", inputPerMillion: 20, outputPerMillion: 0, currency: "USD", source: "test", asOf: 1 },
    ],
  })
  const tracker = new QuotaValueTracker(config)
  const prices = new Map()
  const t1 = t0 + 10 * MIN
  const t2 = t1 + 10 * MIN
  const t3 = t2 + 30 * MIN

  const agyUsage = (at: number, geminiPct: number, claudePct: number): UsageReadResult => ({
    status: "ok",
    snapshot: {
      updatedAt: at,
      sources: {
        go: { authenticated: true, checkedAt: at, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "available" },
        codex: { authenticated: true, checkedAt: at, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "available" },
        cursor: { authenticated: true, checkedAt: at, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "available" },
        antigravity: {
          authenticated: true,
          checkedAt: at,
          stale: false,
          error: null,
          nextAvailableAt: null,
          availability: "available",
          windows: [
            { name: "gemini_weekly", usedPercent: geminiPct, state: "ok", resetsAt: null },
            { name: "claude_gpt_weekly", usedPercent: claudePct, state: "ok", resetsAt: null },
          ],
        },
      },
    },
  })

  const p0 = await tracker.prepare(agyUsage(t0, 10, 10), t0, prices)
  p0?.valueFor("antigravity", "gemini_weekly", t0)?.commit()
  p0?.valueFor("antigravity", "claude_gpt_weekly", t0)?.commit()

  // Recover at t2 with truncated/missing buffer for (t1, t2], so bufferedUSD = 0.
  const geminiRecovered: QuotaApiValue = {
    family: "gemini",
    currency: "USD", basis: "api-equivalent-not-billed",
    observedUSD: 3, measuredUSD: 8, measuredSince: t0, measuredComplete: false,
    projectedFullUSD: null, projectionStatus: "unavailable", reason: VALUE_REASON_RESTARTED,
    trackingSince: t1, observedAt: t2, spanMs: t2 - t1, quotaDeltaPercent: 2,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false,
  }
  const claudeRecovered: QuotaApiValue = {
    family: "claude_gpt",
    currency: "USD", basis: "api-equivalent-not-billed",
    observedUSD: 2, measuredUSD: 5, measuredSince: t0, measuredComplete: false,
    projectedFullUSD: null, projectionStatus: "unavailable", reason: VALUE_REASON_RESTARTED,
    trackingSince: t1, observedAt: t2, spanMs: t2 - t1, quotaDeltaPercent: 1,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: false,
  }

  const p2 = await tracker.prepare(agyUsage(t2, 17, 11), t2, prices)
  p2?.recover("antigravity", "gemini_weekly", {
    percent: 17, observedAt: t2, resetsAt: null, state: "ok", apiValue: geminiRecovered,
  })
  p2?.recover("antigravity", "claude_gpt_weekly", {
    percent: 11, observedAt: t2, resetsAt: null, state: "ok", apiValue: claudeRecovered,
  })

  // Gap reanchor at t3 with newly eligible spend: gemini +$2, claude +$4.
  tracker.addTokenRecord(tokenRecord("gm-gap", t2 + 5 * MIN, 200_000, 0, { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }))
  tracker.addTokenRecord(tokenRecord("cm-gap", t2 + 6 * MIN, 200_000, 0, { providerID: "google-agy-acp", modelID: "claude-opus-5-5" }))

  const p3 = await tracker.prepare(agyUsage(t3, 20, 15), t3, prices)
  const g3 = p3?.valueFor("antigravity", "gemini_weekly", t3)
  const c3 = p3?.valueFor("antigravity", "claude_gpt_weekly", t3)
  g3?.commit()
  c3?.commit()

  assert.equal(g3?.apiValue.reason, VALUE_REASON_GAP)
  assert.equal(g3?.apiValue.measuredUSD, 10, "gemini keeps frozen $8 + newly eligible $2 without double-counting observedUSD")
  assert.equal(g3?.apiValue.measuredSince, t0)
  assert.equal(c3?.apiValue.reason, VALUE_REASON_GAP)
  assert.equal(c3?.apiValue.measuredUSD, 9, "claude keeps frozen $5 + newly eligible $4 without double-counting or cross-family bleed")
  assert.equal(c3?.apiValue.measuredSince, t0)
})
