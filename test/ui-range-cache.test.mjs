import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { createContext, runInContext } from "node:vm"

const settle = () => new Promise(resolve => setImmediate(resolve))
const text = (node) => [node.textContent, ...node.children.map(text)].filter(Boolean).join(" ")

// A visible http page whose /api/dashboard and /api/workspace-status answers are released by hand.
async function harness(hash = "#usage") {
  const page = await readFile(new URL("../web/index.html", import.meta.url), "utf8")
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1]
  const nodes = new Map()
  const node = () => ({
    children: [], textContent: "", value: "", disabled: false, hidden: false, attributes: {}, handlers: {}, dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(k, v) { this.attributes[k] = v }, getAttribute(k) { return this.attributes[k] ?? null },
    hasAttribute(k) { return k in this.attributes }, removeAttribute(k) { delete this.attributes[k] },
    append(...kids) { this.children.push(...kids) }, replaceChildren(...kids) { this.children = kids },
    addEventListener(type, callback) { this.handlers[type] = callback }, focus() {}, closest() { return null },
  })
  const presets = Object.fromEntries(["24h", "7d", "30d", "all"].map(range => {
    const button = node()
    button.setAttribute("data-range", range)
    return [range, button]
  }))
  const document = {
    createElement: node, querySelector(key) { if (!nodes.has(key)) nodes.set(key, node()); return nodes.get(key) },
    querySelectorAll(key) { return key.startsWith("#range-presets") ? Object.values(presets) : [] },
    getElementById(id) { return this.querySelector(`#${id}`) }, visibilityState: "visible", addEventListener() {},
  }
  const reads = []
  const location = { hash, protocol: "http:" }
  const context = createContext({ document, location, window: { location, addEventListener() {} }, addEventListener() {},
    history: { replaceState(_state, _title, url) { location.hash = url } },
    fetch: (url) => new Promise((resolve, reject) => {
      if (!/^\/api\/(dashboard|workspace-status)/.test(url)) return
      reads.push({ url: String(url), fail: () => reject(Error("down")), ok: (body) => resolve({ ok: true, json: async () => body }) })
    }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, setInterval() {}, clearInterval() {} })
  runInContext(script, context)
  return {
    reads, location, presets, context,
    run: (code) => runInContext(code, context),
    pick: (range) => presets[range].handlers.click(),
    click: (id) => nodes.get(id).handlers.click(),
    node: (id) => nodes.get(id),
    see: (id) => text(nodes.get(id)),
    pressed: () => Object.keys(presets).filter(range => presets[range].attributes["aria-pressed"] === "true"),
    async answer(index, body) { reads[index].ok(body); await settle() },
    async fail(index) { reads[index].fail(); await settle() },
    urls: () => reads.map(read => read.url),
  }
}

const at = (minutes) => Date.UTC(2026, 11, 1, 12, minutes)
const stamp = (minutes) => new Date(at(minutes)).toLocaleString()
const body = (name, minutes, over = {}) => ({
  apiVersion: 1, projectID: "fixture", generatedAt: at(minutes), plans: {}, agents: {}, workTypes: {},
  availability: { status: "ok", updatedAt: at(minutes), sources: { codex: { stale: false, checkedAt: at(minutes), availability: "available",
    windows: [{ name: "7d", usedPercent: minutes, state: "ok", resetsAt: null }] } } },
  report: { apiVersion: 1, status: "ok", projectID: "fixture", generatedAt: at(minutes), totals: { observedTokens: 100 }, costs: {},
    dimensions: { items: [{ dimension: "model", value: `p/${name}`, records: 1, observedTokens: 100 }] },
    projects: { items: [{ projectID: name, projectName: `project-${name}`, sessions: 1, records: 1, observedTokens: 100, models: [] }] } },
  ...over,
})
const STATUS = "/api/workspace-status"
// The dashboard envelope as the status route sends it: no report, reportReused or reportError.
const quota = (minutes, over = {}) => {
  const { report, ...status } = body("", minutes)
  return { ...status, ...over }
}

test("first load, range switches and polls never force a rebuild; Refresh workspace does", async () => {
  const h = await harness()
  assert.deepEqual(h.reads.map(read => read.url), ["/api/dashboard"], "startup reads once, without refresh=1")
  assert.match(h.see("#models-table"), /Loading all history…/)
  await h.answer(0, body("all", 1))
  h.pick("7d")
  assert.match(h.reads[1].url, /^\/api\/dashboard\?since=\d+$/)
  await h.answer(1, body("week", 2))
  h.run("autoRefresh()")
  assert.match(h.reads[2].url, /^\/api\/dashboard\?since=\d+$/)
  h.run("autoRefresh()")
  assert.equal(h.reads.length, 3, "a poll does not stack on a running read")
  await h.answer(2, body("week", 3))
  h.click("#refresh-dashboard")
  assert.match(h.reads[3].url, /\?since=\d+&refresh=1$/)
  assert.equal(h.node("#refresh-dashboard").disabled, true)
  await h.answer(3, body("week", 4))
  assert.equal(h.node("#refresh-dashboard").disabled, false)
})

test("an unvisited range shows loading, never the previous range's figures or zeros", async () => {
  const h = await harness()
  await h.answer(0, body("all", 1))
  assert.match(h.see("#models-table"), /p\/all/)
  h.pick("7d")
  assert.deepEqual(h.pressed(), ["7d"])
  assert.equal(h.location.hash, "#usage?range=7d")
  for (const id of ["#models-table", "#projects-table", "#agents-table", "#providers-table", "#overview-chart", "#models-cost", "#models-attention"]) {
    assert.match(h.see(id), /Loading last 7 days…/, id)
    assert.doesNotMatch(h.see(id), /all\b/, id)
  }
  for (const view of ["models", "projects", "agents", "providers", "plugins"]) assert.match(h.see(`#${view}-stats`), /^Observed tokens — Loading last 7 days…$/)
  assert.match(h.see("#overview-stats"), /Observed tokens — Loading last 7 days/)
  assert.match(h.see("#range-active"), /last 7 days\. Loading…/)
  assert.match(h.see("#quota-providers"), /1% used/, "quota does not depend on the range and stays")
  assert.ok(Object.values(h.presets).every(button => !button.disabled), "presets stay usable")
  h.click("#export-usage-csv")
  assert.match(h.see("#usage-status"), /nothing to export yet/)
  h.run("renderCatalog({providers:[]})")
  assert.match(h.see("#models-table"), /Loading last 7 days…/, "a catalog repaint keeps the loading state")
  await h.answer(1, body("week", 2))
  assert.match(h.see("#models-table"), /p\/week/)
  assert.doesNotMatch(h.see("#range-active"), /Loading/)
})

test("a visited range shows at once with its time, then updates; quota never moves back", async () => {
  const h = await harness()
  await h.answer(0, body("all", 1))
  h.pick("7d")
  await h.answer(1, body("week", 30))
  h.pick("all")
  assert.match(h.see("#models-table"), /p\/all/)
  assert.deepEqual(h.pressed(), ["all"])
  assert.equal(h.location.hash, "#usage")
  assert.ok(h.see("#range-active").includes(`Updating… Showing figures from ${stamp(1)}`))
  assert.ok(h.see("#usage-status").includes(`Workspace snapshot ${stamp(1)}`))
  assert.match(h.see("#usage-status"), /Updating in the background/)
  assert.match(h.see("#quota-providers"), /30% used/, "the newest quota stays on screen")
  await h.answer(2, body("all-new", 40))
  assert.match(h.see("#models-table"), /p\/all-new/)
  assert.doesNotMatch(h.see("#range-active") + h.see("#usage-status"), /Updating/)
})

test("late answers for a range the user left are kept but not shown", async () => {
  const h = await harness()
  await h.answer(0, body("all", 1))
  h.pick("7d")
  h.pick("30d")
  h.pick("7d")
  assert.equal(h.reads.length, 3, "returning to a range that is still loading reuses its read")
  await h.answer(2, body("month", 3))
  assert.deepEqual(h.pressed(), ["7d"])
  assert.match(h.see("#models-table"), /Loading last 7 days/)
  await h.answer(1, body("week", 2))
  assert.match(h.see("#models-table"), /p\/week/)
  h.pick("30d")
  assert.match(h.see("#models-table"), /p\/month/, "the late answer was kept")
  await h.fail(3)
  h.pick("24h")
  h.pick("all")
  await h.fail(4)
  assert.deepEqual(h.pressed(), ["all"], "a late failure changes nothing on screen")
  assert.doesNotMatch(h.see("#usage-status"), /Could not/)
})

test("an older read cannot replace a forced one", async () => {
  const h = await harness()
  h.click("#refresh-dashboard")
  assert.equal(h.reads.length, 2)
  await h.answer(1, body("forced", 5))
  await h.answer(0, body("older", 1))
  assert.match(h.see("#models-table"), /p\/forced/)
  assert.doesNotMatch(h.see("#range-active"), /Updating/)
})

test("an older read that fails after a forced one succeeded says nothing", async () => {
  const h = await harness()
  h.click("#refresh-dashboard")
  await h.answer(1, body("forced", 5))
  const before = [h.see("#usage-status"), h.see("#quota-status"), h.see("#range-active")]
  await h.fail(0)
  assert.match(h.see("#models-table"), /p\/forced/)
  assert.deepEqual([h.see("#usage-status"), h.see("#quota-status"), h.see("#range-active")], before)
  assert.doesNotMatch(before.join(" "), /Could not|Updating/)
})

// Passes the envelope checks, then makes a painter throw.
const broken = (minutes) => {
  const data = body("broken", minutes)
  data.report.dimensions.items = {}
  return data
}

test("a response that cannot be painted keeps the last good figures", async () => {
  const h = await harness()
  await h.answer(0, body("all", 1))
  h.run("autoRefresh()")
  await h.answer(1, broken(2))
  assert.match(h.see("#models-table"), /p\/all/)
  assert.match(h.see("#range-active"), /Could not update\. Showing figures from/)
  assert.match(h.see("#usage-status"), /response this page cannot show/)
  assert.match(h.see("#quota-providers"), /1% used/)

  h.pick("7d")
  await h.answer(2, broken(3))
  assert.deepEqual(h.pressed(), ["all"], "an unvisited range falls back to the last good one")
  assert.match(h.see("#models-table"), /p\/all/)

  // Kept while the user was elsewhere, so it first renders on the revisit.
  h.pick("7d")
  h.pick("all")
  await h.answer(3, broken(4))
  h.pick("7d")
  assert.match(h.see("#models-table"), /Loading last 7 days…/, "the unusable snapshot is dropped, not thrown")
  await h.answer(5, body("week", 6))
  assert.match(h.see("#models-table"), /p\/week/)
  assert.doesNotMatch(h.see("#range-active"), /Could not|Loading|Updating/)
})

test("an unpaintable first response shows a failure, and a later read recovers", async () => {
  const h = await harness()
  await h.answer(0, broken(1))
  assert.match(h.see("#models-table"), /Could not load all history\. The gateway sent a response this page cannot show/)
  assert.doesNotMatch(h.see("#quota-status"), /Reading/)
  h.click("#refresh-dashboard")
  assert.match(h.see("#models-table"), /Loading all history…/)
  await h.answer(1, body("all", 2))
  assert.match(h.see("#models-table"), /p\/all/)

  const racing = await harness()
  racing.click("#refresh-dashboard")
  await racing.answer(0, broken(1))
  assert.match(racing.see("#models-table"), /Loading all history…/, "a newer read is still on its way")
  await racing.answer(1, body("forced", 2))
  assert.match(racing.see("#models-table"), /p\/forced/)
})

test("Routing follows the newest read for reset priority, whatever range is cached", async () => {
  const h = await harness("#routing")
  // This harness never answers /api/options, so set them and open the page again: it must join the running read.
  h.run("saved={plans:{},categories:{mix:['codex/a','go/b']}};void loadRouting()")
  const boost = (...ids) => ({ boostedModels: ids.map((id, index) => ({ providerID: id.split("/")[0], modelID: id.split("/")[1], expiresAt: Date.now() + (index + 1) * 3600000 })) })
  const order = () => h.run("routingOrder(saved.categories.mix).map(row=>row.id).join()")
  assert.deepEqual(h.urls(), [STATUS], "opening Routing directly reads the status once")
  await h.answer(0, quota(1, boost("go/b", "codex/a")))
  assert.match(h.see("#routing-groups"), /go\/b reset priority · expires/)
  assert.match(h.see("#routing-strategies"), /codex reset priority · expires .* a\b/)
  assert.match(h.see("#routing-strategies"), /go\/b reset priority · expires/)
  assert.equal(order(), "go/b,codex/a")

  h.click("#refresh-routing")
  assert.equal(h.reads[1].url, STATUS, "Refresh reads the status again, not the report")
  await h.answer(1, quota(2))
  assert.doesNotMatch(h.see("#routing-groups") + h.see("#routing-strategies"), /reset priority · expires/, "an absent field clears all highlights")
  assert.equal(h.node("#refresh-routing").disabled, false)

  h.run("autoRefresh()")
  assert.equal(h.reads[2].url, STATUS)
  await h.answer(2, quota(3, boost("go/b")))
  assert.match(h.see("#routing-groups"), /reset priority · expires/, "a poll repaints Routing")
  assert.match(h.see("#routing-strategies"), /go\/b reset priority · expires/)

  // A newer read for another range clears it; showing the older cached range must not restore it.
  h.pick("7d")
  await h.answer(3, body("week", 4))
  h.pick("all")
  h.run("paintRouting()")
  assert.doesNotMatch(h.see("#routing-groups") + h.see("#routing-strategies"), /reset priority · expires/)
  await h.answer(4, body("all", 5, boost("go/b")))
  assert.match(h.see("#routing-groups"), /reset priority · expires/)

  h.click("#refresh-routing")
  await h.fail(5)
  assert.match(h.see("#routing-status"), /Could not refresh quota\. Showing the previous snapshot/)
  assert.match(h.see("#routing-groups"), /reset priority · expires/, "a failed read keeps the last known state")
  h.run("boosts.at-=6*60000;paintRouting()")
  assert.doesNotMatch(h.see("#routing-groups") + h.see("#routing-strategies"), /reset priority · expires/, "but not for longer than five minutes")
})

test("failures keep the figures on screen and say so", async () => {
  const h = await harness()
  await h.answer(0, body("all", 1))
  h.run("autoRefresh()")
  await h.fail(1)
  assert.match(h.see("#models-table"), /p\/all/)
  assert.ok(h.see("#range-active").includes(`Could not update. Showing figures from ${stamp(1)}`))
  assert.match(h.see("#usage-status"), /Could not refresh all history.*Still showing the snapshot from/)

  // A gateway that answers without a report must not wipe a good one.
  h.run("autoRefresh()")
  await h.answer(2, body("none", 9, { report: null, reportError: "Quartermaster report unavailable" }))
  assert.match(h.see("#models-table"), /p\/all/)
  assert.match(h.see("#usage-status"), /Could not refresh all history\. Quartermaster report unavailable\./)
  assert.match(h.see("#quota-providers"), /9% used/)

  // Nothing kept for this range: return to the last one with figures.
  h.pick("24h")
  await h.fail(3)
  assert.deepEqual(h.pressed(), ["all"])
  assert.equal(h.location.hash, "#usage")
  assert.match(h.see("#models-table"), /p\/all/)
  assert.match(h.see("#range-active"), /all history\..*Could not load last 24 hours/)
  assert.match(h.see("#usage-status"), /Could not load last 24 hours.*Showing all history from/)
})

test("a failed first load says so and the next poll recovers", async () => {
  const h = await harness("#usage?range=7d")
  await h.fail(0)
  assert.match(h.see("#models-table"), /Could not load last 7 days\./)
  assert.match(h.see("#usage-status"), /Could not load last 7 days/)
  h.run("autoRefresh()")
  await h.answer(1, body("week", 2))
  assert.match(h.see("#models-table"), /p\/week/)
})

test("applied options drop other ranges and reads already under way", async () => {
  const h = await harness()
  await h.answer(0, body("all", 1))
  h.pick("7d")
  await h.answer(1, body("week", 2))
  h.pick("all")
  h.run(`saved={plans:{},agents:{},workTypes:{}};revision=1;canWrite=true;show(saved)
    editedOptions=()=>saved
    const dashboardFetch=fetch
    fetch=(url,init)=>url==='/api/options'?Promise.resolve({ok:true,json:async()=>({revision:2,options:saved,writable:true})}):dashboardFetch(url,init)`)
  await h.run("applyChanges()")
  assert.equal(h.reads.length, 4)
  assert.equal(h.reads[3].url, "/api/dashboard")
  await h.answer(2, body("before-apply", 3))
  assert.doesNotMatch(h.see("#models-table"), /before-apply/)
  await h.answer(3, body("after-apply", 4))
  assert.match(h.see("#models-table"), /after-apply/)
  h.pick("7d")
  assert.match(h.see("#models-table"), /Loading last 7 days/, "a range read under the old options is not reused")
})
