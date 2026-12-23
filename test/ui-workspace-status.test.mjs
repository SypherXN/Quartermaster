import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { createContext, runInContext } from "node:vm"

const settle = () => new Promise(resolve => setImmediate(resolve))
const text = (node) => [node.textContent, ...node.children.map(text)].filter(Boolean).join(" ")
const STATUS = "/api/workspace-status", FULL = "/api/dashboard"

// A visible http page whose status and dashboard answers are released by hand.
async function harness(hash) {
  const page = await readFile(new URL("../web/index.html", import.meta.url), "utf8")
  const nodes = new Map()
  const node = () => ({
    children: [], textContent: "", value: "", disabled: false, hidden: false, attributes: {}, handlers: {}, dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(k, v) { this.attributes[k] = v }, getAttribute(k) { return this.attributes[k] ?? null },
    hasAttribute(k) { return k in this.attributes }, removeAttribute(k) { delete this.attributes[k] },
    append(...kids) { this.children.push(...kids) }, replaceChildren(...kids) { this.children = kids },
    addEventListener(type, callback) { this.handlers[type] = callback }, focus() {}, closest() { return null },
  })
  const document = {
    createElement: node, querySelector(key) { if (!nodes.has(key)) nodes.set(key, node()); return nodes.get(key) },
    querySelectorAll: () => [], getElementById(id) { return this.querySelector(`#${id}`) }, visibilityState: "visible", addEventListener() {},
  }
  const reads = []
  const location = { hash, protocol: "http:" }
  const options = { plans: {}, agents: {}, workTypes: {}, categories: { mix: ["codex/a"] } }
  const context = createContext({ document, location, window: { location, addEventListener() {} }, addEventListener() {},
    history: { replaceState(_state, _title, url) { location.hash = url } },
    fetch: (url) => new Promise((resolve, reject) => {
      if (url === "/api/options") return resolve({ ok: true, status: 200, json: async () => ({ revision: 1, options, writable: true }) })
      if (!url.startsWith(FULL) && url !== STATUS) return
      reads.push({ url, fail: () => reject(Error("down")), ok: (body) => resolve({ ok: true, status: 200, json: async () => body }),
        missing: () => resolve({ ok: false, status: 404, json: async () => ({ error: "not found" }) }) })
    }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, setInterval() {}, clearInterval() {} })
  runInContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], context)
  await settle()
  const run = (code) => runInContext(code, context)
  return {
    run, node: (id) => nodes.get(id), see: (id) => text(nodes.get(id)), click: (id) => nodes.get(id).handlers.click(),
    urls: () => reads.map(read => read.url),
    async open(next) { location.hash = next; run("navigate()"); await settle() },
    async answer(index, body) { reads[index].ok(body); await settle(); await settle() },
    async fail(index) { reads[index].fail(); await settle(); await settle() },
    async missing(index) { reads[index].missing(); await settle(); await settle() },
  }
}

const at = (minutes) => Date.UTC(2026, 11, 1, 12, minutes)
// The status envelope: the dashboard's, without report, reportReused or reportError.
const status = (used, over = {}) => ({
  apiVersion: 1, projectID: "fixture", generatedAt: new Date(at(used)).toISOString(), plans: {}, agents: {}, workTypes: {},
  availability: { status: "ok", updatedAt: at(used), sources: { codex: { stale: false, checkedAt: at(used), availability: "available",
    windows: [{ name: "7d", usedPercent: used, state: "ok", resetsAt: Date.now() + 86400000 }] } } }, ...over,
})
const full = (name, used, over = {}) => status(used, {
  report: { apiVersion: 1, status: "ok", projectID: "fixture", generatedAt: at(used), totals: { observedTokens: 100 }, costs: {},
    dimensions: { items: [{ dimension: "model", value: `p/${name}`, records: 1, observedTokens: 100 }] } }, ...over,
})

const REPORT_PANES = ["#models-table", "#projects-table", "#agents-table", "#providers-table", "#overview-chart", "#overview-direct",
  "#models-cost", "#models-compaction", "#models-stats", "#projects-stats", "#agents-stats", "#providers-stats", "#plugins-stats",
  "#overview-stats", "#usage-status", "#dashboard-status"]
function assertPending(h, label) {
  for (const id of REPORT_PANES) {
    assert.match(h.see(id), /Loading all history…/, `${label}: ${id}`)
    assert.doesNotMatch(h.see(id), /unavailable|Observed tokens 0|No .* (yet|in this range)|A little quiet|Workspace snapshot/i, `${label}: ${id}`)
  }
}

test("Quota paints from the status read; Usage stays pending until its report lands", async () => {
  const h = await harness("#quota")
  assert.deepEqual(h.urls(), [STATUS], "startup reads the status once and no report")
  await h.answer(0, status(7))
  assert.match(h.see("#quota-providers"), /7% used/)
  assert.match(h.see("#quota-status"), /Quota snapshot/)
  assertPending(h, "before Usage opens")

  await h.open("#usage")
  assert.deepEqual(h.urls(), [STATUS, FULL], "Usage asks for the report on entry")
  assertPending(h, "report blocked")
  h.run("renderCatalog({providers:[]})")
  assertPending(h, "catalog repaint")

  await h.open("#quota")
  assert.equal(h.urls().length, 2, "quota in hand is not read again")
  h.run("autoRefresh()")
  assert.equal(h.urls()[2], STATUS)
  await h.answer(2, status(9))
  assert.match(h.see("#quota-providers"), /9% used/)
  assertPending(h, "status poll while the report is blocked")

  await h.answer(1, full("all", 8))
  assert.match(h.see("#models-table"), /p\/all/)
  assert.match(h.see("#quota-providers"), /9% used/, "the older full read does not move quota back")
})

test("Routing paints while an earlier report read is still blocked", async () => {
  const h = await harness("#overview")
  assert.deepEqual(h.urls(), [FULL])
  await h.open("#routing")
  assert.deepEqual(h.urls(), [FULL, STATUS])
  await h.answer(1, status(6))
  assert.match(h.see("#routing-strategies"), /codex/)
  assert.match(h.see("#routing-groups"), /6% used/)
  assert.match(h.see("#routing-status"), /^Five strategies/)
  assert.equal(h.node("#refresh-routing").disabled, false)
  await h.fail(0)
  assert.match(h.see("#quota-status"), /Quota snapshot/, "an older failed report read does not claim quota failed")
  assert.match(h.see("#routing-status"), /^Five strategies/)
  assert.match(h.see("#models-table"), /Could not load all history/)
})

test("a late status answer never replaces a newer full read; a newer one keeps the report", async () => {
  const h = await harness("#quota")
  await h.open("#usage")
  await h.answer(1, full("all", 20))
  const screen = () => ["#models-table", "#usage-status", "#range-active", "#quota-providers", "#quota-status"].map(h.see)
  const before = screen()
  await h.answer(0, status(3, { boostedModels: [{ providerID: "codex", modelID: "a", expiresAt: Date.now() + 3600000 }] }))
  assert.deepEqual(screen(), before)
  assert.equal(h.run("currentBoosts().length"), 0)

  h.run("void refreshWorkspace('7d')")
  await h.answer(2, full("week", 21))
  await h.open("#quota")
  h.run("autoRefresh()")
  await h.answer(3, status(40))
  assert.match(h.see("#quota-providers"), /40% used/)
  assert.match(h.see("#models-table"), /p\/week/)
  assert.ok(h.see("#usage-status").includes(new Date(at(21)).toLocaleString()), "the report keeps its own time")
  h.run("void refreshWorkspace('all')")
  assert.match(h.see("#models-table"), /p\/all/, "the other cached range is intact")
  assert.match(h.see("#quota-providers"), /40% used/)
})

test("warm views and polls send one read each; Usage re-reads only a report that fell behind", async () => {
  const h = await harness("#usage")
  await h.answer(0, full("all", 1))
  for (const hash of ["#quota", "#routing", "#usage", "#overview", "#quota"]) await h.open(hash)
  assert.deepEqual(h.urls(), [FULL], "warm views reuse the snapshot")
  h.run("autoRefresh();autoRefresh()")
  assert.deepEqual(h.urls(), [FULL, STATUS], "a poll neither stacks nor adds a dashboard read")
  await h.answer(1, status(2))
  await h.open("#usage")
  assert.equal(h.urls().length, 2, "a recent report is not read again")
  await h.open("#quota")
  h.run("rangeSnapshots.get('all').at-=60000")
  await h.open("#usage")
  assert.deepEqual(h.urls(), [FULL, STATUS, FULL])
  assert.match(h.see("#models-table"), /p\/all/, "the kept report stays while it updates")
  assert.match(h.see("#range-active"), /Updating…/)
})

test("Refresh quota reads the status and is not held by a report rebuild", async () => {
  const h = await harness("#quota")
  await h.answer(0, status(1))
  h.click("#refresh-quota")
  assert.deepEqual(h.urls(), [STATUS, STATUS])
  assert.equal(h.node("#refresh-quota").disabled, true)
  await h.fail(1)
  assert.equal(h.node("#refresh-quota").disabled, false)
  assert.match(h.see("#quota-status"), /Could not refresh quota/)
  assert.match(h.see("#quota-providers"), /1% used/, "the last snapshot stays")
  h.click("#refresh-dashboard")
  assert.equal(h.node("#refresh-dashboard").disabled, true)
  assert.equal(h.node("#refresh-quota").disabled, false)
})

test("a gateway without the status route falls back to the dashboard and stays there", async () => {
  const h = await harness("#quota")
  await h.missing(0)
  assert.deepEqual(h.urls(), [STATUS, FULL])
  await h.answer(1, full("all", 5))
  assert.match(h.see("#quota-providers"), /5% used/)
  assert.match(h.see("#models-table"), /p\/all/)
  h.run("autoRefresh();autoRefresh()")
  h.click("#refresh-quota")
  assert.deepEqual(h.urls().slice(2), [FULL, `${FULL}?refresh=1`])
  assert.equal(h.node("#refresh-quota").disabled, true)
  await h.answer(3, full("all", 6))
  assert.equal(h.node("#refresh-quota").disabled, false)
})

test("Apply on Routing drops a status read under way, and Usage then re-reads its report", async () => {
  const h = await harness("#usage")
  await h.answer(0, full("before", 1))
  await h.open("#routing")
  h.run("autoRefresh();editedOptions=()=>saved")
  await h.run("applyChanges()")
  assert.deepEqual(h.urls(), [FULL, STATUS, STATUS])
  await h.answer(1, status(50))
  assert.doesNotMatch(h.see("#quota-providers"), /50% used/, "the answer from before Apply is ignored")
  await h.answer(2, status(60))
  assert.match(h.see("#quota-providers"), /60% used/)
  await h.open("#usage")
  assert.equal(h.urls()[3], FULL, "the kept report was read under the old options")
})

const budget = { apiVersion: 1, status: "ok", projectID: "fixture", generatedAt: new Date(at(0)).toISOString(),
  totals: { observedTokens: 120 }, costs: {}, budgets: [{ id: "daily", limitTokens: 500, observedTokens: 120 }],
  dimensions: { items: [{ dimension: "model", value: "p/all", records: 1, observedTokens: 120 }] } }
const broken = (used) => full("all", used, { report: { apiVersion: 1, status: "ok", projectID: "fixture",
  generatedAt: new Date(at(0)).toISOString(), totals: {}, costs: {}, dimensions: { items: {} } } })
const boostOf = (providerID) => ({ providerID, modelID: "m", expiresAt: Date.now() + 3600000 })

test("Settings hydrates a pending status read, but cold and warm Settings read nothing extra", async () => {
  const pending = await harness("#quota")
  assert.deepEqual(pending.urls(), [STATUS])
  await pending.open("#settings")
  assert.deepEqual(pending.urls(), [STATUS, FULL], "pending status does not wait to request the report")
  await pending.answer(1, full("all", 5, { report: budget }))
  assert.match(pending.see("#budget-readings"), /120 of 500 tokens observed/)
  await pending.answer(0, status(9))
  assert.match(pending.see("#quota-providers"), /5% used/, "the older status does not replace the report quota")

  const cold = await harness("#settings")
  assert.deepEqual(cold.urls(), [], "cold Settings asks for no workspace read")
  const warm = await harness("#usage")
  await warm.answer(0, full("all", 5))
  await warm.open("#settings")
  assert.deepEqual(warm.urls(), [FULL], "warm Settings reuses the report already on screen")
})

test("Settings hydrates after Routing Apply while the status read is pending or failed", async () => {
  const pending = await harness("#usage")
  await pending.answer(0, full("all", 5))
  await pending.open("#routing")
  pending.run("editedOptions=()=>saved")
  await pending.run("applyChanges()")
  assert.deepEqual(pending.urls(), [FULL, STATUS])
  await pending.open("#settings")
  assert.deepEqual(pending.urls(), [FULL, STATUS, FULL], "pending post-Apply status requests the report")
  await pending.answer(1, status(9))
  await pending.answer(2, full("all", 6, { report: budget }))
  assert.match(pending.see("#budget-readings"), /120 of 500 tokens observed/)
  assert.match(pending.see("#quota-providers"), /6% used/)

  const failed = await harness("#usage")
  await failed.answer(0, full("all", 5))
  await failed.open("#routing")
  failed.run("editedOptions=()=>saved")
  await failed.run("applyChanges()")
  assert.deepEqual(failed.urls(), [FULL, STATUS])
  await failed.fail(1)
  assert.equal(failed.run("latestWorkspace.status"), false, "the kept full read is still the newest accepted")
  await failed.open("#settings")
  assert.deepEqual(failed.urls(), [FULL, STATUS, FULL], "failed post-Apply status requests the report")
  await failed.answer(2, full("all", 6, { report: budget }))
  assert.match(failed.see("#budget-readings"), /120 of 500 tokens observed/)
})

test("an older unpaintable full read keeps the newer status quota and the saved report", async () => {
  const h = await harness("#usage")
  await h.answer(0, full("all", 5))
  await h.open("#quota")
  h.click("#refresh-dashboard")
  h.click("#refresh-quota")
  assert.deepEqual(h.urls(), [FULL, `${FULL}?refresh=1`, STATUS])
  await h.answer(2, status(9, { boostedModels: [boostOf("codex")] }))
  assert.match(h.see("#quota-providers"), /9% used/)
  await h.answer(1, broken(1))
  assert.match(h.see("#quota-providers"), /9% used/, "the older full response does not move quota back")
  assert.match(h.see("#models-table"), /p\/all/, "the last good report stays")
  assert.match(h.see("#quota-status"), /Quota snapshot/, "quota did not fail")
  assert.doesNotMatch(h.see("#quota-status"), /Could not refresh quota/)
  assert.match(h.see("#usage-status"), /Could not refresh all history\. The gateway sent a response this page cannot show/)
  assert.equal(h.run("currentBoosts().length"), 1, "the newer status boost is kept")

  // A later status poll updates quota without clearing the failed report copy or badge.
  h.click("#refresh-quota")
  assert.deepEqual(h.urls(), [FULL, `${FULL}?refresh=1`, STATUS, STATUS])
  await h.answer(3, status(15, { boostedModels: [boostOf("next")] }))
  assert.match(h.see("#quota-providers"), /15% used/)
  assert.match(h.see("#quota-status"), /Quota snapshot/)
  assert.match(h.see("#usage-status"), /Could not refresh all history\. The gateway sent a response this page cannot show/)
  assert.match(h.see("#dashboard-status"), /Could not refresh all history\. The gateway sent a response this page cannot show/)
  assert.match(h.see("#range-active"), /Could not update\. Showing figures from/)
  assert.equal(h.run("currentBoosts().map(item=>item.providerID).join()"), "next")
})

test("a newer inactive full response updates workspace fields without promoting its report; the older active report then paints with them", async () => {
  const h = await harness("#usage")
  await h.answer(0, full("all-original", 5))
  assert.match(h.see("#models-table"), /p\/all-original/)

  h.click("#refresh-dashboard") // older active all refresh, held
  h.run("void refreshWorkspace('7d')") // newer 7d request, held
  h.run("void refreshWorkspace('all')") // back to the active cached range; joins the held refresh
  assert.equal(h.urls().length, 3)
  assert.deepEqual(h.urls().slice(0, 2), [FULL, `${FULL}?refresh=1`])
  assert.match(h.urls()[2], /^\/api\/dashboard\?since=\d+$/)

  await h.answer(2, full("week-newer", 30, { boostedModels: [boostOf("go")] }))
  assert.match(h.see("#models-table"), /p\/all-original/, "the inactive 7d report is not promoted")
  assert.doesNotMatch(h.see("#models-table"), /week-newer/)
  assert.match(h.see("#quota-providers"), /30% used/, "the newer inactive quota is accepted")
  assert.equal(h.run("currentBoosts().map(item=>item.providerID).join()"), "go", "the newer inactive boost is accepted")
  assert.equal(h.run("rangeSnapshots.get('7d').seq"), 3, "the inactive report is cached")

  await h.answer(1, full("all-refreshed", 9, { boostedModels: [] }))
  assert.match(h.see("#models-table"), /p\/all-refreshed/, "the newer active report paints")
  assert.match(h.see("#quota-providers"), /30% used/, "the older active response does not replace newer quota")
  assert.doesNotMatch(h.see("#quota-providers"), /9% used/)
  assert.equal(h.run("currentBoosts().map(item=>item.providerID).join()"), "go", "the older active response does not clear the newer boost")
  assert.equal(h.run("latestWorkspace.seq"), 3)
})

test("an inactive report older than the newest workspace is cached without repainting a failed quota notice", async () => {
  const h = await harness("#usage")
  await h.answer(0, full("all-original", 5))

  h.run("void refreshWorkspace('7d')") // held older 7d read
  h.run("void refreshWorkspace('all')") // switch to All while 7d is in flight
  assert.equal(h.urls().length, 3, "initial All, held 7d, new All")
  assert.match(h.urls()[2], /^\/api\/dashboard$/)
  await h.answer(2, full("all-new", 20))
  assert.match(h.see("#quota-providers"), /20% used/)

  h.click("#refresh-quota")
  assert.equal(h.urls()[3], STATUS)
  await h.fail(3)
  assert.match(h.see("#quota-status"), /Could not refresh quota/)

  await h.answer(1, full("week-old", 9, { boostedModels: [boostOf("stale")] }))
  assert.match(h.see("#quota-status"), /Could not refresh quota/, "the stale inactive read does not repaint quota")
  assert.match(h.see("#quota-providers"), /20% used/)
  assert.doesNotMatch(h.see("#quota-providers"), /9% used/)
  assert.match(h.see("#models-table"), /p\/all-new/)
  assert.equal(h.run("rangeSnapshots.get('7d').seq"), 2, "the older 7d report is still cached")
  assert.equal(h.run("rangeSnapshots.get('7d').data.report.dimensions.items[0].value"), "p/week-old")
})

test("a malformed newer status keeps the saved quota and report and commits no boost or latest state", async () => {
  const h = await harness("#usage")
  await h.answer(0, full("all", 5, { boostedModels: [boostOf("old")] }))
  await h.open("#quota")
  h.click("#refresh-quota")
  assert.deepEqual(h.urls(), [FULL, STATUS])
  const malformed = status(40, { boostedModels: [boostOf("bad")] })
  Object.defineProperty(malformed.availability, "sources", { enumerable: true, get() { throw Error("malformed status") } })
  await h.answer(1, malformed)
  assert.match(h.see("#models-table"), /p\/all/)
  assert.match(h.see("#quota-providers"), /5% used/, "old quota stays instead of silently reappearing as new")
  assert.match(h.see("#quota-status"), /Could not refresh quota/)
  assert.equal(h.run("latestWorkspace.seq"), 1, "the malformed status was not committed as the newest read")
  assert.equal(h.run("currentBoosts().map(item=>item.providerID).join()"), "old", "the old boost is kept")

  h.click("#refresh-quota")
  assert.deepEqual(h.urls(), [FULL, STATUS, STATUS])
  await h.answer(2, status(12))
  assert.match(h.see("#quota-providers"), /12% used/)
  assert.match(h.see("#quota-status"), /Quota snapshot/)
  assert.match(h.see("#models-table"), /p\/all/, "the saved report stays through recovery")
  assert.equal(h.run("currentBoosts().length"), 0, "the valid status clears the old boost")
})
