import assert from "node:assert/strict"
import test from "node:test"
import { sanitizeBankedResetHistory } from "../src/local-ui.mjs"

test("banked reset history sanitization keeps valid events, recomputes totals, and keeps absent absent", () => {
  assert.equal(sanitizeBankedResetHistory(undefined), undefined)
  assert.equal(sanitizeBankedResetHistory(null), undefined)
  assert.equal(sanitizeBankedResetHistory({}), undefined, "no events array is not history")
  assert.equal(sanitizeBankedResetHistory({ events: [], lastCheckedAt: "soon" }), undefined)

  const state = sanitizeBankedResetHistory({
    lastCheckedAt: 2_000,
    totals: { earned: 999, used: 999, expired: 999 },
    events: [
      { observedAt: 1_000, type: "earned", kind: "weekly", count: 2, expiresAt: 5_000, secret: "x" },
      { observedAt: 1_500, type: "used", kind: "model", model: "  opus  ", count: 1, expiresAt: null },
      { observedAt: 2_000, type: "expired", kind: "session", count: 3, expiresAt: 1_999 },
      { observedAt: 2_000, type: "bogus", kind: "session", count: 1, expiresAt: null },
      { observedAt: 2_000, type: "used", kind: "weekly", count: 0, expiresAt: null },
      { observedAt: "soon", type: "used", kind: "weekly", count: 1, expiresAt: null },
      { observedAt: 2_000, type: "used", kind: "weekly", count: 1, expiresAt: "later" },
      null,
    ],
  })
  assert.deepEqual(state, {
    lastCheckedAt: 2_000,
    totals: { earned: 2, used: 1, expired: 3 },
    events: [
      { observedAt: 1_000, type: "earned", kind: "weekly", count: 2, expiresAt: 5_000 },
      { observedAt: 1_500, type: "used", kind: "model", model: "opus", count: 1, expiresAt: null },
      { observedAt: 2_000, type: "expired", kind: "session", count: 3, expiresAt: 1_999 },
    ],
  })
  assert.equal(JSON.stringify(state).includes("secret"), false)

  const many = Array.from({ length: 600 }, (_, i) => ({ observedAt: i, type: "earned", kind: "general", count: 1, expiresAt: null }))
  const capped = sanitizeBankedResetHistory({ lastCheckedAt: null, events: many })
  assert.equal(capped.lastCheckedAt, null)
  assert.equal(capped.events.length, 500)
  assert.equal(capped.events[0].observedAt, 100, "the newest 500 are kept")
  assert.deepEqual(capped.totals, { earned: 500, used: 0, expired: 0 })

  const empty = sanitizeBankedResetHistory({ events: [] })
  assert.deepEqual(empty, { lastCheckedAt: null, totals: { earned: 0, used: 0, expired: 0 }, events: [] })
})
