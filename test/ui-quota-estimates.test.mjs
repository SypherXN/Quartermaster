import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { createContext, runInContext } from "node:vm"

// Runs web/index.html's inline script in a VM. The pane under test renders one tile per
// provider with one collapsed row per quota window; a row shows the current estimate and the
// average of its saved closed-window estimates, and expands to the chart. These checks assert
// that behaviour, not helper names.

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

async function renderHarness({ historyFetch, estimates = false } = {}) {
  const page = await readPage()
  const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script, "the page keeps exactly one inline script")

  const clock = { now: T0 + 2 * HOUR }
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.now])) }
    static now() { return clock.now }
  }
  const dom = createDom()
  // The static page ships with Usage selected and the Estimates panel hidden.
  dom.querySelector("#quota-panel-estimates").hidden = !estimates
  dom.querySelector("#quota-panel-usage").hidden = estimates

  const requests = []
  const context = createContext({
    document: dom,
    Date: FakeDate,
    fetch(url, options = {}) {
      const target = String(url)
      requests.push({ url: target, options })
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

const pane = harness => harness.nodes.get("#quota-estimates")
const tiles = harness => descendants(pane(harness)).filter(node => hasClass(node, "window-tile"))
const tileFor = (harness, providerID) => tiles(harness).find(node => node.attributes["data-provider"] === providerID)
const rows = harness => descendants(pane(harness)).filter(node => hasClass(node, "wh-row"))
const rowFor = (harness, sourceID, windowName) => rows(harness)
  .find(node => node.attributes["data-source"] === sourceID && node.attributes["data-window"] === windowName)
const summaryOf = row => row?.children.find(node => node.tag === "summary")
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

test("each collapsed row shows the current and average estimates, with zero and gaps kept honest", async () => {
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

  const saved = { ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }
  const gap = { ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectionStatus: "unavailable", projectedFullUSD: null, reason: "No pricing" }) }
  ctl.pages[0].resolve(okPage([saved, gap]))
  ctl.pages[1].resolve(okPage([{ ...closedRow(0), windowName: "Weekly", finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 30 }) }], "c2"))
  await settle()

  assert.equal(roleNodes(daily, "average-amount").length, 1, "the average is on the collapsed line")
  assert.match(textOf(roleNodes(daily, "average-amount")[0]), /USD 21\b/, "a gap is skipped, never counted as zero")
  assert.match(textOf(roleNodes(daily, "average-note")[0]), /1 of 2 loaded windows priced/)
  assert.match(textOf(daily), /1 of 2 loaded windows priced/, "the loaded share is visible without expanding")
  assert.doesNotMatch(textOf(roleNodes(daily, "average-amount")[0]), /10[.,]5/, "the gap never drags the mean down as zero")
  assert.equal(svgOf(daily) !== undefined, true, "the chart waits inside the row")
  assert.deepEqual(marksState(daily), ["saved", "none"])

  const weekly = rowFor(h, "src-a", "Weekly")
  assert.match(textOf(roleNodes(weekly, "average-amount")[0]), /USD 30\b/)
  assert.match(textOf(roleNodes(weekly, "average-note")[0]), /newer not loaded/, "partial history is clear collapsed")
  assert.ok(descendants(summaryOf(weekly)).includes(roleNodes(weekly, "average-amount")[0]), "the average lives in the collapsed summary")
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
  assert.match(textOf(tileFor(h, "fixture/prov")), /Fresh quota/)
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
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 76[.,]54/, "saved history is unaffected by current staleness")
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

test("a saved fallback fills the current slot when the live value has no measurement", async () => {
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
  assert.equal(figure.attributes["data-current-state"], "saved")
  assert.equal(figure.getAttribute("data-saved-partial"), "false")
  assert.equal(textOf(roleNodes(row, "current-amount")[0]), "USD 99.9")
  assert.match(textOf(summaryOf(row)), /Current/)
  assert.match(textOf(row), /Measured spend unavailable\. The full-window projection is in the details\./)
  assert.match(textOf(roleNodes(row, "saved-qualification")[0]), /last valid live projection/, "the saved projection is labelled in the body")
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 21\b/)
})

test("a saved estimate fills the current slot when no live estimate exists, never the average", async () => {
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
  assert.equal(figure.attributes["data-current-state"], "saved")
  assert.equal(figure.attributes["data-saved-partial"], "false")
  assert.match(textOf(summaryOf(row)), /Current/)
  assert.match(textOf(roleNodes(row, "saved-age")[0]), /^measured 10m ago$/, "the fallback is labelled current with its measurement age")
  assert.match(textOf(roleNodes(row, "current-amount")[0]), /USD 61[.,]7/)
  assert.match(textOf(roleNodes(row, "current-reason")[0]), /Not tracked yet/, "the reason the live slot is empty stays visible")
  assert.match(textOf(roleNodes(row, "saved-context")[0]), /Saved from the matched usage and quota observation at /)
  assert.match(textOf(roleNodes(row, "saved-qualification")[0]), /last valid live projection/)
  assert.match(textOf(row), /1 of 1 records priced/)
  assert.match(textOf(row), /It never includes the saved fallback/)
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 21\b/, "the average stays on closed-window estimates")
  assert.doesNotMatch(textOf(roleNodes(row, "average-amount")[0]), /61/)
  assert.match(textOf(roleNodes(row, "average-note")[0]), /1 saved window/)
})

test("a short saved sample is labelled and qualified in the expanded body", async () => {
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedEstimate: savedEstimateAt(T0 + HOUR, { partial: true, spanMs: 5 * MIN, quotaDeltaPercent: 2, projectedFullUSD: 61.7 }),
  }) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Daily")] }) })
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.equal(figureState(summaryOf(row), "data-current-state").attributes["data-current-state"], "saved")
  assert.equal(figureState(summaryOf(row), "data-current-state").attributes["data-saved-partial"], "true")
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
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 21\b/, "rows still load")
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
  assert.match(textOf(roleNodes(rowFor(h2, "src-a", "Daily"), "saved-age")[0]), /^measured 10m ago$/)
  moreButton(rowFor(h2, "src-a", "Daily")).handlers.click()
  ctl.pages[1].resolve(okPage([{ ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectedFullUSD: 32 }) }], null, { savedEstimate: bad }))
  await settle()
  const cleared = rowFor(h2, "src-a", "Daily")
  assert.equal(figureState(summaryOf(cleared), "data-current-state").attributes["data-current-state"], "unavailable", "a malformed field clears the cached fallback")
  assert.doesNotMatch(textOf(summaryOf(cleared)), /Historical/)
  assert.match(textOf(roleNodes(cleared, "average-amount")[0]), /USD 26[.,]5/, "the page's history still merges")
})

test("a successful page without a fallback drops it, and the TTL refresh is not blocked by unloaded windows", async () => {
  const ctl = controlled()
  const h = await renderHarness({ estimates: true, historyFetch: ctl.handler })
  const windows = [quotaWindow(h.clock, "Daily")]
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  const first = { ...closedRow(0), finalEstimate: finalAt(closedRow(0), { projectedFullUSD: 21 }) }
  const second = { ...closedRow(1), finalEstimate: finalAt(closedRow(1), { projectedFullUSD: 32 }) }
  ctl.pages[0].resolve(okPage([first], "c1", { savedEstimate: savedEstimateAt(h.clock.now - 10 * MIN, { projectedFullUSD: 61.7 }) }))
  await settle()
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "saved-age")[0]), /^measured 10m ago$/)
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "saved-age")[0]), /^measured 10m ago$/, "a repaint keeps the loaded fallback")
  assert.equal(ctl.pages.length, 1, "a repaint inside the cache window asks for nothing")

  // The next page reports no eligible fallback, so the cached one is dropped.
  moreButton(rowFor(h, "src-a", "Daily")).handlers.click()
  ctl.pages[1].resolve(okPage([first, second], "c2"))
  await settle()
  const dropped = rowFor(h, "src-a", "Daily")
  assert.equal(figureState(summaryOf(dropped), "data-current-state").attributes["data-current-state"], "unavailable")
  assert.doesNotMatch(textOf(summaryOf(dropped)), /Historical/)
  assert.match(textOf(roleNodes(dropped, "average-note")[0]), /newer not loaded/, "the unloaded newer windows stay unloaded")

  // A normal TTL refresh re-reads the loaded tail page even though newer windows remain.
  h.clock.now += 61 * 1000
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.equal(ctl.pages.length, 3, "the TTL refresh is not blocked by an unloaded newer page")
  assert.equal(new URL(ctl.pages[2].url, "http://local").searchParams.get("cursor"), "c1", "the refresh re-reads the loaded tail, not the next page")
  ctl.pages[2].resolve(okPage([first, second], "c2", { savedEstimate: savedEstimateAt(h.clock.now - 10 * MIN, { projectedFullUSD: 62.8 }) }))
  await settle()
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "saved-age")[0]), /^measured 10m ago$/, "the refresh restores a new fallback")
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "current-amount")[0]), /USD 62[.,]8/)

  // A later refresh that reports none clears it again, so a cached fallback cannot outlive the head.
  h.clock.now += 61 * 1000
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows }) })
  await settle()
  assert.equal(ctl.pages.length, 4)
  ctl.pages[3].resolve(okPage([first, second], "c2"))
  await settle()
  assert.doesNotMatch(textOf(summaryOf(rowFor(h, "src-a", "Daily"))), /Historical/)
})

test("a fallback from before the window's reset deadline is not shown after it", async () => {
  const at = T0 + 2 * HOUR
  const stale = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedEstimate: savedEstimateAt(at - 10 * MIN, { partial: false }),
  }) })
  stale.renderSources({ "fixture/prov": sourceFixture(stale.clock, { windows: [quotaWindow(stale.clock, "Daily", { resetsAt: at - 2 * MIN })] }) })
  await settle()
  const old = rowFor(stale, "src-a", "Daily")
  assert.equal(figureState(summaryOf(old), "data-current-state").attributes["data-current-state"], "unavailable", "a pre-reset fallback is hidden")
  assert.doesNotMatch(textOf(summaryOf(old)), /Historical/)

  const current = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedEstimate: savedEstimateAt(at - MIN, { partial: false }),
  }) })
  current.renderSources({ "fixture/prov": sourceFixture(current.clock, { windows: [quotaWindow(current.clock, "Daily", { resetsAt: at - 2 * MIN })] }) })
  await settle()
  assert.match(textOf(roleNodes(rowFor(current, "src-a", "Daily"), "saved-age")[0]), /^measured 1m ago$/, "an observation after the reset belongs to the new instance")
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
  assert.match(label, /^Saved estimates for Daily on src-a: 1 of 4 loaded closed windows have an estimate/)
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
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 76[.,]54/, "the collapsed average counts only saved estimates")
  assert.match(textOf(roleNodes(row, "average-note")[0]), /1 of 4 loaded windows priced/)
  const rowText = textOf(row)
  assert.equal((rowText.match(/≈ USD/g) || []).length, 1, "exactly one saved amount")
  assert.match(rowText, /Closed windows, oldest first \(4\)/)
  assert.doesNotMatch(rowText, /87[.,]65|99[.,]99|98[.,]76|12[.,]34|USD 55|999|PRIVATE_BOUNDARY/, "no observed subtotal, maxed snapshot, raw point or private field reaches the pane")
  const ledgerRows = descendants(tableOf(row)).filter(node => node.tag === "tr").filter(node => node.parent?.tag === "tbody")
  assert.equal(ledgerRows.length, 4)
  assert.match(textOf(ledgerRows[1].children[3]), /Too little history/, "an unavailable window keeps its truthful reason in details")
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
  assert.match(textOf(roleNodes(allRow, "average-amount")[0]), /No estimate/)
  assert.match(textOf(roleNodes(allRow, "average-note")[0]), /No estimate in 2 loaded windows/)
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
  assert.match(textOf(emptyRow), /No closed window saved yet\. An estimate is saved here when a Daily window closes\./)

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
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 21/)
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

test("pagination is explicit, deduplicated and keeps pages oldest first", async () => {
  const ctl = controlled()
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
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 21\b/)
  assert.match(textOf(roleNodes(row, "average-note")[0]), /1 saved window · newer not loaded/)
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
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 26[.,]5/, "the collapsed average grows with the loaded page")
  assert.match(textOf(roleNodes(row, "average-note")[0]), /2 saved windows/)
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
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 21\b/, "a rejected page leaves the average alone")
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
  assert.match(textOf(roleNodes(rowFor(h, "src-a", "Daily"), "average-amount")[0]), /USD 21/)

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
  assert.match(plot.attributes["aria-label"], /Saved estimates chart for Daily\. Use the left and right arrow keys/)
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
  assert.equal((page.match(/id="quota-tab-/g) || []).length, 2, "exactly two quota tabs")
  assert.match(page, /id="quota-tab-usage" aria-selected="true" aria-controls="quota-panel-usage" tabindex="0"/)
  assert.match(page, /id="quota-tab-estimates" aria-selected="false" aria-controls="quota-panel-estimates" tabindex="-1"/)
  assert.match(page, /id="quota-panel-estimates" role="tabpanel" aria-labelledby="quota-tab-estimates" tabindex="-1" hidden/)

  const h = await renderHarness()
  h.selectView("usage")
  assert.equal(h.nodes.get("#quota-panel-estimates").hidden, true)
  assert.equal(h.nodes.get("#quota-panel-usage").hidden, false)
  const usageTab = h.nodes.get("#quota-tab-usage")
  const estimatesTab = h.nodes.get("#quota-tab-estimates")
  assert.ok(usageTab && estimatesTab, "both tabs are wired at init")
  estimatesTab.handlers.click()
  assert.equal(estimatesTab.attributes["aria-selected"], "true")
  assert.equal(usageTab.attributes["aria-selected"], "false")
  assert.equal(h.nodes.get("#quota-panel-estimates").hidden, false)
  assert.equal(h.nodes.get("#quota-panel-usage").hidden, true)
  assert.equal(estimatesTab.tabIndex, 0)
  assert.equal(usageTab.tabIndex, -1)
  estimatesTab.handlers.keydown({ key: "ArrowLeft", preventDefault() {} })
  assert.equal(usageTab.attributes["aria-selected"], "true")
  assert.equal(h.nodes.get("#quota-panel-usage").hidden, false)
  assert.equal(usageTab.tabIndex, 0)

  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock)] }) })
  const usage = h.text("#quota-providers")
  assert.match(usage, /Daily 42% used/)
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

test("the pane notes state the retention, non-billed and non-additive limits", async () => {
  const page = await readPage()
  const panel = page.slice(page.indexOf('id="quota-panel-estimates"'), page.indexOf('id="quota-estimates"'))
  assert.match(panel, /informational only/)
  assert.match(panel, /not a bill/)
  assert.match(panel, /never add their measured spend together/)
  assert.match(panel, /not limited to 90 days/)
  assert.match(panel, /shown as a gap, never as zero/)
  assert.match(panel, /API-price equivalents/)
  assert.match(panel, /no historical backfill/)
  assert.doesNotMatch(panel, /Past windows|over the last 7 window lengths/, "obsolete observation-chart wording is gone")
})


test("measured spend is the headline, the projection moves to the body, and the average uses closed measurements", async () => {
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
  assert.doesNotMatch(textOf(summaryOf(row)), /9[.,]29/, "the projection is not the collapsed figure")
  assert.match(textOf(roleNodes(row, "measured-age")[0]), /^since 2h ago$/)
  assert.match(textOf(row), /Projection \(full window, not measured\): USD 9[.,]29/, "the projection is labelled in the body")

  const measuredRow = (index, usd) => ({
    ...closedRow(index), windowName: "5h",
    measured: { usd, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: true, since: T0 + index * 4 * HOUR - MIN, through: T0 + index * 4 * HOUR },
    finalEstimate: finalAt(closedRow(index), { projectedFullUSD: 999 }),
  })
  ctl.pages[0].resolve(okPage([measuredRow(0, 10), measuredRow(1, 20)]))
  await settle()
  assert.match(textOf(roleNodes(row, "average-amount")[0]), /USD 15\b/, "the average is the mean measured spend")
  assert.match(textOf(roleNodes(row, "average-note")[0]), /2 measured windows/)
  assert.equal(svgOf(row).attributes["aria-label"].startsWith("Measured spend for 5h on src-a: 2 of 2"), true)
  assert.deepEqual(marksState(row), ["measured", "measured"])
  assert.doesNotMatch(textOf(roleNodes(row, "average-amount")[0]), /999/, "a saved projection is never the measured amount")
})

test("a saved measurement fills the current slot and a malformed one drops back to the projection", async () => {
  const h = await renderHarness({ estimates: true, historyFetch: async () => okPage([], null, {
    savedEstimate: savedEstimateAt(T0 + 2 * HOUR - MIN, {
      partial: false, measuredUSD: 4.2, measuredSince: T0 + 2 * HOUR - 30 * MIN, measuredComplete: false,
    }),
  }) })
  h.renderSources({ "fixture/prov": sourceFixture(h.clock, { windows: [quotaWindow(h.clock, "Daily")] }) })
  await settle()
  const row = rowFor(h, "src-a", "Daily")
  assert.equal(figureState(summaryOf(row), "data-current-state").attributes["data-current-state"], "saved")
  assert.equal(figureState(summaryOf(row), "data-current-state").attributes["data-measured-complete"], "false")
  assert.match(textOf(roleNodes(row, "current-amount")[0]), /USD 4[.,]2/)
  assert.match(textOf(roleNodes(row, "saved-age")[0]), /^since 30m ago$/)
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
