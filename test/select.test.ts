import assert from "node:assert/strict"
import test from "node:test"
import { modelKey, selectAgentModel, selectModel, selectNamedPlan, STICKY_IDLE_MS } from "../src/select.ts"
import { preferExpiringBankedResets } from "../src/decision.ts"
import type { ModelEligibility } from "../src/select.ts"
import type { ModelRef } from "../src/config.ts"

const primary: ModelRef = { providerID: "a", modelID: "main", variant: "fast" }
const backup: ModelRef = { providerID: "b", modelID: "backup", variant: "balanced" }
const unknown: ModelRef = { providerID: "c", modelID: "unknown" }
const missingStatus: ModelRef = { providerID: "d", modelID: "missing" }
const registry = [primary, backup, unknown, missingStatus]

test("selects the first eligible registry model and preserves its variant", () => {
  const result = selectModel(
    [primary, backup],
    registry,
    new Map<string, ModelEligibility>([
      [modelKey(primary), { status: "limited" }],
      [modelKey(backup), { status: "available" }],
    ]),
    100,
  )

  assert.deepEqual(result, {
    status: "selected",
    model: backup,
    reason: { code: "highest-priority-eligible" },
    skipped: [{ model: primary, reason: { code: "limited" } }],
  })
})

test("a recovered primary wins the next selection", () => {
  const plan = [primary, backup]
  const snapshot = new Map<string, ModelEligibility>([
    [modelKey(primary), { status: "limited" }],
    [modelKey(backup), { status: "available" }],
  ])
  assert.equal(selectModel(plan, registry, snapshot, 100).status, "selected")

  snapshot.set(modelKey(primary), { status: "available" })
  const recovered = selectModel(plan, registry, snapshot, 101)
  assert.equal(recovered.status, "selected")
  if (recovered.status === "selected") assert.equal(recovered.model, primary)
})

test("unknown, missing, and stale statuses never become eligible", () => {
  const notRegistered: ModelRef = { providerID: "e", modelID: "absent" }
  const result = selectModel(
    [primary, unknown, missingStatus, notRegistered],
    registry,
    new Map<string, ModelEligibility>([
      [modelKey(primary), { status: "available", staleAt: 100 }],
      [modelKey(unknown), { status: "unknown" }],
    ]),
    100,
  )

  assert.deepEqual(result, {
    status: "no-eligible",
    reason: { code: "no-eligible" },
    skipped: [
      { model: primary, reason: { code: "stale" } },
      { model: unknown, reason: { code: "unknown" } },
      { model: missingStatus, reason: { code: "status-missing" } },
      { model: notRegistered, reason: { code: "not-in-registry" } },
    ],
  })

  const fallback = selectModel(
    [primary, backup],
    registry,
    new Map<string, ModelEligibility>([
      [modelKey(primary), { status: "unknown" }],
      [modelKey(backup), { status: "available" }],
    ]),
    100,
  )
  assert.equal(fallback.status, "selected")
  if (fallback.status === "selected") {
    assert.equal(fallback.model, backup)
    assert.deepEqual(fallback.skipped, [{ model: primary, reason: { code: "unknown" } }])
  }
})

test("reports no plan and no eligible candidates explicitly", () => {
  assert.deepEqual(selectModel(undefined, registry, new Map(), 100), {
    status: "no-plan",
    reason: { code: "no-plan" },
    skipped: [],
  })
  assert.deepEqual(selectModel([primary], registry, new Map(), 100), {
    status: "no-eligible",
    reason: { code: "no-eligible" },
    skipped: [{ model: primary, reason: { code: "status-missing" } }],
  })
})

test("a busy exclusive model is skipped, including a pin, unless this agent holds it", () => {
  const eligible = new Map<string, ModelEligibility>([
    [modelKey(primary), { status: "available" }],
    [modelKey(backup), { status: "available" }],
  ])
  const busy = (model: ModelRef) => model.modelID === primary.modelID
  const skipped = selectModel([primary, backup], registry, eligible, 100, busy)
  assert.equal(skipped.status, "selected")
  if (skipped.status === "selected") {
    assert.equal(skipped.model, backup)
    assert.deepEqual(skipped.skipped, [{ model: primary, reason: { code: "exclusive-busy" } }])
  }
  const open = selectModel([primary, backup], registry, eligible, 100)
  assert.equal(open.status, "selected")
  if (open.status === "selected") assert.equal(open.model, primary)

  const config = { plans: { review: [primary, backup] }, agents: { reviewer: "review", builder: "review" } }
  const held = selectAgentModel(config, "reviewer", registry, eligible, 100, primary, () => false)
  assert.equal(held.status, "selected")
  if (held.status === "selected") assert.equal(held.reason.code, "manual-pin")
  const pinned = selectAgentModel(config, "builder", registry, eligible, 100, primary, busy)
  assert.equal(pinned.status, "selected")
  if (pinned.status === "selected") {
    assert.equal(pinned.model, backup)
    assert.equal(pinned.skipped[0]?.reason.code, "exclusive-busy")
  }
})

test("named plan follows plan order and does not borrow an agent pin", () => {
  const plans = { review: [primary, backup], other: [backup] }
  const eligible = new Map<string, ModelEligibility>([
    [modelKey(primary), { status: "available" }],
    [modelKey(backup), { status: "available" }],
  ])
  const named = selectNamedPlan({ plans }, "review", registry, eligible, 100)
  const pinned = selectAgentModel({ plans, agents: { reviewer: "review" } }, "reviewer", registry, eligible, 100, backup)
  assert.deepEqual(named, selectModel(plans.review, registry, eligible, 100))
  assert.equal(named.status, "selected")
  if (named.status === "selected") assert.equal(named.model, primary)
  assert.equal(pinned.status, "selected")
  if (pinned.status === "selected") assert.equal(pinned.model, backup)
  assert.deepEqual(selectNamedPlan({ plans }, "missing", registry, eligible, 100), {
    status: "no-plan", reason: { code: "unknown-plan" }, skipped: [],
  })
  assert.equal(selectNamedPlan({ plans }, "toString", registry, eligible, 100).reason.code, "unknown-plan")
  const exhausted = selectNamedPlan({ plans }, "review", registry, new Map([
    [modelKey(primary), { status: "limited" }],
    [modelKey(backup), { status: "limited" }],
  ]), 100)
  assert.equal(exhausted.status, "no-eligible")
  if (exhausted.status === "no-eligible") assert.deepEqual(exhausted.skipped.map((skip) => skip.reason.code), ["limited", "limited"])
  const busy = selectNamedPlan({ plans }, "review", registry, eligible, 100, (model) => model.modelID === primary.modelID)
  assert.equal(busy.status, "selected")
  if (busy.status === "selected") {
    assert.equal(busy.model, backup)
    assert.equal(busy.skipped[0]?.reason.code, "exclusive-busy")
  }
})

const categoryConfig = {
  categories: { fast: { models: [primary, backup] } },
  plans: { review: [{ category: "fast" }] },
  agents: { reviewer: "review" },
}
const bothEligible = new Map<string, ModelEligibility>([
  [modelKey(primary), { status: "available" }],
  [modelKey(backup), { status: "available" }],
])

test("category stickiness holds the exact current model through a rank flip, then expires", () => {
  const sticky = { model: backup, lastActiveAt: 0 }
  const held = selectAgentModel(categoryConfig, "reviewer", registry, bothEligible, 100, undefined, undefined, undefined, sticky)
  assert.equal(held.status, "selected")
  if (held.status === "selected") {
    assert.equal(held.model, backup)
    assert.equal(held.reason.code, "category-sticky")
  }

  const expired = selectAgentModel(categoryConfig, "reviewer", registry, bothEligible, STICKY_IDLE_MS, undefined, undefined, undefined, sticky)
  assert.equal(expired.status, "selected")
  if (expired.status === "selected") {
    assert.equal(expired.model, primary)
    assert.equal(expired.reason.code, "highest-priority-eligible")
  }
})

test("category stickiness is exact about variant and unavailable models fall through", () => {
  const otherVariant = { providerID: primary.providerID, modelID: primary.modelID, variant: "other" }
  const wrongVariant = selectAgentModel(
    categoryConfig, "reviewer", registry, bothEligible, 100, undefined, undefined, undefined,
    { model: otherVariant, lastActiveAt: 0 },
  )
  assert.equal(wrongVariant.status, "selected")
  if (wrongVariant.status === "selected") assert.equal(wrongVariant.model, primary)

  const limited = new Map(bothEligible)
  limited.set(modelKey(backup), { status: "limited" })
  const fallback = selectAgentModel(
    categoryConfig, "reviewer", registry, limited, 100, undefined, undefined, undefined,
    { model: backup, lastActiveAt: 0 },
  )
  assert.equal(fallback.status, "selected")
  if (fallback.status === "selected") {
    assert.equal(fallback.model, primary)
    assert.deepEqual(fallback.skipped, [{ model: backup, reason: { code: "limited" } }])
  }
})

test("earlier plan slots beat a sticky fallback and pins keep precedence", () => {
  const split = {
    categories: { free: { models: [primary] }, hard: { models: [backup] } },
    plans: { review: [{ category: "free" }, { category: "hard" }], literal: [primary, { category: "hard" }] },
    agents: { reviewer: "review", literal: "literal" },
  }
  const earlier = selectAgentModel(split, "reviewer", registry, bothEligible, 100, undefined, undefined, undefined, { model: backup, lastActiveAt: 0 })
  assert.equal(earlier.status, "selected")
  if (earlier.status === "selected") {
    assert.equal(earlier.model, primary)
    assert.equal(earlier.reason.code, "highest-priority-eligible")
  }

  const literal = selectAgentModel(split, "literal", registry, bothEligible, 100, undefined, undefined, undefined, { model: backup, lastActiveAt: 0 })
  assert.equal(literal.status, "selected")
  if (literal.status === "selected") assert.equal(literal.model, primary)

  const pinned = selectAgentModel(categoryConfig, "reviewer", registry, bothEligible, 100, backup, undefined, undefined, { model: primary, lastActiveAt: 0 })
  assert.equal(pinned.status, "selected")
  if (pinned.status === "selected") {
    assert.equal(pinned.model, backup)
    assert.equal(pinned.reason.code, "manual-pin")
  }
})

test("a literal-only plan ignores category stickiness", () => {
  const config = { plans: { review: [primary, backup] }, agents: { reviewer: "review" } }
  const result = selectAgentModel(config, "reviewer", registry, bothEligible, 100, undefined, undefined, undefined, { model: backup, lastActiveAt: 0 })
  assert.equal(result.status, "selected")
  if (result.status === "selected") {
    assert.equal(result.model, primary)
    assert.equal(result.reason.code, "highest-priority-eligible")
  }
})

test("a sticky fallback does not jump ahead of a hard-priority model already first when promotion keeps order", () => {
  const config = {
    categories: { hard: { models: [primary, backup] } },
    plans: { review: [{ category: "hard" }] },
    agents: { reviewer: "review" },
    providerPriority: ["a"],
  }
  const order = Object.assign(
    (category: { models: readonly ModelRef[] }) => category.models,
    {
      promote: (models: readonly ModelRef[]) =>
        preferExpiringBankedResets(models, (model) => model === primary ? 1_000 : undefined, () => true),
    },
  )
  const result = selectAgentModel(
    config, "reviewer", registry, bothEligible, 100, undefined, undefined, order,
    { model: backup, lastActiveAt: 0 },
  )
  assert.equal(result.status, "selected")
  if (result.status === "selected") {
    assert.equal(result.model, primary)
    assert.equal(result.reason.code, "highest-priority-eligible")
  }
})
