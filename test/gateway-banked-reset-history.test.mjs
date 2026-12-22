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

test("banked reset history sanitization validates windowValues and windowValuesAt on used events only", () => {
  const state = sanitizeBankedResetHistory({
    lastCheckedAt: 3_000,
    events: [
      {
        observedAt: 2_000,
        type: "used",
        kind: "model",
        model: "gemini-2.5-pro",
        count: 1,
        expiresAt: 9_000,
        windowValuesAt: 1_900,
        windowValues: [
          { name: "gemini_5h", usedPercent: 80, dropped: true, extra: "no" },
          { name: "gemini_weekly", usedPercent: 45 },
          { name: "bad_pct", usedPercent: 101 },
          { name: "", usedPercent: 50 },
          { name: "bad_drop", usedPercent: 10, dropped: "yes" },
          null,
        ],
      },
      {
        observedAt: 2_500,
        type: "earned",
        kind: "weekly",
        count: 1,
        expiresAt: null,
        windowValuesAt: 2_400,
        windowValues: [{ name: "secondary_7d", usedPercent: 90, dropped: true }],
      },
      {
        observedAt: 3_000,
        type: "used",
        kind: "weekly",
        count: 1,
        expiresAt: null,
        windowValuesAt: 3_500,
        windowValues: [{ name: "secondary_7d", usedPercent: 20 }],
      },
    ],
  })
  assert.deepEqual(state.events, [
    {
      observedAt: 2_000,
      type: "used",
      kind: "model",
      model: "gemini-2.5-pro",
      count: 1,
      expiresAt: 9_000,
      windowValues: [
        { name: "gemini_5h", usedPercent: 80, dropped: true },
        { name: "gemini_weekly", usedPercent: 45 },
        { name: "bad_drop", usedPercent: 10 },
      ],
      windowValuesAt: 1_900,
    },
    {
      observedAt: 2_500,
      type: "earned",
      kind: "weekly",
      count: 1,
      expiresAt: null,
    },
    {
      observedAt: 3_000,
      type: "used",
      kind: "weekly",
      count: 1,
      expiresAt: null,
      windowValues: [{ name: "secondary_7d", usedPercent: 20 }],
    },
  ])
})
