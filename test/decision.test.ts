import assert from "node:assert/strict"
import test from "node:test"
import type { CategoryDef, ModelRef } from "../src/config.ts"
import {
  orderCategory, orderCategoryByPace, orderCategoryByProtectedPace, orderCategoryByWeightedPace,
  orderCategoryByWeightedPriority, preferExpiringBankedResets, prioritizeProviders, priorityWeight,
} from "../src/decision.ts"

const model = (providerID: string, modelID: string): ModelRef => ({ providerID, modelID })
const minute = 60_000
const now = 1_000 * minute

const category = (models: ModelRef[], pick?: CategoryDef["pick"]): CategoryDef =>
  (pick === undefined ? { models } : { models, pick })

const clock =
  (entries: Record<string, { resetsAt?: number; usedPercent?: number }>) =>
  (model: Pick<ModelRef, "providerID" | "modelID">) => entries[model.providerID]

test("reset-soonest puts the window that expires first at the front", () => {
  const fast = category(
    [model("far", "a"), model("soon", "b"), model("mid", "c")],
    { by: "reset-soonest" },
  )
  const ordered = orderCategory(fast, clock({
    far: { resetsAt: now + 300 * minute },
    soon: { resetsAt: now + 5 * minute },
    mid: { resetsAt: now + 60 * minute },
  }))
  assert.deepEqual(ordered.map((entry) => entry.providerID), ["soon", "mid", "far"])
})

test("a tie on reset prefers the window with more quota used", () => {
  const fast = category([model("low", "a"), model("high", "b")], { by: "reset-soonest" })
  const ordered = orderCategory(fast, clock({
    low: { resetsAt: now + minute, usedPercent: 12 },
    high: { resetsAt: now + minute, usedPercent: 88 },
  }))
  assert.deepEqual(ordered.map((entry) => entry.providerID), ["high", "low"])
})

test("a full tie follows the configured provider path, then the file's order", () => {
  const fast = category(
    [model("unlisted", "a"), model("second", "b"), model("first", "c"), model("first", "d")],
    { by: "reset-soonest", path: ["first", "second"] },
  )
  const ordered = orderCategory(fast, clock({
    unlisted: { resetsAt: now + minute },
    second: { resetsAt: now + minute },
    first: { resetsAt: now + minute },
  }))
  assert.deepEqual(ordered.map((entry) => `${entry.providerID}/${entry.modelID}`),
    ["first/c", "first/d", "second/b", "unlisted/a"])
})

test("providers without a clock sort last and as-listed ignores the clock", () => {
  const models = [model("unknown", "a"), model("known", "b")]
  const ordered = orderCategory(category(models, { by: "reset-soonest" }), clock({ known: { resetsAt: now + minute } }))
  assert.deepEqual(ordered.map((entry) => entry.providerID), ["known", "unknown"])
  assert.deepEqual(orderCategory(category(models), clock({ known: { resetsAt: now } })), models)
})

const pace =
  (entries: Record<string, number | undefined>) =>
  (model: Pick<ModelRef, "providerID" | "modelID">) => entries[model.providerID]

test("pace puts the provider with the most sustainable room per minute first", () => {
  const balanced = category(
    [model("tight", "a"), model("roomy", "b"), model("idle", "c")],
    { by: "pace" },
  )
  const ordered = orderCategoryByPace(balanced, pace({ tight: 0.01, roomy: 0.4, idle: 2 }))
  assert.deepEqual(ordered.map((entry) => entry.providerID), ["idle", "roomy", "tight"])
})

test("pace sorts a provider without a clock last and ties by path then file order", () => {
  const balanced = category(
    [model("unknown", "a"), model("second", "b"), model("first", "c"), model("first", "d")],
    { by: "pace", path: ["first", "second"] },
  )
  const ordered = orderCategoryByPace(balanced, pace({ second: 0.2, first: 0.2 }))
  assert.deepEqual(ordered.map((entry) => `${entry.providerID}/${entry.modelID}`),
    ["first/c", "first/d", "second/b", "unknown/a"])
  const models = [model("a", "x")]
  assert.deepEqual(orderCategoryByPace(category(models), pace({})), models)
  assert.deepEqual(orderCategoryByPace(category(models, { by: "reset-soonest" }), pace({ a: 1 })), models)
  // In order is the strategy for models sharing one bucket: the declared sequence survives.
  const shared = [model("a", "x"), model("a", "y")]
  assert.deepEqual(orderCategory(category(shared, { by: "in-order" }), clock({ known: { resetsAt: 1, usedPercent: 99 } })), shared)
  assert.deepEqual(orderCategoryByPace(category(shared, { by: "in-order" }), pace({ a: 9 })), shared)
})

test("weighted pace splits independent seeds in proportion to provider pace", () => {
  const weighted = category([model("slow", "a"), model("fast", "b")], { by: "weighted-pace" })
  const weights = pace({ slow: 1, fast: 3 })
  const seeds = 10_000
  let fast = 0
  for (let index = 0; index < seeds; index++) {
    const winner = orderCategoryByWeightedPace(weighted, weights, `session-${index}|agent|plan|42`)[0]
    if (winner.providerID === "fast") fast += 1
  }
  assert.ok(Math.abs(fast / seeds - 0.75) < 0.03, `expected about 75% on the 3x provider, saw ${fast / seeds}`)
})

test("weighted pace is deterministic and a provider races once, not once per model", () => {
  const duplicated = category(
    [model("a", "x"), model("b", "x"), model("a", "y")],
    { by: "weighted-pace" },
  )
  const weights = pace({ a: 1, b: 1 })
  const first = orderCategoryByWeightedPace(duplicated, weights, "seed")
  assert.deepEqual(first, orderCategoryByWeightedPace(duplicated, weights, "seed"))
  assert.deepEqual(first.filter((entry) => entry.providerID === "a").map((entry) => entry.modelID), ["x", "y"],
    "declared order stands inside one provider")

  const seeds = 10_000
  let a = 0
  for (let index = 0; index < seeds; index++) {
    const winner = orderCategoryByWeightedPace(duplicated, weights, `seed-${index}`)[0]
    if (winner.providerID === "a") a += 1
    if (winner.providerID === "a") assert.equal(winner.modelID, "x", "the provider's first declared model is its entry point")
  }
  // Two models on provider a must not double its 1:1 weight to 2:1.
  assert.ok(Math.abs(a / seeds - 0.5) < 0.03, `expected about 50% for provider a, saw ${a / seeds}`)
})

test("weighted priority prefers the earlier entry but still follows usage", () => {
  const listed = category(
    [model("preferred", "a"), model("second", "b"), model("third", "c")],
    { by: "weighted-priority" },
  )
  // Half the weight per step: 1, 0.5, 0.25 against equal pace.
  assert.deepEqual(
    listed.models.map((entry) => priorityWeight(listed, entry)),
    [1, 0.5, 0.25],
  )
  const equal = pace({ preferred: 1, second: 1, third: 1 })
  const seeds = 10_000
  const wins = { preferred: 0, second: 0, third: 0 }
  for (let index = 0; index < seeds; index++) {
    const winner = orderCategoryByWeightedPriority(listed, equal, `seed-${index}`)[0]
    wins[winner.providerID as keyof typeof wins] += 1
  }
  // 1 / (1 + 0.5 + 0.25) = 57%, 29%, 14%.
  assert.ok(Math.abs(wins.preferred / seeds - 0.571) < 0.03, `preferred ${wins.preferred / seeds}`)
  assert.ok(Math.abs(wins.second / seeds - 0.286) < 0.03, `second ${wins.second / seeds}`)
  assert.ok(Math.abs(wins.third / seeds - 0.143) < 0.03, `third ${wins.third / seeds}`)

  // Usage still decides: the last entry at four times the pace overtakes.
  // 4 x 0.25 = 1 against the leader's 1 x 1, so it wins 1 / 2.5.
  const roomy = pace({ preferred: 1, second: 1, third: 4 })
  let third = 0
  for (let index = 0; index < seeds; index++) {
    if (orderCategoryByWeightedPriority(listed, roomy, `seed-${index}`)[0].providerID === "third") third += 1
  }
  assert.ok(Math.abs(third / seeds - 0.4) < 0.03, `expected about 40% on the roomy third, saw ${third / seeds}`)
})

test("weighted priority takes explicit weights, and an unlisted model keeps 1", () => {
  const listed = category(
    [model("top", "a"), model("plain", "b"), model("other", "c")],
    { by: "weighted-priority", weights: { "top/a": 4 } },
  )
  assert.deepEqual(
    listed.models.map((entry) => priorityWeight(listed, entry)),
    [4, 1, 1],
  )
  const seeds = 10_000
  const equal = pace({ top: 1, plain: 1, other: 1 })
  let top = 0
  for (let index = 0; index < seeds; index++) {
    if (orderCategoryByWeightedPriority(listed, equal, `seed-${index}`)[0].providerID === "top") top += 1
  }
  // 4 / (4 + 1 + 1) = 67%.
  assert.ok(Math.abs(top / seeds - 0.667) < 0.03, `expected about two thirds on the 4x model, saw ${top / seeds}`)

  // Equal numbers are a tie: the draw splits evenly whatever the list order.
  const tied = category(
    [model("first", "a"), model("second", "b")],
    { by: "weighted-priority", weights: { "first/a": 2, "second/b": 2 } },
  )
  let tiedFirst = 0
  for (let index = 0; index < seeds; index++) {
    if (orderCategoryByWeightedPriority(tied, pace({ first: 1, second: 1 }), `seed-${index}`)[0].providerID === "first") {
      tiedFirst += 1
    }
  }
  assert.ok(Math.abs(tiedFirst / seeds - 0.5) < 0.03, `expected an even split between equal weights, saw ${tiedFirst / seeds}`)

  // Equal explicit weights make it exactly weighted-pace: same score, same order.
  const allOne = category(
    [model("a", "x"), model("b", "y"), model("c", "z")],
    { by: "weighted-priority", weights: { "a/x": 1, "b/y": 1, "c/z": 1 } },
  )
  const plain = category([model("a", "x"), model("b", "y"), model("c", "z")], { by: "weighted-pace" })
  const uneven = pace({ a: 0.4, b: 2.5, c: 1 })
  for (let index = 0; index < 200; index++) {
    assert.deepEqual(
      orderCategoryByWeightedPriority(allOne, uneven, `seed-${index}`),
      orderCategoryByWeightedPace(plain, uneven, `seed-${index}`),
    )
  }

  // A provider races once, on its strongest member, so a preferred model is not
  // diluted by a sibling listed below it.
  const mixed = category(
    [model("a", "x"), model("a", "y"), model("b", "z")],
    { by: "weighted-priority", weights: { "a/x": 3, "b/z": 1 } },
  )
  let a = 0
  for (let index = 0; index < seeds; index++) {
    if (orderCategoryByWeightedPriority(mixed, pace({ a: 1, b: 1 }), `seed-${index}`)[0].providerID === "a") a += 1
  }
  assert.ok(Math.abs(a / seeds - 0.75) < 0.03, `expected about 75% for provider a, saw ${a / seeds}`)
  // Another strategy's category passes through untouched.
  const other = category([model("b", "z"), model("a", "x")], { by: "weighted-pace" })
  assert.deepEqual(orderCategoryByWeightedPriority(other, equal, "seed"), other.models)
})

test("weighted pace ranks invalid weights last by path then file order", () => {
  const invalid = category(
    [model("zero", "a"), model("nan", "b"), model("missing", "c"), model("negative", "d"), model("fine", "e")],
    { by: "weighted-pace", path: ["missing", "nan"] },
  )
  const ordered = orderCategoryByWeightedPace(
    invalid,
    pace({ zero: 0, nan: Number.NaN, negative: -2, fine: 4 }),
    "seed",
  )
  assert.deepEqual(ordered.map((entry) => entry.providerID), ["fine", "missing", "nan", "zero", "negative"])
  const models = [model("a", "x")]
  assert.deepEqual(orderCategoryByWeightedPace(category(models), pace({ a: 1 }), "seed"), models)
  assert.deepEqual(orderCategoryByWeightedPace(category(models, { by: "pace" }), pace({ a: 1 }), "seed"), models)
})

test("window protection keeps the pace ranking and only claims its own strategy", () => {
  const protectedCategory = category(
    [model("risky", "a"), model("safe", "b")],
    { by: "window-protection", path: ["safe"] },
  )
  assert.deepEqual(
    orderCategoryByProtectedPace(protectedCategory, pace({ risky: 0.12, safe: 0.3 })).map((entry) => entry.providerID),
    ["safe", "risky"],
  )
  assert.deepEqual(
    orderCategoryByProtectedPace(category(protectedCategory.models, { by: "pace" }), pace({})),
    protectedCategory.models,
  )
})

test("variant duplicates take their own priority step instead of the first entry's weight", () => {
  const high: ModelRef = { providerID: "a", modelID: "x", variant: "high" }
  const low: ModelRef = { providerID: "a", modelID: "x", variant: "low" }
  const listed = category([high, low, model("b", "y")], { by: "weighted-priority" })
  assert.deepEqual(
    listed.models.map((entry) => priorityWeight(listed, entry)),
    [1, 0.5, 0.25],
    "the second variant is position 1, not a copy of position 0",
  )
  const plain = category([model("a", "x"), model("a", "y")], { by: "weighted-priority" })
  assert.deepEqual(plain.models.map((entry) => priorityWeight(plain, entry)), [1, 0.5])

  // An explicit weight is keyed by provider/model, so both variants share it.
  const weighted = category([high, low], { by: "weighted-priority", weights: { "a/x": 3 } })
  assert.deepEqual(weighted.models.map((entry) => priorityWeight(weighted, entry)), [3, 3])
})

test("provider:family matching lowercases the provider and ignores empty segments", () => {
  const gemini: ModelRef = { providerID: "Google-Agy-ACP", modelID: "gemini-4-neon" }
  const claude: ModelRef = { providerID: "Google-Agy-ACP", modelID: "claude-opus-5-5" }
  assert.deepEqual(
    prioritizeProviders([claude, gemini], ["google-agy-acp:gemini"]).map((entry) => entry.modelID),
    ["gemini-4-neon", "claude-opus-5-5"],
    "the provider segment matches case-insensitively",
  )
  assert.deepEqual(
    prioritizeProviders([claude, gemini], [":gemini", "google-agy-acp:"]).map((entry) => entry.modelID),
    ["claude-opus-5-5", "gemini-4-neon"],
    "empty provider or family segments never match",
  )
})

test("window-protection uses providerPriority only to break pace ties, ahead of pick.path", () => {
  const protectedCategory = category(
    [model("risky", "a"), model("safe", "b")],
    { by: "window-protection", path: ["risky"] },
  )
  assert.deepEqual(
    orderCategoryByProtectedPace(protectedCategory, pace({ risky: 0.12, safe: 0.3 }), ["risky"]).map((entry) => entry.providerID),
    ["safe", "risky"],
    "higher pace still wins even when providerPriority prefers the lower-pace provider",
  )

  const tied = category(
    [model("a", "gemini-4-neon"), model("b", "x"), model("a", "claude-opus-5-5")],
    { by: "window-protection", path: ["b", "a"] },
  )
  assert.deepEqual(
    orderCategoryByProtectedPace(tied, pace({ a: 0.25, b: 0.25 }), ["a:claude_gpt", "b"]).map((entry) => `${entry.providerID}/${entry.modelID}`),
    ["a/claude-opus-5-5", "b/x", "a/gemini-4-neon"],
    "equal paces break ties by providerPriority (including providerID:family) before pick.path",
  )
  assert.deepEqual(
    orderCategoryByProtectedPace(tied, pace({}), ["a:claude_gpt"]).map((entry) => `${entry.providerID}/${entry.modelID}`),
    ["a/claude-opus-5-5", "b/x", "a/gemini-4-neon"],
    "unknown paces tie and break by providerPriority before pick.path",
  )
})

test("weighted-pace and weighted-priority use providerPriority as a tie-breaker between and within groups", () => {
  const unknownPace = category(
    [model("a", "x"), model("b", "y"), model("c", "z")],
    { by: "weighted-pace", path: ["a", "b", "c"] },
  )
  assert.deepEqual(
    orderCategoryByWeightedPace(unknownPace, pace({}), "seed", undefined, ["c", "b"]).map((entry) => entry.providerID),
    ["c", "b", "a"],
    "unknown weights tie on Infinity score and break by providerPriority before pick.path",
  )

  const sameGroup = category(
    [model("google-agy-acp", "gemini-4-neon"), model("google-agy-acp", "claude-opus-5-5")],
    { by: "weighted-pace" },
  )
  assert.deepEqual(
    orderCategoryByWeightedPace(sameGroup, pace({ "google-agy-acp": 50 }), "seed", undefined, ["google-agy-acp:claude_gpt"])
      .map((entry) => entry.modelID),
    ["claude-opus-5-5", "gemini-4-neon"],
    "within a single weighted-pace group, providerID:family breaks member order",
  )

  const groupKey = (entry: Pick<ModelRef, "providerID" | "modelID">) =>
    entry.modelID.startsWith("claude") ? `${entry.providerID}:claude_gpt` : `${entry.providerID}:gemini`
  const unknownFamilies = category(
    [model("google-agy-acp", "gemini-4-neon"), model("google-agy-acp", "claude-opus-5-5")],
    { by: "weighted-priority" },
  )
  assert.deepEqual(
    orderCategoryByWeightedPriority(unknownFamilies, pace({}), "seed", groupKey, ["google-agy-acp:claude_gpt"])
      .map((entry) => entry.modelID),
    ["claude-opus-5-5", "gemini-4-neon"],
    "unknown weighted-priority groups tie on Infinity score and break by providerID:family",
  )

  const equalSiblingWeights = category(
    [model("google-agy-acp", "gemini-4-neon"), model("google-agy-acp", "claude-opus-5-5")],
    { by: "weighted-priority", weights: { "google-agy-acp/gemini-4-neon": 2, "google-agy-acp/claude-opus-5-5": 2 } },
  )
  assert.deepEqual(
    orderCategoryByWeightedPriority(equalSiblingWeights, pace({ "google-agy-acp": 50 }), "seed", undefined, ["google-agy-acp:claude_gpt"])
      .map((entry) => entry.modelID),
    ["claude-opus-5-5", "gemini-4-neon"],
    "equal-weight siblings within a weighted-priority group break ties by providerPriority",
  )

  const unequalSiblingWeights = category(
    [model("google-agy-acp", "gemini-4-neon"), model("google-agy-acp", "claude-opus-5-5")],
    { by: "weighted-priority", weights: { "google-agy-acp/gemini-4-neon": 5, "google-agy-acp/claude-opus-5-5": 1 } },
  )
  assert.deepEqual(
    orderCategoryByWeightedPriority(unequalSiblingWeights, pace({ "google-agy-acp": 50 }), "seed", undefined, ["google-agy-acp:claude_gpt"])
      .map((entry) => entry.modelID),
    ["gemini-4-neon", "claude-opus-5-5"],
    "higher resolved weight in weighted-priority still beats a providerPriority-preferred sibling",
  )

  const tiedMixedGroup = category(
    [model("a", "gemini-4-neon"), model("a", "llama-3"), model("b", "x")],
    { by: "weighted-pace" },
  )
  assert.deepEqual(
    orderCategoryByWeightedPace(tiedMixedGroup, pace({}), "seed", undefined, ["a:gemini", "b"])
      .map((entry) => `${entry.providerID}/${entry.modelID}`),
    ["a/gemini-4-neon", "b/x", "a/llama-3"],
    "tied weighted-pace groups rank individual candidates by providerPriority without promoting unranked siblings",
  )

  const tiedMixedPriority = category(
    [model("a", "gemini-4-neon"), model("a", "llama-3"), model("b", "x")],
    { by: "weighted-priority" },
  )
  assert.deepEqual(
    orderCategoryByWeightedPriority(tiedMixedPriority, pace({}), "seed", undefined, ["a:gemini", "b"])
      .map((entry) => `${entry.providerID}/${entry.modelID}`),
    ["a/gemini-4-neon", "b/x", "a/llama-3"],
    "tied weighted-priority groups rank individual candidates by providerPriority without promoting unranked siblings",
  )
})

test("preferExpiringBankedResets promotes only eligible expiring models in soonest-expiry order", () => {
  const models = [model("a", "one"), model("a", "two"), model("b", "three"), model("c", "four")]
  assert.equal(
    preferExpiringBankedResets(models, () => undefined, () => true),
    models,
    "returns the original list untouched when no candidate qualifies",
  )

  const expiries = new Map<string, number>([
    ["a/two", now + 60 * minute],
    ["b/three", now + 20 * minute],
    ["c/four", now + 60 * minute],
  ])
  const lookup = (entry: ModelRef) => expiries.get(`${entry.providerID}/${entry.modelID}`)
  assert.deepEqual(
    preferExpiringBankedResets(models, lookup, () => true).map((entry) => `${entry.providerID}/${entry.modelID}`),
    ["b/three", "a/two", "c/four", "a/one"],
    "soonest expiry wins and equal expiries preserve underlying order",
  )

  // Ineligible candidate is never promoted even when lookup has an expiry for it.
  assert.deepEqual(
    preferExpiringBankedResets(models, lookup, (entry) => entry.modelID !== "three")
      .map((entry) => `${entry.providerID}/${entry.modelID}`),
    ["a/two", "c/four", "a/one", "b/three"],
    "ineligible candidate stays unpromoted in its original relative position",
  )

  // Already-first qualifying model(s) in order return the input reference untouched.
  const firstOnly = (entry: ModelRef) => entry.modelID === "one" ? now + 20 * minute : undefined
  assert.equal(
    preferExpiringBankedResets(models, firstOnly, () => true),
    models,
    "returns the original list untouched when order is unchanged",
  )
})
