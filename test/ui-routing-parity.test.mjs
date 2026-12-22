// The Routing page restates the router math; these cases compare the page with src/eligibility.ts.
import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { createContext, runInContext } from "node:vm"
import { quotaClocks, quotaFreshHeadroom, quotaMonthlyDeficit, quotaPaces, quotaProtectedPaces } from "../src/eligibility.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR

async function pageContext() {
  const page = await readFile(new URL("../web/index.html", import.meta.url), "utf8")
  const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const node = () => ({
    children: [], dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, getAttribute: () => null, removeAttribute() {}, hasAttribute: () => false,
    append() {}, replaceChildren() {}, addEventListener() {}, focus() {}, closest: () => null,
  })
  const context = createContext({
    document: { createElement: node, querySelector: node, querySelectorAll: () => [], getElementById: node, addEventListener() {}, body: node() },
    fetch: () => new Promise(() => {}),
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval: () => 0, clearInterval() {},
    location: { protocol: "file:", hash: "" },
    window: { location: { protocol: "file:", hash: "" }, addEventListener() {} },
  })
  runInContext(script, context)
  return context
}

const win = (name, usedPercent, resetsIn, over = {}) =>
  ({ name, usedPercent, state: "ok", resetsAt: resetsIn === null ? null : Date.now() + resetsIn, ...over })

/** The same source read by the page (through its normalization) and by the router. */
async function compare(sourceID, windows, ratePerMinute) {
  const context = await pageContext()
  const now = Date.now()
  const estimate = ratePerMinute === undefined ? undefined
    : { status: "estimated", cutoffPercent: 100, ratePerMinute, cutoffAt: now + HOUR, sampleCount: 5, spanMs: HOUR / 2 }
  const source = { sourceID, authenticated: true, checkedAt: now - 60_000, stale: false, error: null, availability: "available", nextAvailableAt: null, windows }
  context.wire = JSON.stringify({ p: { ...source, windows: windows.map((window) => ({ ...window, estimate })) } })
  const page = JSON.parse(runInContext(`(()=>{
    const clock=providerClock(usageFromSources(JSON.parse(wire),{status:'ok',cached:false})[0])
    return JSON.stringify({pace:clock.pace?.value,headroom:clock.freshHeadroom?.value,deficit:clock.monthlyDeficit??0,protected:protectionScore(clock)})
  })()`, context))
  const usageSources = { p: sourceID }
  const usage = { status: "ok", snapshot: { updatedAt: now, sources: { [sourceID]: source } } }
  const model = { providerID: "p", modelID: "m" }
  const router = {
    pace: quotaPaces(usageSources, usage, now)(model),
    headroom: quotaFreshHeadroom(usageSources, usage, now)(model),
    deficit: quotaMonthlyDeficit(usageSources, usage, now)(model),
    protected: quotaProtectedPaces(usageSources, usage, { estimate: () => estimate }, now)(model),
  }
  for (const key of Object.keys(router)) {
    if (router[key] === undefined) assert.equal(page[key], undefined, `${key}: the router has none`)
    else {
      // The page reads its own clock, a few milliseconds after `now`.
      assert.ok(Math.abs(page[key] - router[key]) <= Math.max(1e-9, Math.abs(router[key]) * 1e-4), `${key}: page ${page[key]}, router ${router[key]}`)
    }
  }
  return router
}

test("pace is capped at seven days, and the risk factor still uses the whole time to reset", async () => {
  const router = await compare("go", [win("monthly", 40, 28 * DAY)], 0.01)
  assert.ok(Math.abs(router.pace - 60 / (7 * 24 * 60)) < 1e-9)
  assert.ok(router.protected < router.pace)
})

test("an unreadable window gives no fresh pace or headroom but keeps its deficit and risk factor", async () => {
  for (const state of ["unknown", "rate-limited"]) {
    const router = await compare("go", [win("monthly", 40, DAY, { state }), win("5h", 10, HOUR)], 1)
    assert.equal(router.headroom, 90)
    assert.ok(router.deficit > 0)
    const alone = await compare("go", [win("5h", 10, HOUR, { state })])
    assert.equal(alone.headroom, undefined)
    assert.equal(alone.protected, undefined)
  }
})

test("a window with no reset time still counts toward fresh headroom", async () => {
  const router = await compare("go", [win("5h", 10, HOUR), win("weekly", 80, null)])
  assert.equal(router.headroom, 20)
  const alone = await compare("go", [win("weekly", 80, null)])
  assert.equal(alone.headroom, 20)
  assert.equal(alone.pace, undefined)
})

test("prefixed monthly windows count toward the monthly deficit", async () => {
  for (const name of ["monthly", "primary_monthly", "gemini_Monthly"]) {
    const router = await compare("codex", [win(name, 10, DAY)])
    assert.ok(router.deficit > 0, name)
  }
  assert.equal((await compare("codex", [win("monthlyish", 10, DAY)])).deficit, 0)
})

test("Antigravity Gemini windows have no headroom from 99.5%", async () => {
  assert.equal((await compare("antigravity", [win("gemini_5h", 99.5, HOUR)])).headroom, 0)
  assert.equal((await compare("antigravity", [win("gemini_5h", 99.4, HOUR)])).headroom > 0, true)
  assert.equal((await compare("antigravity", [win("claude_gpt_5h", 99.5, HOUR)])).headroom, 0.5)
  assert.equal((await compare("go", [win("gemini_5h", 99.5, HOUR)])).headroom, 0.5)
})

test("reset-soonest and pace ordering ignore cached, stale and expired quota, as the router does", async () => {
  const context = await pageContext()
  const now = Date.now()
  const source = (windows, over = {}) =>
    ({ sourceID: "go", authenticated: true, checkedAt: now - 60_000, stale: false, error: null, availability: "available", nextAvailableAt: null, windows, ...over })
  const sources = {
    // Each of these would lead both orders if its figures counted.
    old: source([win("5h", 0, HOUR / 2)], { checkedAt: now - 10 * 60_000 }),
    stale: source([win("5h", 0, HOUR / 2)], { stale: true }),
    expired: source([win("5h", 99, -HOUR)]),
    live: source([win("5h", 50, 2 * HOUR), win("weekly", 10, -HOUR)]),
    later: source([win("5h", 50, 4 * HOUR)]),
  }
  const names = Object.keys(sources)
  const usageSources = Object.fromEntries(names.map((name) => [name, name]))
  const usage = { status: "ok", snapshot: { updatedAt: now, sources } }
  const order = (cached) => {
    context.wire = JSON.stringify(sources)
    context.cached = cached
    return JSON.parse(runInContext(`(()=>{
      usageData=usageFromSources(JSON.parse(wire),{status:'ok',cached})
      saved={categories:{}}
      const models=usageData.map(source=>source.providerID+'/m')
      const rows=routingStrategyRows()
      return JSON.stringify({
        cards:{reset:rows.reset.map(row=>row.providerID),pace:rows.pace.map(row=>row.providerID)},
        category:{reset:routingOrder({models,pick:{by:'reset-soonest'}}).map(row=>row.providerID),pace:routingOrder({models,pick:{by:'pace'}}).map(row=>row.providerID)},
      })
    })()`, context))
  }
  const clocks = quotaClocks(usageSources, usage, now)
  const paces = quotaPaces(usageSources, usage, now)
  const model = (name) => ({ providerID: name, modelID: "m" })
  for (const name of ["old", "stale", "expired"]) {
    assert.equal(clocks(model(name)), undefined, name)
    assert.equal(paces(model(name)), undefined, name)
  }
  assert.ok(clocks(model("live")).resetsAt < clocks(model("later")).resetsAt)
  assert.ok(paces(model("live")) > paces(model("later")))

  const live = order(false)
  for (const view of [live.cards, live.category]) {
    for (const by of ["reset", "pace"]) assert.deepEqual(view[by].slice(0, 2), ["live", "later"], by)
  }
  // A cached snapshot has no fresh evidence at all, so the declared order stands.
  assert.deepEqual(order(true).category, { reset: names, pace: names })
})
