import assert from "node:assert/strict"
import test from "node:test"
import type { TokenBudgetConfig, TokenRateConfig } from "../../src/config.ts"
import { TokenBudgetGate } from "../../src/telemetry/budget-gate.ts"
import { pricesFromModels } from "../../src/telemetry/prices.ts"
import type { TokenTelemetryRecord } from "../../src/telemetry/types.ts"

const usdRate: TokenRateConfig = {
  providerID: "provider-a",
  modelID: "model-a",
  inputPerMillion: 1_000_000,
  outputPerMillion: 0,
  currency: "USD",
  source: "test",
  asOf: 0,
}

const uncachedCounts = { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }

const record = (overrides: Partial<TokenTelemetryRecord> = {}): TokenTelemetryRecord => ({
  hostContractVersion: "2.0.18",
  hostEventID: "event",
  sourceEvent: "session.step.ended",
  hostSessionID: "session",
  hostMessageID: "message",
  hostProjectID: "project-a",
  parentSessionID: null,
  hostAgentID: null,
  providerID: null,
  modelID: null,
  variant: null,
  completedAt: 9_500,
  counts: uncachedCounts,
  usageStatus: "reported",
  ...overrides,
  partial: overrides.partial ?? false,
})

const budget = (overrides: Partial<TokenBudgetConfig> = {}): TokenBudgetConfig => ({
  id: "project-day",
  dimension: "project",
  mode: "advisory",
  limitTokens: 15,
  windowMs: 1_000,
  ...overrides,
})

test("budget reloads only when an advisory appears or clears, including from price changes", async (t) => {
  let now = 10_000
  t.mock.method(Date, "now", () => now)
  const row = record()
  const gate = new TokenBudgetGate([budget()], "project-a", [row])
  now++
  assert.equal(await gate.refresh([row, { ...row, hostEventID: "next" }]), false)
  now += 1_000
  assert.equal(await gate.refresh([row]), true)
  assert.equal(await gate.refresh([row]), false)

  now = 10_000
  const pricedRow = record({ providerID: "provider-a", modelID: "model-a" })
  const costGate = new TokenBudgetGate([budget({ limitTokens: undefined, limitUSD: 5 })], "project-a", [pricedRow])
  assert.equal(await costGate.refresh([pricedRow], { rates: [usdRate] }), true)
  assert.equal(await costGate.refresh([pricedRow], { rates: [usdRate] }), false)
})

test("advisory budgets report reached limits and unknown usage at a fixed time", () => {
  const gate = new TokenBudgetGate(
    [budget()],
    "project-a",
    [record(), record({ hostEventID: "unknown", counts: null, usageStatus: "missing" })],
  )

  assert.deepEqual(gate.reasons(10_000).map(({ code, observedTokens, unknownRecords }) => ({
    code,
    observedTokens,
    unknownRecords,
  })), [
    { code: "budget-limit-reached", observedTokens: 15, unknownRecords: 1 },
    { code: "budget-usage-unknown", observedTokens: 15, unknownRecords: 1 },
  ])
})

test("gate budgets scope every dimension to the active project and count unresolved rows as unknown", () => {
  const rows = [
    record({ hostEventID: "current", providerID: "provider-a", modelID: "model-a" }),
    record({
      hostEventID: "unresolved", hostProjectID: null, providerID: "provider-a", modelID: "model-a",
      counts: { ...uncachedCounts, input: 100, output: 0 },
    }),
    record({
      hostEventID: "other", hostProjectID: "project-b", providerID: "provider-a", modelID: "model-a",
      counts: { ...uncachedCounts, input: 1_000, output: 0 },
    }),
  ]
  const gate = new TokenBudgetGate([
    budget({ id: "provider", dimension: "provider", target: "provider-a", limitTokens: 1_000 }),
    budget({ id: "model", dimension: "model", target: "provider-a/model-a", limitTokens: 1_000 }),
  ], "project-a", rows)
  const reasons = gate.reasons(10_000)
  assert.deepEqual(reasons.map(({ id, code }) => [id, code]), [
    ["provider", "budget-usage-unknown"],
    ["model", "budget-usage-unknown"],
  ])
  for (const reason of reasons) {
    assert.equal(reason.observedTokens, 15)
    assert.equal(reason.unknownRecords, 1)
  }
})

test("strict budgets report unsupported enforcement without claiming or applying a cap", () => {
  const gate = new TokenBudgetGate([budget({ mode: "strict", limitTokens: 100 })], "project-a", [record()])
  const first = gate.reasons(10_000)
  const second = gate.reasons(10_000)

  assert.deepEqual(first, second)
  assert.equal(first.length, 1)
  assert.equal(first[0].code, "cannot-guarantee-hard-cap")
  assert.equal(first[0].observedTokens, 15)
  assert.equal(first[0].remainingTokens, null)
  assert.equal(first[0].complete, false)
})

test("below-limit known usage and disabled budgets produce no warnings", () => {
  assert.deepEqual(
    new TokenBudgetGate([budget({ limitTokens: 100 })], "project-a", [record()]).reasons(10_000),
    [],
  )
  assert.deepEqual(new TokenBudgetGate(undefined, "project-a", [record()]).reasons(10_000), [])
})

test("USD budgets emit cost reached and cost unknown reasons", () => {
  const pricing = { rates: [usdRate] }
  const reached = new TokenBudgetGate(
    [budget({ limitTokens: undefined, limitUSD: 9.5 })],
    "project-a",
    [record({ providerID: "provider-a", modelID: "model-a" })],
    pricing,
  )
  assert.deepEqual(reached.reasons(10_000).map(({ code }) => code), ["budget-cost-reached"])

  const unknown = new TokenBudgetGate(
    [budget({ limitTokens: undefined, limitUSD: 100 })],
    "project-a",
    [record({ providerID: "provider-a", modelID: "model-a", counts: null, usageStatus: "missing" })],
    pricing,
  )
  assert.deepEqual(unknown.reasons(10_000).map(({ code }) => code), [
    "budget-cost-unknown",
    "budget-usage-unknown",
  ])
})

test("USD budgets warn when only some usage is priced", () => {
  const gate = new TokenBudgetGate(
    [budget({ limitTokens: undefined, limitUSD: 100 })],
    "project-a",
    [
      record({ providerID: "provider-a", modelID: "model-a" }),
      record({ hostEventID: "unpriced", providerID: "provider-z", modelID: "model-z" }),
    ],
    { rates: [usdRate] },
  )
  assert.deepEqual(gate.reasons(10_000).map(({ code }) => code), ["budget-cost-unknown"])
})

test("unattributed rows warn about cost without tripping the cap, and definite spend can still reach it", () => {
  const rows = [
    record({ hostEventID: "definite", providerID: "provider-a", modelID: "model-a", counts: { ...uncachedCounts, input: 2, output: 0 } }),
    record({
      hostEventID: "unattributed", hostProjectID: null, providerID: "provider-a", modelID: "model-a",
      counts: { ...uncachedCounts, input: 100, output: 0, cacheRead: 5 },
    }),
  ]
  const gate = new TokenBudgetGate(
    [
      budget({ id: "below", limitTokens: undefined, limitUSD: 50 }),
      budget({ id: "at", limitTokens: undefined, limitUSD: 2 }),
    ],
    "project-a",
    rows,
    { rates: [usdRate] },
  )
  assert.deepEqual(gate.reasons(10_000).map(({ id, code }) => [id, code]), [
    ["below", "budget-cost-unknown"],
    ["below", "budget-usage-unknown"],
    ["at", "budget-cost-reached"],
    ["at", "budget-cost-unknown"],
    ["at", "budget-usage-unknown"],
  ])
})

test("unpriced cache usage warns for USD budgets and can still prove the limit was reached", () => {
  const prices = pricesFromModels([{
    providerID: "provider-a", modelID: "model-a", cost: [{ input: 1_000_000, output: 0 }],
  }])
  const gate = new TokenBudgetGate(
    [
      budget({ id: "below", limitTokens: undefined, limitUSD: 11 }),
      budget({ id: "at", limitTokens: undefined, limitUSD: 10 }),
      budget({ id: "tokens-only", limitTokens: 15 }),
    ],
    "project-a",
    [record({ providerID: "provider-a", modelID: "model-a", counts: { ...uncachedCounts, cacheRead: 1 } })],
    { prices },
  )
  assert.deepEqual(gate.reasons(10_000).map(({ id, code }) => [id, code]), [
    ["below", "budget-cost-unknown"],
    ["at", "budget-cost-reached"],
    ["at", "budget-cost-unknown"],
    ["tokens-only", "budget-limit-reached"],
  ])
})
