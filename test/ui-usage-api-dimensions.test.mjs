import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { createContext, runInContext } from "node:vm"

const readPage = () => readFile(new URL("../web/index.html", import.meta.url), "utf8")
const textOf = (node) => [node.textContent, node.value, ...node.children.map(textOf)].filter(Boolean).join(" ")
const collect = (node, out = []) => { for (const c of node?.children ?? []) { out.push(c); collect(c, out) } return out }

async function dimsHarness(globals = {}) {
  const page = await readPage()
  const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  let fetchCalls = 0
  const nodes = new Map()
  const node = (key) => ({
    key, children: [], textContent: "", value: "", disabled: false, type: "",
    attributes: {}, handlers: {}, dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(name, value) { this.attributes[name] = value },
    getAttribute(name) { return this.attributes[name] ?? null },
    hasAttribute(name) { return name in this.attributes },
    removeAttribute(name) { delete this.attributes[name] },
    focus() {}, closest() { return null },
    append(...kids) { this.children.push(...kids) },
    replaceChildren(...kids) { this.children = kids },
    addEventListener(type, callback) { this.handlers[type] = callback },
  })
  const doc = {
    createElement: () => node("fresh-" + Math.random()),
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, node(selector))
      return nodes.get(selector)
    },
    querySelectorAll() { return [] },
    getElementById(id) { return this.querySelector(`#${id}`) },
    title: "", visibilityState: "hidden", addEventListener() {},
  }
  const context = createContext({
    document: doc,
    fetch: () => { fetchCalls++; return new Promise(() => {}) },
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval() { return 0 }, clearInterval() {},
    location: { hash: "" },
    window: { location: { hash: "" }, addEventListener() {} },
    ...globals,
  })
  runInContext(script, context)
  return {
    page, context, nodes,
    render: (data) => runInContext(`renderDashboard(${JSON.stringify({ projectID: "fixture", generatedAt: Date.now(), cooldowns: [], ...data })})`, context),
    text: (selector) => textOf(nodes.get(selector)),
    eval: (expression) => runInContext(expression, context),
    fetchCalls: () => fetchCalls,
  }
}

// Backend-exact ApiComponentCost; helpers on the page whitelist and display it verbatim.
const componentCost = (over = {}) => ({
  currency: "USD", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0,
  pricedRecords: 2, unpricedRecords: 1, cacheUnpricedRecords: 0, partialRecords: 1,
  ...over,
})
const apiEquivalent = (over = {}) => ({
  currencies: [{ currency: "USD", estimatedAmount: 9.99, source: "catalog" }],
  pricedRecords: 20, unpricedRecords: 10, cacheUnpricedRecords: 3, partialRecords: 1,
  unknownTokenRecords: 4, complete: false,
  pricing: "recorded-api-price", scope: "selected-range-with-older-cumulative",
  retainedUSD: 3.54, archivedUSD: 6.45, archivedRecords: 20, legacyUnknownRecords: 2,
  ...over,
})

const dims = (over = {}) => ({
  apiVersion: 1, status: "ok", generatedAt: Date.now(),
  totals: { records: 10, observedTokens: 300, partialTokenRecords: 0, unknownTokenRecords: 4 },
  costs: { currencies: [{ currency: "USD", estimatedAmount: 20, source: "catalog" }], pricedRecords: 9, unpricedRecords: 1 },
  apiEquivalent: apiEquivalent(),
  dimensions: { items: [
    { dimension: "provider", value: "prov/a", records: 3, observedTokens: 90, cacheHitRate: 0.5, hostCostUSD: 2.5, apiCosts: componentCost({ total: 1.25 }) },
    { dimension: "provider", value: "prov/b", records: 3, observedTokens: 60, hostCostUSD: 4.5, apiCosts: componentCost({ total: 0.75 }) },
  ] },
  projects: { items: [{ projectID: "p1", projectName: "Alpha", sessions: 2, records: 3, observedTokens: 50, lastObservedAt: Date.now(), apiCosts: componentCost({ total: 3 }) }],
    apiCosts: componentCost({ total: 12, pricedRecords: 5, unpricedRecords: 1, partialRecords: 1 }) },
  agentAttribution: {
    dimensions: { items: [{ agentID: "root", sessions: 1, records: 3, prompts: 2, observedTokens: 40, trackedTokens: 20, apiCosts: componentCost({ total: 0.5 }) }] },
    unattributed: { records: 1, observedTokens: 5, apiCosts: componentCost({ total: 0.25 }) },
    apiCosts: componentCost({ total: 1.3, pricedRecords: 3, unpricedRecords: 1, partialRecords: 1 }),
  },
  directUsage: {
    records: 2, observedTokens: 30, complete: false,
    apiCosts: componentCost({ total: 4, pricedRecords: 2, unpricedRecords: 0, partialRecords: 0 }),
    dimensions: { items: [
      { pluginName: "grep", pluginID: "grep@1", providerID: "prov/a", modelID: "m1", records: 1, observedTokens: 10, apiCosts: componentCost({ total: 2.5, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0 }) },
      { pluginName: "grep", pluginID: "other@2", providerID: "prov/b", modelID: "m2", records: 1, observedTokens: 20, apiCosts: componentCost({ total: 7, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0 }) },
    ] },
  },
  ...over,
})

test("providers tab: per-provider API column beside Host cost; whole-ledger stat distinct from row values", async () => {
  const h = await dimsHarness()
  h.render(dims())
  const text = h.text("#providers-table")
  assert.match(text, /API equiv\./)
  assert.match(text, /1\.25 USD/, "prov/a row shows its own api cost")
  assert.match(text, /0\.75 USD/, "prov/b row shows its own api cost")
  assert.match(text, /2\.50 USD/, "host cost column untouched")
  assert.doesNotMatch(text, /12\.5|whole ledger/i)
  const stats = h.text("#providers-stats")
  assert.match(stats, /API equivalent/)
  assert.match(stats, /≈ 9\.99 USD/, "stat is the backend whole-ledger total, not a row sum")
  assert.match(stats, /Host steps incl\. unattributed · excludes plugin calls · all history · not a bill/)
  assert.doesNotMatch(stats, /whole ledger/i)
})

test("agents tab: rows and unattributed row carry apiCosts; stat is agentAttribution.apiCosts, not a row sum", async () => {
  const h = await dimsHarness()
  h.render(dims())
  const text = h.text("#agents-table")
  assert.match(text, /API equiv\./)
  assert.match(text, /root 1 3 2 40 10 0\.50 USD/, "root agent row divides trackedTokens (20), not full observedTokens (40)")
  assert.match(text, /unattributed — 1 — 5 — 0\.25 USD/, "unattributed row keeps its own API cost when prompts are missing")
  const agentHeaders = collect(h.nodes.get("#agents-table")).filter(node => node.attributes?.scope === "col")
  assert.match(agentHeaders[3]?.attributes.title ?? "", /retained live-delivered user prompts.*90 days \/ 10k per project.*reused subagent.*shown usage rows.*pre-tracking, unobserved, and ambiguous-agent deliveries are excluded/i, "agents Turns header explains retained delivered-turn semantics and ambiguous-agent exclusion")
  assert.match(agentHeaders[5]?.attributes.title ?? "", /retained live-delivered user prompt.*90 days \/ 10k per project.*reused subagent.*shown rows.*completion time to the latest known turn, not exact linkage.*pre-tracking, unobserved, and ambiguous-agent turns excluded.*— means unavailable/i, "agents Tok/turn header explains delivered-turn estimation and exclusions")
  assert.doesNotMatch(agentHeaders[5]?.attributes.title ?? "", /measured zero/i, "parent agent Tok/turn renders — for 0 tracked tokens and must not claim measured zero")
  const stats = h.text("#agents-stats")
  assert.match(stats, /≈ 1\.30 USD/, "stat is the backend section aggregate (rows incl. unattributed sum to 0.75)")
  assert.match(stats, /Host steps incl\. unattributed · excludes plugin calls · all history · not a bill/)
  assert.doesNotMatch(stats, /9\.99/, "agents no longer reuse the whole-ledger apiEquivalent total")
})

test("expanded agent models share the agent's tracked turn count without using historical token totals", async () => {
  const h = await dimsHarness()
  const models = [
    { providerID: "prov", modelID: "first", records: 7, observedTokens: 400, trackedTokens: 20 },
    { providerID: "prov", modelID: "second", records: 2, observedTokens: 200, trackedTokens: 50 },
    { providerID: "prov", modelID: "legacy", records: 3, observedTokens: 100 },
    { providerID: "prov", modelID: "unknown", records: 1, observedTokens: 0 },
    { providerID: "prov", modelID: "zero", records: 1, observedTokens: 0, trackedTokens: 0 },
  ]
  const render = prompts => h.render(dims({
    agentAttribution: { dimensions: { items: [
      { agentID: "root", sessions: 1, records: 14, prompts, observedTokens: 700, trackedTokens: 70, models },
    ] } },
  }))
  const tree = () => collect(h.nodes.get("#agents-table"))
  const detail = () => tree().find(node => node.attributes.class === "project-detail")
  render(4)
  assert.equal(detail(), undefined)
  const row = tree().find(node => node.attributes.role === "button")
  assert.equal(row.attributes["aria-expanded"], "false")
  row.handlers.keydown({ key: "Enter", preventDefault() {} })
  assert.equal(tree().find(node => node.attributes.role === "button").attributes["aria-expanded"], "true")
  const [caption, head, body] = detail().children[1].children
  assert.deepEqual(head.children[0].children.map(textOf), ["Model", "Steps", "Tokens", "Est. tok/agent turn", "Share of agent"])
  assert.ok(head.children[0].children.every(cell => cell.attributes.scope === "col"))
  const captionText = textOf(caption)
  assert.match(captionText, /all agent turns.*retained live-delivered prompts.*90 days \/ 10k per project.*reused-subagent and zero-step deliveries.*not steps, retries, or per-model turns/i)
  assert.match(captionText, /completion time to the latest turn, not exact linkage.*pre-tracking, unobserved, and ambiguous-agent turns excluded/i)
  assert.match(captionText, /— means unavailable; 0 is measured zero/)
  assert.ok(captionText.length <= 420, `expanded agent-models caption stays concise (${captionText.length} chars)`)
  assert.deepEqual(body.children.map(row => row.children.slice(0, 4).map(textOf)), [
    ["prov/first", "7", "400", "5"],
    ["prov/second", "2", "200", "12.5"],
    ["prov/legacy", "3", "100", "—"],
    ["prov/unknown", "1", "0", "—"],
    ["prov/zero", "1", "0", "0"],
  ])
  assert.deepEqual(textOf(detail()).match(/Tracked turns: \S+/g), ["Tracked turns: 4"])

  for (const [prompts, shown] of [[0, "0"], [undefined, "—"], [1.5, "—"]]) {
    render(prompts)
    assert.match(textOf(detail().children[0]), new RegExp(`Tracked turns: ${shown}`))
    assert.ok(detail().children[1].children[2].children.every(row => textOf(row.children[3]) === "—"))
  }
  render(4000)
  assert.equal(textOf(detail().children[1].children[2].children[0].children[3]), "<0.01")
})

test("projects tab: per-project api cost with coverage; stat is projects.apiCosts host-only, footnote has a total", async () => {
  const h = await dimsHarness()
  h.render(dims())
  runInContext('expandedProjects.add("p1");paintOverview()', h.context)
  const text = h.text("#projects-table")
  assert.match(text, /API equiv\./)
  assert.match(text, /3\.00 USD/, "per-project api cost total")
  assert.match(text, /2 of 3 steps priced at recorded API prices/, "per-project coverage")
  const stats = h.text("#projects-stats")
  assert.match(stats, /API equivalent/)
  assert.match(stats, /≈ 12\.00 USD/, "stat is projects.apiCosts, not the visible-row sum of 3.00")
  assert.match(stats, /Host steps incl\. unattributed · excludes plugin calls · all history · 5 of 6 steps priced · not a bill/)
  assert.match(text, /host-usage recorded-price subtotal/, "footnote names the total instead of denying one")
  assert.doesNotMatch(text, /sits on the Models measures table/)
})

test("session details show turns and a Tok/turn ratio from tracked tokens only", async () => {
  const h = await dimsHarness()
  const block = h.eval(`
    currentReport = { sessions: { items: [
      { projectID: 'p1', sessionKey: 'new', messages: 7, prompts: 3, observedTokens: 400, trackedTokens: 120 },
      { projectID: 'p1', sessionKey: 'old', messages: 7, observedTokens: 400 },
      { projectID: 'p1', sessionKey: 'zeroTurns', messages: 7, prompts: 0, observedTokens: 400, trackedTokens: 120 },
      { projectID: 'p1', sessionKey: 'untracked', messages: 7, prompts: 3, observedTokens: 400, trackedTokens: 0 },
      { projectID: 'p1', sessionKey: 'invalid', messages: 7, prompts: Infinity, observedTokens: 400, trackedTokens: 120 },
    ] } }
    sessionBlock('project', 'p1')
  `)
  const [head, body] = block.children[1].children
  assert.deepEqual(head.children[0].children.map(textOf),
    ["Session", "Messages", "Turns (root)", "Tokens", "Tok/turn (root)", "Cache hit", "Context", "Child tokens", "Cache write", "Last seen"])
  const sessionTurnsTitle = head.children[0].children[2].attributes.title ?? ""
  const sessionRatioTitle = head.children[0].children[4].attributes.title ?? ""
  assert.match(sessionTurnsTitle, /retained live-delivered user prompts.*90 days \/ 10k per project.*unknown-agent deliveries on shown sessions.*pre-tracking and unobserved deliveries are excluded/i, "session Turns header explains retained deliveries and includes unknown-agent turns")
  assert.doesNotMatch(sessionTurnsTitle, /ambiguous/i, "session Turns header must not claim ambiguous-agent turns are excluded")
  assert.match(sessionRatioTitle, /retained live-delivered user prompt.*90 days \/ 10k per project.*unknown-agent deliveries on shown sessions.*completion time to the latest known turn, not exact linkage.*pre-tracking and unobserved deliveries excluded.*— means unavailable/i, "session Tok/turn header explains estimation and retention limits")
  assert.doesNotMatch(sessionRatioTitle, /ambiguous|measured zero/i, "session Tok/turn must not claim ambiguous-agent exclusion or measured zero")
  assert.deepEqual(body.children.map(row => row.children.slice(1, 5).map(textOf)),
    [["7", "3", "400", "40"], ["7", "—", "400", "—"], ["7", "0", "400", "—"], ["7", "3", "400", "—"], ["7", "—", "400", "—"]])
  assert.doesNotMatch(textOf(body.children[0]), /133\b/, "full-history observedTokens never feeds the ratio")
})

test("plugins tab: section aggregate stat labeled self-reported and separate; rows keep own apiCosts by plugin id", async () => {
  const h = await dimsHarness()
  h.render(dims())
  const stats = h.text("#plugins-stats")
  assert.match(stats, /API equivalent/)
  assert.match(stats, /≈ 4\.00 USD/, "stat is directUsage.apiCosts, not a row merge")
  assert.match(stats, /Self-reported plugin calls · recorded API prices · not part of the host total/)
  const text = h.text("#overview-direct")
  assert.match(text, /2\.50 USD/, "grep@1 row keeps its own cost")
  assert.match(text, /7\.00 USD/, "same-named other@2 row is not merged with grep@1")
  assert.match(text, /API equiv\./)
})

test("zero priced, missing and malformed apiCosts render — without breaking ordinary tokens/costs", async () => {
  const h = await dimsHarness()
  h.render(dims({
    dimensions: { items: [
      { dimension: "provider", value: "prov/zero", records: 1, observedTokens: 10, apiCosts: componentCost({ pricedRecords: 0, unpricedRecords: 3, total: 0 }) },
      { dimension: "provider", value: "prov/none", records: 1, observedTokens: 10, hostCostUSD: 1 },
      { dimension: "provider", value: "prov/bad", records: 1, observedTokens: 10, apiCosts: { currency: "EUR", total: 9, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, cacheUnpricedRecords: 0 } },
    ] },
    projects: { items: [] }, agentAttribution: { dimensions: { items: [] }, unattributed: { records: 0, observedTokens: 0 } },
    directUsage: { records: 0, observedTokens: 0 },
  }))
  const text = h.text("#providers-table")
  assert.match(text, /1\.00 USD/, "ordinary host cost survives malformed neighbors")
  const apiSlice = text.slice(text.indexOf("API equiv."))
  assert.doesNotMatch(apiSlice, /9\.00 USD/, "malformed block never renders")
  assert.match(text, /—/)
})

test("range totals come from backend aggregates incl. archived clock, never client sums", async () => {
  const h = await dimsHarness()
  h.render(dims({ apiEquivalent: apiEquivalent({ archivedUSD: null, archivedRecords: 0, scope: "retained-raw-records", currencies: [{ currency: "USD", estimatedAmount: 3.54 }], retainedUSD: 3.54 }) }))
  const stats = h.text("#providers-stats")
  assert.match(stats, /≈ 3\.54 USD/, "dated range total is the retained subtotal only")
  assert.doesNotMatch(stats, /9\.99|6\.45/)
})

test("missing projects/agentAttribution section aggregates render — while rows and ordinary costs stay", async () => {
  const h = await dimsHarness()
  h.render(dims({
    projects: { items: [{ projectID: "p1", projectName: "Alpha", sessions: 1, records: 1, observedTokens: 10, lastObservedAt: Date.now() }] },
    agentAttribution: { dimensions: { items: [{ agentID: "root", sessions: 1, records: 1, observedTokens: 10 }] }, unattributed: { records: 0, observedTokens: 0 } },
  }))
  const projStats = h.text("#projects-stats")
  assert.match(projStats, /API equivalent/)
  assert.match(projStats, /—/, "no projects.apiCosts → unknown, never 0.00")
  assert.match(projStats, /recorded API prices not reported/)
  assert.match(h.text("#projects-table"), /10/, "ordinary project rows survive")
  const agentStats = h.text("#agents-stats")
  assert.match(agentStats, /API equivalent/)
  assert.match(agentStats, /—/, "no agentAttribution.apiCosts → unknown, never 0.00")
  assert.doesNotMatch(agentStats, /≈/)
  assert.match(h.text("#agents-table"), /10/, "ordinary agent rows survive")
})

test("switching to an empty range clears stale API totals from projects and agents stats", async () => {
  const h = await dimsHarness()
  h.render(dims())
  assert.match(h.text("#projects-stats"), /≈ 12\.00 USD/)
  assert.match(h.text("#agents-stats"), /≈ 1\.30 USD/)
  h.render(dims({
    projects: { items: [] },
    agentAttribution: { dimensions: { items: [] }, unattributed: { records: 0, observedTokens: 0 } },
  }))
  assert.doesNotMatch(h.text("#projects-stats"), /12\.00|≈/, "projects stats cleared with its table")
  assert.doesNotMatch(h.text("#agents-stats"), /1\.30|≈/, "agents stats cleared with its table")
  assert.match(h.text("#projects-table"), /No projects in this range/)
  assert.match(h.text("#agents-table"), /No agents in this range/)
})

test("agents range with only unattributed usage still renders its row and the API stat", async () => {
  const h = await dimsHarness()
  h.render(dims({
    agentAttribution: {
      dimensions: { items: [] },
      unattributed: { records: 3, observedTokens: 15, sessions: 1, lastObservedAt: Date.now(), apiCosts: componentCost({ total: 0.4 }) },
      apiCosts: componentCost({ total: 0.4, pricedRecords: 2, unpricedRecords: 1, partialRecords: 1 }),
    },
  }))
  const text = h.text("#agents-table")
  assert.doesNotMatch(text, /No agents in this range/)
  assert.match(text, /unattributed/)
  assert.match(text, /0\.40 USD/, "the unattributed row keeps its own api cost")
  assert.match(text, /No named agents in this range/, "foot explains there were no named rows")
  const stats = h.text("#agents-stats")
  assert.match(stats, /≈ 0\.40 USD/, "API stat renders from agentAttribution.apiCosts")
  assert.match(stats, /Host steps incl\. unattributed · excludes plugin calls · all history · not a bill/)
})

test("Models cost summary keeps currencies separate and compares matching totals only", async () => {
  const h = await dimsHarness()
  const usd = { currency: "USD", estimatedAmount: 11, estimatedCacheReadSavings: 2, cacheSavingsRecords: 3 }
  const eur = { currency: "EUR", estimatedAmount: 17, estimatedCacheReadSavings: 4, cacheSavingsRecords: 5 }
  const renderCosts = (currencies) => {
    const costs = { currencies, hostReported: { amount: 6, currency: "USD" }, pricedRecords: 8, unpricedRecords: 1, cacheUnpricedRecords: 2 }
    h.eval(`currentReport = ${JSON.stringify({ costs })}; paintModelsCost()`)
    return h.text("#models-cost")
  }
  const mixed = renderCosts([usd, eur])
  assert.match(mixed, /Estimated total 11\.00 USD; 17\.00 EUR/)
  assert.match(mixed, /Cache-read savings 2\.00 USD · 3 steps priced below input; 4\.00 EUR · 5 steps priced below input/)
  assert.match(mixed, /Estimate minus host —/)
  assert.match(mixed, /Steps with unpriced cache usage\s+2/)
  assert.match(renderCosts([eur]), /Estimate minus host —/)
  assert.match(renderCosts([usd]), /Estimate minus host —/, "an unpriced step means the totals cover different steps")
  assert.match(renderCosts([{ ...usd, estimatedAmount: 0 }]), /Estimated total 0\.00 USD/)
  assert.match(renderCosts([]), /Estimated total —/)
})

test("Models cost summary labels subscription fallback separately and lists unpriced models", async () => {
  const h = await dimsHarness()
  const base = { currencies: [{ currency: "USD", estimatedAmount: 4 }], pricedRecords: 2, unpricedRecords: 3 }
  const render = (extra) => {
    h.eval(`currentReport = ${JSON.stringify({ costs: { ...base, ...extra } })}; paintModelsCost()`)
    return h.text("#models-cost")
  }
  const text = render({
    apiEquivalentFallback: { basis: "api-equivalent-not-plan-cost", currency: "USD", pricedRecords: 2, pricedTokens: 300, estimatedAmount: 1.5,
      models: [{ providerID: "sub", modelID: "big", source: "api-equivalent", reason: "subscription", currency: "USD", records: 2, tokens: 300, estimatedAmount: 1.5 }] },
    unpricedModels: [
      { providerID: "x", modelID: "m", reason: "no-price", records: 2, tokens: 50, unknownTokenRecords: 0 },
      { providerID: "x", modelID: null, reason: "unknown-model", records: 1, tokens: 7, unknownTokenRecords: 1 },
    ],
  })
  assert.match(text, /Estimated total 4\.00 USD/)
  assert.match(text, /API-equivalent estimate, not what your plan cost/)
  assert.match(text, /sub\/big 2 300 ≈ 1\.50 USD/)
  assert.match(text, /x\/m No price is configured/)
  assert.match(text, /x did not name|x The step did not name a model/)
  assert.doesNotMatch(text, /Estimated total.*5\.50/)
  const old = render({})
  assert.doesNotMatch(old, /Subscription model|Unpriced model/)
})

test("Usage report panels start open and can collapse independently of each other and status notes", async () => {
  const page = await readPage()
  const usage = page.slice(page.indexOf('<section data-page="usage"'), page.indexOf('<section id="editor"'))
  const panels = [...usage.matchAll(/<details\b([^>]*)>([\s\S]*?)<\/details>/g)]
  for (const id of ["models-cost", "models-table", "models-compaction", "projects-table", "agents-table", "providers-table", "overview-chart", "overview-direct"]) {
    const panel = panels.find(([, , body]) => body.includes(`id="${id}"`))
    assert.ok(panel, id)
    assert.match(panel[1], /\bopen\b/)
    assert.doesNotMatch(panel[1], /\bname\s*=/)
    assert.match(panel[2], /^\s*<summary\b[^>]*>\s*<h2\b/)
    assert.ok(panel[2].split("</summary>")[1].trimStart().startsWith(`<div id="${id}">`))
    assert.doesNotMatch(panel[2], /id="(?:models-attention|usage-status)"/)
  }
})

test("shared page styling: one table caption, panel gap, empty-state and head-action treatment", async () => {
  const page = await readPage()
  const style = page.slice(page.indexOf("<style>"), page.indexOf("</style>"))
  assert.match(style, /\.ledger caption\{text-align:left/)
  assert.match(style, /\.ledger-wrap\+\.ledger-wrap\{margin-top:24px\}/)
  assert.match(style, /\.usage-grid>\.empty\{grid-column:1\/-1\}/)
  assert.doesNotMatch(style, /#routing-groups\{gap:28px\}|#routing-panel-strategies \.panel/, "routing no longer carries its own panel padding or gap")
  for (const id of ["refresh-routing", "refresh-providers", "refresh-quota", "refresh-dashboard"]) {
    assert.match(page, new RegExp(`id="${id}"[^>]*class="primary head-action"|id="${id}" class="primary head-action"`), `${id} uses the shared primary head action`)
  }
})

test("Expanded model details distinguish a zero known subtotal from no price", async () => {
  const h = await dimsHarness()
  const renderModel = (pricedRecords) => {
    const item = {
      dimension: "model", value: "prov/model", records: 1, observedTokens: 10, input: 10,
      costs: { currency: "USD", input: 0, total: 0, pricedRecords, unpricedRecords: 1 - pricedRecords },
    }
    h.eval(`currentReport = ${JSON.stringify({ dimensions: { items: [item] } })}; expandedModels.add("prov/model"); paintModels()`)
    return h.text("#models-table")
  }
  const priced = renderModel(1)
  assert.match(priced, /Known subtotal — — 0\.00 USD/)
  assert.match(priced, /exclude missing rates/)
  assert.match(renderModel(0), /Known subtotal — — —/)
})

test("Models table shows observed avg API cost per completed turn with range, coverage and mixed-model note", async () => {
  const h = await dimsHarness()
  const turnCost = (over = {}) => ({ basis: "observed-completed-turns-frozen-api-price", turns: 4, avgUsd: 0.125, minUsd: 0.03, maxUsd: 0.4,
    pricedTurns: 3, unpricedTurns: 1, mixedModelTurns: 2, ...over })
  const model = (value, extra = {}) => ({ dimension: "model", value, records: 3, observedTokens: 100 - value.length, ...extra })
  h.eval(`currentReport = ${JSON.stringify({ dimensions: { items: [
    model("p/full", { turnCost: turnCost() }),
    model("p/one", { turnCost: turnCost({ turns: 1, pricedTurns: 1, unpricedTurns: 0, mixedModelTurns: 0, avgUsd: 0.004, minUsd: 0.004, maxUsd: 0.004 }) }),
    model("p/nopx", { turnCost: turnCost({ turns: 2, pricedTurns: 0, unpricedTurns: 2, avgUsd: null, minUsd: null, maxUsd: null }) }),
    model("p/zero", { turnCost: turnCost({ turns: 1, pricedTurns: 1, unpricedTurns: 0, mixedModelTurns: 0, avgUsd: 0, minUsd: 0, maxUsd: 0 }) }),
    model("p/absent"),
    model("p/bad", { turnCost: turnCost({ avgUsd: 5, maxUsd: 1 }) }),
    model("p/basis", { turnCost: turnCost({ basis: "steps" }) }),
  ] } })}; expandedModels.add("p/full"); paintModels()`)
  const tree = collect(h.nodes.get("#models-table"))
  const headers = tree.filter(n => n.attributes?.scope === "col").map(textOf)
  assert.deepEqual(headers.slice(6, 9), ["API equiv.", "Avg API / root turn", "Median effective output tok/s"])
  const header = tree.find(n => n.attributes?.scope === "col" && textOf(n) === "Avg API / root turn")
  assert.match(header.attributes.title, /completed root turn.*root steps only.*excluding spawned subagent spend.*observed.*frozen.*Not billed.*not based on step counts/i)
  const rows = Object.fromEntries(tree.filter(n => n.attributes?.class?.startsWith("project-row"))
    .map(r => [textOf(r.children[0]).trim(), r.children[7]]))
  assert.equal(textOf(rows["▾ p/full"]), "0.13 USD 0.03–0.40 · 3 of 4 priced · +2 mixed")
  assert.match(rows["▾ p/full"].attributes.title, /1 turn had no recorded API price.*2 more completed turns also used other models/)
  assert.equal(textOf(rows["▸ p/one"]), "<0.01 USD 1 turn", "single priced turn: no range, tiny value not shown as 0.00")
  assert.equal(textOf(rows["▸ p/nopx"]), "— 0 of 2 priced · +2 mixed", "no priced turns → —, never 0 USD")
  assert.equal(textOf(rows["▸ p/zero"]), "0.00 USD 1 turn", "measured zero stays 0.00")
  for (const key of ["▸ p/absent", "▸ p/bad", "▸ p/basis"]) {
    assert.equal(textOf(rows[key]), "—", `${key} renders unavailable`)
    assert.match(rows[key].attributes.title, /Not reported for this model/)
  }
  const text = h.text("#models-table")
  assert.match(text, /Avg API \/ root turn · Average API-equivalent cost per completed root turn/, "expanded row repeats the basis")
  assert.match(text, /observed average over completed root turns \(single-model, root steps only, excluding spawned subagent spend\).*not billed and not based on step counts/)
})

test("Models table splits a Claude alias by the version that answered", async () => {
  const h = await dimsHarness()
  const turnCost = { basis: "observed-completed-turns-frozen-api-price", turns: 0, avgUsd: null, minUsd: null, maxUsd: null,
    pricedTurns: 0, unpricedTurns: 0, mixedModelTurns: 1 }
  const row = (value, servedModel, servedModelTracked, observedTokens, over = {}) =>
    ({ dimension: "model", value, servedModel, servedModelTracked, records: 1, observedTokens, turnCost, ...over })
  const sonnet = "claude-agent/sonnet"
  const report = {
    dimensions: { items: [
      { dimension: "provider", value: "claude-agent", records: 3, observedTokens: 900 },
      { dimension: "model", value: sonnet, records: 3, observedTokens: 900 },
      { dimension: "model", value: "openai/gpt", records: 1, observedTokens: 60 },
    ] },
    modelVersions: { total: 6, items: [
      row(sonnet, "claude-sonnet-5-6", true, 500),
      row(sonnet, "claude-sonnet-5", true, 300, { apiCosts: componentCost({ pricedRecords: 0, unpricedRecords: 1, partialRecords: 0 }) }),
      row(sonnet, null, true, 100),
      row("openai/gpt", null, false, 60),
      row(null, null, false, 40),
      row("claude-agent/opus", null, true, 0, { records: 0, performance: { observedTtftSamples: 1, medianObservedTtftMs: 5 } }),
    ] },
  }
  const paint = (data) => h.eval(`currentReport = ${JSON.stringify(data)}; paintModels(); paintProviders()`)
  const tableRows = () => collect(h.nodes.get("#models-table")).filter(n => n.attributes?.class?.startsWith("project-row"))
  const labels = () => tableRows().map(n => textOf(n.children[0]))
  paint(report)
  assert.deepEqual(labels(), [`▸ ${sonnet} · claude-sonnet-5-6`, `▸ ${sonnet} · claude-sonnet-5`, `▸ ${sonnet} · Unknown`,
    "▸ openai/gpt", "▸ claude-agent/opus · Unknown timing only"])
  assert.deepEqual(tableRows().slice(0, 4).map(n => textOf(n.children[3])), ["50%", "30%", "10%", "6%"])
  assert.equal(textOf(tableRows()[1].children[6]), "—", "an unpriced version is not shown as 0.00")
  assert.match(h.text("#models-stats"), /Models in use 2 Distinct provider\/model combinations · Claude versions: 2 recorded/)
  assert.match(h.text("#models-attention"), /Showing 5 of 6 model and version rows across 1,?000 observed tokens.* 40 tokens have no recorded model/)
  assert.match(h.text("#models-table"), /one row per version that answered.*Unknown holds steps that did not record a version\..*had both known and Unknown steps, counts as mixed.*version rows do not add up to the whole model/)
  assert.match(tableRows()[0].children[7].attributes.title, /counts as mixed on each.*also used other models or versions, or had both known and Unknown steps, and is not in these figures.*single-version turns/)
  assert.doesNotMatch(tableRows()[3].children[7].attributes.title, /version/)

  // Rows that share an alias expand on their own.
  tableRows()[1].handlers.click()
  assert.deepEqual(tableRows().map(n => n.attributes["aria-expanded"]), ["false", "true", "false", "false", "false"])
  const rateNote = /rate for claude-agent\/sonnet, not for the version that answered\. API equiv\. uses the price recorded with each step, so the two can differ/
  assert.match(h.text("#models-table"), rateNote)
  tableRows()[1].handlers.click()
  tableRows()[3].handlers.click()
  assert.match(h.text("#models-table"), /priced at the configured or catalog rate\./)
  assert.doesNotMatch(h.text("#models-table"), /not for the version that answered/, "a plain model row needs no rate note")
  tableRows()[3].handlers.click()
  tableRows()[1].handlers.click()
  tableRows()[2].handlers.click()
  assert.deepEqual(tableRows().map(n => n.attributes["aria-expanded"]), ["false", "true", "true", "false", "false"])

  // Provider details stay at alias level.
  h.eval('expandedProviders.add("claude-agent"); paintProviders()')
  assert.match(h.text("#providers-table"), /claude-agent\/sonnet/)
  assert.doesNotMatch(h.text("#providers-table"), /claude-sonnet-5/)

  // A report without the split keeps the alias rows and wording.
  paint({ dimensions: report.dimensions })
  assert.deepEqual(labels(), [`▸ ${sonnet}`, "▸ openai/gpt"])
  assert.match(h.text("#models-attention"), /2 of 2 provider\/model combinations/)
  assert.doesNotMatch(h.text("#models-table") + h.text("#models-stats"), /version/i)
  paint({ dimensions: report.dimensions, modelVersions: { total: 0, items: [] } })
  assert.match(h.text("#models-table"), /No model data yet/)
})

test("Models table marks assumed versions fully, partly or not at all", async () => {
  const h = await dimsHarness()
  const turnCost = { basis: "observed-completed-turns-frozen-api-price", turns: 0, avgUsd: null, minUsd: null, maxUsd: null,
    pricedTurns: 0, unpricedTurns: 0, mixedModelTurns: 0 }
  const row = (alias, servedModel, observedTokens, assumedVersionRecords) => ({ dimension: "model", value: `claude-agent/${alias}`,
    servedModel, servedModelTracked: true, records: 10, observedTokens, turnCost, assumedVersionRecords })
  const items = [row("sonnet", "claude-sonnet-5-5", 500, 10), row("haiku", "claude-haiku-5-5", 300, 4),
    row("sonnet", "claude-sonnet-5-6", 100, 0), row("fable", null, 60, 0), row("opus", "claude-opus-5-6", 40)]
  h.eval(`currentReport = ${JSON.stringify({ modelVersions: { items } })}; paintModels()`)
  const tableRows = () => collect(h.nodes.get("#models-table")).filter(n => n.attributes?.class?.startsWith("project-row"))
  assert.deepEqual(tableRows().map(n => textOf(n.children[0])), [
    "▸ claude-agent/sonnet · claude-sonnet-5-5 version assumed",
    "▸ claude-agent/haiku · claude-haiku-5-5 version assumed for 4 of 10 steps",
    "▸ claude-agent/sonnet · claude-sonnet-5-6", "▸ claude-agent/fable · Unknown", "▸ claude-agent/opus · claude-opus-5-6"])
  assert.match(h.text("#models-stats"), /Claude versions: 3 recorded, 1 assumed/)
  assert.match(h.text("#models-stats"), /50% of observed tokens · version assumed/)
  assert.match(h.text("#models-table"), /shown under an assumed version and marked as assumed.*later ones under the version last recorded.*no version to assume, such as Fable/)
  assert.match(tableRows()[0].children[7].attributes.title, /may include assumed ones/)
  assert.doesNotMatch(tableRows()[2].children[7].attributes.title, /assumed/)
  tableRows()[0].handlers.click()
  tableRows()[1].handlers.click()
  assert.match(h.text("#models-table"), /version is assumed for every step here, because no version was recorded/)
  assert.match(h.text("#models-table"), /version is assumed for 4 of 10 steps/)
})

test("USD budget display distinguishes a known lower bound from unknown spend", async () => {
  const h = await dimsHarness()
  const renderBudget = (budget) => {
    const budgets = [{ id: "cap", limitUSD: 10, costUnknown: true, remainingUSD: null, ...budget }]
    h.eval(`currentReport = ${JSON.stringify({ budgets })}; paintBudgets()`)
    return h.text("#budget-readings")
  }
  assert.match(renderBudget({ usedUSD: 3 }), /at least \$3\.00 used.*remaining unknown/)
  assert.match(renderBudget({ usedUSD: 0 }), /at least \$0\.00 used.*remaining unknown/)
  const belowCap = renderBudget({ usedUSD: 9.999 })
  assert.match(belowCap, /at least \$9\.99 used.*remaining unknown/)
  assert.doesNotMatch(belowCap, /at least \$10\.00 used/)
  const unknown = renderBudget({ usedUSD: null })
  assert.match(unknown, /used and remaining unknown/)
  assert.doesNotMatch(unknown, /at least/)
  assert.match(renderBudget({ usedUSD: 3, costUnknown: false, remainingUSD: 7 }), /\$3\.00 used.*\$7\.00 remaining/)
  const fallback = await dimsHarness({
    Intl: { NumberFormat: function () { return new Intl.NumberFormat() } },
  })
  fallback.eval('currentReport = { budgets: [{ limitUSD: 10, usedUSD: 9.999, costUnknown: true }] }; paintBudgets()')
  const rounded = fallback.text("#budget-readings")
  assert.match(rounded, /known subtotal \$10\.00 \(rounded\); remaining unknown/)
  assert.doesNotMatch(rounded, /at least/)
})

test("static wiring: headers in all four tables, quota spacing preserved, no network calls", async () => {
  const page = await readPage()
  assert.ok(page.includes("['Cache hit','num',CACHE_HIT_TITLE],['Host cost','num'],['API equiv.','num'],['Errors','num']"), "providers header order")
  assert.ok(page.includes("['Project',''],['Sessions','num'],['Steps','num'],['Tokens (observed)','num'],['API equiv.','num'],['Models',''],['Last seen','']]"), "projects header order")
  assert.ok(page.includes("['Agent',''],['Sessions','num'],['Steps','num'],['Turns','num'],['Tokens (observed)','num'],['Tracked tok/turn','num'],['API equiv.','num'],['Models',''],['Last seen','']]"), "agents header order")
  assert.ok(page.includes("['Cached share','num',CACHE_HIT_TITLE],['API equiv.','num']]"), "direct table header")
  assert.match(page, /API equivalent prices each step at its recorded API price/)
  const style = page.slice(page.indexOf("<style>"), page.indexOf("</style>"))
  assert.match(style, /#quota-providers,#quota-estimates,#quota-efficiency,#quota-windowusage\{margin-top:24px\}/)
  // 3d01fe6 trimmed the estimates pane's .note blocks; no element needs that rule, so it must not linger.
  assert.doesNotMatch(style, /#quota-panel-estimates \.note/)
  assert.match(style, /\.ledger-wrap\{overflow-x:auto\}/, "wrapper has its overflow rule")
  assert.ok(page.includes("mount('#providers-table',h('div',{class:'ledger-wrap'}"), "providers table mounted inside ledger-wrap")
  const h = await dimsHarness()
  h.render(dims())
  assert.equal(h.fetchCalls(), 0)
  runInContext('expandedProviders.add("prov/a");paintOverview()', h.context)
  const tree = collect(h.nodes.get("#providers-table"))
  assert.ok(tree.some(n => n.attributes?.class === "ledger-wrap"), "runtime wrapper around the providers table")
  assert.equal(tree.find(n => n.attributes?.colspan)?.attributes.colspan, "10", "expanded provider detail row still spans all 10 columns")
})
