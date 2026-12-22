import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { createContext, runInContext } from "node:vm"

const readPage = () => readFile(new URL("../web/index.html", import.meta.url), "utf8")
const walk = (node, out = []) => { out.push(node); for (const kid of node.children) walk(kid, out); return out }
const text = (node) => walk(node).map(item => item.textContent).filter(Boolean).join(" ")
const byClass = (root, name) => walk(root).filter(item => (item.attributes.class ?? "").split(/\s+/).includes(name))
const byTag = (root, tag) => walk(root).filter(item => item.tag === tag)

async function harness() {
  const script = (await readPage()).match(/<script>([\s\S]*?)<\/script>/)[1]
  const nodes = new Map()
  const node = (tag) => ({
    tag, children: [], textContent: "", value: "", attributes: {}, handlers: {}, dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(k, v) { this.attributes[k] = v }, getAttribute(k) { return this.attributes[k] ?? null },
    hasAttribute(k) { return k in this.attributes }, removeAttribute(k) { delete this.attributes[k] },
    append(...kids) { this.children.push(...kids) }, replaceChildren(...kids) { this.children = kids },
    addEventListener(type, callback) { this.handlers[type] = callback }, focus() {}, closest() { return null },
  })
  const document = {
    createElement: node, querySelector(key) { if (!nodes.has(key)) nodes.set(key, node("div")); return nodes.get(key) },
    querySelectorAll() { return [] }, getElementById(id) { return this.querySelector(`#${id}`) },
    visibilityState: "hidden", addEventListener() {},
  }
  const context = createContext({ document, fetch: () => new Promise(() => {}), addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, setInterval() {}, clearInterval() {},
    location: { hash: "" }, window: { location: { hash: "" }, addEventListener() {} } })
  runInContext(script, context)
  return {
    root: () => nodes.get("#models-served"),
    panel: () => nodes.get("#models-served-panel"),
    render(servedModels) {
      runInContext(`currentReport = ${JSON.stringify({ servedModels })}; paintModelsServed()`, context)
      return nodes.get("#models-served")
    },
    dashboard: (data) => runInContext(`renderDashboard(${JSON.stringify(data)})`, context),
  }
}

const DAY = 86_400_000, start = Date.UTC(2026, 11, 1)
const item = (servedModel, over = {}) => ({
  providerID: "claude-agent", modelID: "sonnet", servedModel, records: 1, observedTokens: 100, unknownTokenRecords: 0,
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, firstSeenAt: start, lastSeenAt: start,
  apiCostUSD: null, pricedRecords: 0, aliasFallbackRecords: 0, ...over,
})
const day = (offset, servedModel, observedTokens = 100, over = {}) =>
  ({ day: start + offset * DAY, providerID: "claude-agent", modelID: "sonnet", servedModel, records: 1, observedTokens, ...over })
const switched = () => ({
  // Backend order is alphabetical, not by time.
  items: [
    item(null, { observedTokens: 100, apiCostUSD: 0.5, pricedRecords: 1, aliasFallbackRecords: 1 }),
    item("claude-sonnet-5-6", { observedTokens: 200, unknownTokenRecords: 1, records: 2, firstSeenAt: start + 3 * DAY, lastSeenAt: start + 3 * DAY, apiCostUSD: 0.004, pricedRecords: 1 }),
    item("claude-sonnet-5", { observedTokens: 100, firstSeenAt: start + DAY, lastSeenAt: start + 3 * DAY - 1 }),
  ],
  days: [day(0, null), day(1, "claude-sonnet-5"), day(3, "claude-sonnet-5-6", 200, { records: 2 })],
})

test("an alias shows the order its models changed, with totals, share and price basis", async () => {
  const h = await harness()
  const root = h.render(switched())
  assert.equal(h.panel().hidden, false)
  assert.equal(text(byTag(root, "h3")[0]), "sonnet")
  assert.equal(text(byClass(root, "served-path")[0]), "claude-sonnet-5 → claude-sonnet-5-6")
  assert.match(text(root), /In order of first use\. Latest: claude-sonnet-5-6, first seen /)
  const rows = byTag(byTag(root, "tbody")[0], "tr").map(text)
  assert.match(rows[0], /^claude-sonnet-5-6 Latest .* 2 200 1 step without a count 50% <0\.01 USD 1 of 2 steps priced$/)
  assert.match(rows[1], /^claude-sonnet-5 .* 1 100 25% —$/)
  assert.match(rows[2], /^Unknown .* 25% 0\.50 USD 1 step at alias rate$/)
  assert.match(text(root), /priced with the alias's own price, because the model that answered was not recorded or had no price/)
  assert.match(text(root), /Unknown holds steps that did not record a version\./)
  assert.doesNotMatch(text(root), /assumed|relabeled/, "reports without the count make no assumption claims")
})

test("the daily chart keeps empty days, scales to the busiest day and has a table equivalent", async () => {
  const h = await harness()
  const root = h.render(switched())
  const columns = byClass(root, "served-day")
  assert.equal(columns.length, 4)
  assert.match(columns[2].attributes.title, /No usage$/)
  assert.match(columns[3].attributes.title, /claude-sonnet-5-6: 200 tokens, 2 steps$/)
  assert.equal(columns[3].children[0].attributes.style, "height:100%")
  assert.equal(columns[1].children[0].attributes.style, "height:50%")
  assert.match(columns[0].children[0].attributes.class, /served-unknown/)
  assert.notEqual(columns[1].children[0].attributes.class, columns[3].children[0].attributes.class)
  assert.match(byClass(root, "served-chart")[0].attributes["aria-label"], /per day for sonnet/)
  const daily = byClass(root, "served-daily")[0]
  assert.equal(daily.hasAttribute("open"), false)
  assert.equal(byTag(byTag(daily, "tbody")[0], "tr").length, 3)
  daily.handlers.toggle({ currentTarget: { open: true } })
  assert.equal(byClass(h.render(switched()), "served-daily")[0].hasAttribute("open"), true, "a repaint keeps it open")
})

test("assumed versions are marked everywhere the panel names them", async () => {
  const h = await harness()
  const root = h.render({
    items: [
      item("claude-sonnet-5-5", { records: 3, assumedVersionRecords: 3 }),
      item("claude-sonnet-5-6", { records: 4, assumedVersionRecords: 1, firstSeenAt: start + DAY, lastSeenAt: start + 2 * DAY }),
      item(null, { assumedVersionRecords: 0 }),
    ],
    days: [day(0, "claude-sonnet-5-5", 100, { records: 3, assumedVersionRecords: 3 }),
      day(1, "claude-sonnet-5-6", 100, { records: 2, assumedVersionRecords: 1 }),
      day(2, "claude-sonnet-5-6", 100, { records: 2, assumedVersionRecords: 0 })],
  })
  assert.equal(text(byClass(root, "served-path")[0]), "claude-sonnet-5-5 (assumed) → claude-sonnet-5-6 (partly assumed)")
  const [totals, daily] = byTag(root, "tbody").map(body => byTag(body, "tr").map(row => text(row.children[0]) + "|" + text(row.children[1])))
  assert.match(totals[0], /^claude-sonnet-5-6 Latest version assumed for 1 of 4 steps\|/)
  assert.match(totals[1], /^claude-sonnet-5-5 version assumed\|/)
  assert.match(totals[2], /^Unknown\|/)
  assert.deepEqual(daily.map(row => row.split("|")[1]),
    ["claude-sonnet-5-6", "claude-sonnet-5-6 version assumed for 1 of 2 steps", "claude-sonnet-5-5 version assumed"])
  const columns = byClass(root, "served-day")
  assert.match(columns[0].attributes.title, /3 steps, version assumed$/)
  assert.match(columns[2].attributes.title, /2 steps$/)
  assert.deepEqual(columns.map(column => /served-assumed/.test(column.children[0].attributes.class)), [true, false, false])
  assert.match(text(root), /shown under an assumed version and marked as assumed: older steps.*later ones under the version last recorded.*Unknown holds steps with no version to assume, such as Fable.*colored stripes are assumed/)
  assert.ok(walk(root).every(node => !/amber|warn|error/.test(node.attributes.class ?? "")), "the marker is quiet")

  const only = h.render({ items: [item("claude-opus-5-5", { assumedVersionRecords: 1 })], days: [] })
  assert.match(text(only), /No step in this range recorded which model answered, so an assumed version is shown/)
  assert.doesNotMatch(text(only), /only model recorded/)
})

test("unknown-only usage is stated plainly without a chart or an invented model", async () => {
  const h = await harness()
  const root = h.render({ items: [item(null)], days: [day(0, null)] })
  assert.match(text(root), /No step in this range recorded which model answered/)
  assert.equal(byClass(root, "served-chart").length, 0)
  assert.equal(byClass(root, "served-path").length, 0)
  assert.doesNotMatch(text(root), /alias rate|Latest/)
})

test("older undated usage comes first and never claims an unproven order", async () => {
  const h = await harness()
  const recent = item("claude-a-new", { firstSeenAt: start, lastSeenAt: start })
  const undated = (name) => item(name, { firstSeenAt: null, lastSeenAt: null })
  let root = h.render({ items: [recent, undated("claude-z-old")], days: [day(0, "claude-a-new")] })
  assert.equal(text(byClass(root, "served-path")[0]), "claude-z-old → claude-a-new")
  assert.match(text(root), /claude-z-old Date not kept Date not kept/)

  root = h.render({ items: [recent, undated("claude-y"), undated("claude-z")], days: [day(0, "claude-a-new")] })
  assert.doesNotMatch(text(byClass(root, "served-path")[0]), /→/)
  assert.match(text(root), /Order of first use is not known/)

  // More steps than the daily rows hold: the first dated step is not the first use.
  root = h.render({ items: [item("claude-a", { records: 5 })], days: [day(0, "claude-a")] })
  assert.match(text(byTag(root, "tbody")[0]), /claude-a Before /)
})

test("aliases stay separate on one shared time span, most used first", async () => {
  const h = await harness()
  const root = h.render({
    items: [item("claude-opus-5", { modelID: "opus" }), item("claude-sonnet-5", { observedTokens: 900 })],
    days: [day(0, "claude-opus-5", 100, { modelID: "opus" }), day(5, "claude-sonnet-5", 900)],
  })
  assert.deepEqual(byTag(root, "h3").map(text), ["sonnet", "opus"])
  for (const chart of byClass(root, "served-chart")) assert.equal(chart.children.length, 6)
  const far = h.render({ items: [item("claude-a")], days: [day(-100_000, "claude-a"), day(0, "claude-a")] })
  assert.equal(byClass(far, "served-day").length, 91, "a stray old day cannot grow the chart without limit")
})

test("the panel is hidden without data, tolerates malformed rows and renders names as text", async () => {
  const h = await harness()
  h.dashboard({ projectID: "fixture", report: { apiVersion: 1, status: "ok", totals: {}, costs: {}, servedModels: switched() } })
  assert.equal(h.panel().hidden, false, "the dashboard paint fills the panel")
  for (const value of [undefined, null, {}, { items: "x" }, { items: [null, { modelID: 3 }], days: [null] }]) {
    assert.equal(h.render(value).children.length, 0)
    assert.equal(h.panel().hidden, true)
  }
  const markup = "<img src=x onerror=alert(1)>"
  const root = h.render({ items: [item(markup, { modelID: markup })], days: [day(0, markup, 100, { modelID: markup }), day(Number.NaN, markup)] })
  assert.equal(byTag(root, "img").length, 0)
  assert.equal(text(byTag(root, "h3")[0]), markup)

  const page = await readPage()
  assert.match(page, /<details open hidden id="models-served-panel" class="panel section-gap"[^>]*><summary class="panel-head"><h2 id="models-served-heading">/)
  assert.doesNotMatch(page.match(/<script>([\s\S]*?)<\/script>/)[1].match(/function paintModelsServed[\s\S]*?\n {2}\}/)[0], /innerHTML/)
})
