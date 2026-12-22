import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { expandPlan, isIgnoredProjectDirectory, parseConfig, type CategoryDef, type ModelRef, type PlanOrder } from "../src/config.ts"

test("ignored directories are validated, default empty, and preserve the typed paths", () => {
  assert.deepEqual(parseConfig({}).ignoredProjectDirectories, [])
  const paths = ["C:\\Work\\Ignored\\", "//Server/Share/Folder/", "/home/Me/project//"]
  assert.deepEqual(parseConfig({ ignoredProjectDirectories: paths }).ignoredProjectDirectories, paths)
  assert.equal(parseConfig({ ignoredProjectDirectories: Array(200).fill("/" + "a".repeat(1023)) }).ignoredProjectDirectories.length, 200)
  const adopted = parseConfig({ ignoredProjectDirectories: paths })
  Object.assign(adopted, parseConfig({}))
  assert.deepEqual(adopted.ignoredProjectDirectories, [], "removing the option resets adopted configuration")
  for (const value of [null, "relative", Array(201).fill("/work/project"), [1], [""],
    ["relative/path"], ["C:relative"], ["\\rooted"], ["/"], ["C:/"], ["//server/share/"],
    ["//server"], ["/work/../project"], ["/work/./project"], ["/work/*"], ["/work/?"],
    ["/work/\nproject"], ["/work/\u007fproject"], [" /work/project"], ["/" + "a".repeat(1024)]]) {
    assert.throws(() => parseConfig({ ignoredProjectDirectories: value }), /ignoredProjectDirectories/)
  }
})

test("provider priority defaults empty, trims entries, drops duplicates, and keeps order", () => {
  assert.deepEqual(parseConfig({}).providerPriority, [])
  assert.deepEqual(
    parseConfig({ providerPriority: ["  openai  ", "claude-agent", "openai", "opencode-go"] }).providerPriority,
    ["openai", "claude-agent", "opencode-go"],
  )
  assert.deepEqual(parseConfig({ providerPriority: [] }).providerPriority, [])
  for (const value of ["openai", [1], [""], ["   "], [null], ["openai", {}]]) {
    assert.throws(() => parseConfig({ providerPriority: value }), /providerPriority/)
  }
  assert.throws(() => parseConfig({ providerPriority: ["openai", 1] }), /providerPriority\[1\]/)
  assert.throws(() => parseConfig({ providerPriority: ["openai", "   "] }), /providerPriority\[1\]/)
  // A `providerID:family` entry needs both halves without internal whitespace or extra colons.
  for (const value of ["provider:", ":family", ":", "provider: gemini", "provider :gemini", "provider::gemini", "a:b:c", "foo bar"]) {
    assert.throws(
      () => parseConfig({ providerPriority: [value] }),
      /providerPriority\[0\]: expected providerID or providerID:family/,
      value,
    )
  }
})

test("directory matching is boundary-aware, cross-platform, and reversible", () => {
  const ignored = ["C:\\Work\\Ignored\\", "\\\\SERVER\\Share\\Folder", "/home/Me/project/"]
  for (const path of ["c:/work/IGNORED", "C:/work//ignored/child/", "//server/share/folder/child", "/home/Me/project/child"]) {
    assert.equal(isIgnoredProjectDirectory(path, ignored), true, path)
    assert.equal(isIgnoredProjectDirectory(path, []), false, path)
  }
  for (const path of ["C:/work/ignored-sibling", "//server/share/folder-other", "/home/me/project", "/home/Me/project-other", "/", "relative/path"]) {
    assert.equal(isIgnoredProjectDirectory(path, ignored), false, path)
  }
})

test("example config parses", async () => {
  const input = JSON.parse(await readFile(new URL("../examples/quartermaster.json", import.meta.url), "utf8"))
  assert.equal(parseConfig(input).plans.review.length, 4)
})

test("normalizes candidates, variants, bindings, and defaults", () => {
  const config = parseConfig({
    plans: { review: ["provider-a/quality", { id: "provider-b/backup", variant: "fast" }] },
    agents: { reviewer: "review" },
    workTypes: { audit: "review" },
    usageSources: { "provider-a": "codex" },
    quotaExemptModels: ["provider-a/free-model"],
    localEndpoints: { ollama: "http://127.0.0.1:11434" },
  })
  assert.deepEqual(config.plans.review, [
    { providerID: "provider-a", modelID: "quality" },
    { providerID: "provider-b", modelID: "backup", variant: "fast" },
  ])
  assert.deepEqual(config.agents, { reviewer: "review" })
  assert.deepEqual(config.workTypes, { audit: "review" })
  assert.deepEqual(config.usageSources, { "provider-a": "codex" })
  assert.deepEqual(config.quotaExemptModels, ["provider-a/free-model"])
  assert.equal(config.providerCooldownMs, 300_000)
  assert.equal(config.localHealthTimeoutMs, 2_000)
  assert.deepEqual(config.localEndpoints, { ollama: "http://127.0.0.1:11434/" })
})

test("accepts an antigravity usage source", () => {
  assert.deepEqual(
    parseConfig({ usageSources: { "google-agy-acp": "antigravity" } }).usageSources,
    { "google-agy-acp": "antigravity" },
  )
})

test("keeps a category reference in the plan and expands it on demand", () => {
  const config = parseConfig({
    categories: {
      fast: ["provider-a/quick", { id: "provider-b/quick", variant: "low" }],
      deep: ["provider-c/think"],
    },
    plans: { review: ["@deep", "provider-a/quality", { category: "fast" }] },
  })
  assert.deepEqual(config.categories.fast, {
    models: [{ providerID: "provider-a", modelID: "quick" }, { providerID: "provider-b", modelID: "quick", variant: "low" }],
  })
  assert.deepEqual(config.plans.review, [
    { category: "deep" },
    { providerID: "provider-a", modelID: "quality" },
    { category: "fast" },
  ])
  assert.deepEqual(expandPlan(config.plans.review, config.categories).map((model) => model.modelID),
    ["think", "quality", "quick", "quick"])
})

test("expandPlan keeps the first occurrence and drops an explicit duplicate slot", () => {
  const config = parseConfig({
    categories: { fast: ["provider-a/one", "provider-a/two"] },
    plans: { review: ["provider-a/two", "@fast", "provider-a/one"] },
  })
  assert.deepEqual(
    expandPlan(config.plans.review, config.categories).map((model) => model.modelID),
    ["two", "one"],
    "the explicit slot wins and the later category and literal copies are dropped",
  )
  const reversed = parseConfig({
    categories: { fast: ["provider-a/two"] },
    plans: { review: ["@fast", "provider-a/two"] },
  })
  assert.deepEqual(
    expandPlan(reversed.plans.review, reversed.categories).map((model) => model.modelID),
    ["two"],
    "a literal copy after a category expansion is dropped",
  )
})

test("parses a category pick policy and rejects an unknown strategy", () => {
  const config = parseConfig({
    categories: { fast: { models: ["provider-a/quick"], pick: { by: "reset-soonest", path: ["provider-a", "provider-b"] } } },
    plans: { review: ["@fast"] },
  })
  assert.deepEqual(config.categories.fast.pick, { by: "reset-soonest", path: ["provider-a", "provider-b"] })
  const paced = parseConfig({
    categories: { fast: { models: ["provider-a/quick"], pick: { by: "pace" } } },
    plans: { review: ["@fast"] },
  })
  assert.deepEqual(paced.categories.fast.pick, { by: "pace" })
  const ordered = parseConfig({
    categories: { fast: { models: ["provider-a/quick"], pick: { by: "in-order" } } },
    plans: { review: ["@fast"] },
  })
  assert.deepEqual(ordered.categories.fast.pick, { by: "in-order" })
  for (const by of ["weighted-pace", "weighted-priority", "window-protection"]) {
    assert.deepEqual(
      parseConfig({ categories: { fast: { models: ["provider-a/quick"], pick: { by } } } }).categories.fast.pick,
      { by },
    )
  }
  // Priority weights ride with the strategy and must name this category's models.
  assert.deepEqual(
    parseConfig({
      categories: { fast: { models: ["provider-a/quick", "provider-b/steady"], pick: { by: "weighted-priority", weights: { "provider-a/quick": 4 } } } },
    }).categories.fast.pick,
    { by: "weighted-priority", weights: { "provider-a/quick": 4 } },
  )
  assert.throws(
    () => parseConfig({ categories: { fast: { models: ["provider-a/quick"], pick: { by: "weighted-priority", weights: { "provider-b/absent": 2 } } } } }),
    /not a model in this category/,
  )
  assert.throws(
    () => parseConfig({ categories: { fast: { models: ["provider-a/quick"], pick: { by: "weighted-priority", weights: { "provider-a/quick": 0 } } } } }),
    /expected a positive number/,
  )
  assert.throws(
    () => parseConfig({ categories: { fast: { models: ["provider-a/quick"], pick: { by: "cheapest" } } } }),
    /expected in-order, reset-soonest, pace, weighted-pace, weighted-priority or window-protection/,
  )
  assert.throws(
    () => parseConfig({ categories: { fast: { models: ["provider-a/quick"], pick: { by: "reset-soonest", other: 1 } } } }),
    /unknown field/,
  )
})

test("rejects unknown categories, empty categories, and duplicate plan candidates", () => {
  assert.throws(() => parseConfig({ plans: { review: ["@missing"] } }), /unknown category/)
  assert.throws(() => parseConfig({ categories: { fast: [] }, plans: {} }), /non-empty array/)
  assert.throws(
    () => parseConfig({ categories: { fast: ["provider-a/quick"] }, plans: { review: ["@fast", "@fast"] } }),
    /duplicate model candidate/,
  )
})

test("parses opt-in token budgets without enabling them by default", () => {
  assert.equal(parseConfig({}).budgets, undefined)
  assert.deepEqual(parseConfig({ budgets: [
    { id: "project-month", dimension: "project", mode: "advisory", limitTokens: 1_000_000, windowMs: 30 * 86_400_000 },
    { id: "provider-day", dimension: "provider", mode: "advisory", target: "provider-a", limitTokens: 20_000, windowMs: 86_400_000 },
    { id: "model-day", dimension: "model", mode: "advisory", target: "provider-a/model-a", limitTokens: 10_000, windowMs: 86_400_000 },
    { id: "plugin-day", dimension: "plugin", mode: "advisory", target: "consumer", limitTokens: 5_000, windowMs: 86_400_000 },
  ] }).budgets, [
    { id: "project-month", dimension: "project", mode: "advisory", limitTokens: 1_000_000, windowMs: 30 * 86_400_000 },
    { id: "provider-day", dimension: "provider", mode: "advisory", target: "provider-a", limitTokens: 20_000, windowMs: 86_400_000 },
    { id: "model-day", dimension: "model", mode: "advisory", target: "provider-a/model-a", limitTokens: 10_000, windowMs: 86_400_000 },
    { id: "plugin-day", dimension: "plugin", mode: "advisory", target: "consumer", limitTokens: 5_000, windowMs: 86_400_000 },
  ])
})

test("validates optional token cost rates and exact model variants", () => {
  const rate = { providerID: "provider-a", modelID: "model-a", variant: "fast", inputPerMillion: 0.5, outputPerMillion: 1.25, currency: "USD", source: "provider rate page", asOf: 1_700_000_000_000 }
  assert.deepEqual(parseConfig({ tokenRates: [rate] }).tokenRates, [rate])
  for (const rates of [
    [{ ...rate, inputPerMillion: -1 }],
    [{ ...rate, outputPerMillion: Number.POSITIVE_INFINITY }],
    [{ ...rate, currency: "usd" }],
    [{ ...rate, asOf: 1.5 }],
    [{ ...rate, extra: true }],
    [rate, rate],
  ]) assert.throws(() => parseConfig({ tokenRates: rates }), /tokenRates/)
  assert.throws(() => parseConfig({ tokenRates: Array.from({ length: 101 }, (_, i) => ({ ...rate, modelID: `model-${i}` })) }), /at most 100/)
})

test("rejects invalid budget dimensions, targets, windows, limits, and duplicate IDs", () => {
  const budget = { id: "day", dimension: "project", limitTokens: 10, windowMs: 1_000 }
  assert.throws(() => parseConfig({ budgets: [{ ...budget, dimension: "session" }] }), /budgets\[0\]\.dimension/)
  assert.throws(() => parseConfig({ budgets: [{ ...budget, target: "project-a" }] }), /project budgets do not accept a target/)
  assert.throws(() => parseConfig({ budgets: [{ ...budget, limitTokens: 0 }] }), /limitTokens: expected a positive safe integer/)
  assert.throws(() => parseConfig({ budgets: [{ id: "day", dimension: "project", windowMs: 1_000 }] }), /at least one of limitTokens or limitUSD/)
  assert.throws(() => parseConfig({ budgets: [{ ...budget, limitUSD: 0 }] }), /limitUSD: expected a finite number greater than zero/)
  const usdOnly = parseConfig({ budgets: [{
    id: "usd-only", dimension: "project", limitUSD: 12.5, windowMs: 1_000,
  }] }).budgets
  assert.ok(usdOnly)
  assert.deepEqual(usdOnly[0], {
    id: "usd-only", dimension: "project", mode: "advisory", limitUSD: 12.5, windowMs: 1_000,
  })
  assert.throws(() => parseConfig({ budgets: [{ ...budget, windowMs: 1.5 }] }), /windowMs: expected a positive safe integer/)
  assert.throws(() => parseConfig({ budgets: [{ ...budget, id: "day" }, { ...budget, id: "day" }] }), /duplicate budget ID/)
  assert.throws(() => parseConfig({ budgets: [{ ...budget, dimension: "model", target: "unqualified" }] }), /target: expected providerID\/modelID/)
  assert.throws(() => parseConfig({ budgets: [{ ...budget, mode: "enforce" }] }), /mode: expected advisory or strict/)
})

test("normalizes calendar budget windows and rejects invalid window definitions", () => {
  assert.deepEqual(parseConfig({ budgets: [{
    id: "calendar-day", dimension: "project", mode: "advisory", limitTokens: 10,
    calendarWindow: { unit: "day" },
  }] }).budgets, [{
    id: "calendar-day", dimension: "project", mode: "advisory", limitTokens: 10,
    calendarWindow: { unit: "day", timeZone: "UTC" },
  }])
  assert.throws(() => parseConfig({ budgets: [{
    id: "bad-unit", dimension: "project", limitTokens: 10,
    calendarWindow: { unit: "year" },
  }] }), /calendarWindow\.unit/)
  assert.throws(() => parseConfig({ budgets: [{
    id: "bad-zone", dimension: "project", limitTokens: 10,
    calendarWindow: { unit: "day", timeZone: "Mars\/Phobos" },
  }] }), /calendarWindow\.timeZone/)
  assert.throws(() => parseConfig({ budgets: [{
    id: "both", dimension: "project", limitTokens: 10, windowMs: 1000,
    calendarWindow: { unit: "day" },
  }] }), /exactly one/)
  assert.throws(() => parseConfig({ budgets: [{
    id: "neither", dimension: "project", limitTokens: 10,
  }] }), /exactly one/)
})

test("preserves slashes inside provider model IDs", () => {
  assert.deepEqual(parseConfig({ plans: { review: ["openrouter/vendor/model"] } }).plans.review[0], {
    providerID: "openrouter",
    modelID: "vendor/model",
  })
})

test("allows no bindings and accepts custom durations", () => {
  assert.deepEqual(parseConfig({}), {
    plans: {}, categories: {}, agents: {}, workTypes: {}, usageSources: {}, quotaExemptModels: [], exclusiveModels: [], sharedRateLimits: [],
    probeRateLimits: [], probeIntervalMs: 300_000, probeMaxBackoffMs: 1_800_000,
    providerCooldownMs: 300_000, localHealthTimeoutMs: 2_000, localEndpoints: {}, fetchApiPrices: true,
    ignoredProjectDirectories: [], providerPriority: [], planAllowances: undefined, goAllowanceTier: undefined,
    preferExpiringBankedResets: false, bankedResetExpiryHorizonMs: 86_400_000,
  })
  assert.equal(parseConfig({ providerCooldownMs: 30, localHealthTimeoutMs: 50 }).providerCooldownMs, 30)
})

test("probing is opt-in and only accepts fully qualified model references", () => {
  assert.deepEqual(parseConfig({}).probeRateLimits, [], "probing must be off by default")
  assert.equal(parseConfig({}).probeIntervalMs, 300_000)
  assert.equal(parseConfig({}).probeMaxBackoffMs, 1_800_000)
  assert.deepEqual(parseConfig({ probeRateLimits: ["opencode/primary-free"] }).probeRateLimits, [
    { providerID: "opencode", modelID: "primary-free" },
  ])
  assert.deepEqual(parseConfig({ probeRateLimits: [{ id: "opencode/primary-free", variant: "fast" }] }).probeRateLimits, [
    { providerID: "opencode", modelID: "primary-free", variant: "fast" },
  ])
  assert.equal(parseConfig({ probeIntervalMs: 30_000 }).probeIntervalMs, 30_000)
  assert.equal(parseConfig({ probeMaxBackoffMs: 900_000 }).probeMaxBackoffMs, 900_000)
  assert.throws(() => parseConfig({ probeRateLimits: ["bad"] }), /probeRateLimits\[0\]/)
  assert.throws(() => parseConfig({ probeRateLimits: ["p/m", "p/m"] }), /probeRateLimits\[1\]: duplicate probe model/)
  assert.throws(() => parseConfig({ probeRateLimits: "p/m" }), /probeRateLimits: expected an array/)
  assert.throws(() => parseConfig({ probeRateLimits: [{ id: "p/m", extra: true }] }), /unknown field/)
  for (const probeIntervalMs of [0, -1, 1.5, "100", null]) {
    assert.throws(() => parseConfig({ probeIntervalMs }), /probeIntervalMs: expected a positive safe integer/)
  }
  for (const probeMaxBackoffMs of [0, -1, 1.5, "100", null]) {
    assert.throws(() => parseConfig({ probeMaxBackoffMs }), /probeMaxBackoffMs: expected a positive safe integer/)
  }
})

test("normalizes ordered module models with entry, module, and provider cooldowns", () => {
  const config = parseConfig({
    providerCooldownMs: 60_000,
    modules: {
      "opr-jev": {
        cooldownMs: 120_000,
        models: [{ id: "opencode/jev-1.13-free", cooldownMs: 900_000 }, "opencode/jev-1.13"],
      },
      generic: { models: [{ id: "openrouter/vendor/model", variant: "fast" }, "other/backup"] },
    },
  })
  assert.deepEqual(config.modules, {
    "opr-jev": {
      cooldownMs: 120_000,
      models: [
        { providerID: "opencode", modelID: "jev-1.13-free", cooldownMs: 900_000 },
        { providerID: "opencode", modelID: "jev-1.13", cooldownMs: 120_000 },
      ],
    },
    generic: {
      cooldownMs: 60_000,
      models: [
        { providerID: "openrouter", modelID: "vendor/model", variant: "fast", cooldownMs: 60_000 },
        { providerID: "other", modelID: "backup", cooldownMs: 60_000 },
      ],
    },
  })
  const { modules, ...native } = config
  assert.deepEqual(native, parseConfig({ providerCooldownMs: 60_000 }), "module models create no native plans, bindings, or exemptions")
  assert.equal(parseConfig().modules, undefined)
  const { modules: empty, ...defaults } = parseConfig({ modules: {} })
  assert.deepEqual(empty, {})
  assert.deepEqual(defaults, parseConfig())
  assert.equal(parseConfig({ modules: { example: { models: ["p/m"] } } }).modules?.example.models[0].cooldownMs, 300_000)
})

test("validates module names, profile shape, model references, and duplicate models", () => {
  for (const modules of [null, [], "opr-jev"]) {
    assert.throws(() => parseConfig({ modules }), /modules: expected an object/)
  }
  for (const id of ["", " ", " opr-jev", "opr-jev "]) {
    assert.throws(() => parseConfig({ modules: { [id]: { models: ["p/m"] } } }), /expected a non-empty string without surrounding whitespace/)
  }
  for (const profile of [null, [], "p/m", {}, { models: [] }, { models: "p/m" }]) {
    assert.throws(() => parseConfig({ modules: { example: profile } }), /modules\.example: expected/)
  }
  assert.throws(() => parseConfig({ modules: { example: { models: ["p/m"], timeoutMs: 100 } } }), /modules\.example\.timeoutMs: unknown field/)
  for (const model of [null, {}, 1, "unqualified", "/model", "p/", "p/white space", { id: "p/m", variant: " " }]) {
    assert.throws(() => parseConfig({ modules: { example: { models: [model] } } }), /modules\.example\.models\[0\]/)
  }
  assert.throws(() => parseConfig({ modules: { example: { models: [{ id: "p/m", extra: true }] } } }), /models\[0\]\.extra: unknown field/)
  for (const models of [["p/m", "p/m"], [{ id: "p/m", variant: "fast" }, { id: "p/m", variant: "slow" }]]) {
    assert.throws(() => parseConfig({ modules: { example: { models } } }), /models\[1\]: duplicate model candidate/)
  }
  assert.throws(() => parseConfig({ plans: { review: [{ id: "p/m", cooldownMs: 10 }] } }), /plans\.review\[0\]\.cooldownMs: unknown field/)
  assert.equal(parseConfig({ plans: { review: [{ id: "p/m", variant: "fast" }, { id: "p/m", variant: "slow" }] } }).plans.review.length, 2)
})

test("validates every module cooldown even when a model overrides it", () => {
  for (const cooldownMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "100", null]) {
    assert.throws(() => parseConfig({ modules: { example: { cooldownMs, models: [{ id: "p/m", cooldownMs: 1 }] } } }), /modules\.example\.cooldownMs: expected a positive safe integer/)
    assert.throws(() => parseConfig({ modules: { example: { models: [{ id: "p/m", cooldownMs }] } } }), /modules\.example\.models\[0\]\.cooldownMs: expected a positive safe integer/)
    assert.throws(() => parseConfig({ providerCooldownMs: cooldownMs, modules: { example: { cooldownMs: 1, models: ["p/m"] } } }), /providerCooldownMs: expected a positive safe integer/)
  }
  assert.equal(parseConfig({ modules: { example: { models: [{ id: "p/m", cooldownMs: Number.MAX_SAFE_INTEGER }] } } }).modules?.example.models[0].cooldownMs, Number.MAX_SAFE_INTEGER)
})

test("module examples in public docs parse with the documented cooldowns", async () => {
  for (const path of ["../README.md", "../docs/PLUGIN_INTEGRATION.md"]) {
    const text = await readFile(new URL(path, import.meta.url), "utf8")
    const section = text.split("Direct-call module profiles")[1]
    const example = section?.match(/```json\r?\n([\s\S]*?)\r?\n```/)?.[1]
    assert.ok(example, `${path} must include a module configuration example`)
    const profile = parseConfig(JSON.parse(example)).modules?.["opr-jev"]
    assert.deepEqual(profile?.models, [
      { providerID: "opencode", modelID: "jev-1.13-free", cooldownMs: 900_000 },
      { providerID: "opencode", modelID: "jev-1.13", cooldownMs: 300_000 },
    ])
  }
})

test("rejects empty plans, malformed refs, duplicate candidates, and invalid variants", () => {
  assert.throws(() => parseConfig({ plans: { review: [] } }), /plans\.review: expected a non-empty array/)
  assert.throws(() => parseConfig({ plans: { review: ["not-qualified"] } }), /plans\.review\[0\]\.id: expected providerID\/modelID/)
  assert.throws(() => parseConfig({ plans: { review: ["p/m", "p/m"] } }), /plans\.review\[1\]: duplicate model candidate/)
  assert.throws(() => parseConfig({ plans: { review: [{ id: "p/m", variant: " " }] } }), /plans\.review\[0\]\.variant/)
})

test("rejects bindings to unknown plans and unknown options", () => {
  assert.throws(() => parseConfig({ plans: { review: ["p/m"] }, agents: { reviewer: "missing" } }), /agents\.reviewer: unknown plan "missing"/)
  assert.throws(() => parseConfig({ plans: { review: ["p/m"] }, workTypes: { audit: "missing" } }), /workTypes\.audit: unknown plan "missing"/)
  assert.throws(() => parseConfig({ cooldown: 10 }), /options\.cooldown: unknown field/)
  assert.throws(() => parseConfig({ usageSources: { p: "other" } }), /usageSources\.p: expected one of go, codex, cursor/)
  assert.throws(() => parseConfig({ quotaExemptModels: ["bad"] }), /quotaExemptModels\[0\]: expected providerID\/modelID/)
  assert.throws(() => parseConfig({ quotaExemptModels: ["p/m", "p/m"] }), /quotaExemptModels\[1\]: duplicate model exemption/)
})

test("rejects invalid durations and non-loopback local endpoints", () => {
  assert.throws(() => parseConfig({ providerCooldownMs: 0 }), /providerCooldownMs: expected a positive safe integer/)
  assert.throws(() => parseConfig({ localHealthTimeoutMs: 1.5 }), /localHealthTimeoutMs: expected a positive safe integer/)
  assert.throws(() => parseConfig({ localEndpoints: { ollama: "https://example.com" } }), /localEndpoints\.ollama: expected a loopback HTTP\(S\) URL/)
  assert.throws(() => parseConfig({ localEndpoints: { ollama: "http://user:secret@localhost:11434" } }), /localEndpoints\.ollama: expected a loopback HTTP\(S\) URL/)
})

test("parses disjoint shared rate-limit groups", () => {
  assert.deepEqual(parseConfig({
    sharedRateLimits: [["opencode/deepseek-v4.1-flash-free", "opencode/glm-5.3-flash-free", "opencode/mimo-v2.6-flash-free"]],
  }).sharedRateLimits, [[
    { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" },
    { providerID: "opencode", modelID: "glm-5.3-flash-free" },
    { providerID: "opencode", modelID: "mimo-v2.6-flash-free" },
  ]])
  assert.deepEqual(parseConfig({ sharedRateLimits: [] }).sharedRateLimits, [])
  assert.throws(() => parseConfig({ sharedRateLimits: [["p/m"]] }), /sharedRateLimits\[0\]: expected at least two models/)
  assert.throws(() => parseConfig({ sharedRateLimits: [["p/m", "p/m"]] }), /duplicate model in group/)
  assert.throws(() => parseConfig({ sharedRateLimits: [["p/a", "p/b"], ["p/b", "p/c"]] }), /belongs to another shared rate-limit group/)
  assert.throws(() => parseConfig({ sharedRateLimits: "p/m" }), /sharedRateLimits: expected an array of model groups/)
})
test("parses an optional exclusive model list", () => {
  assert.deepEqual(parseConfig({ exclusiveModels: ["ninfer/qwen3-27b"] }).exclusiveModels, [
    { providerID: "ninfer", modelID: "qwen3-27b" },
  ])
  assert.deepEqual(parseConfig({ exclusiveModels: [] }).exclusiveModels, [])
  assert.throws(() => parseConfig({ exclusiveModels: ["bad"] }), /exclusiveModels\[0\]: expected providerID\/modelID/)
  assert.throws(() => parseConfig({ exclusiveModels: [" p/m"] }), /without surrounding whitespace/)
  assert.throws(() => parseConfig({ exclusiveModels: ["p/m", "p/m"] }), /duplicate exclusive model/)
  assert.throws(() => parseConfig({ exclusiveModels: "p/m" }), /exclusiveModels: expected an array/)
})

test("parses optional monthly allowance caps and names an invalid key", () => {
  assert.equal(parseConfig({}).planAllowances, undefined, "absent means no caps configured")
  assert.deepEqual(parseConfig({ planAllowances: { "opencode-go/deepseek-v4.1-flash": 100 } }).planAllowances, {
    "opencode-go/deepseek-v4.1-flash": 100,
  })
  // Like every other map option, a repeated key is already resolved by the object.
  assert.deepEqual(parseConfig({ planAllowances: Object.assign({}, { "p/m": 10 }, { "p/m": 20 }) }).planAllowances, { "p/m": 20 })
  assert.throws(() => parseConfig({ planAllowances: [] }), /planAllowances: expected an object/)
  assert.throws(() => parseConfig({ planAllowances: { "": 100 } }), /planAllowances\.: expected a non-empty string/)
  assert.throws(() => parseConfig({ planAllowances: { " p/m": 100 } }), /planAllowances\. p\/m: expected a non-empty string without surrounding whitespace/)
  assert.throws(() => parseConfig({ planAllowances: { pm: 100 } }), /planAllowances\.pm: expected providerID\/modelID/)
  for (const amount of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "100"]) {
    assert.throws(
      () => parseConfig({ planAllowances: { "p/m": amount } }),
      /planAllowances\.p\/m: expected a positive dollar amount/,
      String(amount),
    )
  }
})

test("Go allowance tier is explicit and omitted settings clear previously adopted allowances", () => {
  for (const tier of ["go", "go-plus", "go-teams"]) {
    assert.equal(parseConfig({ goAllowanceTier: tier }).goAllowanceTier, tier)
  }
  for (const tier of [null, "", "GO", " go", "go-team", true, ["go"]]) {
    assert.throws(() => parseConfig({ goAllowanceTier: tier }), /goAllowanceTier: expected one of/)
  }
  const config = parseConfig({ goAllowanceTier: "go-plus", planAllowances: { "opencode-go/model-a": 100 } })
  Object.assign(config, parseConfig({}))
  assert.equal(config.goAllowanceTier, undefined)
  assert.equal(config.planAllowances, undefined)
})

test("fetches first-party API prices by default and can be disabled", () => {
  assert.equal(parseConfig({}).fetchApiPrices, true)
  assert.equal(parseConfig({ fetchApiPrices: false }).fetchApiPrices, false)
  assert.equal(parseConfig({ fetchApiPrices: true }).fetchApiPrices, true)
  assert.throws(() => parseConfig({ fetchApiPrices: "no" }), /fetchApiPrices: expected a boolean/)
})

test("expiring banked reset routing preference defaults off, validates horizon, and resets on adoption", () => {
  assert.equal(parseConfig({}).preferExpiringBankedResets, false)
  assert.equal(parseConfig({}).bankedResetExpiryHorizonMs, 86_400_000)
  const enabled = parseConfig({ preferExpiringBankedResets: true, bankedResetExpiryHorizonMs: 3_600_000 })
  assert.equal(enabled.preferExpiringBankedResets, true)
  assert.equal(enabled.bankedResetExpiryHorizonMs, 3_600_000)
  Object.assign(enabled, parseConfig({}))
  assert.equal(enabled.preferExpiringBankedResets, false, "omitting the opt-in flag clears adopted config")
  assert.equal(enabled.bankedResetExpiryHorizonMs, 86_400_000, "omitting the horizon resets to 24h")
  for (const bad of ["yes", 1, null, {}]) {
    assert.throws(() => parseConfig({ preferExpiringBankedResets: bad }), /preferExpiringBankedResets: expected a boolean/)
  }
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3600", null]) {
    assert.throws(() => parseConfig({ bankedResetExpiryHorizonMs: bad }), /bankedResetExpiryHorizonMs: expected a positive safe integer/)
  }
})

test("expandPlan runs PlanOrder.promote after providerPriority and sticky hoist, keeping static expansion unchanged", () => {
  const config = parseConfig({
    categories: {
      hard: { models: ["other/m", "codex/gpt-5.4", "go/glm-5", "cursor/composer-2"] },
      weighted: { models: ["other/m", "codex/gpt-5.4", "go/glm-5", "cursor/composer-2"], pick: { by: "weighted-pace" } },
    },
    plans: { hard: ["@hard"], weighted: ["@weighted"] },
    providerPriority: ["codex"],
  })
  const keys = (models: readonly ModelRef[]) => models.map((m) => `${m.providerID}/${m.modelID}`)
  // Static expandPlan with no order keeps existing providerPriority behavior.
  assert.deepEqual(keys(expandPlan(config.plans.hard, config.categories, undefined, config.providerPriority)), [
    "codex/gpt-5.4", "other/m", "go/glm-5", "cursor/composer-2",
  ])
  // Sticky hoist inside order -> hard providerPriority -> promote yields boost > priority > sticky > rest.
  const orderWithStickyAndPromote: PlanOrder = Object.assign(
    (category: CategoryDef) => {
      const idx = category.models.findIndex((m) => m.providerID === "go")
      return idx <= 0 ? category.models : [category.models[idx], ...category.models.slice(0, idx), ...category.models.slice(idx + 1)]
    },
    {
      promote: (models: readonly ModelRef[]) => {
        const idx = models.findIndex((m) => m.providerID === "cursor")
        return idx <= 0 ? models : [models[idx], ...models.slice(0, idx), ...models.slice(idx + 1)]
      },
    },
  )
  assert.deepEqual(keys(expandPlan(config.plans.hard, config.categories, orderWithStickyAndPromote, config.providerPriority)), [
    "cursor/composer-2", "codex/gpt-5.4", "go/glm-5", "other/m",
  ])
  // Tie-break strategies skip hard providerPriority, so promote runs after sticky hoist only.
  assert.deepEqual(keys(expandPlan(config.plans.weighted, config.categories, orderWithStickyAndPromote, config.providerPriority)), [
    "cursor/composer-2", "go/glm-5", "other/m", "codex/gpt-5.4",
  ])
})
