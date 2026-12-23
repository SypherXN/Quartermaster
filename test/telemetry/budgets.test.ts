import assert from "node:assert/strict"
import test from "node:test"
import type { TokenRateConfig } from "../../src/config.ts"
import { evaluateTokenBudgets } from "../../src/telemetry/budgets.ts"
import type { TokenTelemetryRecord } from "../../src/telemetry/types.ts"

const usdRate = (overrides: Partial<TokenRateConfig> = {}): TokenRateConfig => ({
  providerID: "provider-a",
  modelID: "model-a",
  inputPerMillion: 1_000_000,
  outputPerMillion: 0,
  currency: "USD",
  source: "test",
  asOf: 0,
  ...overrides,
})

const uncachedCounts = { input: 10, output: 5, reasoning: 2, cacheRead: 0, cacheWrite: 0 }

const baseRecord = (overrides: Partial<TokenTelemetryRecord> = {}): TokenTelemetryRecord => ({
  hostContractVersion: "2.0.18",
  hostEventID: "event",
  sourceEvent: "session.step.ended",
  hostSessionID: "session",
  hostMessageID: "message",
  hostProjectID: "project-a",
  parentSessionID: null,
  hostAgentID: null,
  providerID: "provider-a",
  modelID: "model-a",
  variant: null,
  completedAt: 9_500,
  counts: { ...uncachedCounts, cacheRead: 3, cacheWrite: 4 },
  usageStatus: "reported",
  ...overrides,
  partial: overrides.partial ?? false,
})

test("no configured budgets produce no readings", () => {
  assert.deepEqual(evaluateTokenBudgets(undefined, [baseRecord()], 10_000, "project-a"), [])
  assert.deepEqual(evaluateTokenBudgets([], [baseRecord()], 10_000, "project-a"), [])
})

test("fixed rolling windows reset and overlapping dimensions stay independent", () => {
  const budgets = [
    { id: "project", dimension: "project" as const, limitTokens: 100, windowMs: 1_000 },
    { id: "model", dimension: "model" as const, target: "provider-a/model-a", limitTokens: 50, windowMs: 3_000 },
  ]
  const records = [
    baseRecord({ hostEventID: "a", completedAt: 9_500 }),
    baseRecord({ hostEventID: "b", modelID: "model-b", completedAt: 9_500 }),
    baseRecord({ hostEventID: "old", completedAt: 8_000 }),
    baseRecord({ hostEventID: "other-project", hostProjectID: "project-b" }),
  ]

  const current = evaluateTokenBudgets(budgets, records, 10_000, "project-a")
  assert.deepEqual(current.map(({ observedTokens, limitReached }) => ({ observedTokens, limitReached })), [
    { observedTokens: 30, limitReached: false },
    { observedTokens: 30, limitReached: false },
  ])

  const later = evaluateTokenBudgets(budgets, records, 12_501, "project-a")
  assert.deepEqual(later.map(({ observedTokens }) => observedTokens), [0, 0])
})

test("every budget dimension is scoped to one project and unresolved rows are unknown", () => {
  const budgets = [
    { id: "project", dimension: "project" as const, limitTokens: 100, windowMs: 10_000 },
    { id: "provider", dimension: "provider" as const, target: "provider-a", limitTokens: 100, windowMs: 10_000 },
    { id: "model", dimension: "model" as const, target: "provider-a/model-a", limitTokens: 100, windowMs: 10_000 },
  ]
  const records = [
    baseRecord({ hostEventID: "current" }),
    baseRecord({ hostEventID: "unresolved", hostProjectID: null }),
    baseRecord({ hostEventID: "unresolved-other-provider", hostProjectID: null, providerID: "provider-b" }),
    baseRecord({ hostEventID: "other", hostProjectID: "project-b" }),
  ]
  const readings = evaluateTokenBudgets(budgets, records, 10_000, "project-a")
  assert.deepEqual(readings.map(({ observedTokens, unknownRecords }) => ({ observedTokens, unknownRecords })), [
    { observedTokens: 15, unknownRecords: 2 },
    { observedTokens: 15, unknownRecords: 1 },
    { observedTokens: 15, unknownRecords: 1 },
  ])
})

test("unknown dimensions and missing counts never imply remaining capacity", () => {
  const budgets = [
    { id: "project", dimension: "project" as const, limitTokens: 100, windowMs: 10_000 },
    { id: "provider", dimension: "provider" as const, target: "provider-a", limitTokens: 100, windowMs: 10_000 },
    { id: "plugin", dimension: "plugin" as const, target: "consumer", limitTokens: 100, windowMs: 10_000 },
  ]
  const records = [
    baseRecord({ hostEventID: "known" }),
    baseRecord({ hostEventID: "missing-counts", counts: null, usageStatus: "missing" }),
    baseRecord({ hostEventID: "unknown-owner", hostProjectID: null, providerID: null, modelID: null }),
  ]
  const readings = evaluateTokenBudgets(budgets, records, 10_000, "project-a")

  assert.deepEqual(readings.map(({ observedTokens, unknownRecords, limitReached }) => ({
    observedTokens,
    unknownRecords,
    limitReached,
  })), [
    { observedTokens: 15, unknownRecords: 2, limitReached: false },
    { observedTokens: 15, unknownRecords: 2, limitReached: false },
    { observedTokens: 0, unknownRecords: 3, limitReached: false },
  ])
  for (const reading of readings) {
    assert.equal(reading.complete, false)
    assert.equal(reading.remainingTokens, null)
  }
})

test("observed usage can prove a limit was reached", () => {
  const [reading] = evaluateTokenBudgets(
    [{ id: "project", dimension: "project", limitTokens: 15, windowMs: 1_000 }],
    [baseRecord()],
    10_000,
    "project-a",
  )
  assert.equal(reading.observedTokens, 15)
  assert.equal(reading.limitReached, true)
})

test("invalid token counts remain unknown instead of reducing usage", () => {
  const [reading] = evaluateTokenBudgets(
    [{ id: "project", dimension: "project", limitTokens: 100, windowMs: 1_000 }],
    [
      baseRecord({ counts: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }),
      baseRecord({ hostEventID: "negative", counts: { input: -100, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }),
      baseRecord({ hostEventID: "fractional", counts: { input: 1.5, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }),
    ],
    10_000,
    "project-a",
  )
  assert.equal(reading.observedTokens, 15)
  assert.equal(reading.unknownRecords, 2)
})

test("calendar windows reset at timezone-aware month and week boundaries", () => {
  const monthNow = Date.parse("2024-04-15T12:00:00Z")
  const [month] = evaluateTokenBudgets(
    [{
      id: "month",
      dimension: "project",
      limitTokens: 100,
      calendarWindow: { unit: "month", timeZone: "UTC" },
    }],
    [
      baseRecord({ hostEventID: "march", completedAt: Date.parse("2024-03-31T23:59:59.999Z") }),
      baseRecord({ hostEventID: "april", completedAt: Date.parse("2024-04-01T00:00:00Z") }),
    ],
    monthNow,
    "project-a",
  )
  assert.equal(month.windowStart, Date.parse("2024-04-01T00:00:00Z"))
  assert.equal(month.observedTokens, 15)

  const weekNow = Date.parse("2024-04-10T12:00:00Z")
  const [week] = evaluateTokenBudgets(
    [{
      id: "week",
      dimension: "project",
      limitTokens: 100,
      calendarWindow: { unit: "week", timeZone: "UTC" },
    }],
    [
      baseRecord({ hostEventID: "sunday", completedAt: Date.parse("2024-04-07T23:59:59.999Z") }),
      baseRecord({ hostEventID: "monday", completedAt: Date.parse("2024-04-08T00:00:00Z") }),
    ],
    weekNow,
    "project-a",
  )
  assert.equal(week.windowStart, Date.parse("2024-04-08T00:00:00Z"))
  assert.equal(week.observedTokens, 15)
})

test("calendar day window uses local midnight across daylight-saving change", () => {
  const now = Date.parse("2024-03-10T16:00:00Z")
  const [reading] = evaluateTokenBudgets(
    [{
      id: "new-york-day",
      dimension: "project",
      limitTokens: 100,
      calendarWindow: { unit: "day", timeZone: "America/New_York" },
    }],
    [
      baseRecord({ hostEventID: "before-midnight", completedAt: Date.parse("2024-03-10T04:59:59.999Z") }),
      baseRecord({ hostEventID: "at-midnight", completedAt: Date.parse("2024-03-10T05:00:00Z") }),
    ],
    now,
    "project-a",
  )
  assert.equal(reading.windowStart, Date.parse("2024-03-10T05:00:00Z"))
  assert.equal(reading.observedTokens, 15)
})

test("USD cap reached and not reached from priced window usage", () => {
  const budgets = [{ id: "project", dimension: "project" as const, limitUSD: 9.5, windowMs: 10_000 }]
  const pricing = { rates: [usdRate()] }
  const records = [baseRecord({ counts: uncachedCounts })]

  const [belowCap] = evaluateTokenBudgets(
    [{ ...budgets[0], limitUSD: 10.5 }],
    records,
    10_000,
    "project-a",
    pricing,
  )
  assert.equal(belowCap.usedUSD, 10)
  assert.equal(belowCap.costUnknown, false)
  assert.equal(belowCap.costComplete, true)
  assert.equal(belowCap.limitReached, false)
  assert.equal(belowCap.remainingUSD, 0.5)

  const [atCap] = evaluateTokenBudgets(budgets, records, 10_000, "project-a", pricing)
  assert.equal(atCap.usedUSD, 10)
  assert.equal(atCap.limitReached, true)
  assert.equal(atCap.remainingUSD, 0)
})

test("cache usage without config rates keeps the USD lower bound, even at the cap or at zero", () => {
  for (const { limitUSD, usedUSD, limitReached } of [
    { limitUSD: 10.5, usedUSD: 10, limitReached: false },
    { limitUSD: 10, usedUSD: 10, limitReached: true },
    { limitUSD: 10, usedUSD: 0, limitReached: false },
  ]) {
    const [reading] = evaluateTokenBudgets(
      [{ id: "project", dimension: "project", limitUSD, windowMs: 10_000 }],
      [baseRecord()],
      10_000,
      "project-a",
      { rates: [usdRate({ inputPerMillion: usedUSD === 0 ? 0 : 1_000_000 })] },
    )
    assert.equal(reading.usedUSD, usedUSD)
    assert.equal(reading.costUnknown, true)
    assert.equal(reading.costComplete, false)
    assert.equal(reading.remainingUSD, null)
    assert.equal(reading.limitReached, limitReached)
  }
})

test("unattributed rows never add USD spend but make coverage incomplete", () => {
  // At 1_000_000 USD per million input tokens, one input token costs $1.
  const definite = baseRecord({
    hostEventID: "definite", counts: { input: 2, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  })
  const unattributed = baseRecord({
    hostEventID: "unattributed", hostProjectID: null,
    counts: { input: 100, output: 0, reasoning: 0, cacheRead: 5, cacheWrite: 0 },
  })
  const unattributedPriced = baseRecord({
    hostEventID: "unattributed-priced", hostProjectID: null,
    counts: { input: 100, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  })
  for (const { limitUSD, limitReached, extra } of [
    { limitUSD: 50, limitReached: false, extra: unattributed },
    { limitUSD: 50, limitReached: false, extra: unattributedPriced },
    { limitUSD: 2, limitReached: true, extra: unattributed },
  ]) {
    const [reading] = evaluateTokenBudgets(
      [{ id: "project", dimension: "project", limitUSD, windowMs: 10_000 }],
      [definite, extra],
      10_000,
      "project-a",
      { rates: [usdRate()] },
    )
    assert.equal(reading.usedUSD, 2)
    assert.equal(reading.unknownRecords, 1)
    assert.equal(reading.costUnknown, true)
    assert.equal(reading.costComplete, false)
    assert.equal(reading.remainingUSD, null)
    assert.equal(reading.limitReached, limitReached)
  }

  const [onlyUnattributed] = evaluateTokenBudgets(
    [{ id: "project", dimension: "project", limitUSD: 50, windowMs: 10_000 }],
    [unattributed],
    10_000,
    "project-a",
    { rates: [usdRate()] },
  )
  assert.equal(onlyUnattributed.usedUSD, null)
  assert.equal(onlyUnattributed.costUnknown, true)
  assert.equal(onlyUnattributed.limitReached, false)

  const [tokenOnly] = evaluateTokenBudgets(
    [{ id: "project", dimension: "project", limitTokens: 1_000, windowMs: 10_000 }],
    [definite, unattributed],
    10_000,
    "project-a",
    { rates: [usdRate()] },
  )
  assert.equal(tokenOnly.costUnknown, false)
  assert.equal(tokenOnly.observedTokens, 2)
})

test("partial USD coverage reports costUnknown while keeping the known spend", () => {
  const pricing = { rates: [usdRate()] }
  const [reading] = evaluateTokenBudgets(
    [{ id: "project", dimension: "project", limitUSD: 100, windowMs: 10_000 }],
    [
      baseRecord({ counts: uncachedCounts }),
      baseRecord({ hostEventID: "unpriced", providerID: "provider-z", modelID: "model-z" }),
    ],
    10_000,
    "project-a",
    pricing,
  )
  assert.equal(reading.usedUSD, 10)
  assert.equal(reading.costUnknown, true)
  assert.equal(reading.costComplete, false)
  assert.equal(reading.remainingUSD, null)
  assert.equal(reading.limitReached, false)
})

test("mixed-currency windows leave usedUSD null and costUnknown", () => {
  const pricing = {
    rates: [
      usdRate(),
      usdRate({ providerID: "provider-b", modelID: "model-b", currency: "EUR" }),
    ],
  }
  const [reading] = evaluateTokenBudgets(
    [{ id: "project", dimension: "project", limitUSD: 100, windowMs: 10_000 }],
    [
      baseRecord(),
      baseRecord({
        hostEventID: "eur",
        providerID: "provider-b",
        modelID: "model-b",
        counts: { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    ],
    10_000,
    "project-a",
    pricing,
  )
  assert.equal(reading.usedUSD, null)
  assert.equal(reading.costUnknown, true)
  assert.equal(reading.limitReached, false)
})
