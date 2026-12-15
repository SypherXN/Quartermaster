import assert from "node:assert/strict"
import test from "node:test"
import { ASSISTANT_QUOTA_TEXT_MAX_CHARS, classifyAssistantQuotaText, classifyRetryFailure, FailureCooldowns, MAX_PERSISTED_COOLDOWN_MS } from "../src/failures.ts"
import { modelKey, selectModel } from "../src/select.ts"
import type { ModelRef } from "../src/config.ts"

const primary: ModelRef = { providerID: "a", modelID: "primary" }
const spare: ModelRef = { providerID: "a", modelID: "spare" }
const otherProvider: ModelRef = { providerID: "b", modelID: "model" }
const registry = [primary, spare, otherProvider]
const eligible = new Map(registry.map((model) => [modelKey(model), { status: "available" as const }]))

test("structured retry failures permit only safe transient fallback", () => {
  const cases = [
    { error: { type: "provider.rate-limit", status: 429 }, fallback: true, classification: "temporary-rate-limit" },
    { error: { type: "provider.internal", status: 503 }, fallback: true, classification: "provider-outage" },
    { error: { type: "provider.transport", status: 503 }, fallback: true, classification: "provider-outage" },
    { error: { type: "provider.free-limit" }, fallback: true, classification: "temporary-rate-limit" },
    { error: { message: "FreeUsageLimitError: free usage limit reached" }, fallback: true, classification: "temporary-rate-limit" },
    { error: { type: "provider.quota", status: 402 }, fallback: false, classification: "quota-exhausted" },
    { error: { type: "provider.auth", status: 401 }, fallback: false, classification: "auth" },
    { error: { type: "permission.rejected" }, fallback: false, classification: "auth" },
    { error: { type: "provider.invalid-request", status: 404 }, fallback: false, classification: "model-outage" },
    { error: { type: "provider.no-route" }, fallback: false, classification: "model-outage" },
    { error: { type: "provider.invalid-request", status: 413 }, fallback: false },
    { error: { type: "provider.content-filter" }, fallback: false },
    { error: { type: "provider.unsupported-operation" }, fallback: false },
    { error: { type: "provider.invalid-output" }, fallback: false },
    { error: { type: "provider.timeout" }, fallback: false },
    { error: { type: "provider.unknown" }, fallback: false },
    { error: { type: "cancelled" }, fallback: false },
    { error: { type: "provider.unknown", status: 503 }, fallback: false },
    { error: { type: "unrecognized" }, fallback: false },
    { error: { type: "unknown", message: "Rate limit exceeded. Please try again later." }, fallback: true, classification: "temporary-rate-limit" },
    { error: { message: "Too many requests" }, fallback: true, classification: "temporary-rate-limit" },
    { error: { response: { body: "429 rate_limit_exceeded" } }, fallback: true, classification: "temporary-rate-limit" },
    { error: { type: "provider.quota", status: 402, message: "rate limit exceeded" }, fallback: false, classification: "quota-exhausted" },
    { error: { type: "unknown", message: "Something else went wrong" }, fallback: false },
  ] as const

  for (const item of cases) {
    const label = "type" in item.error ? item.error.type : JSON.stringify(item.error)
    const result = classifyRetryFailure(item.error, "provider-a", "primary")
    assert.equal(result.fallback, item.fallback, label)
    assert.equal(result.report?.classification, "classification" in item ? item.classification : undefined, label)
    if (result.report) {
      assert.equal(result.report.providerID, "provider-a")
      if ("modelID" in result.report) assert.equal(result.report.modelID, "primary")
    }
  }
})

test("Claude's plain five-hour limit cools Sonnet and selects another provider", () => {
  const sonnet: ModelRef = { providerID: "claude-agent", modelID: "sonnet", variant: "high" }
  const sol: ModelRef = { providerID: "openai", modelID: "sol" }
  const models = [sonnet, sol]
  const available = new Map(models.map((model) => [modelKey(model), { status: "available" as const }]))
  const message = "You've hit your 5-hour limit · resets 12:30am (America/Chicago)"
  for (const error of [
    { message },
    { type: "provider.unknown", message: message.replace("'", "’") },
    { response: { body: message } },
  ]) {
    const decision = classifyRetryFailure(error, sonnet.providerID, sonnet.modelID)
    assert.equal(decision.fallback, true)
    assert.equal(decision.report?.classification, "temporary-rate-limit")
    const failures = new FailureCooldowns(60_000)
    assert.equal(failures.reportFailure(decision.report!, 1_000), true)
    const selection = selectModel(models, models, failures.apply(available, models, 1_001), 1_001)
    assert.equal(selection.status, "selected")
    if (selection.status === "selected") assert.deepEqual(selection.model, sol)
    assert.equal(selection.skipped[0]?.reason.code, "cooldown")
  }
  assert.equal(classifyRetryFailure({ message }, "other", "model").report, undefined)
  assert.equal(classifyRetryFailure({ message: "Discuss the 5-hour limit" }, "claude-agent", "sonnet").report, undefined)
  assert.equal(classifyRetryFailure({ type: "provider.auth", message }, "claude-agent", "sonnet").fallback, false)
})

test("Antigravity quota text cools its Gemini model only and stays provider-gated", () => {
  const text = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 117h4m18s."
  assert.deepEqual(classifyAssistantQuotaText("google-agy-acp", "gemini-4-neon", text), {
    providerID: "google-agy-acp", modelID: "gemini-4-neon", classification: "temporary-rate-limit",
  })
  assert.deepEqual(classifyAssistantQuotaText("google-agy-acp", "gemini-4-neon", "  ⚠️ Individual quota reached."), {
    providerID: "google-agy-acp", modelID: "gemini-4-neon", classification: "temporary-rate-limit",
  })
  assert.equal(
    classifyAssistantQuotaText("google-agy-acp", "gemini-4-neon", 'The log said "Individual quota reached." as a quote.'),
    undefined,
    "a quoted mention in mid-text must not match",
  )
  assert.equal(classifyAssistantQuotaText("openai", "gemini-4-neon", text), undefined)
  assert.equal(classifyAssistantQuotaText("google-agy-acp", "gemini-4-neon", "Something else"), undefined)
  assert.equal(
    classifyAssistantQuotaText("google-agy-acp", "gemini-4-neon", `${text}${"x".repeat(ASSISTANT_QUOTA_TEXT_MAX_CHARS)}`),
    undefined,
    "only short text is inspected",
  )
  const decision = classifyRetryFailure({ message: text }, "google-agy-acp", "gemini-4-neon")
  assert.equal(decision.fallback, true)
  assert.deepEqual(decision.report, {
    providerID: "google-agy-acp", modelID: "gemini-4-neon", classification: "temporary-rate-limit",
  })
  assert.equal(classifyRetryFailure({ message: text }, "other", "gemini-4-neon").report, undefined)

  const gemini: ModelRef = { providerID: "google-agy-acp", modelID: "gemini-4-neon" }
  const backup: ModelRef = { providerID: "provider-b", modelID: "backup" }
  const models = [gemini, backup]
  const available = new Map(models.map((model) => [modelKey(model), { status: "available" as const }]))
  const failures = new FailureCooldowns(60_000)
  const deadline = 1_000 + 117 * 3_600_000
  failures.reportFailure({ providerID: "google-agy-acp", modelID: "gemini-4-neon", classification: "temporary-rate-limit" }, 1_000, deadline)
  const selection = selectModel(models, models, failures.apply(available, models, 1_001), 1_001)
  assert.equal(selection.status, "selected")
  if (selection.status === "selected") assert.deepEqual(selection.model, backup)
  assert.equal(failures.apply(available, models, deadline - 1).get(modelKey(gemini))?.cooldownUntil, deadline)

  // A success on another model clears only its own cooldown, not Gemini's.
  failures.reportFailure({ providerID: "provider-b", modelID: "backup", classification: "temporary-rate-limit" }, 1_000, deadline)
  assert.equal(failures.reportSuccess({ providerID: "provider-b", scope: "model", modelID: "backup" }), true)
  assert.equal(failures.apply(available, models, 1_001).get(modelKey(backup))?.cooldownUntil, undefined)
  assert.equal(failures.apply(available, models, 1_001).get(modelKey(gemini))?.cooldownUntil, deadline)

  // A corrupt persisted deadline is clamped instead of disabling the model forever.
  const restored = new FailureCooldowns(60_000)
  restored.restore([{ providerID: "a", modelID: "primary", until: 1e17 }], 1_000)
  assert.equal(
    restored.apply(eligible, registry, 1_001).get(modelKey(primary))?.cooldownUntil,
    1_000 + MAX_PERSISTED_COOLDOWN_MS,
  )
  assert.equal(MAX_PERSISTED_COOLDOWN_MS, 30 * 86_400_000)
})

test("model and provider outages affect only their scopes", () => {
  const failures = new FailureCooldowns(100)
  failures.reportFailure({ providerID: "a", modelID: "primary", classification: "model-outage" }, 0)

  const modelScoped = selectModel(
    registry,
    registry,
    failures.apply(eligible, registry, 1),
    1,
  )
  assert.equal(modelScoped.status, "selected")
  if (modelScoped.status === "selected") {
    assert.equal(modelScoped.model, spare)
    assert.deepEqual(modelScoped.skipped, [{ model: primary, reason: { code: "cooldown" } }])
  }

  failures.reportFailure({ providerID: "a", classification: "provider-outage" }, 2)
  const providerScoped = selectModel(
    [primary, spare, otherProvider],
    registry,
    failures.apply(eligible, registry, 3),
    3,
  )
  assert.equal(providerScoped.status, "selected")
  if (providerScoped.status === "selected") {
    assert.equal(providerScoped.model, otherProvider)
    assert.deepEqual(providerScoped.skipped.map((item) => item.reason.code), ["cooldown", "cooldown"])
  }
})

test("rate limits and attributed quota are model-scoped; unsafe failures are ignored", () => {
  const failures = new FailureCooldowns(100)
  for (const classification of ["quota-exhausted", "auth", "cancelled", "other"] as const) {
    assert.equal(failures.reportFailure({ providerID: "a", classification }, 0), false)
  }
  assert.equal(failures.reportFailure({ providerID: "a", modelID: "primary", classification: "temporary-rate-limit" }, 0), true)
  const result = failures.apply(eligible, registry, 1)
  assert.equal(result.get(modelKey(primary))?.cooldownUntil, 100)
  assert.equal(result.get(modelKey(spare))?.cooldownUntil, undefined)
  const quota = new FailureCooldowns(100)
  quota.reportFailure({ providerID: "a", modelID: "primary", classification: "quota-exhausted" }, 10)
  quota.reportFailure({ providerID: "a", modelID: "primary", classification: "quota-exhausted" }, 10)
  const restarted = new FailureCooldowns(100)
  restarted.restore(quota.snapshot(20, true), 20)
  assert.deepEqual(restarted.snapshot(20, true), [
    { providerID: "a", modelID: "primary", until: 110, occurredAt: 10, classification: "quota-exhausted" },
  ])
  assert.equal(restarted.reportFailure({ providerID: "a", modelID: "primary", classification: "quota-exhausted" }, 10), false)
  assert.deepEqual(restarted.snapshot(20), quota.snapshot(20))
  assert.equal(restarted.apply(eligible, registry, 109).get(modelKey(primary))?.cooldownUntil, 110)
  assert.equal(restarted.apply(eligible, registry, 109).get(modelKey(spare))?.cooldownUntil, undefined)
  assert.equal(restarted.apply(eligible, registry, 110).get(modelKey(primary))?.cooldownUntil, undefined)
})

test("a temporary rate limit cools every model in its shared group", () => {
  const grouped = new FailureCooldowns(100, [[primary, spare, otherProvider]])
  assert.equal(grouped.reportFailure({
    providerID: "a", modelID: "primary", classification: "temporary-rate-limit",
  }, 0), true)
  const limited = grouped.apply(eligible, registry, 1)
  assert.equal(limited.get(modelKey(primary))?.cooldownUntil, 100)
  assert.equal(limited.get(modelKey(spare))?.cooldownUntil, 100)
  assert.equal(limited.get(modelKey(otherProvider))?.cooldownUntil, 100)
  assert.equal(grouped.reportSuccess({ providerID: "a", scope: "model", modelID: "primary" }), true)
  const afterSuccess = grouped.apply(eligible, registry, 1)
  assert.equal(afterSuccess.get(modelKey(primary))?.cooldownUntil, undefined)
  assert.equal(afterSuccess.get(modelKey(spare))?.cooldownUntil, 100)

  const quota = new FailureCooldowns(100, [[primary, spare]])
  quota.reportFailure({ providerID: "a", modelID: "primary", classification: "quota-exhausted" }, 0)
  assert.equal(quota.apply(eligible, registry, 1).get(modelKey(primary))?.cooldownUntil, 100)
  assert.equal(quota.apply(eligible, registry, 1).get(modelKey(spare))?.cooldownUntil, 100)
  const ungrouped = new FailureCooldowns(100)
  ungrouped.reportFailure({ providerID: "a", modelID: "primary", classification: "quota-exhausted" }, 0)
  assert.equal(ungrouped.apply(eligible, registry, 1).get(modelKey(spare))?.cooldownUntil, undefined)
  const outage = new FailureCooldowns(100, [[primary, otherProvider]])
  outage.reportFailure({ providerID: "a", classification: "provider-outage" }, 0)
  assert.equal(outage.apply(eligible, registry, 1).get(modelKey(spare))?.cooldownUntil, 100)
  assert.equal(outage.apply(eligible, registry, 1).get(modelKey(otherProvider))?.cooldownUntil, undefined)
  const removed = new FailureCooldowns(100, [[primary, spare]])
  removed.setGroups([])
  removed.reportFailure({ providerID: "a", modelID: "primary", classification: "temporary-rate-limit" }, 0)
  assert.equal(removed.apply(eligible, registry, 1).get(modelKey(spare))?.cooldownUntil, undefined)
})

test("repeated reports extend but never shorten cooldown; expiry is exact", () => {
  const failures = new FailureCooldowns(100)
  failures.reportFailure({ providerID: "a", classification: "provider-outage" }, 10)
  failures.reportFailure({ providerID: "a", classification: "provider-outage" }, 50)
  failures.reportFailure({ providerID: "a", classification: "provider-outage" }, 20)

  assert.equal(failures.apply(eligible, registry, 149).get(modelKey(primary))?.cooldownUntil, 150)
  assert.equal(failures.apply(eligible, registry, 150).get(modelKey(primary))?.cooldownUntil, undefined)
})

test("a provider-stated reset extends the cooldown but never shortens it below the configured floor", () => {
  const failures = new FailureCooldowns(100)
  // The provider says the window closes in an hour: the cooldown must reach that far.
  failures.reportFailure({ providerID: "a", modelID: "primary", classification: "temporary-rate-limit" }, 0, 3_600)
  assert.equal(failures.apply(eligible, registry, 3_599).get(modelKey(primary))?.cooldownUntil, 3_600)

  // The provider says it closes sooner than the configured window: the floor still applies.
  const floored = new FailureCooldowns(100)
  floored.reportFailure({ providerID: "a", modelID: "primary", classification: "temporary-rate-limit" }, 0, 20)
  assert.equal(floored.apply(eligible, registry, 99).get(modelKey(primary))?.cooldownUntil, 100)

  // A later report without a stated reset never shortens an existing longer cooldown.
  const extending = new FailureCooldowns(100)
  extending.reportFailure({ providerID: "a", modelID: "primary", classification: "temporary-rate-limit" }, 0, 3_600)
  extending.reportFailure({ providerID: "a", modelID: "primary", classification: "temporary-rate-limit" }, 10)
  assert.equal(extending.apply(eligible, registry, 3_599).get(modelKey(primary))?.cooldownUntil, 3_600)
})

test("a cleared model clears its shared group and leaves unrelated cooldowns alone", () => {
  const failures = new FailureCooldowns(300_000, [[primary, spare]])
  assert.equal(failures.reportFailure({ providerID: "a", modelID: "primary", classification: "temporary-rate-limit" }, 0), true)
  const limited = failures.apply(eligible, registry, 1)
  assert.equal(limited.get(modelKey(primary))?.cooldownUntil, 300_000)
  assert.equal(limited.get(modelKey(spare))?.cooldownUntil, 300_000, "the rate limit spreads to the shared group")

  // A provider-stated reset still extends beyond the configured floor.
  const extended = new FailureCooldowns(300_000)
  extended.reportFailure({ providerID: "a", modelID: "primary", classification: "temporary-rate-limit" }, 0, 600_000)
  assert.equal(extended.apply(eligible, registry, 1).get(modelKey(primary))?.cooldownUntil, 600_000)

  // Clearing one model clears its shared group and leaves unrelated cooldowns alone.
  const mixed = new FailureCooldowns(300_000, [[primary, spare]])
  mixed.reportFailure({ providerID: "a", modelID: "primary", classification: "temporary-rate-limit" }, 0)
  mixed.reportFailure({ providerID: "b", modelID: "model", classification: "temporary-rate-limit" }, 0)
  assert.deepEqual(mixed.knownLimitedModels().map((entry) => `${entry.providerID}/${entry.modelID}`).sort(), ["a/primary", "a/spare", "b/model"])
  assert.equal(mixed.clear("a", "primary"), true)
  const cleared = mixed.apply(eligible, registry, 1)
  assert.equal(cleared.get(modelKey(primary))?.cooldownUntil, undefined)
  assert.equal(cleared.get(modelKey(spare))?.cooldownUntil, undefined)
  assert.equal(cleared.get(modelKey(otherProvider))?.cooldownUntil, 300_000)
  assert.equal(mixed.clear("a", "primary"), false)
})

test("success clears its exact scope, and persisted cooldowns restore only while active", () => {
  const failures = new FailureCooldowns(100)
  failures.reportFailure({ providerID: "a", classification: "provider-outage" }, 0)
  failures.reportFailure({ providerID: "a", modelID: "primary", classification: "model-outage" }, 0)
  assert.equal(failures.reportSuccess({ providerID: "a", scope: "model", modelID: "primary" }), true)
  assert.equal(failures.apply(eligible, registry, 1).get(modelKey(primary))?.cooldownUntil, 100)
  assert.equal(failures.reportSuccess({ providerID: "a", scope: "provider" }), true)
  assert.equal(failures.apply(eligible, registry, 1).get(modelKey(primary))?.cooldownUntil, undefined)

  const restarted = new FailureCooldowns(100)
  assert.equal(restarted.apply(eligible, registry, 1).get(modelKey(primary))?.cooldownUntil, undefined)

  const active = new FailureCooldowns(100)
  active.restore({ cooldowns: [
    { providerID: "a", modelID: "primary", until: 20 },
    { providerID: "a", until: 20 },
    { providerID: "b", until: 0 },
    { providerID: "", until: 20 },
    null,
  ] }, 10)
  assert.equal(active.apply(eligible, registry, 11).get(modelKey(primary))?.cooldownUntil, 20)
  assert.equal(active.apply(eligible, registry, 20).get(modelKey(primary))?.cooldownUntil, undefined)

  const expired = new FailureCooldowns(100)
  expired.restore([{ providerID: "a", until: 10 }], 10)
  assert.equal(expired.apply(eligible, registry, 10).get(modelKey(primary))?.cooldownUntil, undefined)
})

test("a free model's rate limit is held until the daily reset, a paid one only for the cooldown", () => {
  const now = 1_794_248_168_921 // 2026-11-09T12:16Z, mid-day
  const nextUtcMidnight = 1_794_268_800_000

  const free = new FailureCooldowns(60_000)
  free.reportFailure({ providerID: "a", modelID: "primary-free", classification: "temporary-rate-limit" }, now)
  assert.equal(free.knownLimitedModels()[0]?.until, nextUtcMidnight)

  const freeQuota = new FailureCooldowns(60_000)
  freeQuota.reportFailure({ providerID: "a", modelID: "primary-free", classification: "quota-exhausted" }, now)
  assert.equal(freeQuota.knownLimitedModels()[0]?.until, nextUtcMidnight)

  const paid = new FailureCooldowns(60_000)
  paid.reportFailure({ providerID: "a", modelID: "primary", classification: "temporary-rate-limit" }, now)
  assert.equal(paid.knownLimitedModels()[0]?.until, now + 60_000)

  // An outage of a free model is not the free allowance: it keeps the plain cooldown.
  const outage = new FailureCooldowns(60_000)
  outage.reportFailure({ providerID: "a", modelID: "primary-free", classification: "model-outage" }, now)
  assert.equal(outage.knownLimitedModels()[0]?.until, now + 60_000)
})
