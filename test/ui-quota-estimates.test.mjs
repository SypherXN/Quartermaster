import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { createContext, runInContext } from "node:vm"

// Runs web/index.html's inline script in a VM. The pane under test renders one tile per
// provider with one collapsed row per quota window; a row shows measured current spend and
// the full-window projection for this cycle, and expands to the closed-window history. These
// checks assert that behaviour, not helper names.

const readPage = () => readFile(new URL("../web/index.html", import.meta.url), "utf8")
const hasClass = (node, name) => String(node?.attributes?.class ?? "").split(/\s+/).includes(name)
const descendants = node => (node ? [node, ...node.children.flatMap(descendants)] : [])
const textOf = node => node
  ? [String(node.textContent ?? ""), String(node.value ?? ""), ...node.children.map(textOf)].filter(Boolean).join(" ")
  : ""

const T0 = Date.UTC(2026, 0, 5, 0, 0)
const MIN = 60000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const ATTR = /^\[\s*([\w:-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\s*\]$/
function matchesToken(node, token) {
  if (!node || typeof node !== "object" || !node.attributes) return false
  if (token === "*") return true
  if (token.startsWith("#")) return node.attributes.id === token.slice(1)
  if (token.startsWith(".")) return hasClass(node, token.slice(1))
  const attr = ATTR.exec(token)
  if (attr) {
    if (!(attr[1] in node.attributes)) return false
    const want = attr[2] ?? attr[3] ?? attr[4]
    return want === undefined || node.attributes[attr[1]] === want
  }
  return node.tag === token
}

function createDom() {
  const roots = new Map()
  let seq = 0
  const doc = {
    activeElement: null,
    title: "",
    visibilityState: "hidden",
    roots,
    createElement(tag) { return makeNode(tag) },
    addEventListener() {},
    getElementById(id) { return doc.querySelector(`#${id}`) },
    querySelector(selector) {
      const text = String(selector)
      if (text.startsWith("#") && !/\s/.test(text)) return rootFor(text.slice(1))
      return queryAll(text)[0] ?? null
    },
    querySelectorAll(selector) { return queryAll(String(selector)) },
  }
  function makeNode(tag, root = false) {
    const node = {
      tag, key: `n${++seq}`, isRoot: root, parent: null, children: [],
      textContent: "", value: "", disabled: false, checked: false, type: "",
      hidden: false, open: false, tabIndex: 0, attributes: {}, handlers: {}, style: {}, dataset: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false } },
      setAttribute(name, value) { node.attributes[name] = String(value) },
      getAttribute(name) { return name in node.attributes ? node.attributes[name] : null },
      hasAttribute(name) { return name in node.attributes },
      removeAttribute(name) { delete node.attributes[name] },
      append(...kids) { for (const kid of kids) { kid.parent = node; node.children.push(kid) } },
      replaceChildren(...kids) { for (const kid of node.children) kid.parent = null; node.children = []; node.append(...kids) },
      addEventListener(type, callback) { node.handlers[type] = callback },
      focus() { doc.activeElement = node },
      contains(other) { for (let item = other; item; item = item.parent) if (item === node) return true; return false },
      closest(selector) { for (let item = node; item; item = item.parent) if (matchesToken(item, selector)) return item; return null },
      querySelector(selector) { return queryWithin(node, selector, false) },
      querySelectorAll(selector) { return queryWithin(node, selector, true) },
      get firstChild() { return node.children[0] ?? null },
      get childNodes() { return node.children },
      get isConnected() { let item = node; while (item.parent) item = item.parent; return item.isRoot === true },
    }
    return node
  }
  function rootFor(id) {
    const key = `#${id}`
    if (!roots.has(key)) {
      const node = makeNode("div", true)
      node.key = key
      node.attributes.id = id
      roots.set(key, node)
    }
    return roots.get(key)
  }
  function queryWithin(scope, selector, all) {
    const tokens = String(selector).trim().split(/\s+/)
    const pool = descendants(scope).slice(1)
    const found = tokens.length === 1 ? pool.filter(node => matchesToken(node, tokens[0])) : []
    return all ? found : found[0] ?? null
  }
  function queryAll(selector) {
    const tokens = String(selector).trim().split(/\s+/)
    if (tokens.length > 2) return []
    const pool = [...roots.values()].flatMap(descendants)
    if (tokens.length === 1) return pool.filter(node => matchesToken(node, tokens[0]))
    const anchors = pool.filter(node => matchesToken(node, tokens[0]))
    return anchors.flatMap(anchor => descendants(anchor).slice(1).filter(node => matchesToken(node, tokens[1])))
  }
  return doc
}

const settle = async (rounds = 6) => { for (let index = 0; index < rounds; index++) await new Promise(resolve => setImmediate(resolve)) }

// A gateway page whose resolution each test controls, so in-flight, busy and failure
// states can be inspected synchronously between click and response.
function controlled() {
  const pages = []
  return {
    pages,
    handler: url => new Promise((resolve, reject) => { pages.push({ url, resolve, reject }) }),
  }
}

const okPage = (windows, nextCursor = null, extra = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({ status: "ok", windows, nextCursor, dropped: 0, metadata: {}, ...extra }),
})
const httpFailure = status => ({ ok: false, status, json: async () => ({ error: "Quota history unavailable" }) })

async function renderHarness({ historyFetch, estimates = false, modelRatesFetch, optionsFetch } = {}) {
  const page = await readPage()
  const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script, "the page keeps exactly one inline script")

  const clock = { now: T0 + 2 * HOUR }
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.now])) }
    static now() { return clock.now }
  }
  const dom = createDom()
  // The static page ships with Usage selected, the Estimates and Efficiency panels hidden.
  dom.querySelector("#quota-panel-estimates").hidden = !estimates
  dom.querySelector("#quota-panel-usage").hidden = estimates
  dom.querySelector("#quota-panel-efficiency").hidden = true

  const requests = []
  const context = createContext({
    document: dom,
    Date: FakeDate,
    fetch(url, options = {}) {
      const target = String(url)
      requests.push({ url: target, options })
      if (target === "/api/options" && optionsFetch) return optionsFetch(target, options)
      if (target.includes("kind=model-rates")) return modelRatesFetch ? modelRatesFetch(target, options) : new Promise(() => {})
      if (!target.includes("kind=windows")) return new Promise(() => {})
      return historyFetch ? historyFetch(target, options) : new Promise(() => {})
    },
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval() { return 0 },
    clearInterval() {},
    location: { hash: "" },
    window: { location: { hash: "" }, addEventListener() {} },
  })
  runInContext(script, context)

  const renderSources = (sources, extra = {}) => runInContext(
    `renderDashboard(${JSON.stringify({
      projectID: "fixture", generatedAt: clock.now, cooldowns: [],
      availability: { status: "authenticated", updatedAt: clock.now, ...extra, sources },
    })})`,
    context,
  )
  return {
    context, doc: dom, nodes: dom.roots, clock,
    text: selector => textOf(dom.querySelector(selector)),
    eval: expression => runInContext(expression, context),
    render: data => runInContext(`renderDashboard(${JSON.stringify(data)})`, context),
    renderSources,
    selectView: name => runInContext(`selectQuotaView(${JSON.stringify(name)})`, context),
    requests,
    windowsRequests: () => requests.filter(request => request.url.includes("kind=windows")),
  }
}

const sourceFixture = (clock, over = {}) => ({
  status: "authenticated", sourceID: "src-a", observedAt: clock.now, windows: [], ...over,
})
const quotaWindow = (clock, label = "Daily", over = {}) => ({
  label, percent: 42, resetsAt: clock.now + DAY, ...over,
})
// A fully valid apiValue. `estimated` needs a coherent tracking span, priced records and
// a nonzero quota delta; `unavailable` needs a truthful reason and no projection.
const valueAt = (observedAt, over = {}) => {
  const spanMs = over.spanMs ?? 47 * MIN
  return {
    currency: "USD", basis: "api-equivalent-not-billed", complete: false,
    projectionStatus: "estimated", observedUSD: 5, projectedFullUSD: 40,
    reason: null, spanMs, observedAt, trackingSince: observedAt - spanMs,
    quotaDeltaPercent: 12, records: 10, pricedRecords: 10, unpricedRecords: 0, partialRecords: 0,
    ...over,
  }
}
const currentValue = (clock, over = {}) => valueAt(clock.now, { projectedFullUSD: 45.6, ...over })

const closedRow = (index, over = {}) => {
  const lastObservedAt = T0 + index * 4 * HOUR
  return {
    version: 1, sourceID: "src-a", windowName: "Daily",
    lastObservedAt, nextObservedAt: lastObservedAt + HOUR,
    lastPercent: 100, nextPercent: 0, resetsAt: lastObservedAt + 30 * MIN,
    nextResetsAt: null, resetEstimated: false, deadlineCrossed: true, ...over,
  }
}
const finalAt = (row, over = {}) => valueAt(row.lastObservedAt - MIN, over)
// A closed fixed-budget window with a measured spend, so its unused share can be derived.
const measuredClosed = (index, over = {}) => {
  const lastObservedAt = T0 + index * 4 * HOUR
  return {
    ...closedRow(index), windowName: "Weekly", lastPercent: 40,
    measured: { usd: 2, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: true, since: lastObservedAt - MIN, through: lastObservedAt },
    ...over,
  }
}
// The gateway's validated fallback for the open window. `partial` means the interval is
// shorter or slower than a live projection needs; the counts still prove pricing.
const savedEstimateAt = (observedAt, over = {}) => {
  const spanMs = over.spanMs ?? 5 * MIN
  return {
    basis: "api-equivalent-not-billed", projectedFullUSD: 61.7, observedUSD: 1.234,
    quotaDeltaPercent: 2, spanMs, trackingSince: observedAt - spanMs, observedAt,
    records: 1, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, partial: true,
    ...over,
  }
}
// The gateway's independent measured fallback for the open window. It needs no projection,
// so it can be present while savedEstimate is absent or ineligible.
const savedMeasurementAt = (observedAt, over = {}) => ({
  measuredUSD: 4.2, measuredSince: observedAt - 10 * MIN, measuredComplete: true,
  observedAt, instanceAnchorAt: observedAt - 30 * MIN, ...over,
})

const pane = harness => harness.nodes.get("#quota-estimates")
const tiles = harness => descendants(pane(harness)).filter(node => hasClass(node, "window-tile"))
const tileFor = (harness, providerID) => tiles(harness).find(node => node.attributes["data-provider"] === providerID)
const rows = harness => descendants(pane(harness)).filter(node => hasClass(node, "wh-row"))
const rowFor = (harness, sourceID, windowName) => rows(harness)
  .find(node => node.attributes["data-source"] === sourceID && node.attributes["data-window"] === windowName)
const summaryOf = row => row?.children.find(node => node.tag === "summary")
const labelOf = row => descendants(summaryOf(row)).find(node => node.tag === "strong")?.textContent
const roleNodes = (root, role) => descendants(root).filter(node => node.attributes?.["data-role"] === role)
const figureState = (root, attribute) => descendants(root).find(node => attribute in (node.attributes ?? {}))
const marksOf = row => descendants(row).filter(node => hasClass(node, "wh-mark"))
const svgOf = row => descendants(row).find(node => hasClass(node, "wh-svg"))
const plotOf = row => descendants(row).find(node => hasClass(node, "wh-plot"))
const readoutOf = row => descendants(row).find(node => hasClass(node, "wh-readout"))
const moreButton = row => descendants(row).find(node => node.attributes?.["data-wh-focus"] === "more")
const detailsOf = row => descendants(row).find(node => hasClass(node, "wh-details"))
const tableOf = row => descendants(row).find(node => hasClass(node, "ledger"))
const marksState = row => marksOf(row).map(mark => mark.attributes["data-estimate"])
const openRow = row => { row.open = true; row.handlers.toggle?.() }

test("an empty Estimates pane asks for nothing and skips windows without a numeric percent", async () => {
  const h = await renderHarness({ estimates: true })
  h.renderSources({
    "fixture/prov": sourceFixture(h.clock, {
      windows: [
        { label: "Requests", remaining: 5, resetsAt: h.clock.now + HOUR },
        { label: "Daily", percent: null },
      ],
    }),
  })
  await settle()
  assert.match(h.text("#quota-estimates"), /No quota estimates yet/)
  assert.equal(tiles(h).length, 0, "a non-numeric window gets no tile")
  assert.equal(rows(h).length, 0, "and no row")
  assert.equal(h.windowsRequests().length, 0, "and triggers no history request")
  // The Usage pane is unaffected by the Estimates redesign.
  const usage = h.text("#quota-providers")
  assert.match(usage, /Requests/)
  assert.match(usage, /Provider reset · /)
  assert.match(usage, /Usage unknown/)
})

test("one tile per provider and one row per window; aliases sharing a source stay separate with one read", async () => {
  const h = await renderHarness({ estimates: true })
  const daily = [quotaWindow(h.clock, "Daily", { apiValue: currentValue(h.clock) })]
  h.renderSources({
    "one/provider": sourceFixture(h.clock, { sourceID: "src-a", windows: daily }),
    "another/provider": sourceFixture(h.clock, { sourceID: "src-a", windows: daily }),
    "other/provider": sourceFixture(h.clock, { sourceID: "src-b", windows: [quotaWindow(h.clock, "Daily"), quotaWindow(h.clock, "Weekly")] }),
  })
  await settle()
  assert.equal(tiles(h).length, 3, "one tile per provider; aliases are never merged into one tile")
  assert.ok(tileFor(h, "one/provider") && tileFor(h, "another/provider") && tileFor(h, "other/provider"))
  assert.equal(rows(h).length, 4, "the two-window provider gets two rows, and each alias keeps its own row")
  const shared = rows(h).filter(node => node.attributes["data-source"] === "src-a" && node.attributes["data-window"] === "Daily")
  assert.equal(shared.length, 2, "each provider keeps a row for the shared source")
  assert.notEqual(shared[0].closest(".window-tile"), shared[1].closest(".window-tile"), "the shared-source rows live in different tiles")
  assert.equal(descendants(tileFor(h, "other/provider")).filter(node => hasClass(node, "wh-row")).length, 2, "one row per window")
  assert.match(textOf(tileFor(h, "other/provider")), /other\/provider/)
  assert.match(textOf(tileFor(h, "other/provider")), /Source src-b/)
  assert.equal(h.windowsRequests().length, 3, "aliases share one fetch; the other source gets one per window")
  const urls = h.windowsRequests().map(request => new URL(request.url, "http://local"))
  for (const url of urls) {
    assert.equal(url.pathname, "/api/quota-history")
    assert.equal(url.searchParams.get("kind"), "windows")
    assert.equal(url.searchParams.get("limit"), "20")
    assert.equal(url.searchParams.has("from"), false, "closed windows are not raw-history filtered")
    assert.equal(url.searchParams.has("cursor"), false, "the first page needs no cursor")
  }
  assert.deepEqual(
    urls.map(url => `${url.searchParams.get("sourceID")}/${url.searchParams.get("windowName")}`).sort(),
    ["src-a/Daily", "src-b/Daily", "src-b/Weekly"],
    "queries use the real source and window, not the provider alias",
  )
  for (const request of h.requests) {
    assert.match(request.url, /^\/api\/quota-history\?/)
    assert.equal(request.options.credentials, "same-origin")
    assert.equal(request.options.headers, undefined, "no credentials or tokens travel in the request")
  }
  // Expansion belongs to the row, not the shared saved history: one provider opening its row
  // never opens the other provider's row for the same source.
  const sharedRows = rows(h).filter(node => node.attributes["data-source"] === "src-a" && node.attributes["data-window"] === "Daily")
  openRow(sharedRows[0])
  h.renderSources({
    "one/provider": sourceFixture(h.clock, { sourceID: "src-a", windows: daily }),
    "another/provider": sourceFixture(h.clock, { sourceID: "src-a", windows: daily }),
    "other/provider": sourceFixture(h.clock, { sourceID: "src-b", windows: [quotaWindow(h.clock, "Daily"), quotaWindow(h.clock, "Weekly")] }),
  })
  await settle()
  const reopened = rows(h).filter(node => node.attributes["data-source"] === "src-a" && node.attributes["data-window"] === "Daily")
  assert.deepEqual(reopened.map(node => node.open), [true, false], "each row keeps its own expanded state across a repaint")
})

test("each collapsed row shows the current and projected figures, with zero and gaps kept honest", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h.renderSources({
    "fixture/prov": sourceFixture(h.clock, {
      windows: [
        quotaWindow(h.clock, "Daily", { apiValue: valueAt(h.clock.now, { projectedFullUSD: 0 }) }),
        quotaWindow(h.clock, "Weekly", { apiValue: currentValue(h.clock) }),
      ],
    }),
  })
  await settle()
  assert.equal(tiles(h).length, 1, "one provider, one tile")
  assert.equal(rows(h).length, 2, "two windows, two rows")
  const daily = rowFor(h, "src-a", "Daily")
  assert.equal(daily.open, false, "rows start collapsed")
  assert.equal(roleNodes(daily, "current-amount").length, 1, "exactly one current figure per row")
  assert.match(textOf(roleNodes(daily, "current-amount")[0]), /No measurement/, "a projection alone is not a measured headline")
  assert.equal(figureState(daily, "data-current-state").attributes["data-current-state"], "unavailable")
  assert.match(textOf(roleNodes(daily, "projection")[0]), /USD 0\b/, "the explicit-zero projection stays in the body")
  assert.equal(figureState(summaryOf(daily), "data-projection-state").attributes["data-projection-state"], "none", "a zero projection is not a headline figure")
  assert.equal(textOf(roleNodes(daily, "projected-amount")[0]), "No projection")

  const saved = { ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }
  const gap = { ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectionStatus: "unavailable", projectedFullUSD: null, reason: "No pricing" }) }
  ctl.pages[0].resolve(okPage([saved, gap]))
  ctl.pages[1].resolve(okPage([{ ...closedRow(0), windowName: "Weekly", finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 30 }) }], "c2"))
  await settle()

  assert.equal(roleNodes(daily, "average-amount").length, 1, "the measured average detail is kept in the body")
  assert.match(textOf(roleNodes(daily, "average-amount")[0]), /No measurement/, "saved projections are never an average")
  assert.match(textOf(roleNodes(daily, "average-detail")[0]), /No measured spend in 2 loaded windows/)
  assert.match(textOf(daily), /No measured spend in 2 loaded windows/, "the no-measurement state is visible without expanding")
  assert.doesNotMatch(textOf(roleNodes(daily, "average-amount")[0]), /21|10[.,]5/, "a projection never drags the mean")
  assert.equal(svgOf(daily) !== undefined, true, "the chart waits inside the row")
  assert.deepEqual(marksState(daily), ["saved", "none"])

  const weekly = rowFor(h, "src-a", "Weekly")
  assert.match(textOf(roleNodes(weekly, "average-amount")[0]), /No measurement/)
  assert.match(textOf(roleNodes(weekly, "average-detail")[0]), /No measured spend in 1 loaded window.*newer not loaded/, "partial history is clear in the body")
  assert.ok(descendants(summaryOf(weekly)).includes(roleNodes(weekly, "projected-amount")[0]), "the projection lives in the collapsed summary")
  assert.equal(figureState(summaryOf(weekly), "data-projection-state").attributes["data-projection-state"], "live")
  assert.match(textOf(roleNodes(weekly, "projected-amount")[0]), /USD 45[.,]6/, "the live projection is the collapsed projected figure")
  assert.match(textOf(roleNodes(weekly, "projected-note")[0]), /Live projection for this window · not measured/)
  assert.doesNotMatch(textOf(summaryOf(weekly)), /Average/, "the average leaves the collapsed row")
  assert.match(textOf(weekly), /Projection \(full window, not measured\): USD 45[.,]6/)
})

test("the current slot shows measured unavailable while the projection stays in the body", async () => {
  const h = await renderHarness({ estimates: true })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Daily", { apiValue: currentValue(h.clock) })] }) })
  const row = rowFor(h, "src-a", "Daily")
  const amounts = roleNodes(row, "current-amount")
  assert.equal(amounts.length, 1, "one current amount per row")
  assert.match(textOf(amounts[0]), /No measurement/, "the projection is not a headline")
  assert.equal(amounts[0].parent.attributes["data-current-state"], "unavailable")
  assert.match(textOf(roleNodes(row, "current-reason")[0]), /Measured spend unavailable/)
  assert.match(textOf(roleNodes(row, "projection")[0]), /Projection \(full window, not measured\): USD 45[.,]6/)
  assert.match(textOf(row), /10 of 10 records priced/)
  assert.match(textOf(row), /47 min tracked/)
  assert.match(textOf(tileFor(h, "fixture/prov")), /Quota reading current/)
  assert.match(textOf(row), /not billed/)
})

test("zero, sub-cent and unknown current values render honestly", async () => {
  const h = await renderHarness({ estimates: true })
  const at = h.clock.now
  const zero = valueAt(at, { projectedFullUSD: 0 })
  const tiny = valueAt(at, { projectedFullUSD: 0.003 })
  h.renderSources({
    "fixture/prov": sourceFixture(h.clock, { sourceID: "src-a", windows: [quotaWindow(h.clock, "Daily", { apiValue: zero })] }),
    "fixture/other": sourceFixture(h.clock, { sourceID: "src-b", windows: [quotaWindow(h.clock, "Weekly", { apiValue: tiny })] }),
  })
  const zeroRow = rowFor(h, "src-a", "Daily")
  assert.match(textOf(roleNodes(zeroRow, "current-amount")[0]), /No measurement/)
  assert.match(textOf(roleNodes(zeroRow, "projection")[0]), /USD 0\b/, "an explicit zero projection stays honest in the body")
  const tinyRow = rowFor(h, "src-b", "Weekly")
  assert.match(textOf(roleNodes(tinyRow, "current-amount")[0]), /No measurement/)
  assert.match(textOf(roleNodes(tinyRow, "projection")[0]), /USD <0[.,]01/, "a positive sub-cent amount never becomes a literal zero")
  assert.doesNotMatch(textOf(tinyRow), /USD 0\b/)
  const unknown = await renderHarness({ estimates: true })
  unknown.renderSources({ "fixture/prov": sourceFixture(unknown.clock, { windows: [quotaWindow(unknown.clock)] }) })
  const unknownRow = rowFor(unknown, "src-a", "Daily")
  assert.equal(unknownRow.attributes["data-source"], "src-a")
  assert.equal(roleNodes(unknownRow, "current-amount").length, 1, "not tracked still renders exactly one amount slot")
  assert.match(textOf(roleNodes(unknownRow, "current-amount")[0]), /No estimate/)
  assert.match(textOf(roleNodes(unknownRow, "current-reason")[0]), /Not tracked yet/)
})

test("an incomplete zero measurement reads as no priced spend, never a zero dollar figure", async () => {
  const h = await renderHarness({ estimates: true })
  const value = valueAt(h.clock.now, {
    measuredUSD: 0, measuredSince: h.clock.now - 20 * MIN, measuredComplete: false,
  })
  h.renderSources({
    "fixture/prov": sourceFixture(h.clock, { sourceID: "src-a", windows: [quotaWindow(h.clock, "Daily", { apiValue: value })] }),
  })
  const row = rowFor(h, "src-a", "Daily")
  assert.match(textOf(roleNodes(row, "current-amount")[0]), /No measurement/)
  assert.match(textOf(roleNodes(row, "current-reason")[0]), /No priced spend measured/)
  assert.doesNotMatch(textOf(row), /USD 0\b/)
})

test("stale, unauthenticated and clock-mismatched sources hide the current dollars but keep saved history", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  const saved = { ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 76.54 }) }
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { stale: true, windows: [quotaWindow(h.clock, "Daily", { apiValue: currentValue(h.clock) })] }) })
  await settle()
  ctl.pages[0].resolve(okPage([saved]))
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.equal(roleNodes(row, "current-amount").length, 1)
  assert.match(textOf(roleNodes(row, "current-amount")[0]), /No estimate/)
  assert.match(textOf(roleNodes(row, "current-reason")[0]), /Stale quota reading/)
  assert.doesNotMatch(textOf(row), /USD 45[.,]6/, "a stale quota never presents a current dollar value")
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /No measurement/, "saved history is unaffected by current staleness, but a projection is not an average")
  assert.match(svgOf(row).attributes["aria-label"], /USD 76[.,]54/)

  const unauthenticated = await renderHarness({ estimates: true })
  unauthenticated.renderSources({ "fixture/prov": sourceFixture(unauthenticated.clock, { authenticated: false, windows: [quotaWindow(unauthenticated.clock, "Daily", { apiValue: currentValue(unauthenticated.clock) })] }) })
  assert.match(textOf(roleNodes(rowFor(unauthenticated, "src-a", "Daily"), "current-reason")[0]), /Stale quota reading/)

  const mismatched = await renderHarness({ estimates: true })
  mismatched.renderSources({ "fixture/prov": sourceFixture(mismatched.clock, { windows: [quotaWindow(mismatched.clock, "Daily", { apiValue: valueAt(mismatched.clock.now - MIN, { projectedFullUSD: 45.6 }) })] }) })
  const mismatchRow = rowFor(mismatched, "src-a", "Daily")
  assert.match(textOf(roleNodes(mismatchRow, "current-reason")[0]), /does not match the latest quota reading/)
  assert.doesNotMatch(textOf(mismatchRow), /USD 45[.,]6/)
})

test("a saved projection never fills the current slot and is labelled in the body", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Daily", { apiValue: currentValue(h.clock) })] }) })
  await settle()
  ctl.pages[0].resolve(okPage(
    [{ ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }], null,
    { savedEstimate: savedEstimateAt(h.clock.now - 10 * MIN, { projectedFullUSD: 99.9, partial: false }) },
  ))
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  const figure = figureState(summaryOf(row), "data-current-state")
  assert.equal(figure.attributes["data-current-state"], "unavailable", "a saved projection is not a current measurement")
  assert.equal(figure.getAttribute("data-saved-partial"), null, "no partial claim is made without a saved measurement")
  assert.match(textOf(roleNodes(row, "current-amount")[0]), /No measurement/)
  assert.doesNotMatch(textOf(summaryOf(row)), /99[.,]9/, "the saved projection stays out of the collapsed figure")
  assert.match(textOf(row), /Measured spend unavailable\. The full-window projection is in the details\./)
  assert.match(textOf(roleNodes(row, "saved-projection")[0]), /Saved projection \(full window, not measured\): USD 99[.,]9/, "the saved projection is explicit in the body")
  assert.match(textOf(roleNodes(row, "saved-qualification")[0]), /last valid live projection/)
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /No measurement/, "the projection is never an average")
})

test("the collapsed Projected figure scales measured spend, falls back to the saved reading, and names a missing projection", async () => {
  const measured = await renderHarness({ estimates: true })
  measured.renderSources({ "fixture/prov": sourceFixture(measured.clock, { windows: [
    quotaWindow(measured.clock, "Daily", { apiValue: valueAt(measured.clock.now, {
      measuredUSD: 1.5, measuredSince: measured.clock.now - 10 * MIN, measuredComplete: true, projectedFullUSD: 45.6,
    }) }),
  ] }) })
  const measuredRow = rowFor(measured, "src-a", "Daily")
  assert.match(textOf(roleNodes(measuredRow, "current-amount")[0]), /USD 1[.,]5/, "Current stays measured spend")
  assert.equal(figureState(summaryOf(measuredRow), "data-projection-state").attributes["data-projection-state"], "measured", "measured spend outranks the segment projection")
  assert.match(textOf(roleNodes(summaryOf(measuredRow), "projected-amount")[0]), /USD 3[.,]57/, "Projected scales the measured spend by the quota used")
  assert.match(textOf(roleNodes(summaryOf(measuredRow), "projected-note")[0]), /^Projected from measured spend at 42% used\.$/)
  assert.doesNotMatch(textOf(summaryOf(measuredRow)), /45[.,]6/, "the segment projection never fills the collapsed figure")

  const saved = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedEstimate: savedEstimateAt(T0 + 2 * HOUR - 10 * MIN, { projectedFullUSD: 61.7, partial: false }),
  }) })
  saved.renderSources({ "fixture/prov": sourceFixture(saved.clock, { windows: [quotaWindow(saved.clock, "Daily")] }) })
  await settle()
  const savedRow = rowFor(saved, "src-a", "Daily")
  assert.equal(figureState(summaryOf(savedRow), "data-projection-state").attributes["data-projection-state"], "saved", "without a live projection the saved reading fills the figure")
  assert.match(textOf(roleNodes(summaryOf(savedRow), "projected-amount")[0]), /USD 61[.,]7/)
  assert.match(textOf(roleNodes(summaryOf(savedRow), "projected-note")[0]), /Saved projection observed 10m ago · not measured\./, "the saved reading is labelled with its age, never as measured")

  const absent = await renderHarness({ estimates: true })
  absent.renderSources({ "fixture/prov": sourceFixture(absent.clock, { windows: [
    quotaWindow(absent.clock, "Daily", { apiValue: valueAt(absent.clock.now, { projectionStatus: "unavailable", projectedFullUSD: null, reason: "Needs more tracked span." }) }),
  ] }) })
  const absentRow = rowFor(absent, "src-a", "Daily")
  assert.equal(figureState(summaryOf(absentRow), "data-projection-state").attributes["data-projection-state"], "none")
  assert.equal(textOf(roleNodes(summaryOf(absentRow), "projected-amount")[0]), "No projection", "a missing projection is named, never a bare zero")
  assert.match(textOf(roleNodes(summaryOf(absentRow), "projected-note")[0]), /Needs more tracked span\./, "the reason travels with the missing figure")
  assert.doesNotMatch(textOf(summaryOf(absentRow)), /USD 0\b/)
})

test("the collapsed Projected figure is the measured Current scaled to a full window", async () => {
  // 100% used projects exactly to what was already spent, so it can never sit below Current.
  const full = await renderHarness({ estimates: true })
  full.renderSources({ "fixture/prov": sourceFixture(full.clock, { windows: [
    quotaWindow(full.clock, "5h", { percent: 100, apiValue: valueAt(full.clock.now, {
      measuredUSD: 9.67, measuredSince: full.clock.now - 3 * HOUR, measuredComplete: true, projectedFullUSD: 7.45,
    }) }),
  ] }) })
  const fullRow = rowFor(full, "src-a", "5h")
  const fullSummary = summaryOf(fullRow)
  const fullCurrent = textOf(roleNodes(fullRow, "current-amount")[0])
  assert.match(fullCurrent, /USD 9[.,]67/)
  assert.equal(figureState(fullSummary, "data-projection-state").attributes["data-projection-state"], "measured")
  assert.equal(textOf(roleNodes(fullSummary, "projected-amount")[0]), fullCurrent, "at 100% used Projected equals Current exactly")
  assert.match(textOf(roleNodes(fullSummary, "projected-note")[0]), /^Projected from measured spend at 100% used\.$/)
  assert.doesNotMatch(textOf(fullSummary), /7[.,]45/, "the segment projection never undercuts measured spend")

  // A partly used window scales the same spend up to a full one.
  const early = await renderHarness({ estimates: true })
  early.renderSources({ "fixture/prov": sourceFixture(early.clock, { windows: [
    quotaWindow(early.clock, "5h", { percent: 16, apiValue: valueAt(early.clock.now, {
      measuredUSD: 9.67, measuredSince: early.clock.now - 30 * MIN, measuredComplete: true, projectedFullUSD: 7.45,
    }) }),
  ] }) })
  const earlySummary = summaryOf(rowFor(early, "src-a", "5h"))
  assert.match(textOf(roleNodes(earlySummary, "projected-amount")[0]), /USD 60[.,]44/, "9.67 USD at 16% used scales to 60.44")
  assert.match(textOf(roleNodes(earlySummary, "projected-note")[0]), /^Projected from measured spend at 16% used\.$/)

  // An incomplete measurement scales too, but must say it is a lower bound.
  const partial = await renderHarness({ estimates: true })
  partial.renderSources({ "fixture/prov": sourceFixture(partial.clock, { windows: [
    quotaWindow(partial.clock, "5h", { percent: 16, apiValue: valueAt(partial.clock.now, {
      measuredUSD: 9.67, measuredSince: partial.clock.now - 30 * MIN, measuredComplete: false,
    }) }),
  ] }) })
  const partialNote = textOf(roleNodes(summaryOf(rowFor(partial, "src-a", "5h")), "projected-note")[0])
  assert.match(partialNote, /^Projected from measured spend at 16% used\. · lower bound$/)
  assert.doesNotMatch(partialNote, /not measured/, "a scaled measurement is measured, not a segment guess")

  // A measured zero is a gap, never "USD 0".
  const zero = await renderHarness({ estimates: true })
  zero.renderSources({ "fixture/prov": sourceFixture(zero.clock, { windows: [
    quotaWindow(zero.clock, "Daily", { apiValue: valueAt(zero.clock.now, { measuredUSD: 0, measuredSince: zero.clock.now - 10 * MIN, measuredComplete: true }) }),
  ] }) })
  const zeroSummary = summaryOf(rowFor(zero, "src-a", "Daily"))
  assert.equal(figureState(zeroSummary, "data-projection-state").attributes["data-projection-state"], "none")
  assert.equal(textOf(roleNodes(zeroSummary, "projected-amount")[0]), "No projection")
  assert.match(textOf(roleNodes(zeroSummary, "projected-note")[0]), /No priced spend measured in this window yet\./)
  assert.doesNotMatch(textOf(roleNodes(zeroSummary, "projected-amount")[0]), /USD 0\b/)

  // Without a measured Current the saved reading still fills the figure.
  const saved = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedEstimate: savedEstimateAt(T0 + 2 * HOUR - 10 * MIN, { projectedFullUSD: 61.7, partial: false }),
  }) })
  saved.renderSources({ "fixture/prov": sourceFixture(saved.clock, { windows: [quotaWindow(saved.clock, "Daily")] }) })
  await settle()
  const savedSummary = summaryOf(rowFor(saved, "src-a", "Daily"))
  assert.equal(figureState(savedSummary, "data-projection-state").attributes["data-projection-state"], "saved")
  assert.match(textOf(roleNodes(savedSummary, "projected-amount")[0]), /USD 61[.,]7/)
  assert.match(textOf(roleNodes(savedSummary, "projected-note")[0]), /^Saved projection observed 10m ago · not measured\.$/)
})

test("a saved projection becomes the collapsed Projected figure, never Current", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Daily")] }) })
  await settle()
  ctl.pages[0].resolve(okPage(
    [{ ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }], null,
    { savedEstimate: savedEstimateAt(h.clock.now - 10 * MIN, { projectedFullUSD: 61.7, partial: false }) },
  ))
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  const figure = figureState(summaryOf(row), "data-current-state")
  assert.equal(figure.attributes["data-current-state"], "unavailable")
  assert.doesNotMatch(textOf(roleNodes(row, "current-amount")[0]), /61[.,]7/, "a projection never becomes the current figure")
  const projected = figureState(summaryOf(row), "data-projection-state")
  assert.equal(projected.attributes["data-projection-state"], "saved", "the saved reading fills the projected figure")
  assert.match(textOf(roleNodes(summaryOf(row), "projected-amount")[0]), /USD 61[.,]7/)
  assert.match(textOf(roleNodes(summaryOf(row), "projected-note")[0]), /Saved projection observed 10m ago · not measured/, "the saved reading carries its age and is never called measured")
  assert.match(textOf(roleNodes(row, "current-amount")[0]), /No measurement/)
  assert.match(textOf(roleNodes(row, "current-reason")[0]), /Not tracked yet/, "the reason the live slot is empty stays visible")
  assert.equal(roleNodes(row, "saved-age").length, 0, "a projection carries no measurement age")
  assert.match(textOf(roleNodes(row, "saved-context")[0]), /Saved from the matched usage and quota observation at /)
  assert.match(textOf(roleNodes(row, "saved-qualification")[0]), /last valid live projection/)
  assert.match(textOf(roleNodes(row, "saved-projection")[0]), /USD 61[.,]7/)
  assert.match(textOf(row), /1 of 1 records priced/)
  assert.match(textOf(row), /It never includes the saved fallback/)
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /No measurement/, "the average is measured spent only")
  assert.doesNotMatch(textOf(roleNodes(row, "average-amount")[0]), /61/)
  assert.match(textOf(roleNodes(row, "average-detail")[0]), /No measured spend in 1 loaded window/)
})

test("a short saved sample is labelled and qualified in the expanded body", async () => {
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedEstimate: savedEstimateAt(T0 + HOUR, { partial: true, spanMs: 5 * MIN, quotaDeltaPercent: 2, projectedFullUSD: 61.7 }),
  }) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Daily")] }) })
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.equal(figureState(summaryOf(row), "data-current-state").attributes["data-current-state"], "unavailable")
  assert.equal(figureState(summaryOf(row), "data-current-state").getAttribute("data-saved-partial"), null)
  assert.match(textOf(roleNodes(row, "current-amount")[0]), /No measurement/)
  assert.match(textOf(roleNodes(row, "saved-projection")[0]), /USD 61[.,]7/)
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /None saved/, "no closed windows, so no average")
  assert.match(textOf(roleNodes(row, "saved-qualification")[0]), /Short sample: 5 min tracked and 2% of quota used/)
  assert.match(textOf(row), /below the live projection minimum/)
  assert.match(textOf(row), /rough guide/)
  assert.match(textOf(row), /No closed window saved yet/)
})

test("a malformed saved estimate never breaks history and clears a cached fallback", async () => {
  const bad = { ...savedEstimateAt(T0 + HOUR), records: 2, pricedRecords: 1 }
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage(
    [{ ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }], null, { savedEstimate: bad },
  ) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Daily")] }) })
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.equal(figureState(summaryOf(row), "data-current-state").attributes["data-current-state"], "unavailable")
  assert.match(textOf(roleNodes(row, "current-amount")[0]), /No estimate/)
  assert.doesNotMatch(textOf(summaryOf(row)), /Historical|Saved estimate/)
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /No measurement/, "rows still load without a measurement")
  assert.ok(svgOf(row), "the chart still renders")

  // A successful page is authoritative: a malformed field clears the cached fallback.
  const ctl = controlled()
  const h2 = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h2.renderSources({ "fixture/prov": sourceFixture(h2.clock, { windows: [quotaWindow(h2.clock, "Daily")] }) })
  await settle()
  ctl.pages[0].resolve(okPage(
    [{ ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }], "c1",
    { savedEstimate: savedEstimateAt(h2.clock.now - 10 * MIN) },
  ))
  await settle()
  assert.match(textOf(roleNodes(rowFor(h2, "src-a", "Daily"), "saved-projection")[0]), /USD 61[.,]7/)
  moreButton(rowFor(h2, "src-a", "Daily")).handlers.click()
  ctl.pages[1].resolve(okPage([{ ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectedFullUSD: 32 }) }], null, { savedEstimate: bad }))
  await settle()
  const cleared = rowFor(h2, "src-a", "Daily")
  assert.equal(figureState(summaryOf(cleared), "data-current-state").attributes["data-current-state"], "unavailable", "a malformed field clears the cached fallback")
  assert.equal(roleNodes(cleared, "saved-projection").length, 0, "the cached projection is gone")
  assert.doesNotMatch(textOf(summaryOf(cleared)), /Historical/)
  assert.match(textOf(roleNodes(cleared, "average-amount")[0]), /No measurement/)
  assert.deepEqual(marksState(cleared), ["saved", "saved"], "the page's history still merges")
})

test("a successful page without a fallback drops it, and the TTL refresh is not blocked by unloaded windows", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  const windows = [quotaWindow(h.clock, "Daily")]
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  const first = { ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }
  const second = { ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectedFullUSD: 32 }) }
  ctl.pages[0].resolve(okPage([first], "c1", { savedMeasurement: savedMeasurementAt(h.clock.now - 10 * MIN, { measuredUSD: 3.5, measuredSince: h.clock.now - 40 * MIN }) }))
  await settle()
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "saved-age")[0]), /^measured since 40m ago$/)
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "saved-observed-age")[0]), /^observed 10m ago$/, "the observation age is distinct from the tracking start")
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "current-amount")[0]), /USD 3[.,]5/, "a saved measurement fills the current slot")
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "saved-age")[0]), /^measured since 40m ago$/, "a repaint keeps the loaded fallback")
  assert.equal(ctl.pages.length, 1, "a repaint inside the cache window asks for nothing")

  // The next page reports no eligible fallback, so the cached one is dropped.
  moreButton(rowFor(h, "src-a", "Daily")).handlers.click()
  ctl.pages[1].resolve(okPage([first, second], "c2"))
  await settle()
  const dropped = rowFor(h, "src-a", "Daily")
  assert.equal(figureState(summaryOf(dropped), "data-current-state").attributes["data-current-state"], "unavailable")
  assert.equal(roleNodes(dropped, "saved-age").length, 0)
  assert.doesNotMatch(textOf(summaryOf(dropped)), /Historical/)
  assert.match(textOf(roleNodes(dropped, "average-detail")[0]), /newer not loaded/, "the unloaded newer windows stay unloaded")

  // A normal TTL refresh re-reads the loaded tail page even though newer windows remain.
  h.clock.now += 61 * 1000
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.equal(ctl.pages.length, 3, "the TTL refresh is not blocked by an unloaded newer page")
  assert.equal(new URL(ctl.pages[2].url, "http://local").searchParams.get("cursor"), "c1", "the refresh re-reads the loaded tail, not the next page")
  ctl.pages[2].resolve(okPage([first, second], "c2", { savedMeasurement: savedMeasurementAt(h.clock.now - 10 * MIN, { measuredUSD: 4.8, measuredSince: h.clock.now - 50 * MIN }) }))
  await settle()
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "saved-age")[0]), /^measured since 50m ago$/, "the refresh restores a new fallback")
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "current-amount")[0]), /USD 4[.,]8/)

  // A later refresh that reports none clears it again, so a cached fallback cannot outlive the head.
  h.clock.now += 61 * 1000
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.equal(ctl.pages.length, 4)
  ctl.pages[3].resolve(okPage([first, second], "c2"))
  await settle()
  const clearedAgain = rowFor(h, "src-a", "Daily")
  assert.equal(figureState(summaryOf(clearedAgain), "data-current-state").attributes["data-current-state"], "unavailable")
  assert.equal(roleNodes(clearedAgain, "saved-age").length, 0)
  assert.doesNotMatch(textOf(summaryOf(clearedAgain)), /Historical/)
})

test("a fallback from before the window's reset deadline is not shown after it", async () => {
  const at = T0 + 2 * HOUR
  const stale = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedMeasurement: savedMeasurementAt(at - 10 * MIN, { measuredUSD: 2.4, measuredSince: at - 40 * MIN }),
  }) })
  stale.renderSources({ "fixture/prov": sourceFixture(stale.clock, { windows: [quotaWindow(stale.clock, "Daily", { resetsAt: at - 2 * MIN })] }) })
  await settle()
  const old = rowFor(stale, "src-a", "Daily")
  assert.equal(figureState(summaryOf(old), "data-current-state").attributes["data-current-state"], "unavailable", "a pre-reset fallback is hidden")
  assert.match(textOf(roleNodes(old, "current-amount")[0]), /No estimate/, "the hidden fallback leaves nothing to show")
  assert.equal(roleNodes(old, "saved-age").length, 0)
  assert.doesNotMatch(textOf(summaryOf(old)), /Historical|2[.,]4/)

  const current = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedMeasurement: savedMeasurementAt(at - MIN, { measuredUSD: 2.4, measuredSince: at - 40 * MIN }),
  }) })
  current.renderSources({ "fixture/prov": sourceFixture(current.clock, { windows: [quotaWindow(current.clock, "Daily", { resetsAt: at - 2 * MIN })] }) })
  await settle()
  const fresh = rowFor(current, "src-a", "Daily")
  assert.match(textOf(roleNodes(fresh, "saved-age")[0]), /^measured since 40m ago$/, "an observation after the reset belongs to the new instance")
  assert.match(textOf(roleNodes(fresh, "current-amount")[0]), /USD 2[.,]4/)
})

test("the chart plots only saved final estimates, never raw points, observed subtotals or maxed snapshots", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  await settle()

  const first = closedRow(0)
  const savedRow = {
    ...first,
    finalEstimate: finalAt(first, { projectedFullUSD: 76.54 }),
    // The gateway carries these for other consumers; the chart must ignore them.
    apiValue: valueAt(first.lastObservedAt - MIN, { observedUSD: 98.76, projectedFullUSD: 87.65 }),
    maxed: { capturedAt: first.lastObservedAt, value: valueAt(first.lastObservedAt - MIN, { projectedFullUSD: 99.99 }) },
    boundaryPoint: { secret: "PRIVATE_BOUNDARY" },
  }
  const second = closedRow(1)
  const unavailableRow = {
    ...second,
    apiValue: valueAt(second.lastObservedAt - MIN, { projectedFullUSD: 12.34 }),
    finalEstimate: finalAt(second, { projectionStatus: "unavailable", projectedFullUSD: null, reason: "Too little history" }),
  }
  const third = closedRow(2)
  // A final estimate observed after the boundary is not a valid saved value.
  const futureFinal = { ...third, apiValue: valueAt(third.lastObservedAt - MIN, { projectedFullUSD: 12.34 }), finalEstimate: valueAt(third.lastObservedAt + 2 * MIN, { projectedFullUSD: 55 }) }
  const fourth = closedRow(3)
  const apiValueOnly = { ...fourth, apiValue: valueAt(fourth.lastObservedAt - MIN, { projectedFullUSD: 12.34 }) }
  const rawPoint = { observedAt: T0, percent: 5, apiValue: valueAt(T0, { projectedFullUSD: 999 }) }

  ctl.pages[0].resolve(okPage([savedRow, unavailableRow, futureFinal, apiValueOnly], null, { points: [rawPoint] }))
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  const svg = svgOf(row)
  assert.ok(svg, "a saved estimate gives the row a chart")
  const label = svg.attributes["aria-label"]
  assert.match(label, /^Full-window estimates for daily on src-a: 1 of 4 loaded closed windows have an estimate/)
  assert.match(label, /USD 76[.,]54/)
  assert.match(label, /Y axis: USD per full window/)
  assert.match(label, /X axis: closed windows, oldest first/)
  assert.equal(svg.attributes.role, "img")
  assert.deepEqual(marksState(row), ["saved", "none", "none", "none"], "only the final estimate becomes a saved mark")
  const marks = marksOf(row)
  assert.match(textOf(marks[0]), /≈ USD 76[.,]54/)
  assert.match(textOf(marks[1]), /no estimate saved/)
  assert.match(textOf(marks[2]), /no estimate saved/, "a final estimate after the boundary is not fallback-usable")
  assert.match(textOf(marks[3]), /no estimate saved/, "apiValue alone is never a chart value")
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /No measurement/, "a legacy projection is never the measured average")
  assert.match(textOf(roleNodes(row, "average-detail")[0]), /No measured spend in 4 loaded windows/)
  const rowText = textOf(row)
  assert.equal((rowText.match(/≈ USD/g) || []).length, 1, "exactly one saved amount")
  assert.match(rowText, /Full-window estimates, oldest first \(4\)/)
  assert.doesNotMatch(rowText, /87[.,]65|99[.,]99|98[.,]76|12[.,]34|USD 55|999|PRIVATE_BOUNDARY/, "no observed subtotal, maxed snapshot, raw point or private field reaches the pane")
  const ledgerRows = descendants(tableOf(row)).filter(node => node.tag === "tr").filter(node => node.parent?.tag === "tbody")
  assert.equal(ledgerRows.length, 4)
  assert.match(textOf(ledgerRows[1].children[3]), /Too little history/, "an unavailable window keeps its truthful reason in details")
})

test("the chart plots each closed window on the Projected basis: measured spend scaled by quota used, else the saved projection", async () => {
  const measured = {
    ...closedRow(0), lastPercent: 40,
    measured: { usd: 2, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: true, since: T0 - MIN, through: T0 },
  }
  const savedOnly = { ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectedFullUSD: 30 }) }
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([measured, savedOnly]) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  const marks = marksOf(row)
  assert.deepEqual(marksState(row), ["measured", "saved"], "a measurement scales; a window without one keeps its saved projection")
  assert.match(textOf(marks[0]), /≈ USD 5\b/, "measured USD 2 at 40% is a USD 5 full window")
  assert.match(textOf(marks[0]), /measured USD 2 at 40% used/)
  assert.match(textOf(marks[1]), /≈ USD 30\b/, "the fallback is the saved projection, not a raw measurement")
  assert.match(svgOf(row).attributes["aria-label"], /Each is measured spend scaled by the quota its window used, or the saved projection when no measurement exists\./)
})

test("a zero lastPercent falls back to the saved projection and never divides by zero", async () => {
  const zero = {
    ...closedRow(0), lastPercent: 0,
    measured: { usd: 2, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: true, since: T0 - MIN, through: T0 },
    finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 76.54 }),
  }
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([zero]) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.deepEqual(marksState(row), ["saved"], "a zero quota share never scales the measurement")
  assert.match(textOf(marksOf(row)[0]), /≈ USD 76[.,]54/)
  assert.doesNotMatch(textOf(row), /Infinity|NaN/)
})

test("a closed window with neither a measurement nor a projection stays a gap", async () => {
  const saved = { ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 12 }) }
  const gap = { ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectionStatus: "unavailable", projectedFullUSD: null, reason: "No pricing" }) }
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([saved, gap]) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  const marks = marksOf(row)
  assert.deepEqual(marksState(row), ["saved", "none"])
  assert.match(textOf(marks[1]), /no estimate saved/)
  assert.equal(descendants(marks[1]).some(node => node.tag === "circle"), false, "a gap draws no bar")
  assert.ok(descendants(marks[1]).some(node => node.attributes?.["stroke-dasharray"]), "the gap keeps its dashed marker")
})

test("all-unavailable, empty and unavailable-channel states stay honest", async () => {
  const all = await renderHarness({ estimates: true, historyFetch: async () => okPage([
    { ...closedRow(0), finalEstimate: valueAt(T0, { projectionStatus: "unavailable", projectedFullUSD: null, reason: "No prices" }) },
    { ...closedRow(1), finalEstimate: valueAt(T0, { projectionStatus: "unavailable", projectedFullUSD: null, reason: "Too little history" }) },
  ]) })
  all.renderSources({ "fixture/prov": sourceFixture(all.clock, { windows: [quotaWindow(all.clock)] }) })
  await settle()
  const allRow = rowFor(all, "src-a", "Daily")
  assert.equal(svgOf(allRow), undefined, "no chart is invented without a saved amount")
  assert.match(textOf(roleNodes(allRow, "average-amount")[0]), /No measurement/)
  assert.match(textOf(roleNodes(allRow, "average-detail")[0]), /No measured spend in 2 loaded windows/)
  assert.match(textOf(allRow), /None of the loaded closed windows has a saved estimate/)
  assert.match(textOf(allRow), /No prices/)
  assert.match(textOf(allRow), /Too little history/)
  assert.equal(marksOf(allRow).length, 0)
  assert.equal(descendants(tableOf(allRow)).filter(node => node.tag === "tr" && node.parent?.tag === "tbody").length, 2, "unavailable windows are still listed")

  const empty = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null) })
  empty.renderSources({ "fixture/prov": sourceFixture(empty.clock, { windows: [quotaWindow(empty.clock)] }) })
  await settle()
  const emptyRow = rowFor(empty, "src-a", "Daily")
  assert.match(textOf(roleNodes(emptyRow, "average-amount")[0]), /None saved/)
  assert.match(textOf(emptyRow), /No closed window saved yet\. An estimate is saved here when a daily window closes\./)

  const unavailable = await renderHarness({ estimates: true, historyFetch: async () => ({ ok: true, status: 200, json: async () => ({ status: "unavailable" }) }) })
  unavailable.renderSources({ "fixture/prov": sourceFixture(unavailable.clock, { windows: [quotaWindow(unavailable.clock)] }) })
  await settle()
  const unavailableRow = rowFor(unavailable, "src-a", "Daily")
  assert.match(textOf(roleNodes(unavailableRow, "average-amount")[0]), /Unavailable/)
  assert.match(textOf(unavailableRow), /Saved window estimates are unavailable for this source/)

  const nameless = await renderHarness({ estimates: true })
  nameless.renderSources({ "fixture/prov": sourceFixture(nameless.clock, { sourceID: undefined, windows: [quotaWindow(nameless.clock)] }) })
  await settle()
  const namelessRow = rowFor(nameless, "", "Daily")
  assert.match(textOf(namelessRow), /Saved estimates are unavailable: this source or window has no stable name/)
  assert.equal(roleNodes(namelessRow, "current-amount").length, 1, "the current estimate still renders without a stable identity")
  assert.equal(nameless.windowsRequests().length, 0, "an unstable identity is never queried")
})

test("malformed closed rows are counted, not shown, and legacy rows stay readable", async () => {
  const base0 = closedRow(0)
  const base1 = closedRow(1)
  const base2 = closedRow(2)
  const legacy = { ...base0, finalEstimate: finalAt(base0, { projectedFullUSD: 21 }) }
  const anchored = { ...base1, instanceAnchorAt: base1.lastObservedAt - 2 * HOUR, finalEstimate: finalAt(base1, { projectionStatus: "unavailable", projectedFullUSD: null, reason: "No pricing" }) }
  const badMoney = { ...base2, finalEstimate: { ...finalAt(base2), projectedFullUSD: -1 } }
  const bad = closedRow(5)
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([
    legacy, anchored, badMoney, null,
    { ...bad, sourceID: "src-other" },
    { ...bad, windowName: "Weekly" },
    { ...bad, nextObservedAt: bad.lastObservedAt },
    { ...bad, lastPercent: 101 },
  ]) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.match(textOf(row), /Showing 3 closed windows, oldest first/)
  assert.match(textOf(row), /5 saved items could not be shown\./, "rejected rows are reported, not silently dropped")
  assert.equal(descendants(tableOf(row)).filter(node => node.tag === "tr" && node.parent?.tag === "tbody").length, 3)
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /No measurement/)
  assert.match(svgOf(row).attributes["aria-label"], /1 of 3 loaded closed windows have an estimate/, "a malformed monetary value is not charted")
  assert.doesNotMatch(textOf(row), /src-other|Weekly/, "cross-identity rows never reach the row")
  // A legacy row without an anchor is accepted; an anchored row explains the tracked
  // span; a rejected monetary payload stays a row without an estimate.
  const marks = marksOf(row)
  assert.equal(marks.length, 3)
  assert.deepEqual(marksState(row), ["saved", "none", "none"])
  marks[0].handlers.click()
  assert.match(textOf(readoutOf(row)), /Saved projection ≈ USD 21/)
  assert.doesNotMatch(textOf(readoutOf(row)), /Tracked from/)
  marks[1].handlers.click()
  assert.match(textOf(readoutOf(row)), /Tracked from/)
  assert.match(textOf(readoutOf(row)), /No pricing/)
  marks[2].handlers.click()
  assert.match(textOf(readoutOf(row)), /No estimate saved \(no estimate was recorded for this window\)/)
})

test("pagination is explicit, deduplicated and keeps pages oldest first", async () => {  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  await settle()
  const first = { ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }
  const second = { ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectedFullUSD: 32 }) }
  ctl.pages[0].resolve(okPage([first], "c1"))
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.match(textOf(row), /Showing 1 closed window, oldest first/)
  assert.match(textOf(row), /Newer windows are not loaded yet\./)
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /No measurement/)
  assert.match(textOf(roleNodes(row, "average-detail")[0]), /No measured spend in 1 loaded window.*newer not loaded/)
  const loadMore = moreButton(row)
  assert.ok(loadMore, "a non-null cursor offers an explicit control")
  assert.equal(textOf(loadMore), "Load newer windows")
  assert.equal(loadMore.attributes["aria-disabled"], "false")

  openRow(row)
  loadMore.handlers.click()
  loadMore.handlers.click()
  assert.equal(ctl.pages.length, 2, "a second click while in flight starts no second request")
  assert.equal(new URL(ctl.pages[1].url, "http://local").searchParams.get("cursor"), "c1")
  ctl.pages[1].resolve(okPage([first, second], null))
  await settle()

  assert.equal(moreButton(row), undefined, "an exhausted cursor removes the control")
  assert.doesNotMatch(textOf(row), /Newer windows are not loaded yet/)
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /No measurement/, "the collapsed average never falls back to a projection")
  assert.match(textOf(roleNodes(row, "average-detail")[0]), /No measured spend in 2 loaded windows/)
  const ledgerRows = descendants(tableOf(row)).filter(node => node.tag === "tr" && node.parent?.tag === "tbody")
  assert.equal(ledgerRows.length, 2, "the repeated row is merged by durable identity")
  assert.match(textOf(ledgerRows[0].children[2]), /USD 21/, "merged pages stay oldest first")
  assert.match(textOf(ledgerRows[1].children[2]), /USD 32/)
  // Text position is not an ordering check: the y-axis label names the maximum (USD 32)
  // before any mark is drawn. Assert the mark order the reader actually navigates.
  const marks = marksOf(row)
  assert.deepEqual(marksState(row), ["saved", "saved"], "both pages keep a saved estimate")
  assert.deepEqual(marks.map(mark => mark.attributes["data-index"]), ["0", "1"], "marks are indexed oldest first")
  assert.match(textOf(marks[0]), /≈ USD 21/)
  assert.match(textOf(marks[1]), /≈ USD 32/)
  assert.match(textOf(readoutOf(row)), /Window 1 of 2 loaded/, "the earlier selection is kept, not jumped to the newest window")
  assert.match(textOf(readoutOf(row)), /Saved projection ≈ USD 21/)
  assert.match(textOf(row), /Showing 2 closed windows/)
})

test("the collapsed average names its loaded date span, measured count and lower bounds", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  await settle()
  const day = at => new Date(at).toLocaleDateString()
  const measured = (index, usd, complete) => ({
    ...closedRow(index),
    measured: { usd, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete, since: T0 + index * 4 * HOUR - MIN, through: T0 + index * 4 * HOUR },
  })
  const first = measured(0, 10, true)
  const second = measured(6, 20, false)
  ctl.pages[0].resolve(okPage([first], "c1"))
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  let note = textOf(roleNodes(row, "average-detail")[0])
  assert.match(note, /1 measured window/)
  assert.ok(note.includes(day(first.lastObservedAt)), "the first page names its own date span")
  assert.match(note, /newer not loaded/)
  assert.doesNotMatch(note, /includes lower bounds/)
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 10\b/)

  moreButton(row).handlers.click()
  ctl.pages[1].resolve(okPage([second], null))
  await settle()
  const grown = rowFor(h, "src-a", "Daily")
  note = textOf(roleNodes(grown, "average-detail")[0])
  assert.match(note, /2 measured windows/)
  assert.ok(note.includes(`${day(first.lastObservedAt)} – ${day(second.nextObservedAt)}`), "the loaded span covers the full page")
  assert.match(note, /includes lower bounds/, "an incomplete contributing window is disclosed")
  assert.doesNotMatch(note, /newer not loaded/)
  assert.match(textOf(roleNodes(grown, "average-amount")[0]), /USD 15\b/)
})

test("a page whose cursor does not advance is rejected without losing loaded rows", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  await settle()
  const first = { ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }
  const second = { ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectedFullUSD: 32 }) }
  ctl.pages[0].resolve(okPage([first], "c1"))
  await settle()
  moreButton(rowFor(h, "src-a", "Daily")).handlers.click()
  ctl.pages[1].resolve(okPage([second], "c1"))
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.match(textOf(row), /Newer windows could not be loaded\. The windows above are still shown\./)
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /No measurement/, "a rejected page leaves the average alone")
  assert.doesNotMatch(textOf(row), /USD 32/, "a rejected page contributes no rows")
  assert.equal(textOf(moreButton(row)), "Retry loading newer windows")
  moreButton(row).handlers.click()
  ctl.pages[2].resolve(okPage([second], null))
  await settle()
  assert.match(textOf(row), /USD 32/)
  assert.doesNotMatch(textOf(row), /could not be loaded/)

  const oversized = await renderHarness({ estimates: true, historyFetch: async () => okPage(Array.from({ length: 21 }, (_, index) => closedRow(index))) })
  oversized.renderSources({ "fixture/prov": sourceFixture(oversized.clock, { windows: [quotaWindow(oversized.clock)] }) })
  await settle()
  const oversizedRow = rowFor(oversized, "src-a", "Daily")
  assert.match(textOf(oversizedRow), /Saved window estimates could not be loaded\./, "more than one page per response is rejected")
  assert.match(textOf(roleNodes(oversizedRow, "average-amount")[0]), /Unavailable/)
})

test("a failed append keeps the loaded page, keeps button focus and does not retry in a loop", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  await settle()
  const first = { ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }
  ctl.pages[0].resolve(okPage([first], "c1"))
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  openRow(row)

  moreButton(row).focus()
  moreButton(row).handlers.click()
  const busy = moreButton(row)
  assert.equal(busy.attributes["aria-disabled"], "true", "the in-flight control is aria-disabled")
  assert.notEqual(busy.disabled, true, "aria-disabled keeps the control focusable")
  assert.match(textOf(busy), /Loading/, "the in-flight control says it is loading")
  assert.equal(h.doc.activeElement, busy, "the in-flight repaint keeps focus on the same control")

  ctl.pages[1].resolve(httpFailure(503))
  await settle()
  assert.match(textOf(row), /Newer windows could not be loaded\. The windows above are still shown\./)
  assert.match(textOf(row), /USD 21/, "a failed append preserves the first page")
  const retry = moreButton(row)
  assert.equal(textOf(retry), "Retry loading newer windows")
  assert.equal(retry.attributes["aria-disabled"], "false")
  assert.equal(h.doc.activeElement, retry, "focus returns to the rebuilt retry control")

  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  await settle()
  assert.equal(ctl.pages.length, 2, "a repaint never retries a cached failure")
  assert.match(textOf(rowFor(h, "src-a", "Daily")), /USD 21/)

  moreButton(rowFor(h, "src-a", "Daily")).handlers.click()
  ctl.pages[2].resolve(okPage([{ ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectedFullUSD: 32 }) }], null))
  await settle()
  const healed = rowFor(h, "src-a", "Daily")
  assert.match(textOf(healed), /USD 32/)
  assert.doesNotMatch(textOf(healed), /could not be loaded/)
})

test("the fetch waits for the visible tab, shares one in-flight read and honours the cache window", async () => {
  const ctl = controlled()
  const h = await renderHarness({ historyFetch: ctl.handler })
  const windows = [quotaWindow(h.clock)]
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.equal(ctl.pages.length, 0, "a hidden tab asks for nothing")
  const hiddenRow = rowFor(h, "src-a", "Daily")
  assert.match(textOf(roleNodes(hiddenRow, "average-amount")[0]), /Loading…/)
  assert.match(textOf(hiddenRow), /Loading saved windows/)

  h.selectView("estimates")
  await settle()
  assert.equal(ctl.pages.length, 1, "selecting the Estimates tab paints and requests")
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  h.selectView("estimates")
  await settle()
  assert.equal(ctl.pages.length, 1, "a second subscriber joins the same in-flight read")

  ctl.pages[0].resolve(okPage([{ ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }]))
  await settle()
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "average-amount")[0]), /No measurement/)

  h.clock.now += 59 * 1000
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.equal(ctl.pages.length, 1, "a repaint inside the cache window reuses the response")

  h.clock.now += 2 * 1000
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.equal(ctl.pages.length, 2, "an expired cache window refreshes once")
  assert.equal(new URL(ctl.pages[1].url, "http://local").searchParams.has("cursor"), false, "a refresh re-reads from the start of the newest page")
})

test("row expansion, chart keyboard readout and accessible labels survive a repaint", async () => {
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([
    { ...closedRow(0), instanceAnchorAt: closedRow(0).lastObservedAt - 2 * HOUR, finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) },
    { ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectionStatus: "unavailable", projectedFullUSD: null, reason: "No pricing" }) },
  ]) })
  const windows = [quotaWindow(h.clock)]
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.equal(row.tag, "details", "each window row is a native disclosure")
  const rowSummary = summaryOf(row)
  assert.equal(rowSummary.attributes["data-wh-focus"], "row")
  assert.equal(row.open, false, "rows start collapsed")
  openRow(row)
  const plot = plotOf(row)
  assert.equal(plot.attributes.role, "group")
  assert.equal(plot.attributes.tabindex, "0")
  assert.equal(plot.attributes["data-wh-focus"], "plot")
  assert.match(plot.attributes["aria-label"], /Full-window estimate chart for daily\. Use the left and right arrow keys/)
  const readout = readoutOf(row)
  assert.equal(readout.attributes["aria-live"], "polite")
  assert.match(textOf(readout), /Window 2 of 2 loaded/)
  assert.match(textOf(readout), /No estimate saved: No pricing/)
  assert.match(textOf(readout), /the exact end is not known/)
  assert.match(textOf(readout), /reported reset/)

  plot.handlers.keydown({ key: "Home", preventDefault() {} })
  assert.match(textOf(readoutOf(row)), /Window 1 of 2 loaded/)
  assert.match(textOf(readoutOf(row)), /Saved projection ≈ USD 21/)
  assert.match(textOf(readoutOf(row)), /tracked from/i)
  assert.match(textOf(readoutOf(row)), /not the provider's start time/)
  plot.handlers.keydown({ key: "ArrowRight", preventDefault() {} })
  assert.match(textOf(readoutOf(row)), /Window 2 of 2 loaded/)
  plot.handlers.keydown({ key: "End", preventDefault() {} })
  assert.match(textOf(readoutOf(row)), /Window 2 of 2 loaded/)
  plot.handlers.keydown({ key: "ArrowLeft", preventDefault() {} })
  assert.match(textOf(readoutOf(row)), /Window 1 of 2 loaded/)
  marksOf(row)[1].handlers.click()
  assert.match(textOf(readoutOf(row)), /Window 2 of 2 loaded/)

  const details = detailsOf(row)
  assert.equal(details.tag, "details")
  const innerSummary = descendants(details).find(node => node.tag === "summary")
  assert.equal(innerSummary.attributes["data-wh-focus"], "details")
  assert.equal(textOf(innerSummary), "Window details (2)")
  assert.ok(tableOf(row), "the details disclosure carries the ledger table")
  assert.match(textOf(tableOf(row)), /Closed windows, oldest first\. The close falls somewhere between the two quota observations listed\./)
  details.open = true
  details.handlers.toggle()

  plotOf(row).focus()
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  const repainted = rowFor(h, "src-a", "Daily")
  assert.equal(repainted.open, true, "the row keeps its expanded state across a repaint")
  assert.equal(detailsOf(repainted).open, true, "the inner disclosure keeps its open state across a repaint")
  assert.equal(h.doc.activeElement, plotOf(repainted), "the keyboard user keeps their place across a repaint")

  summaryOf(repainted).focus()
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.equal(h.doc.activeElement, summaryOf(rowFor(h, "src-a", "Daily")), "focus on a collapsed row survives a repaint")
})

test("quota tabs, the Usage pane and routing annotations are unchanged", async () => {
  const page = await readPage()
  const tabIDs = [...page.matchAll(/id="quota-tab-([a-z]+)"/g)].map(match => match[1])
  assert.deepEqual(tabIDs, ["usage", "estimates", "efficiency", "windowusage"], "four quota tabs in order")
  assert.match(page, /id="quota-panel-windowusage" role="tabpanel" aria-labelledby="quota-tab-windowusage" tabindex="-1" hidden/)
  assert.match(page, /id="quota-tab-usage" aria-selected="true" aria-controls="quota-panel-usage" tabindex="0"/)
  assert.match(page, /id="quota-tab-estimates" aria-selected="false" aria-controls="quota-panel-estimates" tabindex="-1"/)
  assert.match(page, /id="quota-tab-efficiency" aria-selected="false" aria-controls="quota-panel-efficiency" tabindex="-1"/)
  assert.match(page, /id="quota-panel-efficiency" role="tabpanel" aria-labelledby="quota-tab-efficiency" tabindex="-1" hidden/)
  const strip = page.match(/<div class="tab-strip" role="tablist" aria-label="Quota views">[\s\S]*?<\/div>/)?.[0] ?? ""
  assert.equal((strip.match(/aria-selected="true"/g) || []).length, 1, "exactly one quota tab is selected")

  const h = await renderHarness()
  h.selectView("usage")
  assert.equal(h.nodes.get("#quota-panel-usage").hidden, false)
  assert.equal(h.nodes.get("#quota-panel-estimates").hidden, true)
  assert.equal(h.nodes.get("#quota-panel-efficiency").hidden, true)
  const usageTab = h.nodes.get("#quota-tab-usage")
  const estimatesTab = h.nodes.get("#quota-tab-estimates")
  const efficiencyTab = h.nodes.get("#quota-tab-efficiency")
  assert.ok(usageTab && estimatesTab && efficiencyTab, "every tab is wired at init")
  efficiencyTab.handlers.click()
  assert.equal(efficiencyTab.attributes["aria-selected"], "true")
  assert.equal(usageTab.attributes["aria-selected"], "false")
  assert.equal(estimatesTab.attributes["aria-selected"], "false")
  assert.equal(h.nodes.get("#quota-panel-efficiency").hidden, false)
  assert.equal(h.nodes.get("#quota-panel-usage").hidden, true)
  assert.equal(h.nodes.get("#quota-panel-estimates").hidden, true)
  assert.equal(efficiencyTab.tabIndex, 0)
  usageTab.handlers.click()
  assert.equal(h.nodes.get("#quota-panel-efficiency").hidden, true, "leaving Efficiency hides it again")
  assert.equal(h.nodes.get("#quota-panel-usage").hidden, false)
  assert.equal(usageTab.attributes["aria-selected"], "true")
  estimatesTab.handlers.click()
  assert.equal(estimatesTab.attributes["aria-selected"], "true")
  assert.equal(h.nodes.get("#quota-panel-estimates").hidden, false)
  assert.equal(h.nodes.get("#quota-panel-usage").hidden, true)
  assert.equal(estimatesTab.tabIndex, 0)
  estimatesTab.handlers.keydown({ key: "ArrowLeft", preventDefault() {} })
  assert.equal(usageTab.attributes["aria-selected"], "true")
  assert.equal(h.nodes.get("#quota-panel-usage").hidden, false)
  assert.equal(usageTab.tabIndex, 0)

  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  const usage = h.text("#quota-providers")
  assert.match(usage, /daily 42% used/)
  assert.match(usage, /Provider reset · /)
  assert.doesNotMatch(usage, /USD|cutoff|Estimate ·/)

  const g = await renderHarness()
  const window95 = percent => ({ label: "Daily", percent, resetsAt: g.clock.now + HOUR })
  g.render({
    projectID: "fixture", generatedAt: g.clock.now, cooldowns: [],
    availability: {
      status: "authenticated",
      sources: {
        "fixture/low": { status: "authenticated", observedAt: g.clock.now, windows: [window95(95)] },
        "fixture/full": { status: "authenticated", observedAt: g.clock.now, windows: [window95(100)] },
      },
    },
  })
  g.eval("paintRouting()")
  const screen = g.text("#routing-strategies") + " " + g.text("#routing-groups")
  assert.match(screen, /95% used/)
  assert.doesNotMatch(screen, /95% used · quota fully used/, "95% is not marked limited")
  assert.match(screen, /100% used · quota fully used/, "only 100% is fully used")
})


test("measured spend is the headline, the projection fills Projected, and the average uses closed measurements", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [
    quotaWindow(h.clock, "5h", { apiValue: currentValue(h.clock, {
      observedUSD: 0.37, projectedFullUSD: 9.29,
      measuredUSD: 0.37, measuredSince: h.clock.now - 2 * HOUR, measuredComplete: true,
    }) }),
  ] }) })
  await settle()
  const row = rowFor(h, "src-a", "5h")
  const figure = figureState(summaryOf(row), "data-current-state")
  assert.equal(figure.attributes["data-current-state"], "measured")
  assert.equal(figure.attributes["data-measured-complete"], "true")
  assert.match(textOf(roleNodes(row, "current-amount")[0]), /USD 0[.,]37/, "the headline is measured spend, not the projection")
  assert.match(textOf(roleNodes(row, "projected-amount")[0]), /USD 0[.,]88/, "Projected scales the measured spend, not the segment")
  assert.equal(figureState(summaryOf(row), "data-projection-state").attributes["data-projection-state"], "measured")
  assert.match(textOf(roleNodes(row, "projected-note")[0]), /^Projected from measured spend at 42% used\.$/)
  assert.match(textOf(roleNodes(row, "measured-age")[0]), /^measured since 2h ago$/)
  assert.match(textOf(row), /Projection \(full window, not measured\): USD 9[.,]29/, "the projection is labelled in the body")

  const measuredRow = (index, usd) => ({
    ...closedRow(index), windowName: "5h",
    measured: { usd, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: true, since: T0 + index * 4 * HOUR - MIN, through: T0 + index * 4 * HOUR },
    finalEstimate: finalAt(closedRow(index), { projectedFullUSD: 999 }),
  })
  ctl.pages[0].resolve(okPage([measuredRow(0, 10), measuredRow(1, 20)]))
  await settle()
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 15\b/, "the average is the mean measured spend")
  assert.match(textOf(roleNodes(row, "average-detail")[0]), /2 measured windows/)
  assert.match(svgOf(row).attributes["aria-label"], /^Full-window estimates for 5h on src-a: 2 of 2/)
  assert.match(svgOf(row).attributes["aria-label"], /from USD 10 to USD 20/, "closed measurements are scaled to the full window")
  assert.deepEqual(marksState(row), ["measured", "measured"])
  assert.doesNotMatch(textOf(roleNodes(row, "average-amount")[0]), /999/, "a saved projection is never the measured amount")
})

test("a saved measurement fills the current slot and a malformed live block drops back to the projection", async () => {
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedMeasurement: savedMeasurementAt(T0 + 2 * HOUR - MIN, {
      measuredUSD: 4.2, measuredSince: T0 + 2 * HOUR - 30 * MIN, measuredComplete: false,
    }),
  }) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Daily")] }) })
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.equal(figureState(summaryOf(row), "data-current-state").attributes["data-current-state"], "saved")
  assert.equal(figureState(summaryOf(row), "data-current-state").attributes["data-measured-complete"], "false")
  assert.match(textOf(roleNodes(row, "current-amount")[0]), /USD 4[.,]2/)
  assert.match(textOf(roleNodes(row, "saved-age")[0]), /^measured since 30m ago$/)
  assert.match(textOf(row), /lower bound/)

  const malformed = await renderHarness({ estimates: true })
  malformed.renderSources({ "fixture/prov": sourceFixture(malformed.clock, { windows: [
    quotaWindow(malformed.clock, "Daily", { apiValue: valueAt(malformed.clock.now, { measuredUSD: 1, measuredSince: malformed.clock.now + MIN, measuredComplete: true }) }),
  ] }) })
  const fallback = rowFor(malformed, "src-a", "Daily")
  assert.equal(figureState(summaryOf(fallback), "data-current-state").attributes["data-current-state"], "unavailable", "a contradicting measured block is dropped")
  assert.match(textOf(roleNodes(fallback, "current-amount")[0]), /No measurement/)
  assert.match(textOf(roleNodes(fallback, "projection")[0]), /USD 40\b/, "the projection is only in the body")
})

test("the independent saved measurement needs no projection and respects its cycle", async () => {
  // Go monthly is measured even though no projection is available.
  const monthly = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedMeasurement: savedMeasurementAt(T0 + 2 * HOUR - 5 * MIN, {
      measuredUSD: 12.34, measuredSince: T0 + 2 * HOUR - 45 * MIN, measuredComplete: false,
    }),
  }) })
  monthly.renderSources({ "fixture/prov": sourceFixture(monthly.clock, { windows: [quotaWindow(monthly.clock, "Monthly")] }) })
  await settle()
  const monthlyRow = rowFor(monthly, "src-a", "Monthly")
  const monthlyFigure = figureState(summaryOf(monthlyRow), "data-current-state")
  assert.equal(monthlyFigure.attributes["data-current-state"], "saved")
  assert.equal(monthlyFigure.attributes["data-measured-complete"], "false", "the partial marker follows completeness")
  assert.match(textOf(roleNodes(monthlyRow, "current-amount")[0]), /USD 12[.,]34/)
  assert.match(textOf(roleNodes(monthlyRow, "saved-age")[0]), /^measured since 45m ago$/)
  assert.match(textOf(roleNodes(monthlyRow, "saved-observed-age")[0]), /^observed 5m ago$/, "observation age is separate from tracking start")
  assert.match(textOf(monthlyRow), /lower bound/)
  assert.equal(roleNodes(monthlyRow, "saved-projection").length, 0, "no qualifying projection is required")
  assert.equal(roleNodes(monthlyRow, "projection").length, 0)
  assert.match(textOf(roleNodes(monthlyRow, "average-amount")[0]), /None saved/, "the average still waits for closed windows")

  // A live anchor that moved forward after a restart does not invalidate the saved block: the
  // gateway derives it across the window's whole life, not a carry segment. An older saved
  // anchor is accepted, and it must not hide the saved projection either.
  const movedAnchor = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedMeasurement: savedMeasurementAt(T0 + 2 * HOUR - 5 * MIN, { measuredUSD: 7.5, instanceAnchorAt: T0 - HOUR }),
    savedEstimate: savedEstimateAt(T0 + 2 * HOUR - 5 * MIN),
  }) })
  movedAnchor.renderSources({ "fixture/prov": sourceFixture(movedAnchor.clock, { windows: [quotaWindow(movedAnchor.clock, "Weekly", { instanceAnchorAt: T0 + HOUR })] }) })
  await settle()
  const movedRow = rowFor(movedAnchor, "src-a", "Weekly")
  assert.equal(figureState(summaryOf(movedRow), "data-current-state").attributes["data-current-state"], "saved", "an older saved anchor is still current")
  assert.match(textOf(roleNodes(movedRow, "current-amount")[0]), /USD 7[.,]5/)
  assert.match(textOf(roleNodes(movedRow, "projected-amount")[0]), /USD 61[.,]7/, "a 5-minute-old saved amount is not divided by the current percentage")
  assert.equal(figureState(summaryOf(movedRow), "data-projection-state").attributes["data-projection-state"], "saved")

  // A reset that passed between the observation and now still invalidates it.
  const reset = T0 + 2 * HOUR - 2 * MIN
  const resetPassed = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedMeasurement: savedMeasurementAt(reset - 8 * MIN, { measuredUSD: 7.5 }),
  }) })
  resetPassed.renderSources({ "fixture/prov": sourceFixture(resetPassed.clock, { windows: [quotaWindow(resetPassed.clock, "Weekly", { resetsAt: reset })] }) })
  await settle()
  const resetRow = rowFor(resetPassed, "src-a", "Weekly")
  assert.equal(figureState(summaryOf(resetRow), "data-current-state").attributes["data-current-state"], "unavailable", "a passed reset still hides the saved measurement")
  assert.match(textOf(roleNodes(resetRow, "current-amount")[0]), /No estimate/)
  assert.doesNotMatch(textOf(summaryOf(resetRow)), /7[.,]5/)

  // A missing live anchor is common and is not a contradiction.
  const noAnchor = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedMeasurement: savedMeasurementAt(T0 + 2 * HOUR - 5 * MIN, { measuredUSD: 7.5 }),
  }) })
  noAnchor.renderSources({ "fixture/prov": sourceFixture(noAnchor.clock, { windows: [quotaWindow(noAnchor.clock, "Weekly")] }) })
  await settle()
  assert.match(textOf(roleNodes(rowFor(noAnchor, "src-a", "Weekly"), "current-amount")[0]), /USD 7[.,]5/)

  // Tracking start and the archive anchor are independent; their order is not a rule.
  const independent = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedMeasurement: savedMeasurementAt(T0 + 2 * HOUR - 5 * MIN, { measuredUSD: 3.3, measuredSince: T0 - HOUR, instanceAnchorAt: T0 + HOUR }),
  }) })
  independent.renderSources({ "fixture/prov": sourceFixture(independent.clock, { windows: [quotaWindow(independent.clock, "Weekly")] }) })
  await settle()
  assert.match(textOf(roleNodes(rowFor(independent, "src-a", "Weekly"), "current-amount")[0]), /USD 3[.,]3/, "measuredSince may precede the instance anchor")

  // A successful refresh that omits the field clears the cached measurement.
  const ctl = controlled()
  const ttl = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  const windows = [quotaWindow(ttl.clock, "Daily")]
  ttl.renderSources({ "fixture/prov": sourceFixture(ttl.clock, { windows }) })
  await settle()
  ctl.pages[0].resolve(okPage([], null, { savedMeasurement: savedMeasurementAt(ttl.clock.now - 5 * MIN, { measuredUSD: 9.9 }) }))
  await settle()
  assert.match(textOf(roleNodes(rowFor(ttl, "src-a", "Daily"), "current-amount")[0]), /USD 9[.,]9/)
  ttl.clock.now += 61 * 1000
  ttl.renderSources({ "fixture/prov": sourceFixture(ttl.clock, { windows }) })
  await settle()
  ctl.pages[1].resolve(okPage([], null))
  await settle()
  const cleared = rowFor(ttl, "src-a", "Daily")
  assert.equal(figureState(summaryOf(cleared), "data-current-state").attributes["data-current-state"], "unavailable", "an absent field clears the cached measurement")
  assert.equal(roleNodes(cleared, "saved-age").length, 0)

  // A malformed block is dropped without losing rows.
  const malformed = await renderHarness({ estimates: true, historyFetch: async () => okPage(
    [{ ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }], null,
    { savedMeasurement: { measuredUSD: 1, measuredSince: 3, measuredComplete: true, observedAt: 2, instanceAnchorAt: 1 } },
  ) })
  malformed.renderSources({ "fixture/prov": sourceFixture(malformed.clock, { windows: [quotaWindow(malformed.clock, "Daily")] }) })
  await settle()
  const malformedRow = rowFor(malformed, "src-a", "Daily")
  assert.equal(figureState(summaryOf(malformedRow), "data-current-state").attributes["data-current-state"], "unavailable")
  assert.match(textOf(roleNodes(malformedRow, "current-amount")[0]), /No estimate/)
  assert.match(textOf(roleNodes(malformedRow, "average-amount")[0]), /No measurement/)
  assert.ok(svgOf(malformedRow), "the closed row still loads")
})

test("legacy projections stay out of Current while the live projection fills Projected", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [
    quotaWindow(h.clock, "Daily", { apiValue: currentValue(h.clock, { projectedFullUSD: 45.6 }) }),
  ] }) })
  await settle()
  ctl.pages[0].resolve(okPage(
    [{ ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }], null,
    { savedEstimate: savedEstimateAt(h.clock.now - 10 * MIN, { projectedFullUSD: 61.7, partial: false }) },
  ))
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  const summary = summaryOf(row)
  assert.match(textOf(roleNodes(summary, "current-amount")[0]), /No measurement/, "a live projection is not a current figure")
  assert.match(textOf(roleNodes(summary, "projected-amount")[0]), /USD 45[.,]6/, "the live projection is the collapsed projected figure")
  assert.doesNotMatch(textOf(summary), /61[.,]7|USD 21/, "a saved fallback never outranks the live projection, and a closed projection never enters the row")
  openRow(row)
  assert.match(textOf(roleNodes(row, "saved-projection")[0]), /USD 61[.,]7/, "the saved open-window projection is labelled in the body")
  assert.match(textOf(row), /Saved projection ≈ USD 21/, "the closed projection stays in the saved history")
  assert.match(textOf(roleNodes(row, "average-detail")[0]), /never averaged/)
})

test("an aged saved measurement without a cycle check expires, even after a failed refresh", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  const windows = [quotaWindow(h.clock, "Daily", { resetsAt: undefined })]
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  ctl.pages[0].resolve(okPage([], null, { savedMeasurement: savedMeasurementAt(h.clock.now - 30 * 1000, { measuredUSD: 5.5 }) }))
  await settle()
  const shown = rowFor(h, "src-a", "Daily")
  assert.match(textOf(roleNodes(shown, "current-amount")[0]), /USD 5[.,]5/)
  assert.match(textOf(roleNodes(shown, "saved-observed-age")[0]), /^observed 1m ago$/)

  // Unknown reset and no live anchor leave no cycle proof, so the existing history TTL applies.
  h.clock.now += 61 * 1000
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.equal(ctl.pages.length, 2, "the TTL refresh is attempted")
  ctl.pages[1].resolve(httpFailure(503))
  await settle()
  const expired = rowFor(h, "src-a", "Daily")
  assert.equal(figureState(summaryOf(expired), "data-current-state").attributes["data-current-state"], "unavailable", "the aged fallback is discarded")
  assert.match(textOf(roleNodes(expired, "current-amount")[0]), /No estimate/)
  assert.equal(roleNodes(expired, "saved-age").length, 0)
  assert.equal(roleNodes(expired, "saved-observed-age").length, 0)
})

test("a closed fixed-budget window shows the share and API-equivalent value left unused", async () => {
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([measuredClosed(0)]) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Weekly")] }) })
  await settle()
  const row = rowFor(h, "src-a", "Weekly")
  const amounts = roleNodes(row, "unused-amount")
  assert.equal(amounts.length, 1, "one unused figure per qualifying closed window")
  assert.equal(textOf(amounts[0]), "Unused at close 60% · ≈ USD 3")
  assert.match(textOf(roleNodes(row, "unused-note")[0]), /expired unused/, "a deadline close is named")
  assert.match(textOf(roleNodes(row, "unused-note")[0]), /does not roll forward/, "the loss is explained")
  assert.match(textOf(readoutOf(row)), /Unused at close 60% · ≈ USD 3/, "the chart readout carries the same figure")
  const tile = tileFor(h, "fixture/prov")
  assert.equal(textOf(roleNodes(tile, "unused-total")[0]), "Unused at close: 60% average · ≈ USD 3 across 1 fixed-budget window")
  assert.doesNotMatch(textOf(summaryOf(row)), /Unused/, "Current and Projected stay as they are")
})

test("an incomplete measurement marks the unused value as a lower bound", async () => {
  const base = measuredClosed(0)
  const partial = { ...base, measured: { ...base.measured, complete: false, unpricedRecords: 1 } }
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([partial]) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Weekly")] }) })
  await settle()
  const row = rowFor(h, "src-a", "Weekly")
  assert.equal(textOf(roleNodes(row, "unused-amount")[0]), "Unused at close 60% · ≈ USD 3 · lower bound", "the same figures, marked as a lower bound")
  assert.match(textOf(roleNodes(row, "unused-note")[0]), /lower bound on the value left unspent/)
  assert.match(textOf(roleNodes(tileFor(h, "fixture/prov"), "unused-total")[0]), /60% average · ≈ USD 3 across 1 fixed-budget window · includes lower bounds/)
  assert.match(textOf(readoutOf(row)), /a lower bound on the value left unspent/)
})

test("a rolling window shows no unused figure and never joins the tile total", async () => {
  const weekly = measuredClosed(0)
  const rolling = { ...measuredClosed(0), windowName: "Rolling", lastPercent: 10, measured: { ...measuredClosed(0).measured, usd: 100 } }
  const h = await renderHarness({ estimates: true, historyFetch: async url => {
    const name = new URL(url, "http://local").searchParams.get("windowName")
    return okPage(name === "Weekly" ? [weekly] : [rolling])
  } })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Weekly"), quotaWindow(h.clock, "Rolling")] }) })
  await settle()
  const rollingRow = rowFor(h, "src-a", "Rolling")
  assert.equal(roleNodes(rollingRow, "unused-amount").length, 0, "rolling capacity rolls forward, so nothing is lost")
  assert.doesNotMatch(textOf(rollingRow), /Unused/, "no unused wording at all on a rolling window")
  assert.match(textOf(rollingRow), /USD 100/, "its measured spend is still shown")
  assert.equal(textOf(roleNodes(tileFor(h, "fixture/prov"), "unused-total")[0]), "Unused at close: 60% average · ≈ USD 3 across 1 fixed-budget window", "only the fixed-budget window contributes")
})

test("a closed window without a measurement, or with a zero quota share, shows no unused figure", async () => {
  const noMeasure = { ...closedRow(0), windowName: "Weekly", lastPercent: 40 }
  const zeroPercent = measuredClosed(0, { lastPercent: 0 })
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([noMeasure, zeroPercent]) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Weekly")] }) })
  await settle()
  const row = rowFor(h, "src-a", "Weekly")
  assert.equal(roleNodes(row, "unused-amount").length, 0)
  assert.doesNotMatch(textOf(row), /Unused at close/)
  assert.doesNotMatch(textOf(row), /Infinity|NaN/)
  assert.equal(roleNodes(tileFor(h, "fixture/prov"), "unused-total").length, 0, "a tile with no qualifying window omits the line")
  assert.doesNotMatch(textOf(tileFor(h, "fixture/prov")), /Unused at close/)
})

test("the tile total sums and averages only qualifying fixed-budget windows and names the count", async () => {
  const weekly = [measuredClosed(0), measuredClosed(1, { lastPercent: 50 })]
  const daily = { ...measuredClosed(0), windowName: "Daily", measured: { ...measuredClosed(0).measured, usd: 10 } }
  const h = await renderHarness({ estimates: true, historyFetch: async url => {
    const u = new URL(url, "http://local")
    if (u.searchParams.get("windowName") !== "Weekly") return okPage([daily])
    return u.searchParams.get("cursor") ? okPage(weekly, null) : okPage([weekly[0]], "c1")
  } })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Weekly"), quotaWindow(h.clock, "Daily")] }) })
  await settle()
  const tile = tileFor(h, "fixture/prov")
  assert.equal(textOf(roleNodes(tile, "unused-total")[0]), "Unused at close: 60% average · ≈ USD 3 across 1 fixed-budget window", "the first page totals what it loaded")
  assert.equal(roleNodes(rowFor(h, "src-a", "Daily"), "unused-amount").length, 0, "a Daily window is not fixed-budget")

  openRow(rowFor(h, "src-a", "Weekly"))
  moreButton(rowFor(h, "src-a", "Weekly")).handlers.click()
  await settle()
  const grown = rowFor(h, "src-a", "Weekly")
  assert.equal(roleNodes(grown, "unused-amount").length, 2, "each qualifying window keeps its own figure")
  assert.equal(textOf(roleNodes(tile, "unused-total")[0]), "Unused at close: 55% average · ≈ USD 5 across 2 fixed-budget windows", "the newly loaded window joins the total, and Daily never does")
})

test("window labels use one naming scheme while the raw name stays the key", async () => {
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([]) })
  const cases = [
    ["primary_5h", "5h"], ["secondary_5h", "5h"], ["5h", "5h"], ["rolling", "5h rolling"],
    ["secondary_7d", "weekly"], ["primary_7d", "weekly"], ["7d", "weekly"], ["weekly", "weekly"],
    ["monthly", "monthly"], ["30d", "monthly"], ["daily", "daily"], ["1d", "daily"],
    ["gemini_5h", "gemini · 5h"], ["gemini_weekly", "gemini · weekly"], ["gemini_monthly", "gemini · monthly"],
    ["claude_gpt_5h", "claude/gpt · 5h"], ["claude_gpt_weekly", "claude/gpt · weekly"],
    ["Requests", "Requests"], ["custom_window", "custom_window"],
  ]
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, {
    windows: cases.map(([name], index) => quotaWindow(h.clock, name, { percent: 10 + index })),
  }) })
  await settle()
  assert.equal(rows(h).length, cases.length, "each raw name keeps its own row")
  for (const [raw, label] of cases) {
    const row = rowFor(h, "src-a", raw)
    assert.ok(row, `data-window keeps the raw name: ${raw}`)
    assert.equal(labelOf(row), label, `${raw} is shown as ${label}`)
  }
  assert.deepEqual(
    h.windowsRequests().map(request => new URL(request.url, "http://local").searchParams.get("windowName")).sort(),
    cases.map(([raw]) => raw).sort(),
    "history requests still send the raw name",
  )
  assert.match(h.text("#quota-providers"), /5h rolling 13% used/, "the Usage pane reads the same scheme")

  const rolling = rowFor(h, "src-a", "rolling")
  openRow(rolling)
  assert.match(textOf(rolling), /window rolling · 13% used/, "the expanded body keeps the provider's own wording")
  assert.doesNotMatch(textOf(summaryOf(rolling)), /window rolling/, "the collapsed row does not repeat the raw name")
  assert.match(textOf(summaryOf(rolling)), /5h rolling/, "the collapsed row shows the label")
})

test("every Quota surface lists a provider's windows shortest first, whatever order they arrive in", async () => {
  const h = await renderHarness({
    estimates: true,
    historyFetch: async () => okPage([]),
    modelRatesFetch: async url => modelRatesPage(ratesAnalysis({
      windowName: new URL(url, "http://local").searchParams.get("windowName"),
    })),
  })
  const arrival = ["monthly", "gemini_weekly", "daily", "gemini_5h", "weekly", "rolling"]
  const names = { monthly: "Monthly", weekly: "Weekly", daily: "Daily", rolling: "Rolling" }
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, {
    windows: arrival.map((name, index) => ({ ...quotaWindow(h.clock, names[name] ?? name, { percent: 10 + index }), name })),
  }) })
  await settle()

  // Shortest first; 5h and rolling rank together, then family, then the raw name. Nothing puts
  // a weekly window above a 5h one, including the family-prefixed gemini pair.
  const expected = ["rolling", "gemini_5h", "daily", "weekly", "gemini_weekly", "monthly"]
  const expectedLabels = ["5h rolling", "gemini · 5h", "daily", "weekly", "gemini · weekly", "monthly"]
  // The Estimates row keys on the window's own label, which is the raw name for this fixture.
  const expectedRaw = expected.map(name => names[name] ?? name)
  const labelIn = node => descendants(node).find(child => child.tag === "strong")?.textContent
  const labelsIn = node => descendants(node).filter(child => hasClass(child, "quota-window")).map(labelIn)
  const rowsIn = node => descendants(node).filter(child => hasClass(child, "wh-row"))

  assert.deepEqual(labelsIn(h.nodes.get("#quota-providers")), expectedLabels, "Usage cards list shortest first")
  const tile = tileFor(h, "fixture/prov")
  assert.deepEqual(rowsIn(tile).map(node => node.attributes["data-window"]), expectedRaw, "Estimates rows are ordered by window length and keep their raw name")
  assert.deepEqual(rowsIn(tile).map(labelOf), expectedLabels, "and show the standard label")

  h.selectView("efficiency")
  await settle()
  assert.deepEqual(
    rateRequests(h).map(request => new URL(request.url, "http://local").searchParams.get("windowName")),
    expected,
    "Efficiency asks for the windows in the same order",
  )
  assert.deepEqual(labelsIn(efficiencyPane(h)), expectedLabels, "Efficiency cards list shortest first")

  assert.equal(new Set(rowsIn(tile).map(node => node.attributes["data-window"])).size, arrival.length, "no two raw names collapse into one row")
  assert.equal(h.windowsRequests().length, arrival.length, "one history read per raw name")
})

test("Antigravity groups Gemini before Claude/GPT on every Quota surface", async () => {
  const h = await renderHarness({
    estimates: true,
    historyFetch: async () => okPage([]),
    modelRatesFetch: async url => modelRatesPage(ratesAnalysis({
      windowName: new URL(url, "http://local").searchParams.get("windowName"),
    })),
  })
  const arrival = ["claude_gpt_weekly", "gemini_weekly", "claude_gpt_5h", "gemini_5h"]
  const expected = ["gemini_5h", "gemini_weekly", "claude_gpt_5h", "claude_gpt_weekly"]
  const labels = ["gemini · 5h", "gemini · weekly", "claude/gpt · 5h", "claude/gpt · weekly"]
  h.renderSources({ "google-agy-acp": sourceFixture(h.clock, {
    sourceID: "antigravity",
    windows: arrival.map((name, index) => ({ ...quotaWindow(h.clock, name, { percent: 10 + index }), name })),
  }) })
  await settle()
  const labelsIn = node => descendants(node).filter(child => hasClass(child, "quota-window"))
    .map(child => descendants(child).find(item => item.tag === "strong")?.textContent)
  const rowsIn = node => descendants(node).filter(child => hasClass(child, "wh-row"))
  assert.deepEqual(labelsIn(h.nodes.get("#quota-providers")), labels)
  const rows = rowsIn(tileFor(h, "google-agy-acp"))
  assert.deepEqual(rows.map(row => row.attributes["data-window"]), expected)
  assert.deepEqual(rows.map(labelOf), labels)
  assert.deepEqual(h.windowsRequests().map(request => new URL(request.url, "http://local").searchParams.get("windowName")).sort(), [...arrival].sort())
  h.selectView("efficiency")
  await settle()
  assert.deepEqual(rateRequests(h).map(request => new URL(request.url, "http://local").searchParams.get("windowName")), expected)
  assert.deepEqual(labelsIn(efficiencyPane(h)), labels)
})

test("5h and rolling on one provider read differently and expand independently", async () => {
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([]) })
  const windows = [quotaWindow(h.clock, "5h", { percent: 30 }), quotaWindow(h.clock, "rolling", { percent: 12 })]
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  const five = rowFor(h, "src-a", "5h")
  const rolling = rowFor(h, "src-a", "rolling")
  assert.ok(five && rolling, "two raw names, two rows")
  assert.equal(labelOf(five), "5h")
  assert.equal(labelOf(rolling), "5h rolling")
  assert.equal(five.attributes["data-window"], "5h", "the row keeps its raw key")
  assert.equal(rolling.attributes["data-window"], "rolling", "the row keeps its raw key")
  openRow(five)
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  assert.equal(rowFor(h, "src-a", "5h").open, true, "the 5h row stays open")
  assert.equal(rowFor(h, "src-a", "rolling").open, false, "the 5h rolling row stays shut")
  assert.match(h.text("#quota-providers"), /5h rolling 12% used/)
})

// --- Quota efficiency by model -------------------------------------------------
// The pane is its own Quota tab: one expanded card per provider, computed only
// while that tab is showing. These checks assert what the pane shows, not helper names.

const efficiencyPane = (h) => h.nodes.get("#quota-efficiency")
const modelRateSections = (h) => descendants(efficiencyPane(h)).filter(node => hasClass(node, "model-rates"))
const modelRateSection = (h) => modelRateSections(h)[0]
const modelRatesPage = (analysis) => ({ ok: true, status: 200, json: async () => ({ status: "ok", analysis }) })
const rateRequests = (h) => h.requests.filter(request => request.url.includes("kind=model-rates"))
const ratesAnalysis = (over = {}) => ({
  sourceID: "src-a", windowName: "weekly", guardMs: 120000,
  intervals: 42, attributedIntervals: 40, unseenIntervals: 2,
  eligiblePoints: 54, attributedPoints: 52, unseenPoints: 2, unseenShare: 0.037,
  coverageProven: true, pooledPoints: 52, pooledDollars: 12.5, pooledPointsPerDollar: 4.16,
  cycles: 2,
  cycleSummary: [
    { cycle: 1, points: 20, dollars: 5, pointsPerDollar: 4 },
    { cycle: 2, points: 32, dollars: 7.5, pointsPerDollar: 4.27 },
  ],
  mixedIntervalsExcluded: 3, mixedPointsExcluded: 5, vetoedIntervals: 0, cutIntervals: 1,
  models: [{
    model: "openai/gpt-6-luna", providerID: "openai", modelID: "gpt-6-luna",
    points: 30, intervals: 24, days: 5, dollars: 4.5, pricedRecords: 24, unpricedRecords: 0,
    pointsPerDollar: 6.67, index: 1.6, band: 0.18, suppressedReason: null,
    tokens: { input: 1200000, output: 300000, reasoning: 40000, cacheRead: 9000000, cacheWrite: 50000 },
    nonCacheTokens: 1540000, pointsPerMillionNonCacheTokens: 19.48,
    cycles: [{ cycle: 1, points: 12, index: 1.4 }, { cycle: 2, points: 18, index: 1.8 }], cyclesVary: false,
  }],
  ...over,
})

test("the Efficiency tab asks for nothing while Usage shows, then renders expanded cards", async () => {
  const h = await renderHarness({ modelRatesFetch: async () => modelRatesPage(ratesAnalysis()) })
  const windows = [{ ...quotaWindow(h.clock, "Weekly", { percent: 40 }), name: "weekly" }]
  h.renderSources({ openai: sourceFixture(h.clock, { windows }) })
  await settle()

  assert.equal(rateRequests(h).length, 0, "nothing is computed before the tab is shown")
  assert.equal(modelRateSections(h).length, 0, "the Usage pane carries no efficiency table")
  assert.doesNotMatch(h.text("#quota-providers"), /Quota efficiency by model/)
  assert.doesNotMatch(h.text("#quota-providers"), /Quota pts/)

  h.selectView("efficiency")
  await settle()

  const requests = rateRequests(h)
  assert.equal(requests.length, 1, "one analysis for the one window")
  const query = new URL(requests[0].url, "http://local").searchParams
  assert.equal(query.get("kind"), "model-rates")
  assert.equal(query.get("sourceID"), "src-a")
  assert.equal(query.get("windowName"), "weekly")

  const section = modelRateSection(h)
  assert.ok(section, "the pane carries the provider card")
  assert.equal(descendants(section).some(node => node.tag === "details"), false, "the block is rendered expanded, not as a disclosure")
  assert.equal(descendants(section).some(node => node.tag === "summary"), false, "no summary to open")
  const text = textOf(section)
  assert.match(text, /Quota efficiency by model/)
  assert.match(text, /Pooled 4[.,]?16 quota points per \$1 API-equivalent over 42 eligible intervals/)
  assert.match(text, /1[.,]?6× API-equivalent ± 0[.,]?18/)
  assert.match(text, /30 pts/)
  assert.match(text, /19[.,]?48 pts \/ M non-cache tokens/)
  assert.match(text, /5 points excluded as mixed/)
  assert.match(text, /cache read/)
  assert.match(text, /cycle 1: 1[.,]?4×/)
  assert.match(text, /cycle 2: 1[.,]?8×/)
  assert.doesNotMatch(text, /differ by more than 2×/)
  assert.doesNotMatch(text, /undefined/)
})

test("a repaint inside the cache window reuses the analysis, one card per provider", async () => {
  const h = await renderHarness({ modelRatesFetch: async () => modelRatesPage(ratesAnalysis()) })
  const windows = [{ ...quotaWindow(h.clock, "Weekly", { percent: 40 }), name: "weekly" }]
  const payload = () => ({
    "one/provider": sourceFixture(h.clock, { sourceID: "src-a", windows }),
    "other/provider": sourceFixture(h.clock, { sourceID: "src-b", windows }),
  })
  h.renderSources(payload())
  h.selectView("efficiency")
  await settle()
  assert.equal(rateRequests(h).length, 2, "one request per provider window")
  assert.equal(modelRateSections(h).length, 2, "one card per provider")

  h.renderSources(payload())
  await settle()
  assert.equal(rateRequests(h).length, 2, "the cached analysis is reused, no second fetch")
  assert.equal(modelRateSections(h).length, 2, "the repaint keeps both cards")
  assert.match(textOf(modelRateSections(h)[0]), /Pooled 4[.,]?16 quota points per \$1/, "the figures are re-rendered from the cache")

  h.clock.now += 61000
  h.renderSources(payload())
  await settle()
  assert.equal(rateRequests(h).length, 4, "an expired cache asks again")
})

test("the Efficiency tab shows one muted line when no provider has windows", async () => {
  const h = await renderHarness()
  h.renderSources({
    "fixture/empty": sourceFixture(h.clock, { windows: [] }),
    "fixture/nosource": sourceFixture(h.clock, { sourceID: null, windows: [quotaWindow(h.clock)] }),
  })
  h.selectView("efficiency")
  await settle()
  const pane = efficiencyPane(h)
  assert.equal(pane.children.length, 1, "one line, not a card")
  assert.ok(hasClass(pane.children[0], "hint"), "the line is muted")
  assert.equal(textOf(pane), "No provider windows to analyse yet.")
  assert.equal(rateRequests(h).length, 0, "nothing to analyse means nothing is asked")

  h.renderSources({})
  await settle()
  assert.equal(modelRateSections(h).length, 0, "no stale card survives")
  assert.equal(textOf(efficiencyPane(h)), "No provider windows to analyse yet.")
})

test("unproven coverage hides the index but keeps the points and tokens", async () => {
  const hidden = ratesAnalysis({
    coverageProven: false, unseenShare: 0.2, unseenPoints: 4, eligiblePoints: 20,
    models: [{
      ...ratesAnalysis().models[0], index: null, band: null,
      suppressedReason: "Coverage unproven: 20% of eligible quota points had no usage records (limit 10%).",
    }],
  })
  const h = await renderHarness({ modelRatesFetch: async () => modelRatesPage(hidden) })
  const windows = [{ ...quotaWindow(h.clock, "Weekly", { percent: 40 }), name: "weekly" }]
  h.renderSources({ openai: sourceFixture(h.clock, { windows }) })
  await settle()

  h.selectView("efficiency")
  await settle()
  const section = modelRateSection(h)

  const text = textOf(section)
  assert.match(text, /Coverage unproven: 20% of eligible quota points had no usage records/)
  assert.match(text, /Indices hidden/)
  assert.doesNotMatch(text, /× API-equivalent/, "no index is rendered while coverage is unproven")
  assert.match(text, /30 pts/, "quota points still show")
  assert.match(text, /M non-cache tokens/, "the token columns still show")
})

test("the per-model API price comparison shows beside a gated index and never invents an unpriced value", async () => {
  const base = ratesAnalysis().models[0]
  const analysis = ratesAnalysis({
    models: [
      { ...base, model: "openai/gated", points: 35, days: 1, dollars: 3.45, pointsPerDollar: 10.145, index: null, band: null,
        suppressedReason: "Needs 20 points over 3 days; has 35 points on 1 day." },
      base,
      { ...base, model: "openai/unpriced", dollars: null, pointsPerDollar: null, pricedRecords: 0, unpricedRecords: 3, index: null, band: null,
        suppressedReason: "No frozen API price for some of its records; token counts only." },
    ],
  })
  const h = await renderHarness({ modelRatesFetch: async () => modelRatesPage(analysis) })
  const windows = [{ ...quotaWindow(h.clock, "Weekly", { percent: 40 }), name: "weekly" }]
  h.renderSources({ openai: sourceFixture(h.clock, { windows }) })
  await settle()
  h.selectView("efficiency")
  await settle()
  const section = modelRateSection(h)
  const rows = descendants(section).filter(node => node.tag === "tr" && node.parent?.tag === "tbody").map(textOf)
  const gated = rows.find(row => row.includes("openai/gated"))
  const passing = rows.find(row => row.includes("openai/gpt-6-luna"))
  const unpriced = rows.find(row => row.includes("openai/unpriced"))
  assert.match(gated, /Needs 20 points over 3 days; has 35 points on 1 day\./)
  assert.match(gated, /≈ 3[.,]45 USD/)
  assert.match(gated, /10[.,]15 pts \/ \$1/)
  assert.doesNotMatch(gated, /× API-equivalent/)
  assert.match(passing, /1[.,]6× API-equivalent ± 0[.,]18/)
  assert.match(passing, /≈ 4[.,]50 USD/)
  assert.match(passing, /6[.,]67 pts \/ \$1/)
  assert.match(unpriced, /No frozen API price for some of its records; token counts only\./)
  assert.doesNotMatch(unpriced, /USD|pts \/ \$1/)
  assert.match(textOf(section), /Pooled 4[.,]?16 quota points per \$1 API-equivalent/)
})

test("computed figures in the quota efficiency pane are rounded for display, never raw floats", async () => {
  const base = ratesAnalysis().models[0]
  const h = await renderHarness({ modelRatesFetch: async () => modelRatesPage(ratesAnalysis({
    models: [
      { ...base, model: "openai/floaty", points: 7.0000000000000036, days: 1, dollars: 3.456, pointsPerDollar: 10.2, index: 1.234, band: 0.187, suppressedReason: null },
      { ...base, model: "openai/third", points: 12.3456, days: 3, index: 1.1, band: 0.1, suppressedReason: null },
      { ...base, model: "openai/half", points: 7.5, days: 7, index: null, band: null,
        suppressedReason: "Needs 20 points over 3 days; has 7.0000000000000036 points on 1 day." },
    ],
  })) })
  h.renderSources({ openai: sourceFixture(h.clock, { windows: [{ ...quotaWindow(h.clock, "Weekly", { percent: 40 }), name: "weekly" }] }) })
  await settle()
  h.selectView("efficiency")
  await settle()
  const section = modelRateSection(h)
  const text = textOf(section)
  assert.match(text, /7 pts/, "a float artefact renders as the integer it is")
  assert.match(text, /7\.5 pts/, "a real decimal is kept")
  assert.match(text, /12\.3 pts/, "points carry one decimal at most")
  assert.doesNotMatch(text, /12\.35/)
  assert.doesNotMatch(text, /7\.0000/, "no long fraction reaches the pane")
  assert.match(text, /10\.2 pts \/ \$1/, "a rate shows two decimals at most, without a trailing zero")
  assert.doesNotMatch(text, /10\.20/)
  assert.match(text, /has 7 points on 1 day\./, "the gateway's gate sentence is rounded too")
  assert.doesNotMatch(text, /NaN|Infinity/)

  // A percentage keeps one decimal, and a point total that is not finite prints a dash.
  const wild = await renderHarness({ modelRatesFetch: async () => modelRatesPage(ratesAnalysis({
    coverageProven: false, unseenShare: 0.0371, mixedPointsExcluded: 5.250000000000001,
  })) })
  wild.renderSources({ openai: sourceFixture(wild.clock, { windows: [{ ...quotaWindow(wild.clock, "Weekly", { percent: 40 }), name: "weekly" }] }) })
  wild.selectView("efficiency")
  await settle()
  const wildSection = modelRateSection(wild)
  const wildText = textOf(wildSection)
  assert.match(wildText, /Coverage unproven: 3\.7% of eligible quota points had no matching usage records/)
  assert.match(wildText, /5\.3 points excluded as mixed/)
  assert.doesNotMatch(wildText, /NaN|Infinity/)

  // A share large enough to overflow its percentage is not finite any more: it prints a dash.
  const overflow = await renderHarness({ modelRatesFetch: async () => modelRatesPage(ratesAnalysis({ coverageProven: false, unseenShare: 1e307 })) })
  overflow.renderSources({ openai: sourceFixture(overflow.clock, { windows: [{ ...quotaWindow(overflow.clock, "Weekly", { percent: 40 }), name: "weekly" }] }) })
  overflow.selectView("efficiency")
  await settle()
  const overflowSection = modelRateSection(overflow)
  const overflowText = textOf(overflowSection)
  assert.match(overflowText, /Coverage unproven: —% of eligible quota points/)
  assert.doesNotMatch(overflowText, /NaN|Infinity/)
})

// --- Allocated dollars of a model's own monthly allowance ---------------------
const allocatedRow = (over = {}) => ({
  ...ratesAnalysis().models[0],
  model: "opencode-go/deepseek-v4.1-flash", providerID: "opencode-go", modelID: "deepseek-v4.1-flash",
  allocatedUSD: 4.5, allocatedExact: true, allocatedCapUSD: 100, allocatedCapSource: "catalog",
  ...over,
})
const uncappedRow = (over = {}) => ({
  ...ratesAnalysis().models[0],
  model: "openai/gpt-6-luna", providerID: "openai", modelID: "gpt-6-luna",
  allocatedUSD: null, allocatedExact: false, allocatedCapUSD: null, allocatedCapSource: null,
  ...over,
})
const headerCells = section => descendants(section).find(node => node.tag === "tr" && node.parent?.tag === "thead")
const bodyCells = section => descendants(section).filter(node => node.tag === "tr" && node.parent?.tag === "tbody")

test("the Allocated $ column shows cap-backed dollars and a dash without a cap", async () => {
  const analysis = ratesAnalysis({ windowName: "monthly", models: [allocatedRow(), uncappedRow()] })
  const h = await renderHarness({ modelRatesFetch: async () => modelRatesPage(analysis) })
  h.renderSources({ openai: sourceFixture(h.clock, { windows: [{ ...quotaWindow(h.clock, "Monthly", { percent: 40 }), name: "monthly" }] }) })
  await settle()
  h.selectView("efficiency")
  await settle()
  const section = modelRateSection(h)

  const headers = descendants(headerCells(section)).filter(node => node.tag === "th").map(node => node.textContent)
  assert.deepEqual(headers, ["Model", "Index", "Quota points", "API-equivalent $", "Allocated $", "Quota pts / $1", "Secondary rate"], "every column is kept in order")
  const rows = bodyCells(section)
  const capped = rows.find(row => textOf(row).includes("opencode-go/deepseek-v4.1-flash"))
  const uncapped = rows.find(row => textOf(row).includes("openai/gpt-6-luna"))
  assert.match(textOf(capped.children[4]), /≈ 4.50 USD.*Go catalog allowance/)
  assert.equal(textOf(uncapped.children[4]), "—", "a model without a cap keeps a dash, never a zero")
  const text = textOf(section)
  assert.match(text, /retrospective estimate using current monthly allowances/)
  assert.match(text, /not historical caps\. Manual allowances take precedence/)
  assert.doesNotMatch(text, /approximate/, "a window's only capped model needs no approximation note")
})

test("a shared window marks the points split as approximate in the caption", async () => {
  const analysis = ratesAnalysis({
    windowName: "weekly",
    models: [allocatedRow({ allocatedExact: false }), uncappedRow({ allocatedExact: false })],
  })
  const h = await renderHarness({ modelRatesFetch: async () => modelRatesPage(analysis) })
  h.renderSources({ openai: sourceFixture(h.clock, { windows: [{ ...quotaWindow(h.clock, "Weekly", { percent: 40 }), name: "weekly" }] }) })
  await settle()
  h.selectView("efficiency")
  await settle()
  const section = modelRateSection(h)
  assert.match(textOf(section), /The split between models sharing a window is approximate, following quota points\./)
})

test("the Allocated $ column is left out when no model in the window has a cap", async () => {
  const h = await renderHarness({ modelRatesFetch: async () => modelRatesPage(ratesAnalysis({ models: [uncappedRow()] })) })
  h.renderSources({ openai: sourceFixture(h.clock, { windows: [{ ...quotaWindow(h.clock, "Weekly", { percent: 40 }), name: "weekly" }] }) })
  await settle()
  h.selectView("efficiency")
  await settle()
  const section = modelRateSection(h)
  const headers = descendants(headerCells(section)).filter(node => node.tag === "th").map(node => node.textContent)
  assert.equal(headers.includes("Allocated $"), false, "no cap means no column")
  assert.doesNotMatch(textOf(section), /Allocated \$ is a retrospective/)
})

test("manual and catalog allowance sources are identified per row", async () => {
  const h = await renderHarness({ modelRatesFetch: async () => modelRatesPage(ratesAnalysis({ models: [
    allocatedRow(), allocatedRow({ model: "opencode-go/manual", allocatedCapSource: "config" }),
  ] })) })
  h.renderSources({ openai: sourceFixture(h.clock, { windows: [{ ...quotaWindow(h.clock), name: "monthly" }] }) })
  h.selectView("efficiency")
  await settle()
  const rows = bodyCells(modelRateSection(h))
  assert.match(textOf(rows[0].children[4]), /Go catalog allowance/)
  assert.match(textOf(rows[1].children[4]), /Manual allowance/)
})

test("saving changed allowances invalidates warm and in-flight efficiency results", async () => {
  const ctl = controlled()
  const h = await renderHarness({
    modelRatesFetch: ctl.handler,
    optionsFetch: async (_url, options) => ({ ok: true, json: async () => ({ revision: 2, writable: true, options: JSON.parse(options.body).options }) }),
  })
  const opts = { plans: {}, agents: {}, workTypes: {}, categories: {}, goAllowanceTier: "go" }
  h.eval(`saved=${JSON.stringify(opts)};revision=1;canWrite=true;show(saved)`)
  const source = { openai: sourceFixture(h.clock, { windows: [{ ...quotaWindow(h.clock), name: "monthly" }] }) }
  h.renderSources(source)
  h.selectView("efficiency")
  await settle()
  ctl.pages[0].resolve(modelRatesPage(ratesAnalysis({ models: [allocatedRow()] })))
  await settle()
  assert.match(textOf(modelRateSection(h)), /4.50 USD/)
  h.eval("draft.goAllowanceTier='go-plus'")
  await h.nodes.get("#apply-options").handlers.click()
  await settle()
  assert.equal(ctl.pages.length, 2, "a warm cache is replaced after saving")
  assert.doesNotMatch(textOf(modelRateSection(h)), /4.50 USD/)
  h.eval("delete draft.goAllowanceTier")
  await h.nodes.get("#apply-options").handlers.click()
  await settle()
  assert.equal(ctl.pages.length, 3, "clearing starts a fresh request")
  ctl.pages[1].resolve(modelRatesPage(ratesAnalysis({ models: [allocatedRow({ allocatedUSD: 7 })] })))
  await settle()
  assert.doesNotMatch(textOf(modelRateSection(h)), /7.00 USD/, "pre-save response cannot paint")
  ctl.pages[2].resolve(modelRatesPage(ratesAnalysis({ models: [allocatedRow({ allocatedUSD: 9 })] })))
  await settle()
  assert.match(textOf(modelRateSection(h)), /9.00 USD/)
  h.renderSources(source)
  await settle()
  assert.match(textOf(modelRateSection(h)), /9.00 USD/, "pre-save response did not restore the cache")
})

test("efficiency windows appear as they finish, two at a time, and repaints share the request", async () => {
  const ctl = controlled()
  const h = await renderHarness({ modelRatesFetch: ctl.handler })
  const windows = ["5h", "weekly", "monthly"].map(name => ({ ...quotaWindow(h.clock, name, { percent: 40 }), name }))
  const source = { openai: sourceFixture(h.clock, { windows }) }
  h.renderSources(source)
  h.selectView("efficiency")
  await settle()
  const text = () => textOf(modelRateSection(h))
  assert.equal(ctl.pages.length, 2, "only two analyses run at once")
  assert.match(text(), /This can take about a minute/)

  h.clock.now += 30000
  h.renderSources(source)
  await settle()
  assert.equal(ctl.pages.length, 2, "a repaint joins the requests under way")

  h.clock.now += 40000
  ctl.pages[0].resolve(modelRatesPage(ratesAnalysis({ windowName: "5h" })))
  await settle()
  assert.equal(ctl.pages.length, 3, "a finished request frees its place")
  assert.match(text(), /Pooled 4[.,]?16/, "the first window shows before the others")
  assert.equal(text().match(/waiting for its analysis/g).length, 2)

  ctl.pages[1].reject(new Error("offline"))
  ctl.pages[2].resolve({ ok: true, status: 200, json: async () => { throw new Error("bad body") } })
  await settle()
  assert.equal(text().match(/Quota efficiency unavailable\./g).length, 2, "failed windows say so")
  assert.doesNotMatch(text(), /waiting|about a minute/)

  h.renderSources(source)
  await settle()
  assert.equal(ctl.pages.length, 3, "a slow result is fresh from when it arrived")
  h.clock.now += 61000
  h.renderSources(source)
  await settle()
  assert.match(text(), /Pooled 4[.,]?16/, "the old figures stay while a refresh runs")
})

test("saved projections are labelled as earlier short-sample estimates", async () => {
  const page = await readFile(new URL("../web/index.html", import.meta.url), "utf8")
  assert.equal(page.split("text:'earlier short-sample estimate'").length - 1, 2, "both closed-window tables")
  assert.match(page, /Saved projection ≈ USD \$\{money\(value\)\}, an earlier short-sample estimate/)
})

test("held dollars show their own age and are never scaled by the newer percentage", async () => {
  const show = async (value, over = {}, history = {}) => {
    const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, history) })
    const heldAt = h.clock.now - 10 * MIN
    h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [
      quotaWindow(h.clock, "Daily", { percent: 2, apiValue: valueAt(heldAt, value), apiValueHeldFrom: heldAt, ...over }),
    ] }) })
    await settle()
    const row = rowFor(h, "src-a", "Daily")
    const role = name => roleNodes(row, name).map(textOf).join(" ")
    return { role, state: name => figureState(summaryOf(row), name).attributes[name] }
  }
  const measured = { measuredUSD: 9, measuredSince: T0 + HOUR, measuredComplete: true }
  const unpriced = { ...measured, projectionStatus: "unavailable", projectedFullUSD: null, reason: "Too short" }

  const held = await show(measured)
  assert.equal(held.state("data-current-state"), "measured")
  assert.equal(held.role("current-amount"), "USD 9")
  assert.equal(held.role("held-age"), "from an earlier reading, 10m ago")
  assert.match(held.role("held-note"), /from an earlier reading, 10m ago\. The latest reading shows lower usage/)
  assert.equal(held.role("projected-amount"), "USD 40", "the held reading's own projection, not 9 / 2% = 450")
  assert.equal(held.role("projected-note"), "Projection from an earlier reading, 10m ago · not measured.")

  const saved = await show(unpriced, {}, { savedEstimate: savedEstimateAt(T0 + 2 * HOUR - 10 * MIN) })
  assert.equal(saved.role("projected-amount"), "USD 61.7", "then the saved projection")
  const none = await show(unpriced)
  assert.equal(none.role("projected-amount"), "No projection")
  assert.match(none.role("projected-note"), /earlier reading than the percentage, so it is not projected/)

  const at = T0 + 2 * HOUR
  for (const [name, marker] of [["missing", undefined], ["another clock", at - 9 * MIN], ["not an integer", at - 10 * MIN + 0.5], ["text", String(at - 10 * MIN)]]) {
    const rejected = await show(measured, { apiValueHeldFrom: marker })
    assert.equal(rejected.state("data-current-state"), "unavailable", name)
    assert.match(rejected.role("current-reason"), /does not match the latest quota reading/, name)
    assert.equal(rejected.role("held-age"), "", name)
  }
  const future = await show(measured, { apiValue: valueAt(at + MIN, measured), apiValueHeldFrom: at + MIN })
  assert.equal(future.state("data-current-state"), "unavailable", "a later value is never held")
})

test("a saved measurement is scaled only when it was read with the current percentage", async () => {
  const show = async observedAt => {
    const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, { savedMeasurement: savedMeasurementAt(observedAt) }) })
    h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
    await settle()
    const row = rowFor(h, "src-a", "Daily")
    return ["current-amount", "projected-amount"].map(name => textOf(roleNodes(row, name)[0]))
  }
  assert.deepEqual(await show(T0 + 2 * HOUR), ["USD 4.2", "USD 10"], "same reading: 4.2 / 42%")
  assert.deepEqual(await show(T0 + 2 * HOUR - MIN), ["USD 4.2", "No projection"])
})
