import assert from "node:assert/strict"
import test from "node:test"
import { laterDeadline, MAX_STATED_TEXT_RESET_MS, parseRateLimitHeaders, RateLimitObservations, statedResetFromError, statedResetFromText } from "../src/rate-limit.ts"

const headers = (values: Record<string, string>) => ({
  get: (name: string) => values[name.toLowerCase()] ?? null,
})

const model = { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" }
const now = 1_700_000_000_000

test("reads a provider's stated reset time from the headers of a response already received", () => {
  const signal = parseRateLimitHeaders(headers({
    "retry-after": "7",
    "x-ratelimit-remaining-requests": "0",
    "x-ratelimit-limit-requests": "20",
  }), now)

  assert.equal(signal?.resetAt, now + 7_000)
  assert.equal(signal?.remaining, 0)
  assert.equal(signal?.limit, 20)
  assert.equal(signal?.source, "retry-after")
})

test("reads an epoch reset and a duration reset in the shapes providers send them", () => {
  const epoch = parseRateLimitHeaders(headers({ "x-ratelimit-reset": "1700003600" }), now)
  assert.equal(epoch?.resetAt, 1_700_003_600_000)

  const duration = parseRateLimitHeaders(headers({ "x-ratelimit-reset-requests": "6m0s" }), now)
  assert.equal(duration?.resetAt, now + 360_000)

  const delta = parseRateLimitHeaders(headers({ "x-ratelimit-reset-tokens": "45" }), now)
  assert.equal(delta?.resetAt, now + 45_000)
})

test("a response without rate-limit headers reports nothing", () => {
  assert.equal(parseRateLimitHeaders(headers({ "content-type": "application/json" }), now), undefined)
})

test("a stated reset is clamped into a usable cooldown window", () => {
  const past = parseRateLimitHeaders(headers({ "retry-after": "0" }), now)
  assert.equal(past?.resetAt, now + 1_000)

  const far = parseRateLimitHeaders(headers({ "retry-after": "172800" }), now)
  assert.equal(far?.resetAt, now + 24 * 60 * 60_000)
})

test("only a rate-limit response states when the limit frees", () => {
  const observations = new RateLimitObservations()
  observations.record(model, { resetAt: now + 60_000 }, now, 429)
  assert.equal(observations.deadline(model, now), now + 60_000)

  // A later success must not erase the reset the provider already stated.
  observations.record(model, {}, now + 1_000, 200)
  assert.equal(observations.deadline(model, now + 1_000), now + 60_000)
  assert.equal(observations.get(model, now + 1_000)?.status, 200)
})

test("a stale observation is no longer trusted", () => {
  const observations = new RateLimitObservations()
  observations.record(model, { resetAt: now + 60_000 }, now, 429)
  assert.equal(observations.deadline(model, now + 15 * 60_000 + 1), undefined)
  assert.deepEqual(observations.snapshot(now + 15 * 60_000 + 1), [])
})

test("a reset that already passed is not a deadline", () => {
  const observations = new RateLimitObservations()
  observations.record(model, { resetAt: now - 1 }, now, 429)
  assert.equal(observations.deadline(model, now), undefined)
})

test("a provider-requested wait becomes a cooldown deadline", () => {
  assert.equal(statedResetFromError({ retryAfterMs: 3_600_000 }, now), now + 3_600_000)
  // The delay is measured from when the failure was recorded, not from now.
  assert.equal(statedResetFromError({ retryAfterMs: 3_600_000 }, now - 5_000), now - 5_000 + 3_600_000)
  // Clamped like a header reset.
  assert.equal(statedResetFromError({ retryAfterMs: 0 }, now), now + 1_000)
  assert.equal(statedResetFromError({ retryAfterMs: 7 * 24 * 3_600_000 }, now), now + 24 * 3_600_000)
  // Anything unusable states nothing.
  assert.equal(statedResetFromError({ retryAfterMs: -1 }, now), undefined)
  assert.equal(statedResetFromError({ retryAfterMs: Number.NaN }, now), undefined)
  assert.equal(statedResetFromError({ retryAfterMs: "3600" }, now), undefined)
  assert.equal(statedResetFromError({}, now), undefined)
  assert.equal(statedResetFromError(undefined, now), undefined)
})

test("a prose reset duration becomes a cooldown deadline", () => {
  const text = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 117h4m18s."
  assert.equal(statedResetFromText(text, now), now + ((117 * 3_600 + 4 * 60 + 18) * 1_000))
  assert.equal(statedResetFromText("resets in 45s", now), now + 45_000)
  assert.equal(statedResetFromText("Resets in 2h1m", now), now + 2 * 3_600_000 + 60_000)
  // Only compact NhNmNs forms are accepted; prose units must not match as minutes/days.
  assert.equal(statedResetFromText("Resets in 3 months", now), undefined)
  assert.equal(statedResetFromText("Resets in 5 days", now), undefined)
  assert.equal(statedResetFromText("Resets in 2h 1m", now), undefined)
  // A huge duration is capped at 30 days.
  assert.equal(statedResetFromText("Resets in 99999999999h", now), now + MAX_STATED_TEXT_RESET_MS)
  assert.equal(MAX_STATED_TEXT_RESET_MS, 30 * 24 * 60 * 60_000)
  assert.equal(statedResetFromText("no reset stated", now), undefined)
  assert.equal(statedResetFromText("Resets in 0s", now), undefined)
  assert.equal(statedResetFromText("Resets in soon", now), undefined)
  assert.equal(statedResetFromText(undefined as never, now), undefined)
  assert.equal(statedResetFromText(`Resets in 10s ${"x".repeat(2_100)}`, now), now + 10_000)
  assert.equal(statedResetFromText(`${"x".repeat(2_100)} Resets in 10s`, now), undefined)
})

test("the later of two deadlines wins and an absent one is ignored", () => {
  assert.equal(laterDeadline(undefined, now), now)
  assert.equal(laterDeadline(now, undefined), now)
  assert.equal(laterDeadline(now, now + 1), now + 1)
  assert.equal(laterDeadline(now + 1, now), now + 1)
  assert.equal(laterDeadline(undefined, undefined), undefined)
})
