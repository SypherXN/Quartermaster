import assert from "node:assert/strict"
import test from "node:test"
import { registerAgentRouting } from "../src/agent-routing.ts"
import { expandPlan, expandPlans, parseConfig, type ModelRef } from "../src/config.ts"
import {
  orderCategory, orderCategoryByPace, orderCategoryByProtectedPace, orderCategoryByWeightedPace,
  orderCategoryByWeightedPriority, preferExpiringBankedResets, prioritizeProviders,
} from "../src/decision.ts"
import { quotaFreshHeadroom } from "../src/eligibility.ts"
import { QuotaEstimates, QUOTA_ESTIMATE_STORAGE_KEY } from "../src/quota-estimates.ts"
import { modelKey, selectAgentModel, type ModelEligibility } from "../src/select.ts"
import type { UsageReadResult, UsageSource, UsageSourceID, UsageWindow } from "../src/usage.ts"

const MIN = 60_000

function providerSource(at: number, windows: UsageWindow[], over: Partial<UsageSource> = {}): UsageSource {
  return {
    authenticated: true, checkedAt: at, stale: false, error: null, windows,
    nextAvailableAt: null, availability: "available", ...over,
  }
}

function reading(at: number, sources: Partial<Record<UsageSourceID, UsageSource>>): UsageReadResult {
  const empty = providerSource(at, [])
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

const iso = (at: number) => new Date(at).toISOString()

function rawSource(source: UsageSource) {
  return {
    authenticated: source.authenticated,
    checkedAt: source.checkedAt === null ? null : iso(source.checkedAt),
    stale: source.stale,
    error: source.error,
    windows: source.windows.map((window) => ({
      name: window.name,
      usedPercent: window.usedPercent,
      state: window.state,
      resetsAt: window.resetsAt === null ? null : iso(window.resetsAt),
    })),
    nextAvailableAt: source.nextAvailableAt === null ? null : iso(source.nextAvailableAt),
    availability: source.availability,
    ...(source.bankedResets === undefined ? {} : {
      bankedResets: source.bankedResets.map((entry) => ({
        kind: entry.kind,
        ...(entry.model === undefined ? {} : { model: entry.model }),
        count: entry.count,
        expiresAt: entry.expiresAt === null ? null : iso(entry.expiresAt),
        ...(entry.spendable === true ? { spendable: true } : {}),
      })),
    }),
  }
}

/** The gateway's raw usage shape, so refresh() can normalize it again. */
function rawReading(result: UsageReadResult): unknown {
  if (result.status !== "ok") return result
  return {
    schemaVersion: 1,
    updatedAt: iso(result.snapshot.updatedAt),
    models: { go: {} },
    sources: Object.fromEntries(Object.entries(result.snapshot.sources).map(([id, source]) => [id, rawSource(source!)])),
  }
}

function seedEstimates(
  sourceID: UsageSourceID,
  window: UsageWindow,
  samples: Array<[number, number]>,
): QuotaEstimates {
  const estimates = new QuotaEstimates()
  for (const [at, percent] of samples) {
    const observed = { ...window, usedPercent: percent }
    estimates.observe(reading(at, { [sourceID]: providerSource(at, [observed]) } as Partial<Record<UsageSourceID, UsageSource>>), at)
  }
  return estimates
}

async function harness(
  config: ReturnType<typeof parseConfig>,
  models: Array<{ providerID: string; modelID: string; variant?: string }>,
  options: { usage?: UsageReadResult; read?: () => UsageReadResult; stored?: Map<string, unknown> } = {},
) {
  const hooks: Record<string, Array<(input: {
    sessionID: string
    kind?: string
    agent?: string
    model?: { providerID: string; id: string; variant?: string }
  }) => Promise<void>>> = {}
  const commands: Record<string, { execute(input: { sessionID: string }): Promise<void> }> = {}
  const stored = options.stored ?? new Map<string, unknown>()
  const sessions: Record<string, { agent: string; model: { providerID: string; id: string; variant?: string } }> = {}
  let current = options.usage
  const routing = await registerAgentRouting({
    model: { list: async () => ({ data: models.map((model) => ({
      providerID: model.providerID, id: model.modelID, variant: model.variant, enabled: true,
    })) }) },
    storage: {
      get: async (key: string) => stored.get(key),
      set: async (key: string, value: unknown) => { stored.set(key, value) },
      remove: async (key: string) => { stored.delete(key) },
      scan: async () => ({ entries: [] }),
    },
    rpc: () => ({ status: async () => {
      if (options.read) current = options.read()
      if (!current) throw new Error("not configured")
      return rawReading(current)
    } }),
    agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
    session: {
      hook: async (name: string, callback: (typeof hooks)[string][number]) => {
        hooks[name] ??= []
        hooks[name].push(callback)
        return { dispose: async () => {} }
      },
      get: async ({ sessionID }: { sessionID: string }) => ({ data: sessions[sessionID] }),
      switchModel: async ({ sessionID, model }: { sessionID: string; model: { providerID: string; id: string; variant?: string } }) => {
        sessions[sessionID].model = model
      },
    },
    command: {
      transform: async (callback: (editor: { add(command: { name: string; execute(input: { sessionID: string }): Promise<void> }): void }) => void) => {
        callback({ add: (command) => { commands[command.name] = command } })
        return { dispose: async () => {} }
      },
    },
    location: { directory: "project-strategies" },
  } as never, config, options.usage)
  return {
    routing: routing!,
    sessions,
    stored,
    commands,
    prompt: (sessionID: string) => hooks.prompt[0]({ sessionID }),
    request: async (sessionID: string, model: { providerID: string; id: string; variant?: string }) => {
      for (const callback of hooks["model.request"] ?? []) {
        await callback({ sessionID, kind: "primary", agent: sessions[sessionID].agent, model })
      }
    },
    retry: (sessionID: string, model: { providerID: string; id: string; variant?: string }, event: object) =>
      hooks.retry[0]({ sessionID, agent: sessions[sessionID].agent, model, ...event }),
  }
}

const slow = { providerID: "provider-slow", modelID: "m" }
const quick = { providerID: "provider-fast", modelID: "m" }
const risky = { providerID: "provider-risky", modelID: "m" }
const safe = { providerID: "provider-safe", modelID: "m" }
const first = { providerID: "provider-a", modelID: "m" }
const second = { providerID: "provider-b", modelID: "m" }
const third = { providerID: "provider-c", modelID: "m" }

/** `select` also has an explicit-model arm; tests only read the selected model. */
const selectedProvider = (result: unknown) =>
  (result as { selected?: { providerID: string } }).selected?.providerID

test("weighted-pace favors roomy opencode go over recently reset codex", (t) => {
  const at = 1_000 * MIN
  const config = parseConfig({
    categories: { fast: { models: ["go/m", "codex/m"], pick: { by: "weighted-pace" } } },
  })
  const usage = reading(at, {
    go: providerSource(at, [
      { name: "weekly", usedPercent: 30, state: "ok", resetsAt: at + 64 * 60 * MIN },
      { name: "30d", usedPercent: 20, state: "ok", resetsAt: at + 10 * 24 * 60 * MIN },
    ]),
    codex: providerSource(at, [
      { name: "5h", usedPercent: 70, state: "ok", resetsAt: at + 4 * 60 * MIN },
      { name: "7d", usedPercent: 40, state: "ok", resetsAt: at + 5 * 24 * 60 * MIN },
    ]),
  })
  const weight = quotaFreshHeadroom({ go: "go", codex: "codex" }, usage, at)
  let wins = 0
  for (let seed = 0; seed < 200; seed++) {
    if (orderCategoryByWeightedPace(config.categories.fast, weight, String(seed))[0].providerID === "go") wins++
  }
  t.diagnostic(`go share: ${wins}/200`)
  assert.ok(wins / 200 > 0.6 && wins / 200 < 0.8, `go share: ${wins}/200`)
  assert.ok(wins / 200 < 70 / 100, "softening pulls the split closer to equal than raw headroom")
  assert.ok(wins < 200, "codex still wins some draws")
})

/**
 * Unequal window lengths: go has the roomier tightest window (70% headroom) but a
 * 30-day allowance that paces at ~0.006 %/min; codex has 50% headroom but a 5-hour
 * block that would pace at ~0.208 %/min. An already-reset codex window at 99% must
 * not count. Pace would hand codex ~96% of sessions; headroom splits 70:50.
 */
const unequalUsage = (at: number) => reading(at, {
  go: providerSource(at, [
    { name: "weekly", usedPercent: 30, state: "ok", resetsAt: at + 64 * 60 * MIN },
    { name: "30d", usedPercent: 20, state: "ok", resetsAt: at + 10 * 24 * 60 * MIN },
  ]),
  codex: providerSource(at, [
    { name: "5h", usedPercent: 50, state: "ok", resetsAt: at + 4 * 60 * MIN },
    { name: "7d", usedPercent: 40, state: "ok", resetsAt: at + 5 * 24 * 60 * MIN },
    { name: "5h-old", usedPercent: 99, state: "ok", resetsAt: at - MIN },
  ]),
})

async function goShare(
  pick: Record<string, unknown>,
  sessions = 200,
  usageAt: (at: number) => UsageReadResult = unequalUsage,
) {
  const at = 5_000 * MIN
  const realNow = Date.now
  Date.now = () => at
  try {
    const config = parseConfig({
      categories: { fast: { models: ["provider-slow/m", "provider-fast/m"], pick } },
      plans: { review: ["@fast"] },
      agents: { reviewer: "review" },
      usageSources: { "provider-slow": "go", "provider-fast": "codex" },
    })
    const h = await harness(config, [slow, quick], { usage: usageAt(at) })
    let wins = 0
    for (let index = 0; index < sessions; index++) {
      const id = `session-${index}`
      h.sessions[id] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      const diagnostic = await h.routing.diagnoseSession(id)
      if (selectedProvider(diagnostic?.recommendation) === "provider-slow") wins++
      else assert.equal(selectedProvider(diagnostic?.recommendation), "provider-fast")
    }
    await h.routing.dispose()
    return wins / sessions
  } finally {
    Date.now = realNow
  }
}

test("weighted-pace splits sessions by headroom, not by window length, through the router", async (t) => {
  const share = await goShare({ by: "weighted-pace" })
  t.diagnostic(`go share over 200 sessions: ${share} (sqrt(70) vs sqrt(50) expects ~0.542; raw headroom 0.583; pace would give ~0.04)`)
  assert.ok(share >= 0.45 && share <= 0.62, `go share ${share}`)
  assert.ok(share > 0.5, "the roomier provider still wins more sessions")
  assert.ok(share < 70 / 120, "softening pulls the split closer to equal than raw headroom")
  assert.ok(share < 1, "codex still wins some sessions")
})

test("weighted-pace pushes sessions toward a provider behind its monthly schedule", async (t) => {
  // The same 70-headroom fixture plus a monthly at 36% with 140 hours to go. The
  // required line there is ~58.3%, so the deficit is ~22.3 points and the weight is
  // multiplied by 1 + 22.3/25 ≈ 1.89: sqrt(64) × 1.89 against sqrt(50).
  const monthlyBehind = (at: number) => reading(at, {
    go: providerSource(at, [
      { name: "weekly", usedPercent: 30, state: "ok", resetsAt: at + 64 * 60 * MIN },
      { name: "monthly", usedPercent: 36, state: "ok", resetsAt: at + 140 * 60 * MIN },
    ]),
    codex: providerSource(at, [
      { name: "5h", usedPercent: 50, state: "ok", resetsAt: at + 4 * 60 * MIN },
      { name: "7d", usedPercent: 40, state: "ok", resetsAt: at + 5 * 24 * 60 * MIN },
    ]),
  })
  const boosted = await goShare({ by: "weighted-pace" }, 200, monthlyBehind)

  // Unboosted comparison from the same file: the same fresh headroom, sqrt only.
  const at = 5_000 * MIN
  const config = parseConfig({
    categories: { fast: { models: ["provider-slow/m", "provider-fast/m"], pick: { by: "weighted-pace" } } },
  })
  const headroom = quotaFreshHeadroom({ "provider-slow": "go", "provider-fast": "codex" }, monthlyBehind(at), at)
  let plainWins = 0
  for (let seed = 0; seed < 200; seed++) {
    const order = orderCategoryByWeightedPace(config.categories.fast, (model) => {
      const room = headroom(model)
      return room === undefined ? undefined : Math.sqrt(room)
    }, String(seed))
    if (order[0].providerID === "provider-slow") plainWins++
  }
  const plain = plainWins / 200
  t.diagnostic(`monthly-boosted share ${boosted} vs unboosted ${plain} (expects ~0.68 vs ~0.53)`)
  assert.ok(boosted > plain + 0.08, `the monthly boost moves sessions toward the provider: ${boosted} vs ${plain}`)
  assert.ok(boosted >= 0.6 && boosted <= 0.78, `boosted share ${boosted}`)
  assert.ok(plain >= 0.45 && plain <= 0.6, `unboosted share ${plain}`)
})

test("weighted-priority moves the split toward the provider given a larger explicit weight", async (t) => {
  const base = await goShare({ by: "weighted-priority", weights: { "provider-slow/m": 1, "provider-fast/m": 1 } })
  const heavy = await goShare({ by: "weighted-priority", weights: { "provider-slow/m": 1, "provider-fast/m": 4 } })
  const carried = await goShare({ by: "weighted-priority", weights: { "provider-slow/m": 400 } })
  t.diagnostic(`go share: equal weights ${base}, codex x4 ${heavy}, go x400 ${carried} (expects ~0.542, ~0.228, ~1)`)
  assert.ok(base >= 0.45 && base <= 0.62, `equal weights match weighted-pace: ${base}`)
  assert.ok(heavy < base - 0.2, `weighting codex x4 moves sessions to codex: ${heavy} vs ${base}`)
  assert.ok(heavy >= 0.1 && heavy <= 0.4, `go share with codex x4 (70 vs 200): ${heavy}`)
  assert.ok(carried > 0.95, `a large explicit weight carries the slower provider: ${carried}`)
})

test("weighted-pace picks by provider share through selection, diagnostics and admission", async () => {
  const at = 1_000 * MIN
  const realNow = Date.now
  Date.now = () => at
  try {
    const config = parseConfig({
      categories: { fast: { models: ["provider-slow/m", "provider-fast/m"], pick: { by: "weighted-pace" } } },
      plans: { review: ["@fast"] },
      agents: { reviewer: "review" },
      usageSources: { "provider-slow": "go", "provider-fast": "codex" },
    })
    const usage = reading(at, {
      go: providerSource(at, [{ name: "weekly", usedPercent: 99.9, state: "ok", resetsAt: at + 60 * MIN }]),
      codex: providerSource(at, [{ name: "weekly", usedPercent: 1, state: "ok", resetsAt: at + 60 * MIN }]),
    })
    const h = await harness(config, [slow, quick], { usage })
    h.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }

    const selected = await h.routing.select("reviewer")
    assert.equal(selectedProvider(selected), "provider-fast")
    const again = await h.routing.select("reviewer")
    assert.equal(selectedProvider(again), selectedProvider(selected), "a no-session call is stable for its agent/plan/hour")
    assert.equal(selectedProvider(await h.routing.selectPlan("review")), "provider-fast")

    const diagnostic = await h.routing.diagnoseSession("s")
    const repeat = await h.routing.diagnoseSession("s")
    assert.equal(diagnostic?.recommendation.selected?.providerID, "provider-fast")
    assert.deepEqual(repeat?.recommendation, diagnostic?.recommendation, "diagnostics repeat without mutable state")

    await h.prompt("s")
    assert.deepEqual(h.sessions.s.model, { providerID: "provider-fast", id: "m" })
    await h.routing.dispose()
  } finally {
    Date.now = realNow
  }
})

test("an explicit weight must be large enough to outweigh headroom", async () => {
  const at = 1_500 * MIN
  const realNow = Date.now
  Date.now = () => at
  try {
    const config = parseConfig({
      categories: {
        fast: {
          models: ["provider-slow/m", "provider-fast/m"],
          pick: { by: "weighted-priority", weights: { "provider-slow/m": 4 } },
        },
      },
      plans: { review: ["@fast"] },
      agents: { reviewer: "review" },
      usageSources: { "provider-slow": "go", "provider-fast": "codex" },
    })
    // Nearly-spent preferred provider, roomy backup: the explicit 4x weight is not
    // enough to overcome sqrt(0.1) against sqrt(99), so the backup still wins here:
    // the weight has to be large enough to matter, not magic.
    const usage = reading(at, {
      go: providerSource(at, [{ name: "weekly", usedPercent: 99.9, state: "ok", resetsAt: at + 60 * MIN }]),
      codex: providerSource(at, [{ name: "weekly", usedPercent: 1, state: "ok", resetsAt: at + 60 * MIN }]),
    })
    const h = await harness(config, [slow, quick], { usage })
    h.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }

    // The softened headroom keeps the backup ahead, so the weight has to be large
    // enough to matter, not magic.
    assert.equal(selectedProvider(await h.routing.select("reviewer")), "provider-fast")

    // Same category without the weight follows position at equal pace, so the
    // declared first entry takes the draw.
    const ordered = parseConfig({
      categories: { fast: { models: ["provider-slow/m", "provider-fast/m"], pick: { by: "weighted-priority" } } },
      plans: { review: ["@fast"] },
      agents: { reviewer: "review" },
      usageSources: { "provider-slow": "go", "provider-fast": "codex" },
    })
    const equal = reading(at, {
      go: providerSource(at, [{ name: "weekly", usedPercent: 50, state: "ok", resetsAt: at + 60 * MIN }]),
      codex: providerSource(at, [{ name: "weekly", usedPercent: 50, state: "ok", resetsAt: at + 60 * MIN }]),
    })
    const ranked = await harness(ordered, [slow, quick], { usage: equal })
    ranked.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    assert.equal(selectedProvider(await ranked.routing.select("reviewer")), "provider-slow")
    await ranked.routing.dispose()
    await h.routing.dispose()
  } finally {
    Date.now = realNow
  }
})

test("weighted-pace orders the retry fallback with the same session context", async () => {
  const at = 2_000 * MIN
  const realNow = Date.now
  Date.now = () => at
  try {
    const config = parseConfig({
      categories: { fast: { models: ["provider-a/m", "provider-b/m", "provider-c/m"], pick: { by: "weighted-pace" } } },
      plans: { review: ["@fast"] },
      agents: { reviewer: "review" },
      usageSources: { "provider-a": "go", "provider-b": "codex", "provider-c": "cursor" },
    })
    const usage = reading(at, {
      go: providerSource(at, [{ name: "weekly", usedPercent: 99.9, state: "ok", resetsAt: at + 60 * MIN }]),
      codex: providerSource(at, [{ name: "weekly", usedPercent: 99, state: "ok", resetsAt: at + 60 * MIN }]),
      cursor: providerSource(at, [{ name: "weekly", usedPercent: 1, state: "ok", resetsAt: at + 60 * MIN }]),
    })
    const h = await harness(config, [first, second, third], { usage })
    h.sessions.s = { agent: "reviewer", model: { providerID: "provider-a", id: "m" } }

    await h.request("s", h.sessions.s.model)
    await h.retry("s", h.sessions.s.model, {
      decision: { retry: true },
      error: { type: "unknown", message: "Rate limit exceeded. Please try again later." },
    })
    // Both b and c remain unattempted; the strategy's order puts c first.
    assert.deepEqual(h.sessions.s.model, { providerID: "provider-c", id: "m" })
    await h.routing.dispose()
  } finally {
    Date.now = realNow
  }
})

test("window-protection holds back a risky provider, keeps its sticky pick, then lets it go", async () => {
  const at = 3_000 * MIN
  const realNow = Date.now
  let now = at
  Date.now = () => now
  try {
    const weekly: UsageWindow = { name: "weekly", usedPercent: 80, state: "ok", resetsAt: at + 60 * MIN }
    let riskyWeekly = 80
    let safeWeekly = 10
    const usageNow = () => reading(now, {
      go: providerSource(now, [
        { name: "5h", usedPercent: 40, state: "ok", resetsAt: at + 240 * MIN },
        { ...weekly, usedPercent: riskyWeekly },
      ]),
      codex: providerSource(now, [
        { name: "5h", usedPercent: 40, state: "ok", resetsAt: at + 300 * MIN },
        { name: "weekly", usedPercent: safeWeekly, state: "ok", resetsAt: at + 600 * MIN },
      ]),
    })
    const estimates = seedEstimates("go", weekly, [[at - 15 * MIN, 65], [at, 80]])
    const stored = new Map<string, unknown>([[QUOTA_ESTIMATE_STORAGE_KEY, estimates.snapshot()]])
    const config = parseConfig({
      categories: { guarded: { models: ["provider-risky/m", "provider-safe/m"], pick: { by: "window-protection" } } },
      plans: { review: ["@guarded"] },
      agents: { reviewer: "review" },
      usageSources: { "provider-risky": "go", "provider-safe": "codex" },
    })
    const h = await harness(config, [risky, safe], { usage: usageNow(), read: usageNow, stored })
    h.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }

    const selected = await h.routing.select("reviewer")
    assert.equal(selectedProvider(selected), "provider-safe", "a fresh exhaust-before-reset forecast beats higher pace")
    await h.prompt("s")
    assert.deepEqual(h.sessions.s.model, { providerID: "provider-safe", id: "m" })

    // Flip the evidence: risky becomes healthy while safe is nearly spent. The
    // category's active sticky model must still hold inside the idle hour.
    riskyWeekly = 1
    safeWeekly = 90
    now += 10 * MIN
    await h.prompt("s")
    assert.equal(h.sessions.s.model.providerID, "provider-safe", "the active sticky pick wins over the rank flip")
    const diagnostic = await h.routing.diagnoseSession("s")
    assert.equal(diagnostic?.recommendation.reasonCode, "category-sticky")

    now += 61 * MIN
    await h.prompt("s")
    assert.equal(h.sessions.s.model.providerID, "provider-risky", "after the idle hour the new ranking applies")
    await h.routing.dispose()
  } finally {
    Date.now = realNow
  }
})

test("window-protection without history, and an earlier limited slot, fall back cleanly", async () => {
  const at = 4_000 * MIN
  const realNow = Date.now
  Date.now = () => at
  try {
    const usage = reading(at, {
      go: providerSource(at, [
        { name: "5h", usedPercent: 40, state: "ok", resetsAt: at + 240 * MIN },
        { name: "weekly", usedPercent: 80, state: "ok", resetsAt: at + 60 * MIN },
      ]),
      codex: providerSource(at, [
        { name: "5h", usedPercent: 40, state: "ok", resetsAt: at + 300 * MIN },
        { name: "weekly", usedPercent: 10, state: "ok", resetsAt: at + 600 * MIN },
      ]),
    })
    const config = parseConfig({
      categories: {
        guarded: { models: ["provider-risky/m"], pick: { by: "window-protection" } },
        spare: { models: ["provider-safe/m"] },
      },
      plans: { review: ["@guarded", "@spare"] },
      agents: { reviewer: "review" },
      usageSources: { "provider-risky": "go", "provider-safe": "codex" },
    })
    const h = await harness(config, [risky, safe], { usage })
    assert.equal(selectedProvider(await h.routing.select("reviewer")), "provider-risky",
      "without forecast history the ordinary pace stands")
    await h.routing.dispose()

    // The provider reports itself limited, so the earlier plan slot yields to
    // the next category instead of failing the whole selection.
    const limitedUsage = reading(at, {
      go: providerSource(at, [{ name: "weekly", usedPercent: 100, state: "rate-limited", resetsAt: at + 60 * MIN }], { availability: "limited" }),
      codex: providerSource(at, [{ name: "weekly", usedPercent: 10, state: "ok", resetsAt: at + 600 * MIN }]),
    })
    const limited = await harness(config, [risky, safe], { usage: limitedUsage })
    assert.equal(selectedProvider(await limited.routing.select("reviewer")), "provider-safe",
      "the earlier category's exhausted model falls to the next plan slot")
    await limited.routing.dispose()
  } finally {
    Date.now = realNow
  }
})

const chosen = (result: ReturnType<typeof selectAgentModel>) =>
  result.status === "selected" ? result.model.providerID : undefined

test("weighted order keeps limited, exclusive and earlier-slot fallbacks in the plan", () => {
  const config = parseConfig({
    categories: { fast: { models: ["provider-a/m", "provider-b/m"], pick: { by: "weighted-pace" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
  })
  const weights = (entry: { providerID: string }) => entry.providerID === "provider-a" ? 10 : 1
  const order = (category: Parameters<typeof orderCategoryByWeightedPace>[0]) =>
    orderCategoryByWeightedPace(category, weights, "ladder")
  const ahead = order(config.categories.fast)[0]
  const behind = ahead.providerID === "provider-a" ? second : first
  const limited = new Map<string, ModelEligibility>([
    [modelKey(ahead), { status: "limited" }],
    [modelKey(behind), { status: "available" }],
  ])
  assert.equal(chosen(selectAgentModel(config, "reviewer", [first, second], limited, 100, undefined, undefined, order)),
    behind.providerID, "a limited winner falls to the next weighted candidate")

  const open = new Map<string, ModelEligibility>([
    [modelKey(first), { status: "available" }],
    [modelKey(second), { status: "available" }],
  ])
  const busy = (model: { providerID: string }) => model.providerID === ahead.providerID
  assert.equal(chosen(selectAgentModel(config, "reviewer", [first, second], open, 100, undefined, busy, order)),
    behind.providerID, "an exclusive-busy winner falls to the next weighted candidate")
})

test("an earlier plan slot still beats a weighted sticky recovery", () => {
  const config = parseConfig({
    categories: { first: { models: ["provider-a/m"] }, later: { models: ["provider-b/m"] } },
    plans: { review: ["@first", "@later"] },
    agents: { reviewer: "review" },
  })
  const order = (category: Parameters<typeof orderCategoryByWeightedPace>[0]) =>
    orderCategoryByWeightedPace(category, () => 1, "sticky-ladder")
  const open = new Map<string, ModelEligibility>([
    [modelKey(first), { status: "available" }],
    [modelKey(second), { status: "available" }],
  ])
  const selected = selectAgentModel(config, "reviewer", [first, second], open, 100, undefined, undefined, order,
    { model: second, lastActiveAt: 0 })
  assert.equal(chosen(selected), "provider-a", "the earlier category outranks the sticky fallback")
})

test("provider priority reorders models within each category", () => {
  const open = new Map<string, ModelEligibility>([
    [modelKey(first), { status: "available" }],
    [modelKey(second), { status: "available" }],
    [modelKey(third), { status: "available" }],
  ])
  const config = parseConfig({
    categories: { fast: { models: ["provider-a/m", "provider-b/m", "provider-c/m"] } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    providerPriority: ["provider-c", "provider-b"],
  })
  assert.deepEqual(
    expandPlans(config).review.map((model) => `${model.providerID}/${model.modelID}`),
    ["provider-c/m", "provider-b/m", "provider-a/m"],
    "two preferred providers inside one category follow the list order",
  )
  assert.equal(chosen(selectAgentModel(config, "reviewer", [first, second, third], open, 100)), "provider-c")

  const plain = parseConfig({
    categories: { fast: { models: ["provider-a/m", "provider-b/m"] } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
  })
  assert.deepEqual(
    expandPlans(plain).review.map((model) => `${model.providerID}/${model.modelID}`),
    ["provider-a/m", "provider-b/m"],
    "an empty list leaves the category order untouched",
  )

  const limitedPreferred = new Map<string, ModelEligibility>([
    [modelKey(first), { status: "available" }],
    [modelKey(third), { status: "limited" }],
  ])
  const onlyThird = parseConfig({
    categories: { fast: { models: ["provider-a/m", "provider-c/m"] } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    providerPriority: ["provider-c"],
  })
  assert.equal(chosen(selectAgentModel(onlyThird, "reviewer", [first, third], limitedPreferred, 100)), "provider-a",
    "an ineligible preferred model falls through to the next model")
})

test("weighted races let distinct quota families on one provider compete independently", () => {
  const geminiID = "gemini-4-neon-high"
  const claudeID = "claude-opus-5-5"
  const weight = (model: { modelID: string }) => model.modelID === claudeID ? 100 : 1
  const groupKey = (model: { modelID: string }) =>
    model.modelID === claudeID ? "google-agy-acp:claude_gpt" : "google-agy-acp:gemini"

  const paceConfig = parseConfig({
    categories: { fast: { models: [`google-agy-acp/${geminiID}`, `google-agy-acp/${claudeID}`], pick: { by: "weighted-pace" } } },
  })
  const pace = paceConfig.categories.fast
  // Without a group key the declared first family always holds the single provider draw.
  for (let seed = 0; seed < 50; seed++) {
    assert.equal(orderCategoryByWeightedPace(pace, weight, String(seed))[0].modelID, geminiID)
  }
  const paceWins = Array.from({ length: 50 }, (_, seed) =>
    orderCategoryByWeightedPace(pace, weight, String(seed), groupKey)[0].modelID)
  assert.ok(paceWins.filter((id) => id === claudeID).length > 25,
    "the larger claude_gpt weight can win its own group ahead of the earlier gemini entry")

  const priorityConfig = parseConfig({
    categories: { fast: { models: [`google-agy-acp/${geminiID}`, `google-agy-acp/${claudeID}`], pick: { by: "weighted-priority" } } },
  })
  const priority = priorityConfig.categories.fast
  const priorityRoom = (model: { modelID: string }) => model.modelID === claudeID ? 4 : 1
  // Without a group key, weighted-priority emits the single group's strongest
  // resolved member first (claudeID: 4 * 0.5 = 2 > geminiID: 1 * 1 = 1).
  for (let seed = 0; seed < 50; seed++) {
    assert.equal(orderCategoryByWeightedPriority(priority, priorityRoom, String(seed))[0].modelID, claudeID)
  }
  const priorityWins = Array.from({ length: 50 }, (_, seed) =>
    orderCategoryByWeightedPriority(priority, priorityRoom, String(seed), groupKey)[0].modelID)
  assert.ok(priorityWins.includes(claudeID) && priorityWins.includes(geminiID),
    "with groupKey, both families win draws (2 vs 1), whereas without groupKey only claudeID wins")
})

test("weighted-priority orders same-provider siblings by resolved weight so a non-first pick.weights winner is emitted first", () => {
  const config = parseConfig({
    categories: {
      fast: {
        models: ["provider-a/first", "provider-a/second", "provider-b/other"],
        pick: { by: "weighted-priority", weights: { "provider-a/first": 1, "provider-a/second": 9, "provider-b/other": 1 } },
      },
    },
  })
  const equalRoom = () => 1
  let aWins = 0
  const seeds = 1_000
  for (let index = 0; index < seeds; index++) {
    const ordered = orderCategoryByWeightedPriority(config.categories.fast, equalRoom, `sibling-${index}`)
    const aModels = ordered.filter((model) => model.providerID === "provider-a").map((model) => model.modelID)
    assert.deepEqual(aModels, ["second", "first"], "higher-weight non-first sibling is emitted before first")
    if (ordered[0]!.providerID === "provider-a") {
      assert.equal(ordered[0]!.modelID, "second")
      aWins++
    }
  }
  // provider-a races with strongest member weight 9 against provider-b's 1 (~90% win rate).
  assert.ok(aWins / seeds > 0.85 && aWins / seeds < 0.95, `expected ~90% wins for provider-a/second, saw ${aWins}/${seeds}`)

  // Same providerID:family grouping: [gemini-high: 1, claude_gpt: 1, gemini-low: 9]
  // -> gemini-low leads the gemini group and wins ~90% against claude_gpt.
  const familyConfig = parseConfig({
    categories: {
      fast: {
        models: ["google-agy-acp/gemini-high", "google-agy-acp/claude_gpt", "google-agy-acp/gemini-low"],
        pick: {
          by: "weighted-priority",
          weights: {
            "google-agy-acp/gemini-high": 1,
            "google-agy-acp/claude_gpt": 1,
            "google-agy-acp/gemini-low": 9,
          },
        },
      },
    },
  })
  const familyGroupKey = (model: { providerID: string; modelID: string }) =>
    `${model.providerID}:${model.modelID.startsWith("gemini") ? "gemini" : "claude_gpt"}`
  let geminiWins = 0
  for (let index = 0; index < seeds; index++) {
    const ordered = orderCategoryByWeightedPriority(familyConfig.categories.fast, equalRoom, `family-${index}`, familyGroupKey)
    const geminiModels = ordered.filter((model) => model.modelID.startsWith("gemini")).map((model) => model.modelID)
    assert.deepEqual(geminiModels, ["gemini-low", "gemini-high"])
    if (ordered[0]!.modelID === "gemini-low") geminiWins++
  }
  assert.ok(geminiWins / seeds > 0.85 && geminiWins / seeds < 0.95,
    `expected ~90% wins for gemini-low, saw ${geminiWins}/${seeds}`)

  // Equal resolved weights preserve declared order within the group.
  const tied = parseConfig({
    categories: {
      fast: {
        models: ["provider-a/first", "provider-a/second"],
        pick: { by: "weighted-priority", weights: { "provider-a/first": 3, "provider-a/second": 3 } },
      },
    },
  })
  assert.deepEqual(
    orderCategoryByWeightedPriority(tied.categories.fast, equalRoom, "tie-seed").map((model) => model.modelID),
    ["first", "second"],
  )

  // Explicit < 1 weight vs an unlisted sibling (unlisted defaults to 1): second sorts first.
  const unlistedSibling = parseConfig({
    categories: {
      fast: {
        models: ["provider-a/first", "provider-a/second"],
        pick: { by: "weighted-priority", weights: { "provider-a/first": 0.2 } },
      },
    },
  })
  assert.deepEqual(
    orderCategoryByWeightedPriority(unlistedSibling.categories.fast, equalRoom, "unlisted-seed").map((model) => model.modelID),
    ["second", "first"],
  )
})

test("weighted-priority handles invalid or all-undefined intra-group headroom", () => {
  const config = parseConfig({
    categories: {
      fast: {
        models: ["provider-a/first", "provider-a/second", "provider-b/other"],
        pick: { by: "weighted-priority", weights: { "provider-a/first": 1, "provider-a/second": 9, "provider-b/other": 1 } },
      },
    },
  })
  for (const invalid of [undefined, 0, Number.NaN, -5]) {
    const room = (model: { providerID: string; modelID: string }) =>
      model.providerID === "provider-a" && model.modelID === "first" ? invalid : 1
    const winners = new Set<string>()
    for (let seed = 0; seed < 50; seed++) {
      const ordered = orderCategoryByWeightedPriority(config.categories.fast, room, `invalid-${seed}`)
      const aModels = ordered.filter((model) => model.providerID === "provider-a").map((model) => model.modelID)
      assert.deepEqual(aModels, ["second", "first"], `second sorts ahead of invalid first (${String(invalid)})`)
      winners.add(`${ordered[0]!.providerID}/${ordered[0]!.modelID}`)
    }
    assert.ok(winners.has("provider-a/second"),
      `valid second member scores provider-a against provider-b when first is ${String(invalid)}`)
  }

  // All-undefined headroom preserves declared order even when pick.weights differs.
  const allUndefined = () => undefined
  assert.deepEqual(
    orderCategoryByWeightedPriority(config.categories.fast, allUndefined, "all-undefined-seed")
      .filter((model) => model.providerID === "provider-a")
      .map((model) => model.modelID),
    ["first", "second"],
  )
})

test("the router gives Antigravity's Gemini and Claude/GPT quota buckets separate draws", async (t) => {
  const at = 5_000 * MIN
  t.mock.method(Date, "now", () => at)
  const providerID = "google-agy-acp"
  const models = ["gemini-4-neon-high", "claude-opus-5-5", "gemini-4-neon-low"].map((modelID) => ({ providerID, modelID }))
  const usage = reading(at, {
    antigravity: providerSource(at, [
      { name: "gemini_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN },
      { name: "claude_gpt_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN },
    ]),
  })
  for (const by of ["weighted-pace", "weighted-priority"]) {
    const config = parseConfig({
      categories: { fast: { models: models.map((model) => `${providerID}/${model.modelID}`), pick: { by } } },
      plans: { review: ["@fast"] },
      agents: { reviewer: "review" },
      usageSources: { [providerID]: "antigravity" },
    })
    const h = await harness(config, models, { usage })
    try {
      const winners = new Set<string | undefined>()
      for (let index = 0; index < 24; index++) {
        const id = `session-${index}`
        h.sessions[id] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
        winners.add((await h.routing.diagnoseSession(id))?.recommendation.selected?.modelID)
      }
      assert.deepEqual(winners, new Set(models.slice(0, 2).map((model) => model.modelID)),
        `${by}: both families win, but the second Gemini shares the first Gemini's draw`)
    } finally {
      await h.routing.dispose()
    }
  }
})

test("provider priority understands providerID:family entries", () => {
  const gemini: ModelRef = { providerID: "google-agy-acp", modelID: "gemini-4-neon-high" }
  const claude: ModelRef = { providerID: "google-agy-acp", modelID: "claude-opus-5-5" }
  const gpt: ModelRef = { providerID: "google-agy-acp", modelID: "gpt-5.4" }
  const ids = (models: readonly ModelRef[]) => models.map((model) => model.modelID)
  const all = [gemini, claude, gpt]

  assert.deepEqual(ids(prioritizeProviders(all, ["google-agy-acp:claude_gpt"])),
    ["claude-opus-5-5", "gpt-5.4", "gemini-4-neon-high"],
    "a family entry moves only that family; gpt-* belongs to claude_gpt")
  assert.deepEqual(ids(prioritizeProviders(all, ["google-agy-acp:gemini", "google-agy-acp:claude_gpt"])),
    ["gemini-4-neon-high", "claude-opus-5-5", "gpt-5.4"],
    "family entries rank in list order")
  assert.deepEqual(ids(prioritizeProviders([claude, gemini], ["google-agy-acp:gemini", "google-agy-acp"])),
    ["gemini-4-neon-high", "claude-opus-5-5"],
    "a family entry takes precedence over the bare provider entry")
  assert.deepEqual(ids(prioritizeProviders([gemini, claude, first], ["google-agy-acp", "provider-a", "google-agy-acp:gemini"])),
    [claude.modelID, first.modelID, gemini.modelID],
    "a later family entry moves its model down to the family entry's position")
  assert.deepEqual(ids(prioritizeProviders(all, ["google-agy-acp"])),
    ["gemini-4-neon-high", "claude-opus-5-5", "gpt-5.4"],
    "a bare provider entry behaves exactly as before")
})

test("provider priority never moves a later category ahead of an earlier one", () => {
  const config = parseConfig({
    categories: { hard: { models: ["provider-a/m"] }, general: { models: ["provider-b/m", "provider-c/m"] } },
    plans: { review: ["@hard", "@general"] },
    agents: { reviewer: "review" },
    providerPriority: ["provider-c"],
  })
  const preview = expandPlans(config).review.map((model) => `${model.providerID}/${model.modelID}`)
  assert.deepEqual(preview, ["provider-a/m", "provider-c/m", "provider-b/m"],
    "the priority provider moves first inside its category but not across the slot boundary")
  const open = new Map<string, ModelEligibility>([
    [modelKey(first), { status: "available" }],
    [modelKey(second), { status: "available" }],
    [modelKey(third), { status: "available" }],
  ])
  assert.equal(chosen(selectAgentModel(config, "reviewer", [first, second, third], open, 100)), "provider-a",
    "the earlier category still precedes the later priority provider")
})

test("the routing preview matches live selection order with provider priority", () => {
  const config = parseConfig({
    categories: { first: { models: ["provider-b/m"] }, later: { models: ["provider-c/m", "provider-a/m"] } },
    plans: { review: ["@first", "@later"] },
    agents: { reviewer: "review" },
    providerPriority: ["provider-c", "provider-b"],
  })
  const preview = expandPlans(config).review.map((model) => `${model.providerID}/${model.modelID}`)
  assert.deepEqual(preview, ["provider-b/m", "provider-c/m", "provider-a/m"])
  const open = new Map<string, ModelEligibility>([
    [modelKey(first), { status: "available" }],
    [modelKey(second), { status: "available" }],
    [modelKey(third), { status: "available" }],
  ])
  assert.equal(chosen(selectAgentModel(config, "reviewer", [first, second, third], open, 100)), "provider-b",
    "live selection follows the preview, slot order first")
})

test("expandPlan passes providerPriority as a tie-breaker for weighted and window-protection strategies without hard-reordering", () => {
  const config = parseConfig({
    categories: {
      wp: { models: ["provider-a/m", "provider-b/m"], pick: { by: "weighted-pace" } },
      wpr: { models: ["provider-a/m", "provider-b/m"], pick: { by: "weighted-priority", weights: { "provider-a/m": 1, "provider-b/m": 1 } } },
      prot: { models: ["provider-a/m", "provider-b/m"], pick: { by: "window-protection" } },
      resetSoonest: { models: ["provider-a/m", "provider-b/m"], pick: { by: "reset-soonest" } },
      paceCat: { models: ["provider-a/m", "provider-b/m"], pick: { by: "pace" } },
      plain: { models: ["provider-a/m", "provider-b/m"] },
    },
    plans: {
      wp: ["@wp"],
      wpr: ["@wpr"],
      prot: ["@prot"],
      resetPlan: ["@resetSoonest"],
      pacePlan: ["@paceCat"],
      plainPlan: ["@plain"],
    },
    providerPriority: ["provider-a"],
  })

  // When provider-b has clearly higher weight/pace, providerPriority ("provider-a") must NOT hard-reorder it.
  const bWinsOrder = (category: (typeof config.categories)[string], priority?: readonly string[]) => {
    const bFirst = (m: { providerID: string }) => m.providerID === "provider-b" ? 100 : 1
    switch (category.pick?.by) {
      case "weighted-pace":
        return orderCategoryByWeightedPace(category, bFirst, "seed", undefined, priority)
      case "weighted-priority":
        return orderCategoryByWeightedPriority(category, bFirst, "seed", undefined, priority)
      case "window-protection":
        return orderCategoryByProtectedPace(category, bFirst, priority)
      case "reset-soonest":
        return orderCategory(category, (m) => ({ resetsAt: m.providerID === "provider-b" ? 100 : 200 }))
      case "pace":
        return orderCategoryByPace(category, bFirst)
      default:
        return category.models
    }
  }

  assert.deepEqual(
    expandPlan(config.plans.wp, config.categories, bWinsOrder, config.providerPriority).map((m) => m.providerID),
    ["provider-b", "provider-a"],
    "weighted-pace is not hard-reordered by providerPriority",
  )
  assert.deepEqual(
    expandPlan(config.plans.wpr, config.categories, bWinsOrder, config.providerPriority).map((m) => m.providerID),
    ["provider-b", "provider-a"],
    "weighted-priority is not hard-reordered by providerPriority",
  )
  assert.deepEqual(
    expandPlan(config.plans.prot, config.categories, bWinsOrder, config.providerPriority).map((m) => m.providerID),
    ["provider-b", "provider-a"],
    "window-protection is not hard-reordered by providerPriority",
  )
  // Non-weighted categories still apply prioritizeProviders as before.
  assert.deepEqual(
    expandPlan(config.plans.resetPlan, config.categories, bWinsOrder, config.providerPriority).map((m) => m.providerID),
    ["provider-a", "provider-b"],
    "reset-soonest category still applies prioritizeProviders",
  )
  assert.deepEqual(
    expandPlan(config.plans.pacePlan, config.categories, bWinsOrder, config.providerPriority).map((m) => m.providerID),
    ["provider-a", "provider-b"],
    "pace category still applies prioritizeProviders",
  )
  assert.deepEqual(
    expandPlan(config.plans.plainPlan, config.categories, bWinsOrder, config.providerPriority).map((m) => m.providerID),
    ["provider-a", "provider-b"],
    "plain category still applies prioritizeProviders",
  )

  // When scores/paces are unknown/tied, providerPriority ("provider-b") breaks ties inside all three strategies.
  const tiedOrder = (category: (typeof config.categories)[string], priority?: readonly string[]) => {
    const unknown = () => undefined
    switch (category.pick?.by) {
      case "weighted-pace":
        return orderCategoryByWeightedPace(category, unknown, "seed", undefined, priority)
      case "weighted-priority":
        return orderCategoryByWeightedPriority(category, unknown, "seed", undefined, priority)
      case "window-protection":
        return orderCategoryByProtectedPace(category, unknown, priority)
      default:
        return category.models
    }
  }
  for (const planID of ["wp", "wpr", "prot"] as const) {
    assert.deepEqual(
      expandPlan(config.plans[planID], config.categories, tiedOrder, ["provider-b"]).map((m) => m.providerID),
      ["provider-b", "provider-a"],
      `${planID} breaks ties using providerPriority`,
    )
  }
})

test("agent-routing respects weighted-pace over providerPriority when headroom differs, and breaks ties when usage is unknown", async (t) => {
  const at = 5_000 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "codex", modelID: "gpt-5.4" },
    { providerID: "go", modelID: "glm-5" },
  ]
  const config = parseConfig({
    categories: { fast: { models: ["codex/gpt-5.4", "go/glm-5"], pick: { by: "weighted-pace" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go" },
    providerPriority: ["codex"],
  })
  // Give go 100% headroom and codex 1% headroom so go overwhelmingly wins the weighted draw.
  const usage = reading(at, {
    codex: providerSource(at, [{ name: "5h", usedPercent: 99, state: "ok", resetsAt: at + 60 * MIN }]),
    go: providerSource(at, [{ name: "5h", usedPercent: 0, state: "ok", resetsAt: at + 60 * MIN }]),
  })
  const h = await harness(config, models, { usage })
  try {
    let goSelected = 0
    for (let index = 0; index < 20; index++) {
      const id = `wp-prio-${index}`
      h.sessions[id] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      if ((await h.routing.diagnoseSession(id))?.recommendation.selected?.providerID === "go") goSelected++
    }
    assert.ok(goSelected > 15, `expected go to win most draws despite providerPriority: ["codex"], saw ${goSelected}/20`)
  } finally {
    await h.routing.dispose()
  }

  // When usage is unavailable (unknown weights), providerPriority breaks the tie toward "go".
  const tiedConfig = parseConfig({
    categories: { fast: { models: ["codex/gpt-5.4", "go/glm-5"], pick: { by: "weighted-pace" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go" },
    providerPriority: ["go"],
  })
  const hTied = await harness(tiedConfig, models, { usage: { status: "unavailable", reason: "rpc-error" } })
  try {
    hTied.sessions["tied-1"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    assert.equal(
      (await hTied.routing.diagnoseSession("tied-1"))?.recommendation.selected?.providerID,
      "go",
      "providerPriority breaks the tie when weighted-pace weights are unknown",
    )
  } finally {
    await hTied.routing.dispose()
  }
})

test("active sticky model stays first over providerPriority in a weighted-pace category", () => {
  const unpreferred: ModelRef = { providerID: "provider-b", modelID: "m" }
  const preferred: ModelRef = { providerID: "provider-a", modelID: "m" }
  const config = parseConfig({
    categories: { fast: { models: ["provider-a/m", "provider-b/m"], pick: { by: "weighted-pace" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    providerPriority: ["provider-a"],
  })
  const open = new Map<string, ModelEligibility>([
    [modelKey(preferred), { status: "available" }],
    [modelKey(unpreferred), { status: "available" }],
  ])
  const order = (category: (typeof config.categories)[string], priority?: readonly string[]) =>
    orderCategoryByWeightedPace(category, () => undefined, "seed", undefined, priority)
  const selection = selectAgentModel(
    config,
    "reviewer",
    [preferred, unpreferred],
    open,
    100,
    undefined,
    undefined,
    order,
    { model: unpreferred, lastActiveAt: 90 },
  )
  assert.equal(selection.status, "selected")
  assert.equal(selection.model.providerID, "provider-b", "sticky model stays selected over providerPriority")
  assert.equal(selection.reason.code, "category-sticky")
})

test("preferExpiringBankedResets defaults off, boosts eligible expiring models when opted in, and respects plan slots", async (t) => {
  const at = 6_000 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "codex", modelID: "gpt-5.4" },
    { providerID: "go", modelID: "glm-5" },
    { providerID: "cursor", modelID: "composer-2" },
  ]
  const baseConfig = {
    categories: {
      primary: { models: ["codex/gpt-5.4", "go/glm-5"], pick: { by: "in-order" as const } },
      fallback: { models: ["cursor/composer-2"], pick: { by: "in-order" as const } },
    },
    plans: { review: ["@primary", "@fallback"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go", cursor: "cursor" },
  }
  const usage = reading(at, {
    codex: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
    go: {
      ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      bankedResets: [{ kind: "model", model: "glm-5", count: 1, expiresAt: at + 30 * MIN }],
    },
    cursor: {
      ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      bankedResets: [{ kind: "general", count: 1, expiresAt: at + 5 * MIN }],
    },
  })

  // Default off: identical ordering and selection, banked resets ignored.
  const hOff = await harness(parseConfig(baseConfig), models, { usage })
  try {
    hOff.sessions["s-off"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    const diag = await hOff.routing.diagnoseSession("s-off")
    assert.deepEqual(
      diag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["codex/gpt-5.4", "go/glm-5", "cursor/composer-2"],
    )
    assert.equal(diag?.recommendation.selected?.providerID, "codex")
    assert.equal(selectedProvider(await hOff.routing.select("reviewer", undefined, "s-off")), "codex")
  } finally {
    await hOff.routing.dispose()
  }

  // Opt-in enabled: go/glm-5 is promoted inside @primary, but @fallback's cursor/composer-2
  // (even though expiring sooner) never crosses plan slot boundaries.
  const hOn = await harness(parseConfig({ ...baseConfig, preferExpiringBankedResets: true }), models, { usage })
  try {
    hOn.sessions["s-on"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    const diag = await hOn.routing.diagnoseSession("s-on")
    assert.deepEqual(
      diag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["go/glm-5", "codex/gpt-5.4", "cursor/composer-2"],
    )
    assert.equal(diag?.recommendation.selected?.providerID, "go")
    assert.equal(selectedProvider(await hOn.routing.select("reviewer", undefined, "s-on")), "go")
    assert.equal(selectedProvider(await hOn.routing.selectPlan("review")), "go")
  } finally {
    await hOn.routing.dispose()
  }
})

test("status reports boostedModels only for models routing would promote", async (t) => {
  let at = 6_000 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "codex", modelID: "gpt-5.4" },
    { providerID: "go", modelID: "glm-5" },
    { providerID: "cursor", modelID: "composer-2" },
  ]
  const config = {
    categories: { primary: { models: ["codex/gpt-5.4", "go/glm-5", "cursor/composer-2"] } },
    plans: { review: ["@primary"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go", cursor: "cursor" },
    preferExpiringBankedResets: true,
  }
  const window = { name: "5h", usedPercent: 10, state: "ok" as const, resetsAt: at + 60 * MIN }
  const banked = (expiresAt: number) => [{ kind: "general" as const, count: 1, expiresAt }]
  const usage = reading(at, {
    codex: { ...providerSource(at, [{ ...window, usedPercent: 100, state: "rate-limited" }]), availability: "limited", bankedResets: banked(at + MIN) },
    go: { ...providerSource(at, [window]), bankedResets: banked(at + 30 * MIN) },
    cursor: { ...providerSource(at, [window]), bankedResets: banked(at + 20 * MIN) },
  })
  const boosted = async (options: object) => {
    const h = await harness(parseConfig(options), models, { usage })
    try {
      return await h.routing.status() as { boostedModels?: unknown }
    } finally {
      await h.routing.dispose()
    }
  }

  assert.deepEqual((await boosted(config)).boostedModels, [
    { providerID: "cursor", modelID: "composer-2", expiresAt: at + 20 * MIN },
    { providerID: "go", modelID: "glm-5", expiresAt: at + 30 * MIN },
  ])
  assert.equal("boostedModels" in await boosted({ ...config, preferExpiringBankedResets: false }), false)
  at += 6 * MIN
  assert.equal("boostedModels" in await boosted(config), false, "stale quota fails closed")
})

test("status boostedModels omits cooldown'd, other-session exclusive-held, and quota-exempt models and leaves leases alone", async (t) => {
  const at = 6_050 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "codex", modelID: "gpt-5.4" },
    { providerID: "go", modelID: "glm-5" },
    { providerID: "cursor", modelID: "composer-2" },
  ]
  const window = { name: "5h", usedPercent: 10, state: "ok" as const, resetsAt: at + 60 * MIN }
  const banked = (expiresAt: number) => [{ kind: "general" as const, count: 1, expiresAt }]
  const usage = reading(at, {
    codex: { ...providerSource(at, [window]), bankedResets: banked(at + 10 * MIN) },
    go: { ...providerSource(at, [window]), bankedResets: banked(at + 30 * MIN) },
    cursor: { ...providerSource(at, [window]), bankedResets: banked(at + 20 * MIN) },
  })
  const base = {
    categories: {
      primary: { models: ["codex/gpt-5.4", "go/glm-5", "cursor/composer-2"] },
      solo: { models: ["cursor/composer-2"] },
    },
    plans: { review: ["@primary"], solo: ["@solo"] },
    agents: { reviewer: "review", holder: "solo" },
    usageSources: { codex: "codex", go: "go", cursor: "cursor" },
    preferExpiringBankedResets: true,
  }
  const ids = (boostedModels: unknown) =>
    (boostedModels as Array<{ providerID: string; modelID: string }> | undefined)?.map((m) => `${m.providerID}/${m.modelID}`)
  const boosted = async (options: object, stored = new Map<string, unknown>()) => {
    const h = await harness(parseConfig(options), models, { usage, stored })
    try {
      return ids((await h.routing.status() as { boostedModels?: unknown }).boostedModels)
    } finally {
      await h.routing.dispose()
    }
  }

  // Control: all three expiring models are promoted, soonest expiry first.
  const all = ["codex/gpt-5.4", "cursor/composer-2", "go/glm-5"]
  assert.deepEqual(await boosted(base), all)

  // Failure cooldown: cursor/composer-2 is excluded.
  assert.deepEqual(
    await boosted(base, new Map<string, unknown>([
      ["availability/cooldowns-v1", [{ providerID: "cursor", modelID: "composer-2", until: at + 60 * MIN }]],
    ])),
    ["codex/gpt-5.4", "go/glm-5"],
  )

  // Quota-exempt: cursor/composer-2 is excluded even though its reset is banked.
  assert.deepEqual(await boosted({ ...base, quotaExemptModels: ["cursor/composer-2"] }), ["codex/gpt-5.4", "go/glm-5"])

  // Exclusive hold by another session: cursor/composer-2 is held by s-holder.
  const hx = await harness(parseConfig({ ...base, exclusiveModels: ["cursor/composer-2"] }), models, { usage })
  try {
    hx.sessions["s-holder"] = { agent: "holder", model: { providerID: "host", id: "host" } }
    hx.sessions["s-other"] = { agent: "holder", model: { providerID: "host", id: "host" } }
    await hx.prompt("s-holder")
    assert.deepEqual(hx.sessions["s-holder"].model, { providerID: "cursor", id: "composer-2" })
    assert.equal(selectedProvider(await hx.routing.select("holder", undefined, "s-other")), undefined, "hold blocks other sessions before status")

    const first = await hx.routing.status() as { boostedModels?: unknown }
    assert.deepEqual(ids(first.boostedModels), ["codex/gpt-5.4", "go/glm-5"])

    // status() must not release or take leases: the hold still blocks the other session,
    // and repeated status calls do not change that.
    await hx.routing.status()
    assert.equal(selectedProvider(await hx.routing.select("holder", undefined, "s-other")), undefined, "hold survives status()")
    assert.equal(hx.sessions["s-holder"].model.providerID, "cursor")
  } finally {
    await hx.routing.dispose()
  }
})

test("preferExpiringBankedResets never boosts ineligible models or feeds weighted group scores", async (t) => {
  const at = 6_100 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "codex", modelID: "gpt-limited" },
    { providerID: "codex", modelID: "gpt-sibling" },
    { providerID: "codex", modelID: "gpt-cooldown" },
    { providerID: "codex", modelID: "gpt-expiring" },
    { providerID: "go", modelID: "glm-5" },
  ]

  // Case 1: Rate-limited model with expiring banked reset stays skipped and unpromoted.
  const inOrderConfig = parseConfig({
    categories: {
      fast: { models: ["go/glm-5", "codex/gpt-limited"], pick: { by: "in-order" } },
    },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go" },
    preferExpiringBankedResets: true,
  })
  const limitedUsage = reading(at, {
    codex: {
      ...providerSource(at, [{ name: "5h", usedPercent: 100, state: "rate-limited", resetsAt: at + 60 * MIN }], { availability: "limited" }),
      bankedResets: [{ kind: "general", count: 2, expiresAt: at + 15 * MIN }],
    },
    go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
  })
  const hLimited = await harness(inOrderConfig, models, { usage: limitedUsage })
  try {
    hLimited.sessions["s-lim"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    const diag = await hLimited.routing.diagnoseSession("s-lim")
    assert.deepEqual(
      diag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["go/glm-5", "codex/gpt-limited"],
      "limited candidate with expiring reset is not promoted ahead of eligible go/glm-5",
    )
    assert.equal(diag?.recommendation.selected?.providerID, "go")
  } finally {
    await hLimited.routing.dispose()
  }

  // Also when the limited model is already first in-order, it is still skipped as limited.
  const limitedFirstConfig = parseConfig({
    categories: {
      fast: { models: ["codex/gpt-limited", "go/glm-5"], pick: { by: "in-order" } },
    },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go" },
    preferExpiringBankedResets: true,
  })
  const hLimitedFirst = await harness(limitedFirstConfig, models, { usage: limitedUsage })
  try {
    hLimitedFirst.sessions["s-lim-first"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    const diag = await hLimitedFirst.routing.diagnoseSession("s-lim-first")
    assert.equal(diag?.recommendation.selected?.providerID, "go")
    assert.ok(diag?.recommendation.skipped.some((entry) => entry.model.providerID === "codex" && entry.code === "limited"))
  } finally {
    await hLimitedFirst.routing.dispose()
  }

  // Case 2: Group-score non-leakage. All models are registered; codex/gpt-sibling (eligible, no
  // reset), codex/gpt-cooldown (cooldown'd ineligible sibling with a SOONER expiring reset), and
  // codex/gpt-expiring (eligible sibling with an expiring reset) share the codex weighted group
  // against high-headroom go/glm-5. Feature-on order must equal feature-off order plus a single
  // hoist of codex/gpt-expiring — neither lifting the codex group nor promoting gpt-cooldown.
  const groupUsage = reading(at, {
    codex: {
      ...providerSource(at, [{ name: "5h", usedPercent: 99, state: "ok", resetsAt: at + 60 * MIN }]),
      bankedResets: [
        { kind: "model", model: "gpt-cooldown", count: 1, expiresAt: at + 5 * MIN },
        { kind: "model", model: "gpt-expiring", count: 1, expiresAt: at + 20 * MIN },
      ],
    },
    go: providerSource(at, [{ name: "5h", usedPercent: 0, state: "ok", resetsAt: at + 60 * MIN }]),
  })
  const cooldownEntry = [{ providerID: "codex", modelID: "gpt-cooldown", until: at + 30 * MIN }]
  const weightedBase = {
    categories: {
      fast: {
        models: ["codex/gpt-sibling", "codex/gpt-cooldown", "codex/gpt-expiring", "go/glm-5"],
        pick: { by: "weighted-pace" as const },
      },
    },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go" },
  }
  const hLeakOff = await harness(parseConfig({ ...weightedBase, preferExpiringBankedResets: false }), models, {
    usage: groupUsage,
    stored: new Map<string, unknown>([["availability/cooldowns-v1", cooldownEntry]]),
  })
  const hLeakOn = await harness(parseConfig({ ...weightedBase, preferExpiringBankedResets: true }), models, {
    usage: groupUsage,
    stored: new Map<string, unknown>([["availability/cooldowns-v1", cooldownEntry]]),
  })
  try {
    let goFirstInOff = 0
    for (let index = 0; index < 10; index++) {
      const id = `leak-${index}`
      hLeakOff.sessions[id] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      hLeakOn.sessions[id] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      const offOrder = (await hLeakOff.routing.diagnoseSession(id))?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`)
      const onDiag = await hLeakOn.routing.diagnoseSession(id)
      const onOrder = onDiag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`)
      assert.ok(offOrder && onOrder)
      assert.deepEqual(
        onOrder,
        ["codex/gpt-expiring", ...offOrder.filter((entry) => entry !== "codex/gpt-expiring")],
        "feature-on order must equal feature-off order plus a single hoist of the eligible expiring model",
      )
      assert.equal(onDiag?.recommendation.selected?.modelID, "gpt-expiring")
      if (offOrder[0] === "go/glm-5") {
        goFirstInOff++
        assert.ok(
          onOrder.indexOf("go/glm-5") < onOrder.indexOf("codex/gpt-sibling") &&
            onOrder.indexOf("go/glm-5") < onOrder.indexOf("codex/gpt-cooldown"),
          "non-boosted and ineligible codex siblings must stay behind go/glm-5 (no group-score feed)",
        )
      }
    }
    assert.ok(goFirstInOff > 0, "expected at least one deterministic draw where go/glm-5 beat codex when off")
  } finally {
    await hLeakOff.routing.dispose()
    await hLeakOn.routing.dispose()
  }
})

test("preferExpiringBankedResets ignores expired, zero-count, session, and unverified kinds", async (t) => {
  const at = 6_200 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "codex", modelID: "gpt-5.4" },
    { providerID: "go", modelID: "glm-5" },
  ]
  const config = parseConfig({
    categories: { fast: { models: ["codex/gpt-5.4", "go/glm-5"], pick: { by: "in-order" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go" },
    preferExpiringBankedResets: true,
    bankedResetExpiryHorizonMs: 60 * MIN,
  })
  const nonQualifyingUsage = reading(at, {
    codex: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
    go: {
      ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      bankedResets: [
        { kind: "model", model: "glm-5", count: 1, expiresAt: at - MIN },
        { kind: "model", model: "glm-5", count: 0, expiresAt: at + 10 * MIN },
        { kind: "session", count: 1, expiresAt: at + 10 * MIN },
        { kind: "weekly", count: 1, expiresAt: at + 10 * MIN },
      ],
    },
  })
  const h = await harness(config, models, { usage: nonQualifyingUsage })
  try {
    h.sessions["s-none"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    const diag = await h.routing.diagnoseSession("s-none")
    assert.deepEqual(
      diag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["codex/gpt-5.4", "go/glm-5"],
    )
    assert.equal(diag?.recommendation.selected?.providerID, "codex")
  } finally {
    await h.routing.dispose()
  }
})

test("preferExpiringBankedResets never promotes cooldown'd, exclusive-busy, or stale-source candidates", async (t) => {
  const at = 6_300 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "go", modelID: "glm-5" },
    { providerID: "codex", modelID: "gpt-5.4" },
  ]
  const expiringCodexUsage = reading(at, {
    go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
    codex: {
      ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      bankedResets: [{ kind: "model", model: "gpt-5.4", count: 1, expiresAt: at + 15 * MIN }],
    },
  })

  // 1. Cooldown'd model never promoted.
  const cooldownConfig = parseConfig({
    categories: { fast: { models: ["go/glm-5", "codex/gpt-5.4"], pick: { by: "in-order" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go" },
    preferExpiringBankedResets: true,
  })
  const hCooldown = await harness(cooldownConfig, models, {
    usage: expiringCodexUsage,
    stored: new Map<string, unknown>([
      ["availability/cooldowns-v1", [{ providerID: "codex", modelID: "gpt-5.4", until: at + 30 * MIN }]],
    ]),
  })
  try {
    hCooldown.sessions["s-cd"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    const diag = await hCooldown.routing.diagnoseSession("s-cd")
    assert.deepEqual(
      diag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["go/glm-5", "codex/gpt-5.4"],
      "cooldown'd candidate with expiring reset must not be promoted",
    )
    assert.equal(diag?.recommendation.selected?.providerID, "go")
    assert.equal(selectedProvider(await hCooldown.routing.select("reviewer", undefined, "s-cd")), "go")
  } finally {
    await hCooldown.routing.dispose()
  }

  // 2. Exclusive-busy model never promoted (diagnose and select agree).
  const exclusiveConfig = parseConfig({
    categories: { fast: { models: ["go/glm-5", "codex/gpt-5.4"], pick: { by: "in-order" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go" },
    exclusiveModels: ["codex/gpt-5.4"],
    preferExpiringBankedResets: true,
  })
  const hExclusive = await harness(exclusiveConfig, models, { usage: expiringCodexUsage })
  try {
    hExclusive.sessions["s-holder"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    await hExclusive.prompt("s-holder")
    assert.deepEqual(
      hExclusive.sessions["s-holder"].model,
      { providerID: "codex", id: "gpt-5.4" },
      "prompt/choose promotes the eligible exclusive expiring model for the first session",
    )

    hExclusive.sessions["s-other"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    const diag = await hExclusive.routing.diagnoseSession("s-other")
    assert.deepEqual(
      diag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["go/glm-5", "codex/gpt-5.4"],
      "exclusive-busy candidate must not be promoted in another session's diagnostic order",
    )
    assert.equal(diag?.recommendation.selected?.providerID, "go")
    assert.equal(selectedProvider(await hExclusive.routing.select("reviewer", undefined, "s-other")), "go")
    assert.equal(selectedProvider(await hExclusive.routing.select("reviewer")), "go")
    await hExclusive.prompt("s-other")
    assert.deepEqual(hExclusive.sessions["s-other"].model, { providerID: "go", id: "glm-5" })
  } finally {
    await hExclusive.routing.dispose()
  }

  // 3. Stale source (explicit stale flag and aged-out checkedAt) ignored via real planOrderFor.
  for (const [label, staleSource] of [
    ["stale flag", providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }], { stale: true })],
    ["aged-out checkedAt", providerSource(at - 10 * MIN, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }])],
  ] as const) {
    const staleUsage = reading(at, {
      go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      codex: {
        ...staleSource,
        bankedResets: [{ kind: "model", model: "gpt-5.4", count: 1, expiresAt: at + 15 * MIN }],
      },
    })
    const hStale = await harness(cooldownConfig, models, { usage: staleUsage })
    try {
      hStale.sessions["s-stale"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      const diag = await hStale.routing.diagnoseSession("s-stale")
      assert.deepEqual(
        diag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
        ["go/glm-5", "codex/gpt-5.4"],
        `stale source (${label}) must not promote via planOrderFor`,
      )
      assert.equal(diag?.recommendation.selected?.providerID, "go")
      assert.equal(selectedProvider(await hStale.routing.select("reviewer", undefined, "s-stale")), "go")
    } finally {
      await hStale.routing.dispose()
    }
  }
})

test("preferExpiringBankedResets outranks providerPriority across hard strategies (including undefined pick), preserves flag-off parity when unboosted, and works on prompt and retry paths", async (t) => {
  const at = 6_400 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "codex", modelID: "gpt-5.4" },
    { providerID: "go", modelID: "glm-5" },
    { providerID: "cursor", modelID: "composer-2" },
    { providerID: "other", modelID: "m" },
  ]
  const noResetUsage = reading(at, {
    codex: providerSource(at, [{ name: "5h", usedPercent: 50, state: "ok", resetsAt: at + 180 * MIN }]),
    go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 30 * MIN }]),
    cursor: providerSource(at, [{ name: "5h", usedPercent: 60, state: "ok", resetsAt: at + 240 * MIN }]),
  })
  // Give go better pace/reset-soonest than codex and cursor, while codex is providerPriority-preferred
  // and cursor has an expiring banked reset:
  // - flag on with no resets: candidate order equals flag-off on in-order, reset-soonest, pace, and undefined pick.
  // - flag on with expiring reset: expiring cursor ranks ahead of providerPriority codex, which ranks ahead of go.
  const usage = reading(at, {
    codex: providerSource(at, [{ name: "5h", usedPercent: 50, state: "ok", resetsAt: at + 180 * MIN }]),
    go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 30 * MIN }]),
    cursor: {
      ...providerSource(at, [{ name: "5h", usedPercent: 60, state: "ok", resetsAt: at + 240 * MIN }]),
      bankedResets: [{ kind: "model", model: "composer-2", count: 1, expiresAt: at + 15 * MIN }],
    },
  })

  for (const by of [undefined, "in-order", "reset-soonest", "pace"] as const) {
    const category = by === undefined
      ? { models: ["go/glm-5", "codex/gpt-5.4", "cursor/composer-2"] }
      : { models: ["go/glm-5", "codex/gpt-5.4", "cursor/composer-2"], pick: { by } }
    const label = by ?? "undefined-pick"
    const base = {
      categories: { fast: category },
      plans: { review: ["@fast"] },
      agents: { reviewer: "review" },
      usageSources: { codex: "codex", go: "go", cursor: "cursor" },
      providerPriority: ["codex"],
    }
    const hOffNoReset = await harness(parseConfig({ ...base, preferExpiringBankedResets: false }), models, { usage: noResetUsage })
    const hOnNoReset = await harness(parseConfig({ ...base, preferExpiringBankedResets: true }), models, { usage: noResetUsage })
    const hOff = await harness(parseConfig({ ...base, preferExpiringBankedResets: false }), models, { usage })
    const hOn = await harness(parseConfig({ ...base, preferExpiringBankedResets: true }), models, { usage })
    try {
      hOffNoReset.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      hOnNoReset.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      const offNoReset = await hOffNoReset.routing.diagnoseSession("s")
      const onNoReset = await hOnNoReset.routing.diagnoseSession("s")
      assert.deepEqual(
        onNoReset?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
        offNoReset?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
        `${label}: flag-on with no boosted model matches flag-off order`,
      )

      hOff.sessions["s-off"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      hOn.sessions["s-on"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      const offDiag = await hOff.routing.diagnoseSession("s-off")
      assert.equal(offDiag?.recommendation.selected?.providerID, "codex", `${label} default-off keeps providerPriority first`)
      const onDiag = await hOn.routing.diagnoseSession("s-on")
      assert.deepEqual(
        onDiag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
        ["cursor/composer-2", "codex/gpt-5.4", "go/glm-5"],
        `${label}: expiring reset outranks providerPriority, which still outranks the rest`,
      )
      assert.equal(onDiag?.recommendation.selected?.providerID, "cursor")
      assert.equal(selectedProvider(await hOn.routing.select("reviewer", undefined, "s-on")), "cursor")
    } finally {
      await hOffNoReset.routing.dispose()
      await hOnNoReset.routing.dispose()
      await hOff.routing.dispose()
      await hOn.routing.dispose()
    }
  }

  // Sticky + lower-providerPriority model on a hard strategy:
  // flag-off and flag-on with no resets both let providerPriority beat sticky;
  // with an expiring reset on the sticky model, boost wins.
  const stickyHardBase = {
    categories: { fast: { models: ["go/glm-5", "codex/gpt-5.4"], pick: { by: "in-order" as const } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { go: "go", codex: "codex" },
    providerPriority: ["go"],
  }
  const goLimited = reading(at, {
    go: providerSource(at, [{ name: "5h", usedPercent: 100, state: "rate-limited", resetsAt: at + 30 * MIN }], { availability: "limited" }),
    codex: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 180 * MIN }]),
  })
  const codexBoosted = reading(at, {
    go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 30 * MIN }]),
    codex: {
      ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 180 * MIN }]),
      bankedResets: [{ kind: "model", model: "gpt-5.4", count: 1, expiresAt: at + 15 * MIN }],
    },
  })
  for (const flag of [false, true]) {
    let activeUsage = goLimited
    const h = await harness(parseConfig({ ...stickyHardBase, preferExpiringBankedResets: flag }), models, {
      usage: activeUsage, read: () => activeUsage,
    })
    try {
      h.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      // Establish active one-hour stickiness on lower-priority codex/gpt-5.4 while go is limited.
      await h.prompt("s")
      assert.deepEqual(h.sessions.s.model, { providerID: "codex", id: "gpt-5.4" })
      // Now go recovers with no resets: providerPriority beats sticky for both flag-off and flag-on.
      activeUsage = noResetUsage
      await h.routing.refresh()
      const recovered = await h.routing.diagnoseSession("s")
      assert.equal(
        recovered?.recommendation.selected?.providerID,
        "go",
        `flag=${flag}: providerPriority beats sticky on hard strategy when no reset is expiring`,
      )
      // With an expiring reset on codex/gpt-5.4, flag-on promotes codex ahead of go while flag-off keeps go.
      activeUsage = codexBoosted
      await h.routing.refresh()
      const boosted = await h.routing.diagnoseSession("s")
      assert.equal(
        boosted?.recommendation.selected?.providerID,
        flag ? "codex" : "go",
        `flag=${flag}: expiring reset on sticky lower-priority model`,
      )
    } finally {
      await h.routing.dispose()
    }
  }

  // Sticky with flag on and a boosted DIFFERENT model: sticky > boost > priority > rest, while a
  // boosted-but-ineligible model leaves the flag-off order (priority beats sticky) untouched.
  const stickyDiffSeedConfig = parseConfig({
    categories: { fast: { models: ["other/m", "codex/gpt-5.4", "go/glm-5", "cursor/composer-2"], pick: { by: "in-order" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { other: "antigravity", codex: "codex", go: "go", cursor: "cursor" },
    providerPriority: ["codex"],
    preferExpiringBankedResets: true,
  })
  let diffUsage = reading(at, {
    antigravity: providerSource(at, [{ name: "5h", usedPercent: 100, state: "rate-limited", resetsAt: at + 30 * MIN }], { availability: "limited" }),
    codex: providerSource(at, [{ name: "5h", usedPercent: 100, state: "rate-limited", resetsAt: at + 30 * MIN }], { availability: "limited" }),
    go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 30 * MIN }]),
    cursor: providerSource(at, [{ name: "5h", usedPercent: 100, state: "rate-limited", resetsAt: at + 30 * MIN }], { availability: "limited" }),
  })
  const hDiff = await harness(stickyDiffSeedConfig, models, { usage: diffUsage, read: () => diffUsage })
  try {
    hDiff.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    await hDiff.prompt("s")
    assert.deepEqual(hDiff.sessions.s.model, { providerID: "go", id: "glm-5" }, "sticky established on go/glm-5")
    // 1) All available + cursor boosted -> active sticky (go) stays first over the boost (cursor) and priority (codex).
    diffUsage = reading(at, {
      antigravity: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      codex: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      cursor: {
        ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
        bankedResets: [{ kind: "model", model: "composer-2", count: 1, expiresAt: at + 15 * MIN }],
      },
    })
    await hDiff.routing.refresh()
    const step1 = await hDiff.routing.diagnoseSession("s")
    assert.equal(step1?.recommendation.selected?.providerID, "go", "sticky stays first over boost, priority, and rest")
    assert.equal(step1?.recommendation.reasonCode, "category-sticky")
    // 2) Cursor limited -> priority (codex) beats sticky (go) and rest (other).
    diffUsage = reading(at, {
      antigravity: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      codex: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      cursor: {
        ...providerSource(at, [{ name: "5h", usedPercent: 100, state: "rate-limited", resetsAt: at + 30 * MIN }], { availability: "limited" }),
        bankedResets: [{ kind: "model", model: "composer-2", count: 1, expiresAt: at + 15 * MIN }],
      },
    })
    await hDiff.routing.refresh()
    const step2 = await hDiff.routing.diagnoseSession("s")
    assert.equal(step2?.recommendation.selected?.providerID, "codex", "priority beats sticky and rest")
    // 3) Cursor and codex limited -> sticky (go) beats rest (other/m, even though other/m is first in-order).
    diffUsage = reading(at, {
      antigravity: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      codex: providerSource(at, [{ name: "5h", usedPercent: 100, state: "rate-limited", resetsAt: at + 30 * MIN }], { availability: "limited" }),
      go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      cursor: {
        ...providerSource(at, [{ name: "5h", usedPercent: 100, state: "rate-limited", resetsAt: at + 30 * MIN }], { availability: "limited" }),
        bankedResets: [{ kind: "model", model: "composer-2", count: 1, expiresAt: at + 15 * MIN }],
      },
    })
    await hDiff.routing.refresh()
    const step3 = await hDiff.routing.diagnoseSession("s")
    assert.equal(step3?.recommendation.selected?.providerID, "go", "sticky beats rest")
    assert.equal(step3?.recommendation.reasonCode, "category-sticky")
  } finally {
    await hDiff.routing.dispose()
  }

  // Prompt/choose and retry paths with preferExpiringBankedResets enabled (even with providerPriority set).
  const hookConfig = parseConfig({
    categories: { fast: { models: ["codex/gpt-5.4", "go/glm-5", "cursor/composer-2"], pick: { by: "in-order" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go", cursor: "cursor" },
    providerPriority: ["go"],
    preferExpiringBankedResets: true,
  })
  const hHooks = await harness(hookConfig, models, { usage })
  try {
    hHooks.sessions["s-prompt"] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    await hHooks.prompt("s-prompt")
    assert.deepEqual(
      hHooks.sessions["s-prompt"].model,
      { providerID: "cursor", id: "composer-2" },
      "prompt/choose selects the promoted expiring model ahead of providerPriority",
    )

    hHooks.sessions["s-retry"] = { agent: "reviewer", model: { providerID: "codex", id: "gpt-5.4" } }
    await hHooks.request("s-retry", hHooks.sessions["s-retry"].model)
    await hHooks.retry("s-retry", hHooks.sessions["s-retry"].model, {
      decision: { retry: true },
      error: { type: "unknown", message: "Rate limit exceeded. Please try again later." },
    })
    assert.deepEqual(
      hHooks.sessions["s-retry"].model,
      { providerID: "cursor", id: "composer-2" },
      "retry fallback promotes eligible expiring cursor/composer-2 ahead of providerPriority go/glm-5",
    )
  } finally {
    await hHooks.routing.dispose()
  }
})

test("selectAgentModel keeps an active sticky model first only when a promotion reorders the category", () => {
  const a = { providerID: "a", modelID: "m" }
  const b = { providerID: "b", modelID: "m" }
  const c = { providerID: "c", modelID: "m" }
  const d = { providerID: "d", modelID: "m" }
  const registry = [a, b, c, d]
  const sticky = { model: d, lastActiveAt: 0 }
  const expiries = (map: Record<string, number>) => (model: ModelRef) => map[model.providerID]
  const orderWith = (map: Record<string, number>) => Object.assign(
    (category: { models: readonly ModelRef[] }) => category.models,
    { promote: (models: readonly ModelRef[]) => preferExpiringBankedResets(models, expiries(map), () => true) },
  )
  /** Full effective order, revealed by limiting each selected model in turn. */
  const orderOf = (by: string, order: ReturnType<typeof orderWith>, withSticky: boolean) => {
    const config = {
      categories: { cat: { models: registry, pick: { by } } },
      plans: { plan: [{ category: "cat" }] },
      agents: { agent: "plan" },
      providerPriority: ["c"],
    } as unknown as Parameters<typeof selectAgentModel>[0]
    const eligibility = new Map<string, ModelEligibility>(registry.map((model) => [modelKey(model), { status: "available" }]))
    const result: string[] = []
    for (let index = 0; index < registry.length; index++) {
      const selection = selectAgentModel(config, "agent", registry, eligibility, 100, undefined, undefined, order, withSticky ? sticky : undefined)
      assert.equal(selection.status, "selected")
      if (selection.status !== "selected") break
      result.push(selection.model.providerID)
      eligibility.set(modelKey(selection.model), { status: "limited" })
    }
    return result
  }

  // Hard strategy: sticky hoist -> providerPriority -> promote -> sticky back in front.
  assert.deepEqual(orderOf("in-order", orderWith({}), true), ["c", "d", "a", "b"], "nothing promoted: priority beats sticky as with the flag off")
  assert.deepEqual(orderOf("in-order", orderWith({ b: 20 }), true), ["d", "b", "c", "a"], "sticky > promoted > priority > rest")
  assert.deepEqual(orderOf("in-order", orderWith({ b: 20, c: 10 }), true), ["d", "c", "b", "a"], "promoted models sort by soonest expiry behind sticky")
  assert.deepEqual(orderOf("in-order", orderWith({ b: 20 }), false), ["b", "c", "a", "d"], "without an active sticky model the promotion leads")
  // Tie-break strategy: priority is not a hard reorder, sticky still stays first.
  assert.deepEqual(orderOf("weighted-pace", orderWith({}), true), ["d", "a", "b", "c"])
  assert.deepEqual(orderOf("weighted-pace", orderWith({ b: 20 }), true), ["d", "b", "a", "c"], "sticky > promoted > rest")
  assert.deepEqual(orderOf("weighted-pace", orderWith({ b: 20 }), false), ["b", "a", "c", "d"])
})

test("an active sticky model is discriminated from provider priority, flag-on parity holds, and sticky outranks a boost", async (t) => {
  const at = 6_420 * MIN
  t.mock.method(Date, "now", () => at)
  const limited = (percent = 100) =>
    providerSource(at, [{ name: "5h", usedPercent: percent, state: "rate-limited", resetsAt: at + 30 * MIN }], { availability: "limited" })
  const ok = (extra: Partial<UsageSource> = {}) =>
    providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }], extra)

  // (a) in-order [other/m, go/glm-5]: sticky go beats in-order position without priority, loses to a priority provider.
  const pair: ModelRef[] = [{ providerID: "other", modelID: "m" }, { providerID: "go", modelID: "glm-5" }]
  for (const priority of [[], ["other"]]) {
    for (const flag of [false, true]) {
      let active = reading(at, { antigravity: limited(), go: ok() })
      const h = await harness(parseConfig({
        categories: { fast: { models: ["other/m", "go/glm-5"], pick: { by: "in-order" } } },
        plans: { review: ["@fast"] },
        agents: { reviewer: "review" },
        usageSources: { other: "antigravity", go: "go" },
        providerPriority: priority,
        preferExpiringBankedResets: flag,
      }), pair, { usage: active, read: () => active })
      try {
        h.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
        await h.prompt("s")
        assert.deepEqual(h.sessions.s.model, { providerID: "go", id: "glm-5" }, "sticky seeded on go while other is limited")
        active = reading(at, { antigravity: ok(), go: ok() })
        await h.routing.refresh()
        const diag = await h.routing.diagnoseSession("s")
        const label = `priority=${priority.join(",") || "none"} flag=${flag}`
        if (priority.length === 0) {
          assert.equal(diag?.recommendation.selected?.providerID, "go", `${label}: sticky beats in-order position`)
          assert.equal(diag?.recommendation.reasonCode, "category-sticky", label)
        } else {
          assert.equal(diag?.recommendation.selected?.providerID, "other", `${label}: provider priority beats sticky`)
          assert.notEqual(diag?.recommendation.reasonCode, "category-sticky", label)
        }
      } finally {
        await h.routing.dispose()
      }
    }
  }

  // (b) sticky + boost on every strategy: sticky stays first; flag-off lets priority win over sticky.
  const trio: ModelRef[] = [
    { providerID: "go", modelID: "glm-5" },
    { providerID: "codex", modelID: "gpt-5.4" },
    { providerID: "cursor", modelID: "composer-2" },
  ]
  const boostedCursor = (): UsageReadResult => reading(at, {
    go: ok(), codex: ok(),
    cursor: ok({ bankedResets: [{ kind: "model", model: "composer-2", count: 1, expiresAt: at + 15 * MIN }] }),
  })
  for (const by of ["in-order", "reset-soonest", "pace", "weighted-pace"] as const) {
    for (const flag of [false, true]) {
      let active = reading(at, { go: ok(), codex: limited(), cursor: limited() })
      const h = await harness(parseConfig({
        categories: { fast: { models: ["go/glm-5", "codex/gpt-5.4", "cursor/composer-2"], pick: { by } } },
        plans: { review: ["@fast"] },
        agents: { reviewer: "review" },
        usageSources: { go: "go", codex: "codex", cursor: "cursor" },
        providerPriority: ["codex"],
        preferExpiringBankedResets: flag,
      }), trio, { usage: active, read: () => active })
      try {
        h.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
        await h.prompt("s")
        assert.deepEqual(h.sessions.s.model, { providerID: "go", id: "glm-5" }, `${by}: sticky seeded on go`)
        active = boostedCursor()
        await h.routing.refresh()
        const diag = await h.routing.diagnoseSession("s")
        const label = `${by} flag=${flag}`
        if (flag) {
          assert.equal(diag?.recommendation.selected?.providerID, "go", `${label}: sticky stays first over the boosted cursor and priority codex`)
          if (by !== "weighted-pace") assert.equal(diag?.recommendation.reasonCode, "category-sticky", label)
        } else if (by !== "weighted-pace") {
          assert.equal(diag?.recommendation.selected?.providerID, "codex", `${label}: flag-off priority beats sticky on hard strategies`)
        }
      } finally {
        await h.routing.dispose()
      }
    }
  }

  // (c) a manual pin stays first even while another model is boosted (with and without an active sticky model).
  const pinConfig = parseConfig({
    categories: { fast: { models: ["go/glm-5", "codex/gpt-5.4", "cursor/composer-2"], pick: { by: "in-order" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { go: "go", codex: "codex", cursor: "cursor" },
    providerPriority: ["go"],
    preferExpiringBankedResets: true,
  })
  let pinUsage = reading(at, { go: ok(), codex: limited(), cursor: limited() })
  const hPin = await harness(pinConfig, trio, { usage: pinUsage, read: () => pinUsage })
  try {
    hPin.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    await hPin.prompt("s")
    pinUsage = boostedCursor()
    await hPin.routing.refresh()
    await hPin.routing.pin("reviewer", { providerID: "codex", modelID: "gpt-5.4" })
    const pinned = await hPin.routing.diagnoseSession("s")
    assert.equal(pinned?.recommendation.selected?.providerID, "codex", "the pin stays first over the boosted cursor, priority go, and sticky go")
    assert.equal(pinned?.recommendation.reasonCode, "manual-pin")
    await hPin.routing.unpin("reviewer")
    const unpinned = await hPin.routing.diagnoseSession("s")
    assert.equal(unpinned?.recommendation.selected?.providerID, "go", "after unpinning, sticky go stays first over the boost")
  } finally {
    await hPin.routing.dispose()
  }
})

test("preferExpiringBankedResets promotes lower-weight models on weighted strategies and breaks expiry ties by underlying order", async (t) => {
  const at = 6_450 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "codex", modelID: "gpt-5.4" },
    { providerID: "go", modelID: "glm-5" },
    { providerID: "cursor", modelID: "composer-2" },
  ]
  const weightedUsage = reading(at, {
    codex: providerSource(at, [{ name: "5h", usedPercent: 5, state: "ok", resetsAt: at + 180 * MIN }]),
    go: providerSource(at, [{ name: "5h", usedPercent: 30, state: "ok", resetsAt: at + 180 * MIN }]),
    cursor: {
      ...providerSource(at, [{ name: "5h", usedPercent: 95, state: "ok", resetsAt: at + 180 * MIN }]),
      bankedResets: [{ kind: "model", model: "composer-2", count: 1, expiresAt: at + 15 * MIN }],
    },
  })

  // Weighted-pace and weighted-priority: lower-weight expiring cursor is promoted ahead of
  // higher-weight providerPriority-preferred codex, while non-boosted order matches flag-off.
  const strategies = [
    {
      name: "weighted-pace",
      pick: { by: "weighted-pace" as const },
    },
    {
      name: "weighted-priority",
      pick: {
        by: "weighted-priority" as const,
        weights: { "codex/gpt-5.4": 100, "go/glm-5": 10, "cursor/composer-2": 1 },
      },
    },
    {
      name: "window-protection",
      pick: { by: "window-protection" as const },
    },
  ]
  for (const { name, pick } of strategies) {
    const base = {
      categories: { fast: { models: ["codex/gpt-5.4", "go/glm-5", "cursor/composer-2"], pick } },
      plans: { review: ["@fast"] },
      agents: { reviewer: "review" },
      usageSources: { codex: "codex", go: "go", cursor: "cursor" },
      providerPriority: ["codex"],
    }
    const hOff = await harness(parseConfig({ ...base, preferExpiringBankedResets: false }), models, { usage: weightedUsage })
    const hOn = await harness(parseConfig({ ...base, preferExpiringBankedResets: true }), models, { usage: weightedUsage })
    try {
      // Find a deterministic session ID where flag-off ranks codex ahead of cursor so the hoist is non-trivial.
      let sid = "s-0"
      let offOrder: string[] = []
      for (let i = 0; i < 30; i++) {
        sid = `s-${i}`
        hOff.sessions[sid] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
        const diag = await hOff.routing.diagnoseSession(sid)
        offOrder = diag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`) ?? []
        if (offOrder[0] === "codex/gpt-5.4") break
      }
      assert.equal(offOrder[0], "codex/gpt-5.4", `${name}: baseline has higher-weight providerPriority codex first`)
      hOn.sessions[sid] = { agent: "reviewer", model: { providerID: "host", id: "host" } }
      const onDiag = await hOn.routing.diagnoseSession(sid)
      const onOrder = onDiag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`) ?? []
      assert.equal(onOrder[0], "cursor/composer-2", `${name}: expiring lower-weight cursor promoted first`)
      assert.deepEqual(
        onOrder.slice(1),
        offOrder.filter((id) => id !== "cursor/composer-2"),
        `${name}: non-boosted relative order equals flag-off`,
      )
    } finally {
      await hOff.routing.dispose()
      await hOn.routing.dispose()
    }
  }

  // Two boosted models with providerPriority opposite to expiry order: expiry wins; ties preserve order.
  const twoBoostConfig = parseConfig({
    categories: { fast: { models: ["cursor/composer-2", "go/glm-5", "codex/gpt-5.4"], pick: { by: "in-order" } } },
    plans: { review: ["@fast"] },
    agents: { reviewer: "review" },
    usageSources: { codex: "codex", go: "go", cursor: "cursor" },
    providerPriority: ["codex", "go"],
    preferExpiringBankedResets: true,
  })
  const oppositeExpiry = reading(at, {
    codex: {
      ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      bankedResets: [{ kind: "model", model: "gpt-5.4", count: 1, expiresAt: at + 30 * MIN }],
    },
    go: {
      ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      bankedResets: [{ kind: "model", model: "glm-5", count: 1, expiresAt: at + 10 * MIN }],
    },
    cursor: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
  })
  const tiedExpiry = reading(at, {
    codex: {
      ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      bankedResets: [{ kind: "model", model: "gpt-5.4", count: 1, expiresAt: at + 20 * MIN }],
    },
    go: {
      ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      bankedResets: [{ kind: "model", model: "glm-5", count: 1, expiresAt: at + 20 * MIN }],
    },
    cursor: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
  })
  const hOpp = await harness(twoBoostConfig, models, { usage: oppositeExpiry })
  const hTie = await harness(twoBoostConfig, models, { usage: tiedExpiry })
  try {
    hOpp.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    const oppDiag = await hOpp.routing.diagnoseSession("s")
    assert.deepEqual(
      oppDiag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["go/glm-5", "codex/gpt-5.4", "cursor/composer-2"],
      "soonest expiry beats higher providerPriority among two boosted models",
    )

    hTie.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    const tieDiag = await hTie.routing.diagnoseSession("s")
    assert.deepEqual(
      tieDiag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["codex/gpt-5.4", "go/glm-5", "cursor/composer-2"],
      "equal expiry ties preserve underlying providerPriority order",
    )
  } finally {
    await hOpp.routing.dispose()
    await hTie.routing.dispose()
  }
})

test("preferExpiringBankedResets scopes kind: general to own family on multi-family sources and fails closed on unknown multi-family sources", async (t) => {
  const at = 6_500 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "go", modelID: "glm-5" },
    { providerID: "google-agy-acp", modelID: "gemini-4-neon" },
    { providerID: "google-agy-acp", modelID: "claude-opus-5-5" },
    { providerID: "codex", modelID: "gpt-5.4" },
    { providerID: "cursor", modelID: "alpha-1" },
  ]
  const usage = reading(at, {
    go: providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
    antigravity: {
      ...providerSource(at, [
        { name: "gemini_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN },
        { name: "claude_gpt_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN },
      ]),
      bankedResets: [{ kind: "general", count: 1, expiresAt: at + 15 * MIN }],
    },
    codex: {
      ...providerSource(at, [
        { name: "primary_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN },
        { name: "secondary_7d", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MIN },
      ]),
      bankedResets: [{ kind: "general", count: 1, expiresAt: at + 15 * MIN }],
    },
    cursor: {
      ...providerSource(at, [
        { name: "alpha_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN },
        { name: "beta_weekly", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MIN },
      ]),
      bankedResets: [{ kind: "general", count: 1, expiresAt: at + 15 * MIN }],
    },
  })

  const config = parseConfig({
    categories: {
      agyMixed: { models: ["go/glm-5", "google-agy-acp/claude-opus-5-5", "google-agy-acp/gemini-4-neon"], pick: { by: "in-order" } },
      singleFam: { models: ["go/glm-5", "codex/gpt-5.4"], pick: { by: "in-order" } },
      unknownMulti: { models: ["go/glm-5", "cursor/alpha-1"], pick: { by: "in-order" } },
    },
    plans: {
      agy: ["@agyMixed"],
      single: ["@singleFam"],
      unknown: ["@unknownMulti"],
    },
    agents: { a: "agy", s: "single", u: "unknown" },
    usageSources: { go: "go", "google-agy-acp": "antigravity", codex: "codex", cursor: "cursor" },
    preferExpiringBankedResets: true,
  })

  const h = await harness(config, models, { usage })
  try {
    h.sessions.agy = { agent: "a", model: { providerID: "host", id: "host" } }
    const agyDiag = await h.routing.diagnoseSession("agy")
    assert.deepEqual(
      agyDiag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["google-agy-acp/gemini-4-neon", "go/glm-5", "google-agy-acp/claude-opus-5-5"],
      "antigravity general reset boosts own-family gemini model, not claude model on the same source",
    )
    assert.equal(agyDiag?.recommendation.selected?.modelID, "gemini-4-neon")

    h.sessions.single = { agent: "s", model: { providerID: "host", id: "host" } }
    const singleDiag = await h.routing.diagnoseSession("single")
    assert.deepEqual(
      singleDiag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["codex/gpt-5.4", "go/glm-5"],
      "single-/no-family source general reset still boosts its models",
    )

    h.sessions.unknown = { agent: "u", model: { providerID: "host", id: "host" } }
    const unknownDiag = await h.routing.diagnoseSession("unknown")
    assert.deepEqual(
      unknownDiag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["go/glm-5", "cursor/alpha-1"],
      "unknown multi-family source fails closed on general reset",
    )
  } finally {
    await h.routing.dispose()
  }
})

test("preferExpiringBankedResets promotes weekly resets on codex and claude-agent through category ordering", async (t) => {
  const at = 6_600 * MIN
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "go", modelID: "glm-5" },
    { providerID: "codex", modelID: "gpt-5.4" },
    { providerID: "claude-agent", modelID: "claude-opus-5-5" },
  ]
  // go's weekly entry would expire soonest if honored; it must stay ignored.
  const usage = reading(at, {
    go: {
      ...providerSource(at, [{ name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN }]),
      bankedResets: [{ kind: "weekly", count: 1, expiresAt: at + 5 * MIN }],
    },
    codex: {
      ...providerSource(at, [
        { name: "primary_5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN },
        { name: "secondary_7d", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MIN },
      ]),
      bankedResets: [{ kind: "weekly", count: 1, expiresAt: at + 15 * MIN }],
    },
    "claude-agent": {
      ...providerSource(at, [
        { name: "5h", usedPercent: 10, state: "ok", resetsAt: at + 60 * MIN },
        { name: "7d", usedPercent: 10, state: "ok", resetsAt: at + 7 * 24 * 60 * MIN },
      ]),
      bankedResets: [{ kind: "weekly", count: 1, expiresAt: at + 30 * MIN }],
    },
  })

  const config = parseConfig({
    categories: {
      codexWeekly: { models: ["go/glm-5", "codex/gpt-5.4"], pick: { by: "in-order" } },
      claudeWeekly: { models: ["go/glm-5", "claude-agent/claude-opus-5-5"], pick: { by: "in-order" } },
    },
    plans: { cx: ["@codexWeekly"], cl: ["@claudeWeekly"] },
    agents: { cx: "cx", cl: "cl" },
    usageSources: { go: "go", codex: "codex", "claude-agent": "claude-agent" },
    preferExpiringBankedResets: true,
  })

  const h = await harness(config, models, { usage })
  try {
    h.sessions.cx = { agent: "cx", model: { providerID: "host", id: "host" } }
    const codexDiag = await h.routing.diagnoseSession("cx")
    assert.deepEqual(
      codexDiag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["codex/gpt-5.4", "go/glm-5"],
      "codex weekly reset promotes gpt-5.4; go weekly stays ignored",
    )
    assert.equal(codexDiag?.recommendation.selected?.modelID, "gpt-5.4")

    h.sessions.cl = { agent: "cl", model: { providerID: "host", id: "host" } }
    const claudeDiag = await h.routing.diagnoseSession("cl")
    assert.deepEqual(
      claudeDiag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["claude-agent/claude-opus-5-5", "go/glm-5"],
      "claude-agent weekly reset promotes claude-opus-5-5; go weekly stays ignored",
    )
    assert.equal(claudeDiag?.recommendation.selected?.modelID, "claude-opus-5-5")
  } finally {
    await h.routing.dispose()
  }
})

test("banked resets far from expiry or without one are promoted on an on-pace window, known expiry first", async (t) => {
  const day = 24 * 60 * MIN
  const at = 100 * day
  t.mock.method(Date, "now", () => at)
  const models: ModelRef[] = [
    { providerID: "go", modelID: "glm-5" },
    { providerID: "cursor", modelID: "composer-2" },
    { providerID: "codex", modelID: "gpt-5.4" },
  ]
  // 90% after 4 days of 7: comfortably on course to fill.
  const window = { name: "secondary_7d", usedPercent: 90, state: "ok" as const, resetsAt: at + 3 * day }
  const usage = reading(at, {
    go: providerSource(at, []),
    cursor: { ...providerSource(at, []), bankedResets: [{ kind: "model", model: "composer-2", count: 1, expiresAt: null }] },
    codex: { ...providerSource(at, [window]), bankedResets: [{ kind: "weekly", count: 1, expiresAt: at + 30 * day }] },
  })
  const h = await harness(parseConfig({
    categories: { primary: { models: ["go/glm-5", "cursor/composer-2", "codex/gpt-5.4"] } },
    plans: { review: ["@primary"] },
    agents: { reviewer: "review" },
    usageSources: { go: "go", cursor: "cursor", codex: "codex" },
    preferExpiringBankedResets: true,
  }), models, { usage })
  try {
    assert.deepEqual((await h.routing.status() as { boostedModels?: unknown }).boostedModels, [
      { providerID: "codex", modelID: "gpt-5.4", expiresAt: at + 30 * day },
      { providerID: "cursor", modelID: "composer-2", expiresAt: null },
    ])
    h.sessions.s = { agent: "reviewer", model: { providerID: "host", id: "host" } }
    const diag = await h.routing.diagnoseSession("s")
    assert.deepEqual(
      diag?.session.plan?.candidates.map((m) => `${m.providerID}/${m.modelID}`),
      ["codex/gpt-5.4", "cursor/composer-2", "go/glm-5"],
    )
  } finally {
    await h.routing.dispose()
  }
})

test("an expiry date that drops out does not swap the leading provider or reload agents", async (t) => {
  const day = 24 * 60 * MIN
  let at = 100 * day
  t.mock.method(Date, "now", () => at)
  const soon = at + 5 * day
  const later = at + 9 * day
  let codexExpiry: number | null = soon
  const banked = (expiresAt: number | null): Partial<UsageSource> =>
    ({ bankedResets: [{ kind: "weekly", count: 1, expiresAt }] })
  const read = () => reading(at, {
    "claude-agent": providerSource(at, [], banked(later)),
    codex: providerSource(at, [], banked(codexExpiry)),
  })
  const agents: Record<string, { id: string; model?: { providerID: string; id: string } }> = { reviewer: { id: "reviewer" } }
  const editor = {
    get: (id: string) => agents[id],
    update: (id: string, fn: (agent: (typeof agents)[string]) => void) => fn(agents[id]),
  }
  let transform: ((e: typeof editor) => void) | undefined
  let reloads = 0
  const routing = await registerAgentRouting({
    model: { list: async () => ({ data: [
      { providerID: "claude", id: "opus", enabled: true },
      { providerID: "codex", id: "gpt-5.4", enabled: true },
    ] }) },
    storage: {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
      scan: async () => ({ entries: [] }),
    },
    rpc: () => ({ status: async () => rawReading(read()) }),
    agent: {
      transform: async (cb: (e: typeof editor) => void) => { transform = cb; return { dispose: async () => {} } },
      reload: async () => { reloads++; transform?.(editor) },
    },
    location: { directory: "project-reset-expiry-flicker" },
  } as never, parseConfig({
    categories: { primary: { models: ["claude/opus", "codex/gpt-5.4"] } },
    plans: { review: ["@primary"] },
    agents: { reviewer: "review" },
    usageSources: { claude: "claude-agent", codex: "codex" },
    preferExpiringBankedResets: true,
  }), read())
  try {
    const boosted = async () => (await routing!.status() as { boostedModels?: unknown }).boostedModels
    const expected = [
      { providerID: "codex", modelID: "gpt-5.4", expiresAt: soon },
      { providerID: "claude", modelID: "opus", expiresAt: later },
    ]
    for (const next of [soon, null, soon, null]) {
      codexExpiry = next
      at += MIN
      assert.equal(await routing!.refresh(), false, `codex expiry ${next}`)
      assert.deepEqual(await boosted(), expected)
    }
    assert.equal(reloads, 1)
    assert.deepEqual(agents.reviewer.model, { providerID: "codex", id: "gpt-5.4" })
  } finally {
    await routing!.dispose()
  }
})

test("refresh reloads agent registration when the boosted set changes, without churn", async (t) => {
  const day = 24 * 60 * MIN
  let at = 100 * day
  t.mock.method(Date, "now", () => at)
  const start = at
  let usedPercent = 30
  let expiries: Array<number | null> = []
  const read = () => reading(at, {
    go: providerSource(at, []),
    codex: {
      ...providerSource(at, [{ name: "secondary_7d", usedPercent, state: "ok", resetsAt: start + 3 * day }]),
      bankedResets: expiries.map((expiresAt) => ({ kind: "weekly" as const, count: 1, expiresAt })),
    },
  })
  const agents: Record<string, { id: string; model?: { providerID: string; id: string } }> = { reviewer: { id: "reviewer" } }
  const editor = {
    get: (id: string) => agents[id],
    update: (id: string, fn: (agent: (typeof agents)[string]) => void) => fn(agents[id]),
  }
  let transform: ((e: typeof editor) => void) | undefined
  let reloads = 0
  const routing = await registerAgentRouting({
    model: { list: async () => ({ data: [
      { providerID: "go", id: "glm-5", enabled: true },
      { providerID: "codex", id: "gpt-5.4", enabled: true },
    ] }) },
    storage: {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
      scan: async () => ({ entries: [] }),
    },
    rpc: () => ({ status: async () => rawReading(read()) }),
    agent: {
      transform: async (cb: (e: typeof editor) => void) => { transform = cb; return { dispose: async () => {} } },
      reload: async () => { reloads++; transform?.(editor) },
    },
    location: { directory: "project-reload-pace" },
  } as never, parseConfig({
    categories: { primary: { models: ["go/glm-5", "codex/gpt-5.4"] } },
    plans: { review: ["@primary"] },
    agents: { reviewer: "review" },
    usageSources: { go: "go", codex: "codex" },
    preferExpiringBankedResets: true,
  }), read())
  try {
    assert.deepEqual(agents.reviewer.model, { providerID: "go", id: "glm-5" })
    assert.equal(reloads, 1)

    const step = async (percent: number, next: Array<number | null>) => {
      usedPercent = percent
      expiries = next
      at += MIN
      return routing!.refresh()
    }
    // Unchanged reading does not reload.
    assert.equal(await step(30, []), false)
    assert.equal(reloads, 1)

    // A reset appears: status and the registered agent model both switch to codex.
    assert.equal(await step(30, [start + 30 * day]), true)
    assert.equal(reloads, 2)
    assert.deepEqual(agents.reviewer.model, { providerID: "codex", id: "gpt-5.4" })
    assert.equal("boostedModels" in await routing!.status(), true)

    // Pace changes and an expiry that drops out and returns do not churn reloads.
    assert.equal(await step(80, [start + 30 * day]), false)
    assert.equal(await step(80, [null]), false)
    assert.equal(await step(99, [start + 30 * day]), false)
    assert.equal(reloads, 2)
    assert.deepEqual(agents.reviewer.model, { providerID: "codex", id: "gpt-5.4" })

    // A full window ends the preference through eligibility.
    assert.equal(await step(100, [start + 30 * day]), true)
    assert.equal(reloads, 3)
    assert.deepEqual(agents.reviewer.model, { providerID: "go", id: "glm-5" })
    assert.equal("boostedModels" in await routing!.status(), false)
  } finally {
    await routing!.dispose()
  }
})
