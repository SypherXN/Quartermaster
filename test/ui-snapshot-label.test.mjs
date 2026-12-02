import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { createContext, runInContext } from "node:vm"

// The 30 s poll can be answered from the plugin's report memo, so the envelope
// time can be newer than the totals it carries. The sentence must not claim it.
async function harness(plans = false) {
  const page = await readFile(new URL("../web/index.html", import.meta.url), "utf8")
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1]
  const nodes = new Map()
  const node = () => ({
    children: [], textContent: "", value: "", attributes: {}, dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(k, v) { this.attributes[k] = v }, getAttribute(k) { return this.attributes[k] ?? null },
    hasAttribute(k) { return k in this.attributes }, removeAttribute(k) { delete this.attributes[k] },
    append(...kids) { this.children.push(...kids) }, replaceChildren(...kids) { this.children = kids },
    addEventListener() {}, focus() {}, closest() { return null },
  })
  const document = {
    createElement: node, querySelector(key) { if (!nodes.has(key)) nodes.set(key, node()); return nodes.get(key) },
    querySelectorAll() { return [] }, getElementById(id) { return this.querySelector(`#${id}`) },
    visibilityState: "hidden", addEventListener() {},
  }
  const urls = []
  let respondOptions
  const context = createContext({ document, fetch: (url) => { urls.push(String(url)); return new Promise((resolve) => { if (url === "/api/options") respondOptions = resolve }) }, addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, setInterval() {}, clearInterval() {},
    location: { hash: "", protocol: plans ? "http:" : "file:" }, window: { location: { hash: plans ? "#plans" : "" }, addEventListener() {} } })
  runInContext(script, context)
  return { context, nodes, urls, respondOptions: (response) => respondOptions(response), page }
}

const reportAt = (generatedAt) => ({ apiVersion: 1, status: "ok", totals: {}, costs: {}, projectID: "fixture", generatedAt })

test("Plans settings success shows connected until a workspace project is known", async () => {
  const { context, nodes, urls, respondOptions, page } = await harness(true)
  assert.match(page, /id="project-label" class="mono muted">—</)
  const label = () => nodes.get("#project-label").textContent
  assert.equal(label(), "—")
  assert.ok(!urls.some(url => url.startsWith("/api/dashboard")))
  respondOptions({ ok: true, json: async () => ({ revision: 1, options: {}, writable: false }) })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(label(), "CONNECTED")
  assert.ok(!urls.some(url => url.startsWith("/api/dashboard")))
  runInContext(`renderDashboard(${JSON.stringify({ projectID: "fixture", report: reportAt(Date.now()) })})`, context)
  assert.equal(label(), "PROJECT / fixture")
  runInContext("paintProjectLabel()", context)
  assert.equal(label(), "PROJECT / fixture")
})

test("late settings success cannot replace a workspace project", async () => {
  const { context, nodes, respondOptions } = await harness(true)
  runInContext(`renderDashboard(${JSON.stringify({ projectID: "fixture", report: reportAt(Date.now()) })})`, context)
  respondOptions({ ok: true, json: async () => ({ revision: 1, options: {}, writable: false }) })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(nodes.get("#project-label").textContent, "PROJECT / fixture")
})

test("the snapshot sentence shows the report's own time when a memoised report is reused", async () => {
  const { context, nodes } = await harness()
  const envelope = Date.now()
  const built = envelope - 40_000
  const render = (extra) => runInContext(`renderDashboard(${JSON.stringify({
    projectID: "fixture", generatedAt: new Date(envelope).toISOString(), cooldowns: [], report: reportAt(built), ...extra })})`, context)
  const sentence = () => nodes.get("#dashboard-status").textContent

  render({ reportReused: true })
  assert.ok(sentence().includes(new Date(built).toLocaleString()), "a reused report is stamped with the time its totals are from")
  assert.ok(!sentence().includes(new Date(envelope).toLocaleString()), "and not with the newer envelope")

  render({ reportReused: false })
  assert.ok(sentence().includes(new Date(envelope).toLocaleString()), "a report built for this response keeps the envelope time")

  render({})
  assert.ok(sentence().includes(new Date(envelope).toLocaleString()), "a gateway that does not say keeps the envelope time")
})

test("a click asks for a fresh report; the silent poll does not", async () => {
  const { context, urls } = await harness()
  runInContext("refreshWorkspace(activeRange,true)", context)
  runInContext("refreshWorkspace(activeRange)", context)
  runInContext("refreshWorkspace('24h')", context)
  assert.equal(urls.length, 3)
  assert.ok(!urls[0].includes("refresh=1"), `poll: ${urls[0]}`)
  assert.ok(urls[1].includes("refresh=1"), `click: ${urls[1]}`)
  assert.match(urls[2], /^\/api\/dashboard\?since=\d+&refresh=1$/, "a range click keeps its since and asks for a fresh read")
})
