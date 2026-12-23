import assert from "node:assert/strict"
import test from "node:test"
import { evaluateTokenBudgets } from "../../src/telemetry/budgets.ts"
import { estimateComponentCosts, estimateTokenCosts, frozenApiCost } from "../../src/telemetry/costs.ts"
import { pricesFromModels, type CatalogPrice } from "../../src/telemetry/prices.ts"
import type { TokenTelemetryRecord } from "../../src/telemetry/types.ts"

const row = (id: string, modelID: string | null, variant: string | null, counts: TokenTelemetryRecord["counts"]): TokenTelemetryRecord => ({
  hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
  hostSessionID: `session-${id}`, hostMessageID: `message-${id}`, hostProjectID: "project",
  parentSessionID: null, hostAgentID: null, providerID: modelID ? "provider-a" : null,
  modelID, variant, completedAt: 100, counts, usageStatus: counts ? "reported" : "missing",
  partial: false,
})

const counts = (input: number) => ({ input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 })

test("cache savings use known catalog read prices and coverage excludes unknown counts", () => {
  const record = row("cached", "model-a", null, { ...counts(100), cacheRead: 1_000_000 })
  const prices = new Map<string, CatalogPrice[]>([["provider-a/model-a", [{ tierSize: null, input: 2, output: 4, cacheRead: 0.5, cacheWrite: 2 }]]])
  const result = estimateTokenCosts([record, row("unpriced", null, null, counts(100)), row("unknown", null, null, null)], [], prices)
  assert.equal(result.currencies[0].estimatedCacheReadSavings, 1.5)
  assert.equal(result.currencies[0].cacheSavingsRecords, 1)
  assert.equal(result.unpricedTokenPercentage, 50)
  assert.equal(result.unknownTokenRecords, 1)
  assert.equal(estimateTokenCosts([]).unpricedTokenPercentage, null)
  assert.equal(estimateTokenCosts([{ ...record, partial: true }], [], prices).currencies[0].cacheSavingsRecords, 0)
  prices.get("provider-a/model-a")![0].cacheReadKnown = false
  assert.equal(estimateTokenCosts([record], [], prices).currencies[0].cacheSavingsRecords, 0)
})

test("only used cache dimensions with missing prices make a priced record incomplete", () => {
  for (const { cache, reads, writes, missing, subtotal } of [
    { cache: { read: 0, write: 0 }, reads: 1, writes: 1, missing: 0, subtotal: 6 },
    { cache: { write: 2 }, reads: 1, writes: 1, missing: 1, subtotal: 8 },
    { cache: { read: 0.5 }, reads: 1, writes: 1, missing: 1, subtotal: 6.5 },
    { cache: { read: 0 }, reads: 1, writes: 0, missing: 0, subtotal: 6 },
    { cache: { write: 0 }, reads: 0, writes: 1, missing: 0, subtotal: 6 },
    { cache: {}, reads: 0, writes: 0, missing: 0, subtotal: 6 },
    { cache: {}, reads: 1, writes: 1, missing: 1, subtotal: 6 },
  ]) {
    const prices = pricesFromModels([{
      providerID: "provider-a", modelID: "model-a", cost: [{ input: 2, output: 4, cache }],
    }])
    const record = row("cached", "model-a", null, {
      ...counts(1_000_000), output: 1_000_000, cacheRead: reads * 1_000_000, cacheWrite: writes * 1_000_000,
    })
    const costs = estimateTokenCosts([record], [], prices)
    assert.equal(costs.cacheUnpricedRecords, missing)
    assert.equal(costs.currencies[0].estimatedAmount, subtotal)
    assert.equal(costs.pricedRecords, 1)
    assert.equal(costs.unpricedRecords, 0)
    assert.equal(costs.pricedTokens, 2_000_000)
  }
})

test("cache coverage uses the selected catalog tier unless a config rate wins", () => {
  const prices = pricesFromModels([{
    providerID: "provider-a", modelID: "model-a",
    cost: [
      { input: 2, output: 4, cache: { read: 0.5, write: 1 } },
      { tier: { type: "context", size: 2_000_000 }, input: 3, output: 5, cache: { write: 2 } },
    ],
  }])
  // A prompt exactly at the tier size stays on the base price.
  const short = row("short", "model-a", null, {
    ...counts(1_000_000), cacheRead: 500_000, cacheWrite: 500_000,
  })
  const long = row("long", "model-a", null, {
    ...counts(1_000_000), cacheRead: 1_000_000, cacheWrite: 1_000_000,
  })
  const catalog = estimateTokenCosts([short, long], [], prices)
  assert.equal(catalog.cacheUnpricedRecords, 1)
  assert.equal(catalog.currencies[0].estimatedAmount, 7.75)

  const configured = estimateTokenCosts([short, long], [{
    providerID: "provider-a", modelID: "model-a", inputPerMillion: 1, outputPerMillion: 0,
    currency: "USD", source: "fixture", asOf: 100,
  }], prices)
  assert.equal(configured.cacheUnpricedRecords, 2)
  assert.equal(configured.currencies[0].estimatedAmount, 2)
})

test("ordinary component costs honor unknown cache flags while frozen snapshot math is unchanged", () => {
  const contradictory: CatalogPrice = {
    tierSize: null, input: 2, output: 4,
    cacheRead: 0.5, cacheReadKnown: false, cacheWrite: 2, cacheWriteKnown: false,
  }
  const record = row("cached", "model-a", null, {
    input: 1_000_000, output: 1_000_000, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000,
  })
  const prices = new Map<string, CatalogPrice[]>([["provider-a/model-a", [contradictory]]])

  const component = estimateComponentCosts([record], [], prices).get("provider-a/model-a")
  assert.equal(component?.cacheRead, 0)
  assert.equal(component?.cacheWrite, 0)
  assert.equal(component?.total, 6)
  assert.equal(estimateTokenCosts([record], [], prices).currencies[0].estimatedAmount, 6)

  const frozen = frozenApiCost({
    ...record,
    apiPrice: { recordedAt: 100, source: "catalog", prices: [contradictory] },
  })
  assert.equal(frozen?.cacheRead, 0.5)
  assert.equal(frozen?.cacheWrite, 2)
  assert.equal(frozen?.total, 8.5)
  assert.equal(frozen?.cacheUnpricedRecords, 1)
})

for (const overflowAmount of [false, true]) {
  test(`unpriced token accumulation stays safe with ${overflowAmount ? "overflowing amounts" : "missing rates"}`, () => {
    const rows = [
      row("large", "model-a", null, counts(Number.MAX_SAFE_INTEGER)),
      row("one", "model-a", null, counts(overflowAmount ? 2 : 1)),
      row("two", "model-a", null, counts(overflowAmount ? 2 : 1)),
    ]
    const costs = estimateTokenCosts(rows, overflowAmount ? [{
      providerID: "provider-a", modelID: "model-a", inputPerMillion: Number.MAX_VALUE,
      outputPerMillion: 0, currency: "USD", source: "overflow fixture", asOf: 100,
    }] : [])
    assert.equal(costs.unpricedTokens, Number.MAX_SAFE_INTEGER)
    assert.equal(costs.unknownTokenRecords, 2)
    assert.equal(costs.pricedRecords + costs.unpricedRecords, rows.length)
    assert.ok(Number.isSafeInteger(costs.unpricedTokens))
    assert.equal(costs.complete, false)
  })
}

test("priced token accumulation stays safe across separate currencies", () => {
  const costs = estimateTokenCosts([
    row("large", "model-a", null, counts(Number.MAX_SAFE_INTEGER)),
    row("one", "model-b", null, counts(1)),
    row("two", "model-b", null, counts(1)),
  ], [
    { providerID: "provider-a", modelID: "model-a", inputPerMillion: 1, outputPerMillion: 0, currency: "USD", source: "fixture", asOf: 100 },
    { providerID: "provider-a", modelID: "model-b", inputPerMillion: 1, outputPerMillion: 0, currency: "EUR", source: "fixture", asOf: 100 },
  ])
  assert.equal(costs.pricedTokens, Number.MAX_SAFE_INTEGER)
  assert.equal(costs.pricedRecords, 1)
  assert.equal(costs.unpricedTokens, 2)
  assert.equal(costs.unpricedRecords, 2)
  assert.equal(costs.unknownTokenRecords, 0)
  assert.deepEqual(costs.currencies.map(({ currency, pricedTokens }) => ({ currency, pricedTokens })), [
    { currency: "USD", pricedTokens: Number.MAX_SAFE_INTEGER },
  ])
})

test("revised rates reprice the same records and keep the new asOf", () => {
  const records = [row("priced", "model-a", null, counts(1_000_000))]
  const rate = (inputPerMillion: number, asOf: number) => ({
    providerID: "provider-a", modelID: "model-a", inputPerMillion, outputPerMillion: 0,
    currency: "USD", source: "revised card", asOf,
  })
  const first = estimateTokenCosts(records, [rate(1, 100)])
  const second = estimateTokenCosts(records, [rate(2, 200)])
  assert.equal(first.currencies[0]?.estimatedAmount, 1)
  assert.equal(first.currencies[0]?.rates[0]?.asOf, 100)
  assert.equal(second.currencies[0]?.estimatedAmount, 2)
  assert.equal(second.currencies[0]?.rates[0]?.asOf, 200)
  assert.equal(second.pricedRecords, 1)
  assert.equal(second.complete, false)
})

test("estimated costs require an exact model variant and separate currencies", () => {
  const rows = [
    row("priced", "model-a", "fast", { input: 1_000_000, output: 2_000_000, reasoning: 2_000_000, cacheRead: 3_000_000, cacheWrite: 0 }),
    row("wrong-variant", "model-a", "slow", { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
    row("missing-model", null, null, { input: 4, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
    row("missing-counts", "model-a", "fast", null),
    row("other-currency", "model-b", null, { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
  ]
  const costs = estimateTokenCosts(rows, [
    { providerID: "provider-a", modelID: "model-a", variant: "fast", inputPerMillion: 2, outputPerMillion: 4, currency: "USD", source: "rate card v2", asOf: 200 },
    { providerID: "provider-a", modelID: "model-b", inputPerMillion: 1, outputPerMillion: 0, currency: "EUR", source: "rate card", asOf: 150 },
  ])

  assert.equal(costs.status, "estimated-not-billed")
  assert.equal(costs.complete, false)
  assert.equal(costs.pricedRecords, 2)
  assert.equal(costs.pricedTokens, 4_000_000)
  assert.equal(costs.unpricedRecords, 3)
  assert.equal(costs.unpricedTokens, 22)
  assert.equal(costs.unknownTokenRecords, 1)
  assert.deepEqual(costs.currencies.map(({ currency, estimatedAmount, rates }) => ({ currency, estimatedAmount, rates })), [
    { currency: "EUR", estimatedAmount: 1, rates: [{ providerID: "provider-a", modelID: "model-b", inputPerMillion: 1, outputPerMillion: 0, currency: "EUR", source: "rate card", asOf: 150 }] },
    { currency: "USD", estimatedAmount: 18, rates: [{ providerID: "provider-a", modelID: "model-a", variant: "fast", inputPerMillion: 2, outputPerMillion: 4, currency: "USD", source: "rate card v2", asOf: 200 }] },
  ])
})

test("estimateComponentCosts omits mixed-currency model details in both orders while keeping aggregate currency totals", () => {
  const eurRecord = row("eur", "model-a", "eu", counts(1_000_000))
  const usdRecord = row("usd", "model-a", null, counts(1_000_000))
  const singleCurrency = row("single", "model-b", null, counts(1_000_000))
  const singleUnpriced = row("single-unpriced", "model-b", null, null)
  const rates = [
    { providerID: "provider-a", modelID: "model-a", variant: "eu", inputPerMillion: 5, outputPerMillion: 0, currency: "EUR", source: "fixture", asOf: 100 },
    { providerID: "provider-a", modelID: "model-b", inputPerMillion: 3, outputPerMillion: 0, currency: "EUR", source: "fixture", asOf: 100 },
  ]
  const prices = new Map<string, CatalogPrice[]>([
    ["provider-a/model-a", [{ tierSize: null, input: 2, output: 4, cacheRead: 0.5, cacheWrite: 2 }]],
  ])

  for (const mixedOrder of [[eurRecord, usdRecord, eurRecord], [usdRecord, eurRecord]]) {
    const components = estimateComponentCosts([...mixedOrder, singleCurrency, singleUnpriced], rates, prices)
    assert.equal(components.get("provider-a/model-a"), undefined)
    assert.deepEqual(components.get("provider-a/model-b"), {
      currency: "EUR",
      input: 3,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 3,
      pricedRecords: 1,
      unpricedRecords: 1,
    })
  }

  const totals = estimateTokenCosts([eurRecord, usdRecord], rates, prices)
  assert.deepEqual(totals.currencies.map(({ currency, estimatedAmount }) => ({ currency, estimatedAmount })), [
    { currency: "EUR", estimatedAmount: 5 },
    { currency: "USD", estimatedAmount: 2 },
  ])
})

test("costs fall back to API-equivalent prices without mixing them into plan cost", () => {
  const direct = pricesFromModels([{ providerID: "provider-a", modelID: "model-a", cost: [{ input: 2, output: 4 }] }])
  const quota = new Map<string, CatalogPrice[]>([
    ["provider-a/model-a", [{ tierSize: null, input: 99, output: 99, cacheRead: 0, cacheWrite: 0 }]],
    ["provider-a/sub", [{ tierSize: null, input: 10, output: 20, cacheRead: 1, cacheReadKnown: true, cacheWrite: 0, cacheWriteKnown: false }]],
  ])
  const sub = row("sub", "sub", null, { input: 1_000_000, output: 1_000_000, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 })
  const records = [row("direct", "model-a", null, { ...counts(1_000_000) }), sub, row("none", "free-x", null, counts(500_000))]
  const costs = estimateTokenCosts(records, [], direct, { fallbackPrices: quota })
  assert.equal(costs.currencies.length, 1)
  assert.equal(costs.currencies[0].estimatedAmount, 2)
  assert.equal(costs.pricedRecords, 1)
  const fallback = costs.apiEquivalentFallback!
  assert.equal(fallback.pricedRecords, 1)
  assert.equal(fallback.pricedTokens, 2_000_000)
  assert.equal(fallback.estimatedAmount, 31)
  assert.deepEqual(fallback.models.map((m) => [m.modelID, m.source, m.reason]), [["sub", "api-equivalent", "subscription"]])
  assert.equal(costs.unpricedRecords, 1)
  assert.deepEqual(costs.unpricedModels.map((m) => [m.modelID, m.reason, m.records, m.tokens]), [["free-x", "no-price", 1, 500_000]])
  assert.ok(Math.abs(costs.unpricedTokenPercentage! - 100 * 500_000 / 3_500_000) < 1e-9)
})

test("without fallback prices costs stay direct-only and omit the fallback block", () => {
  const quota = new Map<string, CatalogPrice[]>([["provider-a/sub", [{ tierSize: null, input: 10, output: 20, cacheRead: 0, cacheWrite: 0 }]]])
  const records = [row("sub", "sub", null, counts(1000))]
  const plain = estimateTokenCosts(records)
  assert.equal("apiEquivalentFallback" in plain, false)
  assert.equal(plain.unpricedRecords, 1)
  assert.equal(plain.unpricedModels[0].modelID, "sub")
  assert.equal(estimateTokenCosts(records, [], undefined, { fallbackPrices: quota }).unpricedRecords, 0)
  assert.equal(estimateTokenCosts(records, [{ providerID: "provider-a", modelID: "sub", inputPerMillion: 1, outputPerMillion: 1, currency: "USD", source: "fixture", asOf: 100 }], undefined, { fallbackPrices: quota }).apiEquivalentFallback!.pricedRecords, 0)
})

test("a repeated frozen cost matches the first and picks the tier of its own record", () => {
  const price = (tierSize: number | null, input: number): CatalogPrice => ({ tierSize, input, output: 0, cacheRead: 0, cacheWrite: 0 })
  const apiPrice = { recordedAt: 100, source: "catalog" as const, prices: [price(null, 1), price(1_000, 2), price(null, 0)] }
  const small = { ...row("small", "model-a", null, { input: 1_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }), apiPrice }
  const large = { ...row("large", "model-a", null, { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }), apiPrice }
  for (const [record, total] of [[small, 0.001], [large, 2], [small, 0.001]] as const) {
    assert.equal(frozenApiCost(record)?.total, total)
    assert.deepEqual(frozenApiCost(record), frozenApiCost(structuredClone(record)))
  }
})

test("frozen cost leaves bad counts, overflow and unidentified rows unpriced", () => {
  const frozen = (record: ReturnType<typeof row>, inputRate = 1) => frozenApiCost({
    ...record,
    apiPrice: { recordedAt: 100, source: "catalog", prices: [{ tierSize: null, input: inputRate, output: 1, cacheRead: 1, cacheWrite: 1 }] },
  })
  const unpriced = {
    currency: "USD", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0,
    pricedRecords: 0, unpricedRecords: 1, partialRecords: 0, cacheUnpricedRecords: 0,
  }
  const known = (tokens: number) => ({ ...unpriced, pricedTokens: 0, unpricedTokens: tokens, unknownTokenRecords: 0 })
  const use = (input: number, output: number, cacheRead = 0) => ({ input, output, reasoning: 0, cacheRead, cacheWrite: 0 })

  assert.deepEqual(frozen(row("negative", "model-a", null, use(-1, 5))), known(4))
  assert.deepEqual(frozen(row("fraction", "model-a", null, use(1.5, 5.5))), known(7))
  assert.deepEqual(frozen(row("unsafe", "model-a", null, use(2 ** 53, 0))), { ...unpriced, unknownTokenRecords: 1 })
  assert.deepEqual(frozen(row("overflow", "model-a", null, use(2_000_000, 0)), Number.MAX_VALUE), known(2_000_000))
  assert.deepEqual(frozen(row("unidentified", null, null, use(10, 5, 100))), known(15))
})

test("reasoning is billed at the output rate on every pricing path, and token totals stay input + output", () => {
  const usage = { input: 1_000_000, output: 1_000_000, reasoning: 2_000_000, cacheRead: 0, cacheWrite: 0 }
  const rows: CatalogPrice[] = [{ tierSize: null, input: 1, output: 10, cacheRead: 0, cacheWrite: 0 }]
  const prices = new Map([["provider-a/model-a", rows]])
  const record = row("thinking", "model-a", null, usage)

  const catalog = estimateTokenCosts([record], [], prices)
  assert.equal(catalog.currencies[0].estimatedAmount, 31)
  assert.equal(catalog.pricedTokens, 2_000_000)

  const component = estimateComponentCosts([record], [], prices).get("provider-a/model-a")
  assert.equal(component?.output, 30)
  assert.equal(component?.total, 31)

  const configured = estimateTokenCosts([record], [{
    providerID: "provider-a", modelID: "model-a", inputPerMillion: 0, outputPerMillion: 2,
    currency: "USD", source: "fixture", asOf: 100,
  }])
  assert.equal(configured.currencies[0].estimatedAmount, 6)

  const fallback = estimateTokenCosts([record], [], undefined, { fallbackPrices: prices })
  assert.equal(fallback.apiEquivalentFallback?.estimatedAmount, 31)

  // A retained row priced before reasoning counted is corrected when read.
  const frozen = frozenApiCost({ ...record, apiPrice: { recordedAt: 100, source: "catalog", prices: rows } })
  assert.equal(frozen?.output, 30)
  assert.equal(frozen?.total, 31)
  assert.equal(frozen?.pricedTokens, 2_000_000)

  const [budget] = evaluateTokenBudgets(
    [{ id: "usd", dimension: "project", limitUSD: 20, windowMs: 1_000 }], [record], 100, "project", { prices },
  )
  assert.equal(budget.usedUSD, 31)
  assert.equal(budget.limitReached, true)
  assert.equal(budget.observedTokens, 2_000_000)
})

test("an all-zero catalog row is unpriced, while a configured zero rate is a real price", () => {
  const zero = pricesFromModels([{ providerID: "provider-a", modelID: "model-a", cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }])
  const record = row("free", "model-a", null, counts(1_000))

  const catalog = estimateTokenCosts([record], [], zero)
  assert.deepEqual(catalog.currencies, [])
  assert.equal(catalog.unpricedRecords, 1)
  assert.equal(estimateComponentCosts([record], [], zero).get("provider-a/model-a")?.pricedRecords, 0)
  assert.equal(frozenApiCost({ ...record, apiPrice: { recordedAt: 100, source: "catalog", prices: zero.get("provider-a/model-a")! } })?.pricedRecords, 0)

  const equivalent = new Map<string, CatalogPrice[]>([["provider-a/model-a", [{ tierSize: null, input: 1_000, output: 0, cacheRead: 0, cacheWrite: 0 }]]])
  assert.equal(estimateTokenCosts([record], [], zero, { fallbackPrices: equivalent }).apiEquivalentFallback?.estimatedAmount, 1)
  assert.equal(estimateTokenCosts([record], [], zero, { fallbackPrices: zero }).unpricedRecords, 1)

  const configured = estimateTokenCosts([record], [{
    providerID: "provider-a", modelID: "model-a", inputPerMillion: 0, outputPerMillion: 0,
    currency: "USD", source: "fixture", asOf: 100,
  }], zero)
  assert.equal(configured.pricedRecords, 1)
  assert.equal(configured.currencies[0].estimatedAmount, 0)
})

test("cache writes count toward the price tier, which starts above its size", () => {
  const prices = new Map<string, CatalogPrice[]>([["provider-a/model-a", [
    { tierSize: null, input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
    { tierSize: 200_000, input: 2, output: 0, cacheRead: 0, cacheWrite: 0 },
  ]]])
  const at = (cacheWrite: number) => estimateTokenCosts(
    [row("prompt", "model-a", null, { ...counts(100_000), cacheWrite })], [], prices,
  ).currencies[0].estimatedAmount
  assert.equal(at(100_000), 0.1)
  assert.equal(at(100_001), 0.2)
})
