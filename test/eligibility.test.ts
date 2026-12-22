import assert from "node:assert/strict"
import test from "node:test"
import type { ModelRef } from "../src/config.ts"
import {
  bankedResetsBehind, buildQuotaEligibility, moduleUsageDecision, quotaClocks, quotaExpiringBankedReset, quotaFreshHeadroom, quotaGroupKey, quotaMonthlyDeficit,
  quotaPaces, quotaProtectedPaces,
} from "../src/eligibility.ts"
import { QuotaEstimates } from "../src/quota-estimates.ts"
import { modelKey, selectModel } from "../src/select.ts"
import type { UsageReadResult, UsageSnapshot, UsageSource, UsageSourceID, UsageWindow } from "../src/usage.ts"
import { normalizeUsageSnapshot } from "../src/usage.ts"

/** A reading that carries a snapshot, so tests can read and adjust it without narrowing. */
type UsageOk = Extract<UsageReadResult, { status: "ok" }>

// A fresh observation clock for the fixture helpers. Eligibility now reads
// freshness at the routing clock, so a source built without an explicit time must
// be current relative to the default `Date.now()`.
const CHECKED_AT = Date.now()

const registry: ModelRef[] = [
  { providerID: "opencode-go", modelID: "paid-one" },
  { providerID: "opencode-go", modelID: "paid-two" },
  { providerID: "opencode-go", modelID: "free-model" },
  { providerID: "openai", modelID: "codex-model" },
  { providerID: "ollama", modelID: "local-model" },
]

function source(availability: UsageSource["availability"], nextAvailableAt: number | null = null): UsageSource {
  return {
    authenticated: true,
    checkedAt: CHECKED_AT,
    stale: false,
    error: null,
    windows: availability === "limited"
      ? [{ name: "week", usedPercent: 100, state: "rate-limited", resetsAt: nextAvailableAt, resetEstimated: true }]
      : availability === "available"
        ? [{ name: "week", usedPercent: 20, state: "ok", resetsAt: nextAvailableAt }]
        : [{ name: "week", usedPercent: null, state: "unknown", resetsAt: null }],
    nextAvailableAt,
    availability,
  }
}

function usage(go: UsageSource["availability"], codex: UsageSource["availability"], nextAvailableAt: number | null = null): UsageOk {
  return {
    status: "ok",
    snapshot: {
      updatedAt: CHECKED_AT,
      sources: {
        go: source(go, nextAvailableAt),
        codex: source(codex),
        cursor: source("unknown"),
      } satisfies UsageSnapshot["sources"],
    },
  }
}

function withGoWindows(windows: UsageSource["windows"], stale = false): UsageOk {
  return {
    status: "ok",
    snapshot: {
      updatedAt: 1_000,
      sources: {
        go: { ...source("available"), stale, windows },
        codex: source("available"),
        cursor: source("unknown"),
      } satisfies UsageSnapshot["sources"],
    },
  }
}

test("pace is limited by the tightest window, and finished ones stop constraining", () => {
  const minute = 60_000
  const at = CHECKED_AT
  const reading = withGoWindows([
    // Roomy short window: 96% left over 40 minutes, so 2.4% a minute.
    { name: "rolling", usedPercent: 4, state: "ok", resetsAt: at + 40 * minute },
    // The weekly window is nearly spent with two days to go: 1% over 2880 minutes.
    { name: "weekly", usedPercent: 99, state: "ok", resetsAt: at + 2 * 24 * 60 * minute },
    // Already reset: it constrains nothing.
    { name: "monthly", usedPercent: 60, state: "ok", resetsAt: at },
  ])
  const pace = quotaPaces({ "opencode-go": "go", openai: "codex" }, reading, at)
  const go = pace({ providerID: "opencode-go", modelID: "paid-one" })

  assert.ok(Math.abs((go as number) - 1 / (2 * 24 * 60)) < 1e-9)
  // A stale source and an untracked provider have no pace, so they sort last.
  const stale = withGoWindows([{ name: "weekly", usedPercent: 10, state: "ok", resetsAt: at + 60 * minute }], true)
  assert.equal(quotaPaces({ openai: "go" }, stale, at)({ providerID: "openai", modelID: "codex-model" }), undefined)
  assert.equal(pace({ providerID: "ollama", modelID: "local-model" }), undefined)
})

test("headroom ignores window length and skips past resets", () => {
  const minute = 60_000
  const at = 1_000 * minute
  const week = 7 * 24 * 60
  const sources = { "opencode-go": "go" }
  const model = { providerID: "opencode-go", modelID: "paid-one" }
  const headroomOf = (resetsAt: number, name: string) => quotaFreshHeadroom(
    sources,
    readingAt(at, { go: freshSourceAt(at, [{ name, usedPercent: 24, state: "ok", resetsAt }]) }),
    at,
  )(model)

  assert.equal(headroomOf(at + 30 * 24 * 60 * minute, "monthly"), 76)
  assert.equal(headroomOf(at + week * minute, "weekly"), 76)
  const windows: UsageWindow[] = [
    { name: "5h", usedPercent: 70, state: "ok", resetsAt: at + 4 * 60 * minute },
    { name: "7d", usedPercent: 40, state: "ok", resetsAt: at + 5 * 24 * 60 * minute },
    { name: "past", usedPercent: 99, state: "ok", resetsAt: at - minute },
  ]
  assert.equal(quotaFreshHeadroom(sources, readingAt(at, { go: freshSourceAt(at, windows) }), at)(model), 30)
  assert.equal(quotaFreshHeadroom(sources, readingAt(at, { go: freshSourceAt(at, [windows[2]]) }), at)(model), undefined)
  assert.equal(quotaFreshHeadroom(sources, readingAt(at, { go: freshSourceAt(at, windows, { stale: true }) }), at)(model), undefined)
})

test("a window with no reset clock still contributes its headroom", () => {
  const at = 1_000 * 60_000
  const sources = { "google-agy-acp": "antigravity" }
  const model = { providerID: "google-agy-acp", modelID: "claude-sonnet-5-5-medium" }
  const clockless = (windows: UsageWindow[]) =>
    quotaFreshHeadroom(sources, readingAt(at, { antigravity: freshSourceAt(at, windows) }), at)(model)

  // No boundary to reason about, but the spend is known: the tightest window
  // still bounds the weight, so the model is not treated as unreadable.
  assert.equal(clockless([
    { name: "claude_gpt_5h", usedPercent: 0, state: "ok", resetsAt: null },
    { name: "claude_gpt_weekly", usedPercent: 20, state: "ok", resetsAt: null },
  ]), 80)
  // A stale percentage still constrains nothing, and an unreadable one says nothing.
  assert.equal(clockless([{ name: "claude_gpt_5h", usedPercent: 20, state: "ok", resetsAt: at - 60_000 }]), undefined)
  assert.equal(clockless([{ name: "claude_gpt_5h", usedPercent: null, state: "unknown", resetsAt: null }]), undefined)
})

test("the monthly reserve line ramps from 50% at a week to 100% at the reset", () => {
  const hour = 60 * 60_000
  const at = 1_000 * hour
  const sources = { "opencode-go": "go" }
  const model = { providerID: "opencode-go", modelID: "paid-one" }
  const deficitAt = (hours: number, usedPercent: number) => quotaMonthlyDeficit(
    sources,
    readingAt(at, { go: freshSourceAt(at, [{ name: "monthly", usedPercent, state: "ok", resetsAt: at + hours * hour }]) }),
    at,
  )(model)

  // Spent nothing: the deficit is the whole required line.
  assert.equal(deficitAt(500, 0), 50, "well before the last week the monthly must already be at 50%")
  assert.equal(deficitAt(168, 0), 50, "a week to go still requires 50%")
  assert.ok(Math.abs((deficitAt(84, 0) as number) - 75) < 1e-9, "halfway through the last week requires 75%")
  assert.ok((deficitAt(1 / 60, 0) as number) > 99.9, "at the reset the whole allowance is required")
  // At or above the line is on schedule, not unknown.
  assert.equal(deficitAt(500, 60), 0)
  assert.equal(deficitAt(84, 90), 0)
})

test("the monthly deficit shares the headroom evidence rules and skips other windows", () => {
  const hour = 60 * 60_000
  const at = 1_000 * hour
  const sources = { "opencode-go": "go" }
  const model = { providerID: "opencode-go", modelID: "paid-one" }
  const readingOf = (windows: UsageWindow[], over: Partial<UsageSource> = {}) =>
    readingAt(at, { go: freshSourceAt(at, windows, over) })
  const behind: UsageWindow = { name: "monthly", usedPercent: 30, state: "ok", resetsAt: at + 500 * hour }

  assert.equal(quotaMonthlyDeficit(sources, readingOf([behind]), at)(model), 20)
  // A past reset or another window name is skipped, so it adds no boost (a counted
  // window at 30% would owe ~50 points). The source itself still has fresh evidence.
  assert.equal(quotaMonthlyDeficit(sources, readingOf([{ ...behind, resetsAt: at - hour }]), at)(model), 0)
  assert.equal(quotaMonthlyDeficit(sources, readingOf([{ ...behind, name: "weekly" }]), at)(model), 0)
  // Malformed percentages are dropped, not ranked as NaN.
  for (const usedPercent of [Number.NaN, Number.POSITIVE_INFINITY, -1, 101]) {
    assert.equal(
      quotaMonthlyDeficit(sources, readingOf([{ ...behind, usedPercent }]), at)(model),
      0,
      String(usedPercent),
    )
  }
  // No monthly window at all means no boost, but the provider still has evidence.
  assert.equal(
    quotaMonthlyDeficit(sources, readingOf([{ name: "weekly", usedPercent: 10, state: "ok", resetsAt: at + hour }]), at)(model),
    0,
  )
  // Freshness and staleness gates mirror quotaFreshHeadroom.
  for (const over of [
    { stale: true },
    { authenticated: false },
    { error: "authentication failed" },
    { checkedAt: at - 6 * 60_000 },
    { checkedAt: at + 60_000 },
  ]) {
    const reading = readingAt(at, { go: freshSourceAt(at, [behind], over) })
    assert.equal(quotaMonthlyDeficit(sources, reading, at)(model), undefined, JSON.stringify(over))
    assert.equal(quotaFreshHeadroom(sources, reading, at)(model), undefined, JSON.stringify(over))
  }
  // An untracked provider and a failed read report nothing.
  assert.equal(quotaMonthlyDeficit({ openai: "codex" }, readingOf([behind]), at)(model), undefined)
  assert.equal(
    quotaMonthlyDeficit(sources, { status: "unavailable", reason: "timeout" }, at)(model),
    undefined,
  )
})

test("a usable window keeps its headroom; only a full window or a reported limit blocks", () => {
  const eligible = (windows: UsageSource["windows"], stale = false) =>
    buildQuotaEligibility(registry, { "opencode-go": "go", openai: "codex" }, ["opencode-go/free-model"], withGoWindows(windows, stale))
      .get(modelKey(registry[0]))?.status

  // Near the cap is still usable: the remaining percentage points are spendable.
  assert.equal(eligible([{ name: "weekly", usedPercent: 90, state: "ok", resetsAt: null }]), "available")
  assert.equal(eligible([{ name: "weekly", usedPercent: 95, state: "ok", resetsAt: null }]), "available")
  assert.equal(eligible([{ name: "weekly", usedPercent: 99.9, state: "ok", resetsAt: null }]), "available")
  assert.equal(eligible([{ name: "weekly", usedPercent: 40, state: "ok", resetsAt: null }]), "available")
  assert.equal(eligible([{ name: "weekly", usedPercent: 100, state: "ok", resetsAt: null }]), "limited")
  assert.equal(eligible([{ name: "weekly", usedPercent: 100.5, state: "ok", resetsAt: null }]), "limited")
  // A provider that reports a limit or a rate-limited window blocks at any percentage.
  assert.equal(eligible([{ name: "weekly", usedPercent: 5, state: "rate-limited", resetsAt: null }]), "limited")
  const providerLimited = withGoWindows([{ name: "weekly", usedPercent: 20, state: "ok", resetsAt: null }])
  providerLimited.snapshot.sources.go.availability = "limited"
  assert.equal(
    buildQuotaEligibility(registry, { "opencode-go": "go", openai: "codex" }, [], providerLimited)
      .get(modelKey(registry[0]))?.status,
    "limited",
  )
  // Old evidence must never block, whatever the window says.
  assert.equal(eligible([{ name: "weekly", usedPercent: 100, state: "rate-limited", resetsAt: null }], true), "available")

  // The module gate reads the same ceiling.
  const decision = (windows: UsageSource["windows"]) =>
    moduleUsageDecision(registry[0], { "opencode-go": "go" }, [], withGoWindows(windows))
  assert.deepEqual(decision([{ name: "weekly", usedPercent: 99.9, state: "ok", resetsAt: null }]), { quota: "available" })
  assert.deepEqual(decision([{ name: "weekly", usedPercent: 100, state: "ok", resetsAt: null }]), { quota: "limited", skip: "limited" })
})

test("a limited shared source excludes every mapped model except explicit exemptions", () => {
  const eligibility = buildQuotaEligibility(
    registry,
    { "opencode-go": "go", openai: "codex" },
    ["opencode-go/free-model"],
    usage("limited", "unknown"),
  )

  assert.equal(eligibility.get(modelKey(registry[0]))?.status, "limited")
  assert.equal(eligibility.get(modelKey(registry[1]))?.status, "limited")
  assert.equal(eligibility.get(modelKey(registry[2]))?.status, "available")
  // codex is "unknown" in this snapshot: an unreadable window means no headroom
  // evidence, not a block -- only fresh evidence of a limit blocks.
  assert.equal(eligibility.get(modelKey(registry[3]))?.status, "available")
  assert.equal(eligibility.get(modelKey(registry[4]))?.status, "available")

  const selection = selectModel(registry.slice(0, 2), registry, eligibility, 1_000)
  assert.equal(selection.status, "no-eligible")
  if (selection.status === "no-eligible") {
    assert.deepEqual(selection.skipped.map(({ reason }) => reason.code), ["limited", "limited"])
  }
})

test("unmapped toString providers stay available; explicit mappings still apply", () => {
  const model: ModelRef = { providerID: "toString", modelID: "model" }
  const snapshots: (UsageReadResult | undefined)[] = [
    undefined,
    { status: "unavailable", reason: "rpc-error" },
    usage("limited", "unknown"),
  ]
  for (const snapshot of snapshots) {
    const eligibility = buildQuotaEligibility([model], {}, [], snapshot)
    assert.equal(eligibility.get(modelKey(model))?.status, "available")
  }
  const mapped = buildQuotaEligibility([model], { toString: "go" }, [], usage("limited", "unknown"))
  assert.equal(mapped.get(modelKey(model))?.status, "limited")
})

test("estimated reset does not unblock a source, but a fresh available status does", () => {
  const limited = buildQuotaEligibility(registry, { "opencode-go": "go" }, [], usage("limited", "available", 500))
  assert.equal(limited.get(modelKey(registry[0]))?.status, "limited")

  const recovered = buildQuotaEligibility(registry, { "opencode-go": "go" }, [], usage("available", "available", 500))
  assert.equal(recovered.get(modelKey(registry[0]))?.status, "available")
})

test("missing usage status leaves mapped providers available, not blocked", () => {
  const eligibility = buildQuotaEligibility(registry, { "opencode-go": "go" }, [], {
    status: "unavailable",
    reason: "rpc-error",
  })
  assert.equal(eligibility.get(modelKey(registry[0]))?.status, "available")
  assert.equal(eligibility.get(modelKey(registry[4]))?.status, "available")

  // Unusable usage must not block a plan: the mapped model is selectable.
  const selection = selectModel([registry[0]], registry, eligibility, 1_000)
  assert.equal(selection.status, "selected")
})

test("stale usage (limit no longer fresh) does not block, a fresh limit still does", () => {
  const iso = (ms: number) => new Date(ms).toISOString()
  const rawSource = (checkedAt: string, availability: string, state: string, usedPercent: number) => ({
    authenticated: true,
    checkedAt,
    stale: false,
    error: null,
    windows: [{ name: "week", usedPercent, state, resetsAt: null }],
    nextAvailableAt: null,
    availability,
  })
  const raw = {
    schemaVersion: 1,
    updatedAt: iso(Date.now()),
    models: { go: {} },
    sources: {
      // checkedAt 6 minutes ago: past the 5-minute freshness window -> not fresh.
      go: rawSource(iso(Date.now() - 6 * 60_000), "limited", "rate-limited", 100),
      codex: rawSource(iso(Date.now()), "available", "ok", 20),
      cursor: rawSource(iso(Date.now()), "available", "ok", 20),
    },
  }
  const stale = normalizeUsageSnapshot(raw)
  assert.equal(stale.status, "ok")
  if (stale.status === "ok") assert.equal(stale.snapshot.sources.go.availability, "unknown")

  const staleEligibility = buildQuotaEligibility([registry[0]], { "opencode-go": "go" }, [], stale)
  assert.equal(staleEligibility.get(modelKey(registry[0]))?.status, "available")
  assert.equal(selectModel([registry[0]], registry, staleEligibility, 1_000).status, "selected")

  const freshEligibility = buildQuotaEligibility([registry[0]], { "opencode-go": "go" }, [], usage("limited", "available"))
  const blocked = selectModel([registry[0]], registry, freshEligibility, 1_000)
  assert.equal(blocked.status, "no-eligible")
  if (blocked.status === "no-eligible") {
    assert.deepEqual(blocked.skipped.map(({ reason }) => reason.code), ["limited"])
  }
})

const MINUTE = 60_000

function freshSourceAt(at: number, windows: UsageWindow[], over: Partial<UsageSource> = {}): UsageSource {
  return {
    authenticated: true, checkedAt: at, stale: false, error: null, windows,
    nextAvailableAt: null, availability: "available", ...over,
  }
}

function readingAt(at: number, sources: Partial<Record<UsageSourceID, UsageSource>>): UsageOk {
  const empty = freshSourceAt(at, [])
  return {
    status: "ok",
    snapshot: {
      updatedAt: at,
      sources: {
        go: sources.go ?? empty,
        codex: sources.codex ?? empty,
        cursor: sources.cursor ?? empty,
        ...(sources.antigravity ? { antigravity: sources.antigravity } : {}),
        ...(sources["claude-agent"] ? { "claude-agent": sources["claude-agent"] } : {}),
      },
    },
  }
}

/** History observed at each sample's own clock, for the given current window. */
function historyFor(
  sourceID: UsageSourceID,
  window: UsageWindow,
  samples: Array<{ at: number; percent: number }>,
): QuotaEstimates {
  const estimates = new QuotaEstimates()
  for (const sample of samples) {
    const observed = { ...window, usedPercent: sample.percent }
    estimates.observe(readingAt(sample.at, {
      [sourceID]: freshSourceAt(sample.at, [observed]),
    } as Partial<Record<UsageSourceID, UsageSource>>), sample.at)
  }
  return estimates
}

test("window protection lowers a risky provider despite a healthy short window", () => {
  const at = 1_000 * MINUTE
  const riskyWindows: UsageWindow[] = [
    { name: "5h", usedPercent: 40, state: "ok", resetsAt: at + 240 * MINUTE },
    // 80% used with one hour left, but the observed trend says it empties in 20 minutes.
    { name: "weekly", usedPercent: 80, state: "ok", resetsAt: at + 60 * MINUTE },
  ]
  const safeWindows: UsageWindow[] = [
    { name: "5h", usedPercent: 40, state: "ok", resetsAt: at + 300 * MINUTE },
    { name: "weekly", usedPercent: 10, state: "ok", resetsAt: at + 600 * MINUTE },
  ]
  const reading = readingAt(at, { go: freshSourceAt(at, riskyWindows), codex: freshSourceAt(at, safeWindows) })
  const estimates = historyFor("go", riskyWindows[1], [
    { at: at - 15 * MINUTE, percent: 65 },
    { at, percent: 80 },
  ])
  const sources = { "opencode-go": "go", openai: "codex" }
  const risky = { providerID: "opencode-go", modelID: "risky" }
  const safe = { providerID: "openai", modelID: "safe" }

  assert.ok(Math.abs((quotaPaces(sources, reading, at)(risky) ?? 0) - 0.25) < 1e-9)
  assert.ok((quotaPaces(sources, reading, at)(risky) ?? 0) > (quotaPaces(sources, reading, at)(safe) ?? 0),
    "ordinary pace prefers the risky provider")
  const protectedPace = quotaProtectedPaces(sources, reading, estimates, at)
  assert.ok(Math.abs((protectedPace(risky) ?? 0) - 0.25 / 3) < 1e-9, `saw ${protectedPace(risky)}`)
  assert.ok((protectedPace(risky) ?? 0) < (protectedPace(safe) ?? 0), "protection flips the ranking")
})

test("window protection is neutral for reset-first, missing and guessed forecasts", () => {
  const at = 1_000 * MINUTE
  const window: UsageWindow = { name: "weekly", usedPercent: 40, state: "ok", resetsAt: at + 60 * MINUTE }
  const sources = { "opencode-go": "go" }
  const model = { providerID: "opencode-go", modelID: "model" }
  const reading = readingAt(at, { go: freshSourceAt(at, [window]) })
  const base = quotaPaces(sources, reading, at)(model)

  // 40% used with an hour left needs 1%/min to exhaust; this 0.67%/min trend
  // reaches the cutoff after the reset, so there is no penalty.
  const resetFirst = historyFor("go", window, [
    { at: at - 15 * MINUTE, percent: 30 },
    { at, percent: 40 },
  ])
  assert.equal(quotaProtectedPaces(sources, reading, resetFirst, at)(model), base)

  // No history at all keeps ordinary pace.
  assert.equal(quotaProtectedPaces(sources, reading, new QuotaEstimates(), at)(model), base)

  // A guessed reset cannot bound the ratio, even with a steep observed trend.
  const guessed: UsageWindow = { ...window, resetEstimated: true }
  const guessedReading = readingAt(at, { go: freshSourceAt(at, [guessed]) })
  const guessedHistory = historyFor("go", guessed, [
    { at: at - 15 * MINUTE, percent: 0 },
    { at, percent: 90 },
  ])
  assert.equal(
    quotaProtectedPaces(sources, guessedReading, guessedHistory, at)(model),
    quotaPaces(sources, guessedReading, at)(model),
  )

  // A window that already reset constrains nothing and never penalizes.
  const past: UsageWindow = { name: "daily", usedPercent: 99, state: "ok", resetsAt: at }
  const mixed = readingAt(at, { go: freshSourceAt(at, [past, window]) })
  assert.equal(quotaProtectedPaces(sources, mixed, resetFirst, at)(model), quotaPaces(sources, mixed, at)(model))
})

test("window protection only trusts fresh authenticated observations", () => {  const at = 1_000 * MINUTE
  const window: UsageWindow = { name: "weekly", usedPercent: 80, state: "ok", resetsAt: at + 60 * MINUTE }
  const sources = { "opencode-go": "go" }
  const model = { providerID: "opencode-go", modelID: "model" }
  const estimates = historyFor("go", window, [
    { at: at - 15 * MINUTE, percent: 65 },
    { at, percent: 80 },
  ])
  for (const over of [
    { stale: true },
    { authenticated: false },
    { error: "authentication failed" },
    { checkedAt: at - 6 * MINUTE },
    { checkedAt: at + MINUTE },
  ]) {
    const reading = readingAt(at, { go: freshSourceAt(at, [window], over) })
    assert.equal(quotaProtectedPaces(sources, reading, estimates, at)(model), undefined, JSON.stringify(over))
    assert.equal(quotaFreshHeadroom(sources, reading, at)(model), undefined, JSON.stringify(over))
  }

  // All quota strategies demand a fresh observation within the TTL, even when stale is false.
  const old = readingAt(at, { go: freshSourceAt(at - 6 * MINUTE, [window]) })
  assert.equal(quotaFreshHeadroom(sources, old, at)(model), undefined)
  assert.equal(quotaPaces(sources, old, at)(model), undefined)

  // Aged stale: false evidence loses to fresh evidence in plain pace.
  const mixedFreshness = readingAt(at, {
    go: freshSourceAt(at - 6 * MINUTE, [{ name: "block", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE }]),
    codex: freshSourceAt(at, [{ name: "block", usedPercent: 80, state: "ok", resetsAt: at + 60 * MINUTE }]),
  })
  const mixedPace = quotaPaces({ "opencode-go": "go", openai: "codex" }, mixedFreshness, at)
  assert.equal(mixedPace({ providerID: "opencode-go", modelID: "go-model" }), undefined)
  assert.equal(mixedPace({ providerID: "openai", modelID: "codex-model" }), (100 - 80) / 60)
})

test("the evidence strategies drop malformed numeric windows instead of ranking NaN", () => {
  const at = 1_000 * MINUTE
  const sources = { "opencode-go": "go" }
  const model = { providerID: "opencode-go", modelID: "model" }
  const broken: UsageWindow[] = [
    { name: "nan-percent", usedPercent: Number.NaN, state: "ok", resetsAt: at + 60 * MINUTE },
    { name: "infinite-percent", usedPercent: Number.POSITIVE_INFINITY, state: "ok", resetsAt: at + 60 * MINUTE },
    { name: "negative", usedPercent: -10, state: "ok", resetsAt: at + 60 * MINUTE },
    { name: "over", usedPercent: 140, state: "ok", resetsAt: at + 60 * MINUTE },
    { name: "nan-reset", usedPercent: 40, state: "ok", resetsAt: Number.NaN },
    { name: "infinite-reset", usedPercent: 40, state: "ok", resetsAt: Number.POSITIVE_INFINITY },
  ]
  const onlyBroken = readingAt(at, { go: freshSourceAt(at, broken) })
  assert.equal(quotaFreshHeadroom(sources, onlyBroken, at)(model), undefined)
  assert.equal(quotaProtectedPaces(sources, onlyBroken, new QuotaEstimates(), at)(model), undefined)

  // One valid window contributes on its own; the malformed ones never drag it
  // to NaN or below zero.
  const mixed = readingAt(at, {
    go: freshSourceAt(at, [...broken, { name: "valid", usedPercent: 20, state: "ok", resetsAt: at + 60 * MINUTE }]),
  })
  assert.equal(quotaFreshHeadroom(sources, mixed, at)(model), 80)
  assert.equal(quotaProtectedPaces(sources, mixed, new QuotaEstimates(), at)(model), 80 / 60)
})

test("window families isolate independent buckets on multi-family sources", () => {
  const at = 1_000 * MINUTE
  const sources = { "google-agy-acp": "antigravity" }
  const gemini: ModelRef = { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }
  const claude: ModelRef = { providerID: "google-agy-acp", modelID: "claude-opus-5-5" }
  const gpt: ModelRef = { providerID: "google-agy-acp", modelID: "gpt-5.4" }
  const unmatched: ModelRef = { providerID: "google-agy-acp", modelID: "llama-4-maverick" }
  const acpRegistry = [gemini, claude, gpt, unmatched]

  const acpReading = (over: { gemini5h?: number; geminiWeekly?: number; claude5h?: number; claudeWeekly?: number }): UsageOk => {
    const windows: UsageWindow[] = [
      { name: "gemini_5h", usedPercent: over.gemini5h ?? 1.28, state: (over.gemini5h ?? 0) >= 100 ? "rate-limited" : "ok", resetsAt: at + 4 * 60 * MINUTE },
      { name: "gemini_weekly", usedPercent: over.geminiWeekly ?? 1.07, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE },
      { name: "claude_gpt_5h", usedPercent: over.claude5h ?? 6.66, state: (over.claude5h ?? 0) >= 100 ? "rate-limited" : "ok", resetsAt: at + 2 * 60 * MINUTE },
      { name: "claude_gpt_weekly", usedPercent: over.claudeWeekly ?? 3.33, state: "ok", resetsAt: at + 5 * 24 * 60 * MINUTE },
    ]
    const availability = windows.some((window) => window.state === "rate-limited") ? "limited" : "available"
    return readingAt(at, { antigravity: freshSourceAt(at, windows, { availability }) })
  }

  // The aggregate says "limited" when Claude/GPT is full, but Gemini still has room.
  const claudeFull = acpReading({ gemini5h: 10, geminiWeekly: 1.07, claude5h: 100, claudeWeekly: 50 })
  const claudeFullEligibility = buildQuotaEligibility(acpRegistry, sources, [], claudeFull, at)
  assert.equal(claudeFullEligibility.get(modelKey(gemini))?.status, "available")
  assert.equal(claudeFullEligibility.get(modelKey(claude))?.status, "limited")
  assert.equal(claudeFullEligibility.get(modelKey(gpt))?.status, "limited")
  assert.equal(claudeFullEligibility.get(modelKey(unmatched))?.status, "limited")
  assert.deepEqual(moduleUsageDecision(gemini, sources, [], claudeFull), { quota: "available" })
  assert.deepEqual(moduleUsageDecision(claude, sources, [], claudeFull), { quota: "limited", skip: "limited" })

  assert.equal(quotaFreshHeadroom(sources, claudeFull, at)(gemini), 90)
  // Only an ok window contributes headroom now (F2): the rate-limited claude_gpt_5h
  // no longer forces 0, so the ok claude_gpt_weekly (50% left) bounds it. The model
  // is still "limited" above, so selectModel never routes to it.
  assert.equal(quotaFreshHeadroom(sources, claudeFull, at)(claude), 50)
  assert.equal(quotaFreshHeadroom(sources, claudeFull, at)(gpt), 50)
  assert.equal(quotaFreshHeadroom(sources, claudeFull, at)(unmatched), 50)
  assert.equal(quotaClocks(sources, claudeFull, at)(gemini)?.resetsAt, at + 4 * 60 * MINUTE)
  assert.equal(quotaClocks(sources, claudeFull, at)(claude)?.resetsAt, at + 2 * 60 * MINUTE)

  // Mirror case: Gemini 5h at 100% blocks only Gemini (and unmatched fallback).
  const geminiFull = acpReading({ gemini5h: 100, geminiWeekly: 20, claude5h: 6.66, claudeWeekly: 3.33 })
  const geminiFullEligibility = buildQuotaEligibility(acpRegistry, sources, [], geminiFull, at)
  assert.equal(geminiFullEligibility.get(modelKey(gemini))?.status, "limited")
  assert.equal(geminiFullEligibility.get(modelKey(claude))?.status, "available")
  assert.equal(geminiFullEligibility.get(modelKey(gpt))?.status, "available")
  assert.equal(geminiFullEligibility.get(modelKey(unmatched))?.status, "limited")
  assert.equal(quotaFreshHeadroom(sources, geminiFull, at)(claude), 100 - 6.66)

  // Unmatched model falls back to all windows (min across them).
  const mixed = acpReading({ gemini5h: 10, geminiWeekly: 5, claude5h: 40, claudeWeekly: 20 })
  assert.equal(quotaFreshHeadroom(sources, mixed, at)(gemini), 90)
  assert.equal(quotaFreshHeadroom(sources, mixed, at)(claude), 60)
  assert.equal(quotaFreshHeadroom(sources, mixed, at)(unmatched), 60)

  // Window protection on one family does not penalize the other family.
  const riskyClaude = acpReading({ gemini5h: 10, geminiWeekly: 10, claude5h: 80, claudeWeekly: 10 })
  const estimates = historyFor("antigravity", riskyClaude.snapshot.sources.antigravity!.windows[2], [
    { at: at - 15 * MINUTE, percent: 65 },
    { at, percent: 80 },
  ])
  const protectedPace = quotaProtectedPaces(sources, riskyClaude, estimates, at)
  assert.equal(protectedPace(gemini), quotaPaces(sources, riskyClaude, at)(gemini))
  assert.ok((protectedPace(claude) ?? 0) < (quotaPaces(sources, riskyClaude, at)(claude) ?? 0))

  const unknownGemini = acpReading({ claude5h: 100 })
  unknownGemini.snapshot.sources.antigravity!.windows[0].state = "unknown"
  assert.deepEqual(moduleUsageDecision(gemini, sources, [], unknownGemini), { quota: "unknown", skip: "usage-unavailable" })
})

test("an unreadable window gives no headroom but never blocks or disappears from selection", () => {
  const at = 1_000 * MINUTE
  const sources = { "opencode-go": "go" }
  const model = { providerID: "opencode-go", modelID: "paid-one" }
  const reading = readingAt(at, {
    go: freshSourceAt(at, [{ name: "weekly", usedPercent: null, state: "unknown", resetsAt: null }], {
      availability: "unknown",
    }),
  })

  // The window cannot bound anything, so there is no headroom or pace to rank on.
  assert.equal(quotaFreshHeadroom(sources, reading, at)(model), undefined)
  assert.equal(quotaProtectedPaces(sources, reading, new QuotaEstimates(), at)(model), undefined)
  // ... but plan eligibility stays available (no fresh limit evidence); the module
  // gate intentionally remains conservative.
  assert.equal(buildQuotaEligibility([model], sources, [], reading, at).get(modelKey(model))?.status, "available")
  assert.deepEqual(moduleUsageDecision(model, sources, [], reading), { quota: "unknown", skip: "usage-unavailable" })

  // state unknown with a percentage is still no evidence; at 100% the limit wins.
  const partial = readingAt(at, {
    go: freshSourceAt(at, [{ name: "weekly", usedPercent: 10, state: "unknown", resetsAt: at + 60 * MINUTE }], { availability: "unknown" }),
  })
  assert.equal(quotaFreshHeadroom(sources, partial, at)(model), undefined)
  assert.equal(buildQuotaEligibility([model], sources, [], partial, at).get(modelKey(model))?.status, "available")
  const full = readingAt(at, {
    go: freshSourceAt(at, [{ name: "weekly", usedPercent: 100, state: "unknown", resetsAt: at + 60 * MINUTE }], { availability: "unknown" }),
  })
  assert.equal(buildQuotaEligibility([model], sources, [], full, at).get(modelKey(model))?.status, "limited")

  // End to end: the unreadable provider is ranked last, not skipped, and a plan
  // holding only it still selects it.
  const healthy: ModelRef = { providerID: "openai", modelID: "codex-model" }
  const both = readingAt(at, {
    go: reading.snapshot.sources.go,
    codex: freshSourceAt(at, [{ name: "weekly", usedPercent: 20, state: "ok", resetsAt: at + 60 * MINUTE }]),
  })
  const bothSources = { "opencode-go": "go", openai: "codex" }
  const eligibility = buildQuotaEligibility([model, healthy], bothSources, [], both, at)
  const headroom = quotaFreshHeadroom(bothSources, both, at)
  assert.equal(headroom(model), undefined)
  assert.equal(headroom(healthy), 80)
  assert.equal(selectModel([healthy, model], [model, healthy], eligibility, at).status, "selected")
  const only = selectModel([model], [model, healthy], eligibility, at)
  assert.equal(only.status, "selected")
  if (only.status === "selected") assert.equal(only.model.modelID, "paid-one")

  // A fully rate-limited window must stay limited, not unknown.
  const limitedReading = readingAt(at, {
    go: freshSourceAt(at, [{ name: "weekly", usedPercent: 100, state: "rate-limited", resetsAt: at + 60 * MINUTE }], {
      availability: "limited",
    }),
  })
  assert.equal(buildQuotaEligibility([model], sources, [], limitedReading, at).get(modelKey(model))?.status, "limited")
})

test("an ok window still bounds headroom when a matched window is unreadable", () => {
  const at = 1_000 * MINUTE
  const sources = { "opencode-go": "go" }
  const model = { providerID: "opencode-go", modelID: "paid-one" }
  const reading = readingAt(at, {
    go: freshSourceAt(at, [
      { name: "rolling", usedPercent: null, state: "unknown", resetsAt: null },
      { name: "weekly", usedPercent: 40, state: "ok", resetsAt: at + 120 * MINUTE },
    ], { availability: "unknown" }),
  })

  // The ok window bounds the figure; the unreadable one is not treated as empty.
  assert.equal(quotaFreshHeadroom(sources, reading, at)(model), 60)
  assert.equal(quotaProtectedPaces(sources, reading, new QuotaEstimates(), at)(model), 60 / 120)
  assert.equal(buildQuotaEligibility([model], sources, [], reading, at).get(modelKey(model))?.status, "available")
})

test("an unreadable sibling family does not affect a healthy family", () => {
  const at = 1_000 * MINUTE
  const sources = { "google-agy-acp": "antigravity" }
  const gemini: ModelRef = { providerID: "google-agy-acp", modelID: "gemini-4-neon" }
  const claude: ModelRef = { providerID: "google-agy-acp", modelID: "claude-opus-5-5" }
  const reading = readingAt(at, {
    antigravity: freshSourceAt(at, [
      { name: "gemini_weekly", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE },
      { name: "claude_gpt_weekly", usedPercent: null, state: "unknown", resetsAt: null },
    ], { availability: "unknown" }),
  })
  const eligibility = buildQuotaEligibility([gemini, claude], sources, [], reading, at)

  // Family scoping keeps the unknown claude_gpt window out of Gemini's decision.
  assert.equal(eligibility.get(modelKey(gemini))?.status, "available")
  assert.equal(quotaFreshHeadroom(sources, reading, at)(gemini), 90)
  // The claude family's own window is unreadable: no headroom, but not blocked.
  assert.equal(eligibility.get(modelKey(claude))?.status, "available")
  assert.equal(quotaFreshHeadroom(sources, reading, at)(claude), undefined)
})

test("module routing distinguishes an unreadable sibling from an explicit unknown source", () => {
  const at = 1_000 * MINUTE
  const checkedAt = new Date(at).toISOString()
  const base = { authenticated: true, checkedAt, stale: false, error: null, nextAvailableAt: null, availability: "available" }
  const empty = { ...base, windows: [] }
  const raw = {
    schemaVersion: 1, updatedAt: checkedAt, models: { go: {} },
    sources: {
      go: empty, codex: empty, cursor: empty,
      antigravity: { ...base, windows: [
        { name: "gemini_5h", usedPercent: 10, state: "ok", resetsAt: null },
        { name: "claude_gpt_weekly", usedPercent: 20, state: "ok", resetsAt: null },
        { name: "claude_gpt_5h", usedPercent: null, state: "unknown", resetsAt: null },
      ] },
    },
  }
  const reading = normalizeUsageSnapshot(raw, at)
  assert.equal(reading.status, "ok")
  assert.equal(reading.snapshot.sources.antigravity?.availability, "unknown")
  const decide = (modelID: string, snapshot: UsageReadResult = reading) => moduleUsageDecision(
    { providerID: "google-agy-acp", modelID }, { "google-agy-acp": "antigravity" }, [], snapshot,
  )
  assert.deepEqual(decide("gemini-4-neon"), { quota: "available" })
  const unavailable = { quota: "unknown", skip: "usage-unavailable" }
  assert.deepEqual(decide("claude-opus-5-5"), unavailable)
  assert.deepEqual(decide("unmatched-model"), unavailable)

  const antigravity = raw.sources.antigravity
  const explicitUnknown = normalizeUsageSnapshot({
    ...raw,
    sources: { ...raw.sources, antigravity: {
      ...base, availability: "unknown",
      windows: antigravity.windows.map((window) => ({ ...window, state: "ok", usedPercent: 10 })),
    } },
  }, at)
  assert.equal(explicitUnknown.status, "ok")
  assert.equal(explicitUnknown.snapshot.sources.antigravity?.availability, "unknown")
  assert.deepEqual(decide("gemini-4-neon", explicitUnknown), unavailable)
})

test("monthly reserve deficits are computed per quota family", () => {
  const at = 1_000 * MINUTE
  const resetsAt = at + 168 * 60 * MINUTE
  const reading = readingAt(at, {
    antigravity: freshSourceAt(at, [
      { name: "gemini_monthly", usedPercent: 10, state: "ok", resetsAt },
      { name: "claude_gpt_monthly", usedPercent: 30, state: "ok", resetsAt },
    ]),
  })
  const deficit = quotaMonthlyDeficit({ "google-agy-acp": "antigravity" }, reading, at)
  assert.equal(deficit({ providerID: "google-agy-acp", modelID: "gemini-4-neon" }), 40)
  assert.equal(deficit({ providerID: "google-agy-acp", modelID: "claude-opus-5-5" }), 20)
})

test("window families are case-insensitive and leave non-family sources unchanged", () => {
  const at = 1_000 * MINUTE
  const openaiModel: ModelRef = { providerID: "openai", modelID: "GPT-5.4" }
  const openaiSources = { openai: "codex" }

  // Codex's primary and secondary tier labels aren't families; both windows apply.
  const codexReading = readingAt(at, {
    codex: freshSourceAt(at, [
      { name: "primary_5h", usedPercent: 100, state: "rate-limited", resetsAt: at + 60 * MINUTE },
      { name: "secondary_7d", usedPercent: 20, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE },
    ]),
  })
  assert.equal(buildQuotaEligibility([openaiModel], openaiSources, [], codexReading, at).get(modelKey(openaiModel))?.status, "limited")
  // Only the ok secondary_7d window contributes headroom now (F2); eligibility
  // above still marks the model limited on the rate-limited primary_5h window.
  assert.equal(quotaFreshHeadroom(openaiSources, codexReading, at)(openaiModel), 80)

  // Family matching is case-insensitive for both the window name and the model ID.
  const mixedCase: ModelRef = { providerID: "google-agy-acp", modelID: "GEMINI-4-NEON" }
  const caseReading = readingAt(at, {
    codex: freshSourceAt(at, [
      { name: "Gemini_5H", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
      { name: "CLAUDE_GPT_14D", usedPercent: 100, state: "rate-limited", resetsAt: at + 14 * 24 * 60 * MINUTE },
    ]),
  })
  assert.equal(
    buildQuotaEligibility([mixedCase, openaiModel], { "google-agy-acp": "codex", openai: "codex" }, [], caseReading, at)
      .get(modelKey(mixedCase))?.status,
    "available",
  )
  assert.equal(
    buildQuotaEligibility([mixedCase, openaiModel], { "google-agy-acp": "codex", openai: "codex" }, [], caseReading, at)
      .get(modelKey(openaiModel))?.status,
    "limited",
  )

  // Go rolling/weekly/monthly have 0 families -> behave exactly as before.
  const goModel: ModelRef = { providerID: "opencode-go", modelID: "weekly-model" }
  const goReading = readingAt(at, {
    go: freshSourceAt(at, [
      { name: "rolling", usedPercent: 100, state: "rate-limited", resetsAt: at + 60 * MINUTE },
      { name: "weekly", usedPercent: 5, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE },
      { name: "monthly", usedPercent: 10, state: "ok", resetsAt: at + 30 * 24 * 60 * MINUTE },
    ]),
  })
  assert.equal(buildQuotaEligibility([goModel], { "opencode-go": "go" }, [], goReading, at).get(modelKey(goModel))?.status, "limited")
  // Only ok windows contribute headroom now (F2): the rate-limited rolling window
  // is skipped, so the ok monthly (90% left) bounds it. Eligibility still limits it.
  assert.equal(quotaFreshHeadroom({ "opencode-go": "go" }, goReading, at)(goModel), 90)
})

test("quota groups split a multi-family source and leave single-family sources alone", () => {
  const at = 1_000 * MINUTE
  const model = (providerID: string, modelID: string): ModelRef => ({ providerID, modelID })
  const acpUsage = readingAt(at, {
    antigravity: freshSourceAt(at, [
      { name: "gemini_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
      { name: "gemini_weekly", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
      { name: "claude_gpt_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
    ]),
  })
  const acpGroup = quotaGroupKey({ "google-agy-acp": "antigravity" }, acpUsage)
  assert.equal(acpGroup(model("google-agy-acp", "gemini-4-neon-high")), "google-agy-acp:gemini")
  assert.equal(acpGroup(model("google-agy-acp", "claude-opus-5-5")), "google-agy-acp:claude_gpt")
  assert.equal(acpGroup(model("google-agy-acp", "gpt-5.4")), "google-agy-acp:claude_gpt")
  assert.equal(acpGroup(model("google-agy-acp", "llama-4-maverick")), "google-agy-acp")

  // No families, or no usable usage, keeps the plain provider ID.
  const codexUsage = readingAt(at, {
    codex: freshSourceAt(at, [
      { name: "primary_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
      { name: "secondary_7d", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
    ]),
  })
  const codexGroup = quotaGroupKey({ openai: "codex" }, codexUsage)
  assert.equal(codexGroup(model("openai", "gpt-5.4")), "openai")
  assert.equal(codexGroup(model("openai", "primary-model")), "openai")
  const goUsage = readingAt(at, {
    go: freshSourceAt(at, [{ name: "weekly", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE }]),
  })
  assert.equal(quotaGroupKey({ "opencode-go": "go" }, goUsage)(model("opencode-go", "paid-one")), "opencode-go")
  assert.equal(
    quotaGroupKey({ "claude-agent": "claude-agent" }, acpUsage)(model("claude-agent", "claude-opus-5-5")),
    "claude-agent",
    "an absent source falls back to the provider ID",
  )
  assert.equal(quotaGroupKey({ "google-agy-acp": "antigravity" }, undefined)(model("google-agy-acp", "gemini-4")), "google-agy-acp")
})

test("a single prefixed family stays isolated alongside provider-wide windows", () => {
  const at = 1_000 * MINUTE
  const sources = { "google-agy-acp": "antigravity" }
  const gemini: ModelRef = { providerID: "google-agy-acp", modelID: "gemini-4-neon" }
  const llama: ModelRef = { providerID: "google-agy-acp", modelID: "llama-4-maverick" }
  const reading = readingAt(at, {
    antigravity: freshSourceAt(at, [
      { name: "gemini_5h", usedPercent: 100, state: "ok", resetsAt: at + 60 * MINUTE },
      { name: "rolling", usedPercent: 20, state: "ok", resetsAt: at + 60 * MINUTE },
    ]),
  })
  const eligibility = buildQuotaEligibility([gemini, llama], sources, [], reading, at)
  // The prefixed window binds only the model that matches its family ...
  assert.equal(eligibility.get(modelKey(gemini))?.status, "limited")
  assert.equal(eligibility.get(modelKey(llama))?.status, "available")
  // ... while the provider-wide window still constrains both.
  assert.equal(quotaFreshHeadroom(sources, reading, at)(gemini), 0)
  assert.equal(quotaFreshHeadroom(sources, reading, at)(llama), 80)

  // The provider-wide window binds the matching model even when its own family
  // window is not exhausted.
  const providerFull = readingAt(at, {
    antigravity: freshSourceAt(at, [
      { name: "gemini_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
      { name: "rolling", usedPercent: 100, state: "ok", resetsAt: at + 60 * MINUTE },
    ]),
  })
  const providerFullEligibility = buildQuotaEligibility([gemini, llama], sources, [], providerFull, at)
  assert.equal(
    providerFullEligibility.get(modelKey(gemini))?.status,
    "limited",
    "the provider-wide window still constrains a matching model",
  )
  assert.equal(providerFullEligibility.get(modelKey(llama))?.status, "limited")

  // One family and no provider-wide window is still a single bucket: unchanged.
  const familyOnly = readingAt(at, {
    antigravity: freshSourceAt(at, [
      { name: "gemini_5h", usedPercent: 100, state: "ok", resetsAt: at + 60 * MINUTE },
    ]),
  })
  assert.equal(
    buildQuotaEligibility([gemini, llama], sources, [], familyOnly, at).get(modelKey(llama))?.status,
    "limited",
    "a single-family source with no provider-wide window keeps every window",
  )
})

test("reset-soonest ignores a window whose reset already passed", () => {
  const at = 1_000 * MINUTE
  const sources = { "opencode-go": "go" }
  const model: ModelRef = { providerID: "opencode-go", modelID: "paid-one" }
  const reading = readingAt(at, {
    go: freshSourceAt(at, [
      { name: "rolling", usedPercent: 95, state: "ok", resetsAt: at - 30 * MINUTE },
      { name: "weekly", usedPercent: 20, state: "ok", resetsAt: at + 60 * MINUTE },
    ]),
  })
  assert.equal(
    quotaClocks(sources, reading, at)(model)?.resetsAt,
    at + 60 * MINUTE,
    "the window that already reset is not the most urgent",
  )
  const allPast = readingAt(at, {
    go: freshSourceAt(at, [{ name: "rolling", usedPercent: 95, state: "ok", resetsAt: at - 30 * MINUTE }]),
  })
  assert.equal(
    quotaClocks(sources, allPast, at)(model),
    undefined,
    "a provider with only already-reset windows has no impending clock",
  )
  // A reset exactly at the clock is already due: ignored, never treated as soonest.
  const atBoundary = readingAt(at, {
    go: freshSourceAt(at, [
      { name: "rolling", usedPercent: 95, state: "ok", resetsAt: at },
      { name: "weekly", usedPercent: 20, state: "ok", resetsAt: at + 60 * MINUTE },
    ]),
  })
  assert.equal(quotaClocks(sources, atBoundary, at)(model)?.resetsAt, at + 60 * MINUTE)
  const onlyBoundary = readingAt(at, {
    go: freshSourceAt(at, [{ name: "rolling", usedPercent: 95, state: "ok", resetsAt: at }]),
  })
  assert.equal(quotaClocks(sources, onlyBoundary, at)(model), undefined, "resetsAt === now is already reset")
})

test("an aged observation stops blocking even when the snapshot still says stale:false", () => {
  const at = 1_000 * MINUTE
  const sources = { "opencode-go": "go" }
  const model: ModelRef = { providerID: "opencode-go", modelID: "paid-one" }
  const fresh = readingAt(at, {
    go: freshSourceAt(at, [{ name: "weekly", usedPercent: 100, state: "ok", resetsAt: at + 60 * MINUTE }]),
  })
  assert.equal(buildQuotaEligibility([model], sources, [], fresh, at).get(modelKey(model))?.status, "limited")
  // The snapshot's `stale` flag was frozen at read time. Past the five-minute
  // window the routing clock must treat the evidence as unusable, not keep blocking.
  const agedAt = at + 6 * MINUTE
  assert.equal(
    buildQuotaEligibility([model], sources, [], fresh, agedAt).get(modelKey(model))?.status,
    "available",
  )
  assert.equal(quotaClocks(sources, fresh, agedAt)(model), undefined, "an aged observation has no clock either")
})

test("Antigravity Gemini windows block just short of full and have no headroom there", () => {
  const at = 1_000 * MINUTE
  const sources = { "google-agy-acp": "antigravity" }
  const gemini: ModelRef = { providerID: "google-agy-acp", modelID: "gemini-4-neon" }
  const claude: ModelRef = { providerID: "google-agy-acp", modelID: "claude-opus-5-5" }
  const weekly = (percent: number): UsageWindow =>
    ({ name: "gemini_weekly", usedPercent: percent, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE })
  const reading = (windows: UsageWindow[]) => readingAt(at, { antigravity: freshSourceAt(at, windows) })
  const status = (windows: UsageWindow[], model: ModelRef = gemini) =>
    buildQuotaEligibility([gemini, claude], sources, [], reading(windows), at).get(modelKey(model))?.status

  assert.equal(status([weekly(99.49)]), "available")
  assert.equal(status([weekly(99.5)]), "limited")
  assert.equal(status([weekly(99.91)]), "limited")
  assert.equal(quotaFreshHeadroom(sources, reading([weekly(99.91)]), at)(gemini), 0)
  const nearFullHeadroom = quotaFreshHeadroom(sources, reading([weekly(99.49)]), at)(gemini)
  assert.ok(Math.abs((nearFullHeadroom ?? 0) - 0.51) < 1e-9)
  assert.deepEqual(moduleUsageDecision(gemini, sources, [], reading([weekly(99.91)])), { quota: "limited", skip: "limited" })

  // Only the Antigravity Gemini lane uses the near-full threshold.
  const claudeWindow: UsageWindow = { name: "claude_gpt_weekly", usedPercent: 99.91, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE }
  assert.equal(status([claudeWindow], claude), "available")
  const claudeHeadroom = quotaFreshHeadroom(sources, reading([claudeWindow]), at)(claude)
  assert.ok(Math.abs((claudeHeadroom ?? 0) - 0.09) < 1e-9)
  const other = { "opencode-go": "go" }
  const goModel: ModelRef = { providerID: "opencode-go", modelID: "paid-one" }
  const goReading = readingAt(at, {
    go: freshSourceAt(at, [{ name: "weekly", usedPercent: 99.91, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE }]),
  })
  assert.equal(buildQuotaEligibility([goModel], other, [], goReading, at).get(modelKey(goModel))?.status, "available")
  const codexGemini = readingAt(at, {
    codex: freshSourceAt(at, [{ name: "gemini_weekly", usedPercent: 99.91, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE }]),
  })
  assert.equal(
    buildQuotaEligibility([gemini], { "google-agy-acp": "codex" }, [], codexGemini, at).get(modelKey(gemini))?.status,
    "available",
    "the threshold is scoped to the Antigravity source, not the model or window name alone",
  )
  // Go, Codex and Claude at 99.9% keep the 100% ceiling.
  const otherModels: ModelRef[] = [
    { providerID: "opencode-go", modelID: "paid-one" },
    { providerID: "openai", modelID: "gpt-5.4" },
    { providerID: "claude-agent", modelID: "claude-opus-5-5" },
  ]
  const otherRead: UsageOk = {
    status: "ok",
    snapshot: {
      updatedAt: at,
      sources: {
        go: freshSourceAt(at, [{ name: "weekly", usedPercent: 99.9, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE }]),
        codex: freshSourceAt(at, [{ name: "secondary_7d", usedPercent: 99.9, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE }]),
        cursor: freshSourceAt(at, []),
        "claude-agent": freshSourceAt(at, [{ name: "weekly", usedPercent: 99.9, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE }]),
      },
    },
  }
  const otherSources = { "opencode-go": "go", openai: "codex", "claude-agent": "claude-agent" } as const
  const otherEligibility = buildQuotaEligibility(otherModels, otherSources, [], otherRead, at)
  for (const model of otherModels) {
    assert.equal(otherEligibility.get(modelKey(model))?.status, "available", `${model.providerID} at 99.9%`)
  }
})

test("quotaExpiringBankedReset matches only unambiguous, positive-count, in-horizon, fresh banked resets", () => {
  const at = 1_000 * MINUTE
  const horizon = 24 * 60 * MINUTE
  const sources = { "opencode-go": "go", openai: "codex" }
  const goOne: ModelRef = { providerID: "opencode-go", modelID: "paid-one" }
  const goTwo: ModelRef = { providerID: "opencode-go", modelID: "paid-two" }
  const codexModel: ModelRef = { providerID: "openai", modelID: "gpt-5.4" }
  const baseWindow: UsageWindow = { name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE }

  const read = readingAt(at, {
    go: {
      ...freshSourceAt(at, [baseWindow]),
      bankedResets: [
        // session, and weekly on a non-codex/claude-agent source, must be ignored even when expiring soon.
        { kind: "session", count: 2, expiresAt: at + 5 * MINUTE },
        { kind: "weekly", count: 2, expiresAt: at + 5 * MINUTE },
        // Invalid/non-qualifying edge cases.
        { kind: "model", model: "paid-one", count: 0, expiresAt: at + 10 * MINUTE },
        { kind: "model", model: "paid-one", count: 1, expiresAt: null },
        { kind: "model", model: "paid-one", count: 1, expiresAt: at },
        { kind: "model", model: "paid-one", count: 1, expiresAt: at - MINUTE },
        { kind: "model", model: "paid-one", count: 1, expiresAt: at + horizon + 1 },
        { kind: "model", model: "   ", count: 1, expiresAt: at + 10 * MINUTE },
        { kind: "model", count: 1, expiresAt: at + 10 * MINUTE },
        // Valid model-scoped matches: both bare modelID and providerID/modelID, soonest wins.
        { kind: "model", model: "paid-one", count: 1, expiresAt: at + 120 * MINUTE },
        { kind: "model", model: "opencode-go/paid-one", count: 1, expiresAt: at + 30 * MINUTE },
        // Exact horizon boundary qualifies.
        { kind: "model", model: "paid-two", count: 1, expiresAt: at + horizon },
      ],
    },
    codex: {
      ...freshSourceAt(at, [baseWindow]),
      bankedResets: [{ kind: "general", count: 1, expiresAt: at + 45 * MINUTE }],
    },
  })

  const lookup = quotaExpiringBankedReset(sources, [], read, horizon, at)
  assert.equal(lookup(goOne), at + 30 * MINUTE, "picks soonest qualifying model-scoped expiry")
  assert.equal(lookup(goTwo), at + horizon, "exact horizon boundary qualifies")
  assert.equal(lookup(codexModel), at + 45 * MINUTE, "source-wide general reset qualifies")

  // Quota-exempt model never receives a banked reset boost.
  assert.equal(quotaExpiringBankedReset(sources, ["opencode-go/paid-one"], read, horizon, at)(goOne), undefined)

  // Absent (unknown) and [] (none) yield undefined.
  const emptyRead = readingAt(at, {
    go: freshSourceAt(at, [baseWindow]),
    codex: { ...freshSourceAt(at, [baseWindow]), bankedResets: [] },
  })
  const emptyLookup = quotaExpiringBankedReset(sources, [], emptyRead, horizon, at)
  assert.equal(emptyLookup(goOne), undefined)
  assert.equal(emptyLookup(codexModel), undefined)

  // Aged/stale source and non-positive horizon yield undefined.
  assert.equal(quotaExpiringBankedReset(sources, [], read, horizon, at + 6 * MINUTE)(goOne), undefined)
  assert.equal(quotaExpiringBankedReset(sources, [], read, 0, at)(goOne), undefined)
  assert.equal(quotaExpiringBankedReset(sources, [], read, Number.NaN, at)(goOne), undefined)
})

test("quotaExpiringBankedReset honors weekly resets only on codex and claude-agent and ignores session", () => {
  const at = 1_000 * MINUTE
  const horizon = 24 * 60 * MINUTE
  const sources = { openai: "codex", "claude-agent": "claude-agent", "opencode-go": "go", "google-agy-acp": "antigravity" }
  const codexModel: ModelRef = { providerID: "openai", modelID: "gpt-5.4" }
  const claudeModel: ModelRef = { providerID: "claude-agent", modelID: "claude-opus-5-5" }
  const goModel: ModelRef = { providerID: "opencode-go", modelID: "paid-one" }
  const gemini: ModelRef = { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }
  const win: UsageWindow = { name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE }
  const weekly = (minutes: number) => [{ kind: "weekly" as const, count: 1, expiresAt: at + minutes * MINUTE }]
  const session = (minutes: number) => [{ kind: "session" as const, count: 1, expiresAt: at + minutes * MINUTE }]
  const read = readingAt(at, {
    codex: { ...freshSourceAt(at, [win]), bankedResets: weekly(30) },
    "claude-agent": { ...freshSourceAt(at, [win]), bankedResets: [...weekly(40), ...session(5)] },
    go: { ...freshSourceAt(at, [win]), bankedResets: [...weekly(10), ...session(5)] },
    antigravity: { ...freshSourceAt(at, [{ name: "gemini_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE }]), bankedResets: [...weekly(10), ...session(5)] },
  })
  const lookup = quotaExpiringBankedReset(sources, [], read, horizon, at)
  assert.equal(lookup(codexModel), at + 30 * MINUTE)
  assert.equal(lookup(claudeModel), at + 40 * MINUTE, "a sooner session reset is ignored on claude-agent")
  assert.equal(lookup(goModel), undefined, "weekly and session fail closed on other sources")
  assert.equal(lookup(gemini), undefined, "weekly and session fail closed on antigravity")
  // session alone never promotes: it only refreshes the 5h window.
  const sessionOnly = readingAt(at, {
    codex: { ...freshSourceAt(at, [win]), bankedResets: session(25) },
    "claude-agent": { ...freshSourceAt(at, [win]), bankedResets: session(15) },
    go: { ...freshSourceAt(at, [win]), bankedResets: session(5) },
    antigravity: { ...freshSourceAt(at, [{ name: "gemini_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE }]), bankedResets: session(5) },
  })
  const sessionLookup = quotaExpiringBankedReset(sources, [], sessionOnly, horizon, at)
  assert.equal(sessionLookup(codexModel), undefined, "session ignored on codex")
  assert.equal(sessionLookup(claudeModel), undefined, "session ignored on claude-agent")
  assert.equal(sessionLookup(goModel), undefined, "session ignored on go")
  assert.equal(sessionLookup(gemini), undefined, "session ignored on antigravity")
  assert.equal(quotaExpiringBankedReset(sources, ["openai/gpt-5.4"], read, horizon, at)(codexModel), undefined)
  assert.equal(quotaExpiringBankedReset(sources, [], read, horizon, at + 6 * MINUTE)(codexModel), undefined, "stale source")
  const edge = readingAt(at, {
    codex: { ...freshSourceAt(at, [win]), bankedResets: [
      { kind: "weekly", count: 0, expiresAt: at + 10 * MINUTE },
      { kind: "weekly", count: 1, expiresAt: null },
      { kind: "weekly", count: 1, expiresAt: at },
      { kind: "weekly", count: 1, expiresAt: at + horizon + 1 },
    ] },
  })
  assert.equal(quotaExpiringBankedReset(sources, [], edge, horizon, at)(codexModel), undefined)

  // A stray `model` field on a weekly entry does not narrow or redirect it: it stays source-scoped.
  const strayModel = readingAt(at, {
    codex: { ...freshSourceAt(at, [win]), bankedResets: [{ kind: "weekly", model: "some-other-model", count: 1, expiresAt: at + 30 * MINUTE }] },
    "claude-agent": { ...freshSourceAt(at, [win]), bankedResets: [{ kind: "weekly", model: "gpt-5.4", count: 1, expiresAt: at + 40 * MINUTE }] },
    go: { ...freshSourceAt(at, [win]), bankedResets: [{ kind: "weekly", model: "paid-one", count: 1, expiresAt: at + 10 * MINUTE }] },
  })
  const strayLookup = quotaExpiringBankedReset(sources, [], strayModel, horizon, at)
  assert.equal(strayLookup(codexModel), at + 30 * MINUTE)
  assert.equal(strayLookup(claudeModel), at + 40 * MINUTE, "stray model does not steer claude-agent weekly reset")
  assert.equal(strayLookup(goModel), undefined, "stray model does not make weekly apply on other sources")

  // weekly and model entries on one source compete: the soonest qualifying expiry wins.
  const mixed = readingAt(at, {
    codex: { ...freshSourceAt(at, [win]), bankedResets: [
      ...weekly(30),
      { kind: "model", model: "gpt-5.4", count: 1, expiresAt: at + 20 * MINUTE },
    ] },
    "claude-agent": { ...freshSourceAt(at, [win]), bankedResets: [
      ...weekly(20),
      { kind: "model", model: "claude-agent/claude-opus-5-5", count: 1, expiresAt: at + 35 * MINUTE },
    ] },
  })
  const mixedLookup = quotaExpiringBankedReset(sources, [], mixed, horizon, at)
  assert.equal(mixedLookup(codexModel), at + 20 * MINUTE, "sooner model entry beats weekly entry")
  assert.equal(mixedLookup(claudeModel), at + 20 * MINUTE, "sooner weekly entry beats model entry")

  // Multi-family claude-agent (two or more window families, no known own family) fails closed for weekly.
  const multiFamily = readingAt(at, {
    "claude-agent": {
      ...freshSourceAt(at, [
        { name: "alpha_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
        { name: "beta_weekly", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE },
      ]),
      bankedResets: weekly(10),
    },
  })
  assert.equal(quotaExpiringBankedReset(sources, [], multiFamily, horizon, at)(claudeModel), undefined)
})

test("quotaExpiringBankedReset scopes general resets to the provider's own family on multi-family sources", () => {
  const at = 1_000 * MINUTE
  const horizon = 24 * 60 * MINUTE
  const sources = {
    "google-agy-acp": "antigravity",
    openai: "codex",
    "opencode-go": "go",
    cursor: "cursor",
  }
  const gemini: ModelRef = { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }
  const claude: ModelRef = { providerID: "google-agy-acp", modelID: "claude-opus-5-5" }
  const agyGpt: ModelRef = { providerID: "google-agy-acp", modelID: "gpt-5.4" }
  const unmatched: ModelRef = { providerID: "google-agy-acp", modelID: "llama-4-maverick" }
  const codexModel: ModelRef = { providerID: "openai", modelID: "gpt-5.4" }
  const goModel: ModelRef = { providerID: "opencode-go", modelID: "paid-one" }
  const cursorAlpha: ModelRef = { providerID: "cursor", modelID: "alpha-1" }
  const cursorBeta: ModelRef = { providerID: "cursor", modelID: "beta-1" }

  const read = readingAt(at, {
    antigravity: {
      ...freshSourceAt(at, [
        { name: "gemini_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
        { name: "gemini_weekly", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE },
        { name: "claude_gpt_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
        { name: "claude_gpt_weekly", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE },
      ]),
      bankedResets: [{ kind: "general", count: 1, expiresAt: at + 20 * MINUTE }],
    },
    // No-family source (primary/secondary tier labels are not families) keeps source-wide general scope.
    codex: {
      ...freshSourceAt(at, [
        { name: "primary_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
        { name: "secondary_7d", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE },
      ]),
      bankedResets: [{ kind: "general", count: 1, expiresAt: at + 30 * MINUTE }],
    },
    // Single-family source keeps source-wide general scope.
    go: {
      ...freshSourceAt(at, [{ name: "glm_weekly", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE }]),
      bankedResets: [{ kind: "general", count: 1, expiresAt: at + 40 * MINUTE }],
    },
    // Unknown multi-family source (2+ families, no known own family) fails closed.
    cursor: {
      ...freshSourceAt(at, [
        { name: "alpha_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
        { name: "beta_weekly", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE },
      ]),
      bankedResets: [{ kind: "general", count: 1, expiresAt: at + 15 * MINUTE }],
    },
  })

  const lookup = quotaExpiringBankedReset(sources, [], read, horizon, at)
  assert.equal(lookup(gemini), at + 20 * MINUTE, "antigravity general reset applies to own gemini family")
  assert.equal(lookup(claude), undefined, "antigravity general reset does not apply to claude models")
  assert.equal(lookup(agyGpt), undefined, "antigravity general reset does not apply to gpt models")
  assert.equal(lookup(unmatched), undefined, "antigravity general reset does not apply to unmatched models")
  assert.equal(lookup(codexModel), at + 30 * MINUTE, "no-family source keeps source-wide general reset")
  assert.equal(lookup(goModel), at + 40 * MINUTE, "single-family source keeps source-wide general reset")
  assert.equal(lookup(cursorAlpha), undefined, "unknown multi-family source fails closed for alpha")
  assert.equal(lookup(cursorBeta), undefined, "unknown multi-family source fails closed for beta")

  // Partial snapshot on antigravity still scopes general resets to gemini, while explicit kind: "model" stays unchanged.
  const partialAndModel = readingAt(at, {
    antigravity: {
      ...freshSourceAt(at, [{ name: "gemini_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE }]),
      bankedResets: [
        { kind: "general", count: 1, expiresAt: at + 20 * MINUTE },
        { kind: "model", model: "claude-opus-5-5", count: 1, expiresAt: at + 25 * MINUTE },
      ],
    },
  })
  const partialLookup = quotaExpiringBankedReset(sources, [], partialAndModel, horizon, at)
  assert.equal(partialLookup(gemini), at + 20 * MINUTE)
  assert.equal(partialLookup(claude), at + 25 * MINUTE, "explicit model-scoped reset still matches claude on antigravity")
  assert.equal(partialLookup(agyGpt), undefined, "partial snapshot on antigravity still does not generalize to gpt")

  // Even when antigravity reports only claude_gpt_* windows, its own family is still gemini.
  const claudeGptOnly = readingAt(at, {
    antigravity: {
      ...freshSourceAt(at, [
        { name: "claude_gpt_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MINUTE },
        { name: "claude_gpt_weekly", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MINUTE },
      ]),
      bankedResets: [{ kind: "general", count: 1, expiresAt: at + 20 * MINUTE }],
    },
  })
  const claudeOnlyLookup = quotaExpiringBankedReset(sources, [], claudeGptOnly, horizon, at)
  assert.equal(claudeOnlyLookup(gemini), at + 20 * MINUTE, "claude_gpt-only antigravity snapshot still scopes general reset to gemini")
  assert.equal(claudeOnlyLookup(claude), undefined, "claude_gpt-only antigravity snapshot never boosts claude via general reset")
  assert.equal(claudeOnlyLookup(agyGpt), undefined, "claude_gpt-only antigravity snapshot never boosts gpt via general reset")
})

const DAY = 24 * 60 * MINUTE

test("quotaExpiringBankedReset prefers a reset only while its window is behind pace", () => {
  const at = 100 * DAY
  const horizon = 3 * DAY
  const sources = { openai: "codex" }
  const model: ModelRef = { providerID: "openai", modelID: "gpt-5.4" }
  // A weekly cycle that began 4 days ago.
  const weekly = (usedPercent: number | null, over: Partial<UsageWindow> = {}): UsageWindow =>
    ({ name: "secondary_7d", usedPercent, state: "ok", resetsAt: at + 3 * DAY, ...over })
  const read = (window: UsageWindow, expiresIn: number) => readingAt(at, {
    codex: { ...freshSourceAt(at, [window]), bankedResets: [{ kind: "weekly", count: 1, expiresAt: at + expiresIn }] },
  })
  const boosted = (window: UsageWindow, expiresIn: number, latched = false) => {
    const usage = read(window, expiresIn)
    // Latch from a reading that is clearly behind, then judge the new one.
    const behind = latched ? bankedResetsBehind(new Set(), sources, read(weekly(10), expiresIn), horizon, at) : new Set<string>()
    return quotaExpiringBankedReset(sources, [], usage, horizon, at, behind)(model) !== undefined
  }

  // 30% after 4 days is 7.5 points a day: 45% by an expiry 2 days out.
  assert.equal(boosted(weekly(30), 2 * DAY), true, "behind inside the horizon")
  // 70% projects to 105%: no start, but a running preference holds until 110%.
  assert.equal(boosted(weekly(70), 2 * DAY), false, "on track inside the horizon")
  assert.equal(boosted(weekly(70), 2 * DAY, true), true, "between the start and stop lines")
  assert.equal(boosted(weekly(80), 2 * DAY, true), false, "past the stop line")
  assert.equal(boosted(weekly(100), 2 * DAY, true), false, "a full window")

  assert.equal(boosted(weekly(30), 7 * DAY), true, "behind starts early, up to 7 days out")
  assert.equal(boosted(weekly(0), 7 * DAY), true, "zero pace is behind")
  assert.equal(boosted(weekly(0), 7 * DAY + 1), false, "but never earlier than 7 days")

  // The window clears after 3 days, so only the fill reached by then counts.
  assert.equal(boosted(weekly(50), 6 * DAY), true, "87.5% at the window reset, though 125% at expiry")
  assert.equal(boosted(weekly(65), 6 * DAY), false, "113.75% at the window reset")

  const unknown: Array<[string, UsageWindow]> = [
    ["no percent", weekly(null)],
    ["unreadable window", weekly(30, { state: "unknown" })],
    ["no reset clock", weekly(30, { resetsAt: null })],
    ["reset already passed", weekly(30, { resetsAt: at - MINUTE })],
    ["guessed reset", weekly(30, { resetEstimated: true })],
    ["cycle under a day old", weekly(1, { resetsAt: at + 6 * DAY + MINUTE })],
    ["no weekly window", weekly(30, { name: "primary_5h" })],
  ]
  for (const [label, window] of unknown) {
    assert.equal(boosted(window, horizon), true, `${label}: promoted inside the horizon`)
    assert.equal(boosted(window, horizon + 1), false, `${label}: not before it`)
  }
})

test("banked reset pace is judged on the longest windows the reset refreshes", () => {
  const at = 100 * DAY
  const sources = { "google-agy-acp": "antigravity", "claude-agent": "claude-agent" }
  const gemini: ModelRef = { providerID: "google-agy-acp", modelID: "gemini-3-pro" }
  const claude: ModelRef = { providerID: "claude-agent", modelID: "claude-opus-5-5" }
  const window = (name: string, usedPercent: number): UsageWindow =>
    ({ name, usedPercent, state: "ok", resetsAt: at + (name.endsWith("5h") ? 60 * MINUTE : 3 * DAY) })
  const reset = (model: ModelRef, expiresIn = 2 * DAY) =>
    [{ kind: "model" as const, model: model.modelID, count: 1, expiresAt: at + expiresIn }]
  const lookup = (windows: UsageWindow[], overage: number) => quotaExpiringBankedReset(sources, [], readingAt(at, {
    antigravity: { ...freshSourceAt(at, windows), bankedResets: reset(gemini) },
    "claude-agent": { ...freshSourceAt(at, [window("7d_overage_included", overage)]), bankedResets: reset(claude) },
  }), DAY, at)

  const onTrack = lookup([window("gemini_5h", 1), window("gemini_weekly", 90)], 90)
  assert.equal(onTrack(gemini), undefined, "a slow 5h window does not outweigh a weekly on track")
  assert.equal(onTrack(claude), undefined)
  const behind = lookup([window("gemini_5h", 100), window("gemini_weekly", 20)], 20)
  assert.equal(behind(gemini), at + 2 * DAY)
  assert.equal(behind(claude), at + 2 * DAY, "the Claude overage window has a known length")
})

test("bankedResetsBehind keeps its answer when a reading says nothing", () => {
  const at = 100 * DAY
  const sources = { openai: "codex" }
  const read = (usedPercent: number, over: Partial<UsageSource> = {}) => readingAt(at, {
    codex: {
      ...freshSourceAt(at, [{ name: "secondary_7d", usedPercent, state: "ok", resetsAt: at + 3 * DAY }]),
      bankedResets: [{ kind: "weekly", count: 1, expiresAt: at + 2 * DAY }], ...over,
    },
  })
  const behind = bankedResetsBehind(new Set(), sources, read(30), DAY, at)
  assert.equal(behind.size, 1)
  assert.deepEqual(bankedResetsBehind(behind, sources, undefined, DAY, at), behind)
  assert.deepEqual(bankedResetsBehind(behind, sources, read(100, { stale: true }), DAY, at), behind)
  assert.deepEqual(bankedResetsBehind(behind, sources, read(100, { bankedResets: undefined }), DAY, at), behind)
  assert.equal(bankedResetsBehind(behind, sources, read(70), DAY, at).size, 1)
  assert.equal(bankedResetsBehind(behind, sources, read(80), DAY, at).size, 0)
  assert.equal(bankedResetsBehind(behind, sources, read(30, { bankedResets: [] }), DAY, at).size, 0)

  // Unreadable readings keep a latched key so a later reading between cutoff and cutoff+10 stays on.
  const withWindows = (windows: UsageWindow[]) => readingAt(at, {
    codex: {
      ...freshSourceAt(at, windows),
      bankedResets: [{ kind: "weekly", count: 1, expiresAt: at + 2 * DAY }],
    },
  })
  const model: ModelRef = { providerID: "openai", modelID: "gpt-5.4" }
  for (const [label, windows] of [
    ["usedPercent null", [{ name: "secondary_7d", usedPercent: null, state: "ok" as const, resetsAt: at + 3 * DAY }]],
    ["state unknown", [{ name: "secondary_7d", usedPercent: 30, state: "unknown" as const, resetsAt: at + 3 * DAY }]],
    ["no windows", []],
  ] as const) {
    const kept = bankedResetsBehind(behind, sources, withWindows([...windows]), DAY, at)
    assert.deepEqual(kept, behind, `${label}: keeps latched key`)
    assert.equal(bankedResetsBehind(new Set(), sources, withWindows([...windows]), DAY, at).size, 0, `${label}: does not latch when not already behind`)
    assert.equal(quotaExpiringBankedReset(sources, [], read(70), DAY, at, kept)(model), at + 2 * DAY, `${label}: stop line still holds at 105%`)
  }

  // A new cycle under 1/7 elapsed clears the previous cycle's latch.
  const youngCycle = withWindows([{ name: "secondary_7d", usedPercent: 1, state: "ok", resetsAt: at + 6 * DAY + MINUTE }])
  const cleared = bankedResetsBehind(behind, sources, youngCycle, DAY, at)
  assert.equal(cleared.size, 0, "new cycle under 1/7 elapsed drops old latch")
  assert.equal(quotaExpiringBankedReset(sources, [], read(70), DAY, at, cleared)(model), undefined, "after drop, 105% reads as on track")
})

test("bankedResetsBehind scopes the latch to its target quota cycle across rollovers", () => {
  const at = 100 * DAY
  const horizon = 10 * DAY
  const sources = { openai: "codex" }
  const model: ModelRef = { providerID: "openai", modelID: "gpt-5.4" }
  const readAt = (now: number, usedPercent: number, resetsAt: number, over: Partial<UsageSource> = {}) => readingAt(now, {
    codex: {
      ...freshSourceAt(now, [{ name: "secondary_7d", usedPercent, state: "ok", resetsAt }]),
      bankedResets: [{ kind: "weekly", count: 1, expiresAt: at + 9 * DAY }], ...over,
    },
  })

  // Behind pace in cycle 1 (resets at at + 3d, 4d elapsed, 30% used -> 52.5% before reset).
  const behind = bankedResetsBehind(new Set(), sources, readAt(at, 30, at + 3 * DAY), horizon, at)
  assert.equal(behind.size, 1)

  // Unreadable reading keeps the cycle-1 latch.
  const unreadable = bankedResetsBehind(behind, sources, readAt(at, 30, at + 3 * DAY, {
    windows: [{ name: "secondary_7d", usedPercent: 30, state: "unknown", resetsAt: at + 10 * DAY }],
  }), horizon, at)
  assert.deepEqual(unreadable, behind, "unreliable rollover keeps the old latch")

  // Next cycle already past 1/7 elapsed with no earlier reading (at + 7d, resets at at + 10d, 4d elapsed,
  // 2d left until expiry at at + 9d -> 70% * 6/4 = 105% projected).
  const rolledRead = readAt(at + 7 * DAY, 70, at + 10 * DAY)
  const rolled = bankedResetsBehind(behind, sources, rolledRead, horizon, at + 7 * DAY)
  assert.equal(rolled.size, 0, "new cycle drops the old cycle's latch even without a reading in its first 1/7")
  assert.equal(quotaExpiringBankedReset(sources, [], rolledRead, horizon, at + 7 * DAY, behind)(model), undefined,
    "old cycle's latch cannot keep a 105% projection boosted in the new cycle")
})

test("banked reset pace handles multiple resets per source, same-length windows, long horizons, and antigravity 99.5/109.5", () => {
  const at = 100 * DAY
  const codexModel: ModelRef = { providerID: "openai", modelID: "gpt-5.4" }
  const gemini: ModelRef = { providerID: "google-agy-acp", modelID: "gemini-3-pro" }
  const agyClaude: ModelRef = { providerID: "google-agy-acp", modelID: "claude-sonnet-4-5" }
  const sources = { openai: "codex", "google-agy-acp": "antigravity" }

  // Two resets on one source with different verdicts:
  // (a) Same window (75% after 4d): +1d projects to 93.75% (behind), +2d projects to 112.5% (on track).
  const codexTwoResets = readingAt(at, {
    codex: {
      ...freshSourceAt(at, [{ name: "secondary_7d", usedPercent: 75, state: "ok", resetsAt: at + 3 * DAY }]),
      bankedResets: [
        { kind: "weekly", count: 1, expiresAt: at + 1 * DAY },
        { kind: "weekly", count: 1, expiresAt: at + 2 * DAY },
      ],
    },
  })
  const codexBehind = bankedResetsBehind(new Set(), sources, codexTwoResets, 3 * DAY, at)
  assert.equal(codexBehind.size, 1, "only the behind reset latches")
  assert.equal(quotaExpiringBankedReset(sources, [], codexTwoResets, 3 * DAY, at, codexBehind)(codexModel), at + 1 * DAY)

  // (b) Two model resets on antigravity: sooner gemini is on track (90%), later claude is behind (20%).
  const agyTwoResets = readingAt(at, {
    antigravity: {
      ...freshSourceAt(at, [
        { name: "gemini_weekly", usedPercent: 90, state: "ok", resetsAt: at + 3 * DAY },
        { name: "claude_gpt_weekly", usedPercent: 20, state: "ok", resetsAt: at + 3 * DAY },
      ]),
      bankedResets: [
        { kind: "model", model: "gemini-3-pro", count: 1, expiresAt: at + 1 * DAY },
        { kind: "model", model: "claude-sonnet-4-5", count: 1, expiresAt: at + 2 * DAY },
      ],
    },
  })
  const agyLookup = quotaExpiringBankedReset(sources, [], agyTwoResets, 3 * DAY, at)
  assert.equal(agyLookup(gemini), undefined)
  assert.equal(agyLookup(agyClaude), at + 2 * DAY)

  // Several same-length longest windows on one reset.
  const sameLen = (windows: UsageWindow[], expiresIn: number) => readingAt(at, {
    codex: {
      ...freshSourceAt(at, windows),
      bankedResets: [{ kind: "weekly", count: 1, expiresAt: at + expiresIn }],
    },
  })
  const w = (name: string, usedPercent: number | null, resetsAt = at + 3 * DAY): UsageWindow =>
    ({ name, usedPercent, state: "ok", resetsAt })
  // One on track (70% -> 105%) is enough even when sibling is behind (20% -> 30%).
  assert.equal(quotaExpiringBankedReset(sources, [], sameLen([w("primary_7d", 70), w("secondary_7d", 20)], 2 * DAY), 3 * DAY, at)(codexModel), undefined)
  // Both behind -> promotes early outside horizon.
  assert.equal(quotaExpiringBankedReset(sources, [], sameLen([w("primary_7d", 20), w("secondary_7d", 30)], 5 * DAY), DAY, at)(codexModel), at + 5 * DAY)
  // One behind + one unreadable -> unknown pace (horizon-only, keeps existing latch).
  const oneNull = sameLen([w("primary_7d", 20), w("secondary_7d", null)], 2 * DAY)
  assert.equal(quotaExpiringBankedReset(sources, [], oneNull, DAY, at)(codexModel), undefined)
  assert.equal(quotaExpiringBankedReset(sources, [], oneNull, 2 * DAY, at)(codexModel), at + 2 * DAY)
  const latchedPair = bankedResetsBehind(new Set(), sources, sameLen([w("primary_7d", 20), w("secondary_7d", 30)], 2 * DAY), DAY, at)
  assert.equal(bankedResetsBehind(latchedPair, sources, oneNull, DAY, at).size, 1, "unreadable sibling keeps latch")
  // One behind + one young -> clears latch and stays horizon-only.
  const oneYoung = sameLen([w("primary_7d", 20), w("secondary_7d", 1, at + 6 * DAY + MINUTE)], 2 * DAY)
  assert.equal(quotaExpiringBankedReset(sources, [], oneYoung, DAY, at)(codexModel), undefined)
  assert.equal(quotaExpiringBankedReset(sources, [], oneYoung, 2 * DAY, at)(codexModel), at + 2 * DAY)
  assert.equal(bankedResetsBehind(latchedPair, sources, oneYoung, DAY, at).size, 0, "young sibling clears latch")

  // Horizon longer than 7 days wins over the 7-day early cap.
  const longHorizon = 10 * DAY
  const longRead = (usedPercent: number | null, expiresIn: number) => readingAt(at, {
    codex: {
      ...freshSourceAt(at, [{ name: "secondary_7d", usedPercent, state: "ok", resetsAt: at + 3 * DAY }]),
      bankedResets: [{ kind: "weekly", count: 1, expiresAt: at + expiresIn }],
    },
  })
  assert.equal(quotaExpiringBankedReset(sources, [], longRead(30, 9 * DAY), longHorizon, at)(codexModel), at + 9 * DAY, "behind within 10d horizon")
  assert.equal(quotaExpiringBankedReset(sources, [], longRead(30, longHorizon + 1), longHorizon, at)(codexModel), undefined, "beyond 10d horizon")
  assert.equal(quotaExpiringBankedReset(sources, [], longRead(null, 9 * DAY), longHorizon, at)(codexModel), at + 9 * DAY, "unknown within 10d horizon")
  assert.equal(quotaExpiringBankedReset(sources, [], longRead(null, longHorizon + 1), longHorizon, at)(codexModel), undefined)
  assert.equal(quotaExpiringBankedReset(sources, [], longRead(65, 9 * DAY), longHorizon, at)(codexModel), undefined, "on track stays off inside 10d horizon")

  // Antigravity gemini_* uses 99.5% start line and 109.5% stop line.
  // Half a week elapsed (3.5d) with 3.5d to reset and expiry: exact projection factor is 2.
  const halfWeek = 3.5 * DAY
  const agyRead = (usedPercent: number, resetsAt = at + halfWeek) => readingAt(at, {
    antigravity: {
      ...freshSourceAt(at, [{ name: "gemini_weekly", usedPercent, state: "ok", resetsAt }]),
      bankedResets: [{ kind: "model", model: "gemini-3-pro", count: 1, expiresAt: at + halfWeek }],
    },
  })
  const agyLatched = bankedResetsBehind(new Set(), sources, agyRead(49.7), DAY, at)
  assert.equal(agyLatched.size, 1, "49.7% * 2 = 99.4% < 99.5% is behind")
  assert.equal(quotaExpiringBankedReset(sources, [], agyRead(49.7), DAY, at)(gemini), at + halfWeek)
  assert.equal(quotaExpiringBankedReset(sources, [], agyRead(49.75), DAY, at)(gemini), undefined, "49.75% * 2 = 99.5% is on track when unlatched")
  assert.equal(quotaExpiringBankedReset(sources, [], agyRead(49.75), DAY, at, agyLatched)(gemini), at + halfWeek, "99.5% stays on when latched")
  assert.equal(quotaExpiringBankedReset(sources, [], agyRead(54.7), DAY, at, agyLatched)(gemini), at + halfWeek, "54.7% * 2 = 109.4% < 109.5% stays on")
  assert.equal(quotaExpiringBankedReset(sources, [], agyRead(54.75), DAY, at, agyLatched)(gemini), undefined, "54.75% * 2 = 109.5% stops")
  assert.equal(bankedResetsBehind(agyLatched, sources, agyRead(54.75), DAY, at).size, 0)
  assert.equal(quotaExpiringBankedReset(sources, [], agyRead(99.5, at + 6 * DAY + MINUTE), 4 * DAY, at, agyLatched)(gemini), undefined, "99.5% directly hits cutoff even in young cycle")
})
