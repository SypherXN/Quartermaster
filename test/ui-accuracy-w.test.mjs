import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { createContext, runInContext } from "node:vm"

const readPage = () => readFile(new URL("../web/index.html", import.meta.url), "utf8")
const textOf = (node) => [node?.textContent, node?.value, ...(node?.children ?? []).map(textOf)].filter(Boolean).join(" ")
const collect = (node, out = []) => { for (const c of node?.children ?? []) { out.push(c); collect(c, out) } return out }

async function pageHarness() {
  const page = await readPage()
  const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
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
    fetch: () => new Promise(() => {}),
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval() { return 0 }, clearInterval() {},
    location: { hash: "" },
    window: { location: { hash: "" }, addEventListener() {} },
  })
  runInContext(script, context)
  return {
    page, context, nodes,
    run: (expression) => runInContext(expression, context),
    text: (selector) => textOf(nodes.get(selector)),
  }
}

test("weekly window names share one display class while keeping the raw key", async () => {
  const h = await pageHarness()
  const result = JSON.parse(h.run(`JSON.stringify({
    labels: ['secondary_7d','gemini_weekly','claude_gpt_weekly','primary_weekly','7d_opus','7d_sonnet','7d_overage_included','seven_day_overage_included','primary_5h','rolling','custom_window'].map(name=>[name,windowLabel(name)]),
    ranks: ['secondary_7d','gemini_weekly','claude_gpt_weekly','primary_weekly','7d_opus','7d_sonnet','7d_overage_included','seven_day_overage_included'].map(name=>windowRank(name)),
    fixed: ['weekly','gemini_weekly','claude_gpt_weekly','primary_weekly','7d_opus','7d_sonnet','7d_overage_included','seven_day_overage_included','monthly','30d','rolling','5h','daily','custom_window'].map(name=>[name,fixedBudgetWindow(name)]),
  })`))
  assert.deepEqual(result.labels, [
    ["secondary_7d", "weekly"], ["gemini_weekly", "gemini · weekly"], ["claude_gpt_weekly", "claude/gpt · weekly"],
    ["primary_weekly", "weekly"], ["7d_opus", "opus · weekly"], ["7d_sonnet", "sonnet · weekly"],
    ["7d_overage_included", "weekly"], ["seven_day_overage_included", "weekly"],
    ["primary_5h", "5h"], ["rolling", "5h rolling"], ["custom_window", "custom_window"],
  ])
  assert.deepEqual(result.ranks, Array(8).fill(2), "all eight weekly names rank with weekly windows")
  assert.deepEqual(result.fixed, [
    ["weekly", true], ["gemini_weekly", true], ["claude_gpt_weekly", true], ["primary_weekly", true],
    ["7d_opus", true], ["7d_sonnet", true], ["7d_overage_included", true], ["seven_day_overage_included", true],
    ["monthly", true], ["30d", true], ["rolling", false], ["5h", false], ["daily", false], ["custom_window", false],
  ])
})

test("closed-window history keeps unobservedMs and labels used and unused figures before close", async () => {
  const h = await pageHarness()
  const now = 10_000_000
  const row = (over = {}) => ({
    version: 1, sourceID: "prov", windowName: "weekly",
    lastObservedAt: now, nextObservedAt: now + 4 * 3600000,
    lastPercent: 40, nextPercent: 0, resetsAt: now + 3600000, nextResetsAt: null,
    resetEstimated: false, deadlineCrossed: true, unobservedMs: 3600000,
    measured: { usd: 2, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0, complete: true, since: now - 3600000, through: now },
    ...over,
  })
  const legacyRow = row()
  delete legacyRow.unobservedMs
  const checks = `(()=>{
    const good=windowHistoryRow(${JSON.stringify(row())},'prov','weekly')
    const malformed=windowHistoryRow(${JSON.stringify(row({ unobservedMs: 5 * 3600000 }))},'prov','weekly')
    const legacy=windowHistoryRow(${JSON.stringify(legacyRow)},'prov','weekly')
    const unused=unusedClose(good)
    return {
      unobserved: good.unobservedMs, malformedKept: malformed.lastPercent, malformedHas: 'unobservedMs' in malformed,
      legacyHas: 'unobservedMs' in legacy, unusedText: unusedAmountText(unused),
    }
  })()`
  const result = JSON.parse(h.run(`JSON.stringify(${checks})`))
  assert.equal(result.unobserved, 3600000)
  // The direct-string above cannot return DOM nodes through JSON; inspect them here.
  const details = h.run(`(()=>{const good=windowHistoryRow(${JSON.stringify(row())},'prov','weekly');return windowRowDetail(good)})()`)
  assert.match(details, /Last quota reading was up to 1h before close\. Usage after it is unknown, so used may be too low and unused too high\./)
  assert.match(details, /Unused at close 60% · ≈ USD 3 · last reading up to 1h before close/)
  const legacy = h.run(`(()=>{const row=windowHistoryRow(${JSON.stringify(legacyRow)},'prov','weekly');return {detail:windowRowDetail(row),unused:unusedAmountText(unusedClose(row))}})()`)
  assert.doesNotMatch(legacy.detail, /before close/)
  assert.doesNotMatch(legacy.unused, /before close/)
  assert.equal(result.unobserved, 3600000)
  assert.equal(result.malformedKept, 40)
  assert.equal(result.malformedHas, false)
  assert.equal(result.legacyHas, false)
  assert.equal(result.unusedText, "Unused at close 60% · ≈ USD 3 · last reading up to 1h before close")

  const usage = h.run(`(()=>{const good=windowHistoryRow(${JSON.stringify(row())},'prov','weekly');const nodes=windowUsageBody({sourceID:'prov',windowName:'weekly',rows:[good],state:'ok',busy:false,at:Date.now(),nextCursor:null,skipped:0,failure:null,usageSelected:good.lastObservedAt,usageDetailsOpen:false,boxes:[],openKeys:new Set()});return nodes})()`)
  const usageText = textOf({ children: usage })
  assert.match(usageText, /last quota reading before close, not the exact close/)
  assert.match(usageText, /up to 1h before close/)
  assert.doesNotMatch(usageText, /(?<!up to )1h before close/, "the gap is never stated as an exact time")

  // An inferred close is bounded only by the next reading, so its 4h gap is a limit too.
  const inferred = row({ deadlineCrossed: false, resetsAt: null, unobservedMs: 4 * 3600000 })
  inferred.measured = { ...inferred.measured, unpricedRecords: 1, complete: false }
  const early = h.run(`(()=>{const row=windowHistoryRow(${JSON.stringify(inferred)},'prov','weekly');return {detail:windowRowDetail(row),unused:unusedAmountText(unusedClose(row))}})()`)
  assert.match(early.detail, /up to 4h before close/)
  assert.equal(early.unused, "Unused at close 60% · ≈ USD 3 · partial pricing · last reading up to 4h before close", "unknown later usage means this is not a lower bound")
})

test("routing category preview scopes windows to the candidate family as the router does", async () => {
  const h = await pageHarness()
  h.run(`
    var windowOf=(name,percent,resetsAt)=>({name,label:name,percent,usedPercent:percent,state:'ok',resetsAt:resetsAt??Date.now()+86400000})
    var sourceOf=(providerID,windows)=>usageFromSources({[providerID]:{sourceID:providerID,authenticated:true,stale:false,checkedAt:Date.now()-60000,availability:'available',windows}},{status:'ok',cached:false})
    saved={providerPriority:['ag:opus','ag:claude_gpt'],categories:{
      gemini: {models:['ag/gemini-3','ag/claude-sonnet'],pick:{by:'pace'}},
      claude: {models:['claude/claude-opus-5','claude/claude-sonnet-5','claude/claude-haiku-5'],pick:{by:'pace'}},
      listed: ['ag/gemini-3','ag/claude-sonnet'],
    }}
  `)
  h.run(`usageData=sourceOf('ag',[windowOf('gemini_5h',100),windowOf('gemini_weekly',50),windowOf('claude_gpt_5h',20),windowOf('claude_gpt_weekly',30)])`)
  const geminiOrder = JSON.parse(h.run(`JSON.stringify(routingOrder(saved.categories.gemini).map(row=>row.id))`))
  assert.deepEqual(geminiOrder, ["ag/claude-sonnet", "ag/gemini-3"], "a full Gemini window does not hold back Claude, and vice versa")
  const scoped = JSON.parse(h.run(`JSON.stringify(routingOrder(saved.categories.gemini).map(row=>({id:row.id,group:row.group,headroom:row.clock.freshHeadroom?.value})))`))
  assert.deepEqual(scoped, [
    { id: "ag/claude-sonnet", group: "ag:claude_gpt", headroom: 70 },
    { id: "ag/gemini-3", group: "ag:gemini", headroom: 0 },
  ], "Gemini sees gemini_5h at 100%; Claude sees claude_gpt_5h at 20%")
  h.run(`saved.providerPriority=[];usageData=sourceOf('ag',[windowOf('gemini_5h',10),windowOf('gemini_weekly',5),windowOf('claude_gpt_5h',30),windowOf('claude_gpt_weekly',20)])`)
  assert.deepEqual(JSON.parse(h.run(`JSON.stringify(routingOrder(saved.categories.listed).map(row=>row.id))`)), ["ag/gemini-3", "ag/claude-sonnet"], "with no preferred provider, the more roomy family's model leads on pace")
  assert.deepEqual(JSON.parse(h.run(`JSON.stringify(routingStrategyRows().pace.map(row=>row.providerID))`)), ["ag"], "provider strategy rows still use the whole provider source")

  h.run(`usageData=sourceOf('claude',[windowOf('5h',10),windowOf('7d',20),windowOf('7d_opus',100),windowOf('7d_sonnet',30)])`)
  const claude = JSON.parse(h.run(`JSON.stringify(routingOrder(saved.categories.claude).map(row=>({id:row.id,group:row.group,headroom:row.clock.freshHeadroom?.value,windows:quotaGroup(row,usageData[0]).windows.map(w=>w.name)})))`))
  const byId = Object.fromEntries(claude.map(row => [row.id, row]))
  assert.deepEqual(byId["claude/claude-opus-5"].windows, ["5h", "7d", "7d_opus"], "opus sees its own 7d_opus window")
  assert.deepEqual(byId["claude/claude-sonnet-5"].windows, ["5h", "7d", "7d_sonnet"], "sonnet is not limited by 7d_opus")
  assert.deepEqual(byId["claude/claude-haiku-5"].windows, ["5h", "7d"], "an unmatched model keeps only provider-wide windows")
  assert.equal(byId["claude/claude-opus-5"].headroom, 0)
  assert.equal(byId["claude/claude-sonnet-5"].headroom, 70)
  assert.equal(byId["claude/claude-opus-5"].group, "claude", "per-model weekly suffixes do not split the provider group")
  assert.equal(byId["claude/claude-sonnet-5"].group, "claude")
})

test("model totals, costs and cache views use accurate denominators and scopes", async () => {
  const h = await pageHarness()
  h.run(`
    activeRange='all'
    currentReport={dimensions:{items:[{dimension:'model',value:'p/m',records:1,observedTokens:100,archivedExcludedRecords:1,costs:{currency:'USD',input:1,output:2,cacheRead:0,cacheWrite:0,total:3,pricedRecords:1,unpricedRecords:0,cacheUnpricedRecords:0,partialRecords:0}}]},totals:{observedTokens:150},archived:{observedTokens:50,unsplitObservedTokens:40}}
    expandedModels.add('p/m'); paintModels()
  `)
  assert.match(h.text("#models-stats"), /Observed tokens 150/)
  assert.match(h.text("#models-attention"), /across 150 observed tokens.* 40 archived tokens were saved before usage was split by model.* 10 more tokens are in the report total but not in the model rows/)
  assert.doesNotMatch(h.text("#models-attention"), /50 archived/, "archived usage that names a model is already in its row")
  assert.match(h.text("#models-table"), /Output cost subtotal includes it even though the Output token count does not/)
  assert.match(h.text("#models-table"), /1 archived step is excluded from these current-rate amounts/)
  const cacheHeader = collect(h.nodes.get("#models-table")).find(node => node.attributes?.scope === "col" && node.textContent === "Cache hit")
  assert.match(cacheHeader?.attributes?.title ?? "", /Cache hit rate is cache read divided by input plus cache read plus cache write/)

  h.run(`currentReport={costs:{currencies:[{currency:'USD',estimatedAmount:10}],pricedRecords:3,unpricedRecords:0,archivedExcludedRecords:2,hostReported:{currency:'USD',amount:15,records:5,missingRecords:0}},dimensions:{items:[]}};paintModelsCost()`)
  assert.match(h.text("#models-cost"), /Estimate minus host —/)
  assert.match(h.text("#models-cost"), /2 archived records are excluded from the current-rate estimate/)
  assert.match(h.text("#models-cost"), /Host-reported total includes their host USD where reported/)

  h.run(`currentReport={costs:{currencies:[{currency:'USD',estimatedAmount:10}],pricedRecords:3,unpricedRecords:0,cacheUnpricedRecords:0,hostReported:{currency:'USD',amount:5,records:3,missingRecords:0}},dimensions:{items:[]}};paintModelsCost()`)
  assert.match(h.text("#models-cost"), /Estimate minus host 5\.00 USD/)

  const shares = JSON.parse(h.run(`JSON.stringify({
    cached: cachedShare({input:10,cacheRead:20,cacheWrite:10}),
    missingWrite: cachedShare({input:10,cacheRead:20}),
  })`))
  assert.equal(shares.cached, 50)
  assert.equal(shares.missingWrite, null)
  h.run(`currentReport={compaction:{records:1,failedRecords:2,observedTokens:50,dimensions:{items:[{providerID:'p',modelID:'m',records:1,observedTokens:50,input:10,output:5,reasoning:2,cacheRead:20,cacheWrite:10,partialRecords:0,unknownTokenRecords:0}]}}};paintModelsCompaction()`)
  const compaction = h.text("#models-compaction")
  assert.match(compaction, /p\/m 1 50 10 5 2 50%/)
  assert.match(compaction, /2 failed compaction attempts recorded separately/)
  assert.match(compaction, /Cached share is cache read divided by input plus cache read plus cache write/)
})

test("agents observed tokens include unattributed usage and say so", async () => {
  const h = await pageHarness()
  h.run(`
    activeRange='all'
    currentReport={agentAttribution:{dimensions:{items:[{agentID:'root',sessions:1,records:2,observedTokens:40,prompts:2,trackedTokens:20,models:[]}]},unattributed:{records:1,observedTokens:5}},budgets:[]}
    paintAgents()
  `)
  const stats = h.text("#agents-stats")
  assert.match(stats, /Observed tokens 45/)
  assert.match(stats, /includes unattributed usage/)
  assert.match(h.text("#agents-table"), /Observed tokens include 5 from unattributed usage/)
})

test("agent expansions match any agentIDs entry and session caveats distinguish archive loss", async () => {
  const h = await pageHarness()
  const now = Date.now()
  h.run(`
    const now=${now}
    currentReport={sessions:{total:10,archivedUnlinkedRecords:3,items:[
      {projectID:'p1',agentID:'root',agentIDs:['root','explorer'],sessionKey:'s1',messages:0,archivedRecords:2,prompts:3,trackedTokens:30,observedTokens:90,contextPercent:50,contextLimit:1000,lastContextObservedAt:now-5*60000,lastObservedAt:now,cacheWriteAfterCompaction:1,cacheWriteOther:2,cacheWriteUnclassified:4,cacheHitRate:0.5},
      {projectID:'p1',agentID:'legacy',sessionKey:'s2',messages:7,prompts:1,observedTokens:10}
    ]}}
  `)
  const explorer = h.run(`sessionBlock('agent','explorer')`)
  const text = textOf(explorer)
  assert.match(text, /s1… — 3 90 10 50% 50% of 1k \d+m ago — 1 \+ 2 \+ 4 unclassified/, "Messages is a dash for archived-only history; context carries its own age; unclassified cache writes are separate")
  assert.match(text, /3 archived records have no retained session link and cannot be listed by session/)
  assert.match(text, /The report carries 2 of 10 session rows/)
  const legacy = textOf(h.run(`sessionBlock('agent','legacy')`))
  assert.match(legacy, /s2… 7 1 10/, "older payloads without agentIDs still match the dominant agentID")
  const missing = textOf(h.run(`sessionBlock('agent','nobody')`))
  assert.match(missing, /not in the 2 session rows this report carries.*The report carries 2 of 10 session rows.*3 archived records have no retained session link/)
  assert.match(text, /Turns \(root\)/)
  assert.match(text, /Tok\/turn \(root\)/)
  const contextCell = collect(explorer).find(node => String(node.attributes?.title ?? "").startsWith("Context last observed "))
  assert.ok(contextCell, "context recency uses lastContextObservedAt")
  const messagesCell = collect(explorer).find(node => /2 archived records have no message identity/.test(node.attributes?.title ?? ""))
  assert.ok(messagesCell, "retained message count explains archived records have no message identity")
})

test("budget settings name the active project and configured window", async () => {
  const h = await pageHarness()
  h.run(`
    activeRange='all'
    currentReport={range:{budgets:'all-history'},budgets:[{id:'daily',target:'project',limitTokens:500,observedTokens:120}]}
    paintBudgets(); paintRange()
  `)
  assert.match(h.text("#budget-readings"), /Budget readings cover this active project and each budget's configured window, not all history/)
  assert.doesNotMatch(h.text("#budget-readings"), /count all history/)
  assert.match(h.text("#range-active"), /Budget readings cover the active project and each budget's configured window, regardless of range\./)
})

test("model gaps are explained with unnamed usage and when no model is named", async () => {
  const h = await pageHarness()
  h.run(`
    currentReport={dimensions:{items:[{dimension:'model',value:'p/m',records:1,observedTokens:100},{dimension:'model',value:null,records:1,observedTokens:20}]},totals:{observedTokens:150},archived:{observedTokens:90,unsplitObservedTokens:30}}
    paintModels()
  `)
  assert.match(h.text("#models-attention"), /20 tokens have no recorded model and are not listed\. 30 archived tokens were saved before usage was split by model/)
  assert.doesNotMatch(h.text("#models-attention"), /more tokens|90/)
  h.run(`currentReport={dimensions:{items:[]},totals:{observedTokens:30},archived:{observedTokens:30,unsplitObservedTokens:30}};paintModels()`)
  assert.match(h.text("#models-attention"), /No named models across 30 observed tokens.*30 archived tokens/)
  assert.match(h.text("#models-table"), /No named models in this range\..*30 archived tokens/)
})

test("Estimate minus host needs every step covered on both sides", async () => {
  const h = await pageHarness()
  const difference = (costs, host = {}, totals = {}) => {
    const report = { totals, costs: { currencies: [{ currency: "USD", estimatedAmount: 10 }], pricedRecords: 3, unpricedRecords: 0, cacheUnpricedRecords: 0, ...costs,
      hostReported: { currency: "USD", amount: 5, records: 3, missingRecords: 0, ...host } } }
    h.run(`currentReport=${JSON.stringify(report)};paintModelsCost()`)
    return h.text("#models-cost").match(/Estimate minus host (—|\S+ USD)/)?.[1]
  }
  assert.equal(difference({}), "5.00 USD")
  assert.equal(difference({ unpricedRecords: 1 }, { missingRecords: 1 }), "—", "equal incomplete counts can be different steps")
  assert.equal(difference({}, { records: 4 }), "—", "a fallback-priced step is only in the host count")
  assert.equal(difference({ cacheUnpricedRecords: 1 }), "—")
  assert.equal(difference({ cacheUnpricedRecords: undefined }), "—", "an older report that omits coverage does not prove it")
  assert.equal(difference({}, {}, { partialTokenRecords: 1 }), "—")
  assert.equal(difference({}, { currency: "EUR" }), "—")
})

test("agent totals cover the range while loaded and shown rows are named separately", async () => {
  const h = await pageHarness()
  const items = Array.from({ length: 60 }, (_, index) => ({ agentID: `a${index}`, sessions: 1, records: 1, observedTokens: 10, models: [] }))
  const paint = (report) => h.run(`currentReport=${JSON.stringify(report)};paintAgents()`)
  paint({ totals: { observedTokens: 1000 }, agentAttribution: { dimensions: { total: 130, items }, unattributed: { records: 1, observedTokens: 5 } } })
  assert.match(h.text("#agents-stats"), /Agents 130 .*60 loaded.*Observed tokens 1,?000 .*1% of observed tokens/)
  assert.match(h.text("#agents-table"), /Showing the top 50 of 130 agents by observed tokens; this report loaded 60\..*395 tokens in the total are outside the loaded agents/)
  paint({ agentAttribution: { dimensions: { total: 130, items }, unattributed: { records: 1, observedTokens: 5 } } })
  assert.match(h.text("#agents-stats"), /Observed tokens 605 .*loaded agents only.*2% of loaded tokens/)
  paint({ agentAttribution: { dimensions: { items } } })
  assert.match(h.text("#agents-stats"), /Agents 60 Distinct agents in the ledger Observed tokens 600 /)
})

test("compaction shows failure-only ranges and unknown cache coverage", async () => {
  const h = await pageHarness()
  const paint = (compaction) => { h.run(`currentReport=${JSON.stringify({ compaction })};paintModelsCompaction()`); return h.text("#models-compaction") }
  assert.match(paint({ records: 0, failedRecords: 2, observedTokens: 0, dimensions: { items: [] } }), /No completed compaction in this range\. 2 failed compaction attempts recorded/)
  const item = { providerID: "p", modelID: "m", records: 1, observedTokens: 50, input: 10, output: 5, reasoning: 2, cacheRead: 20, cacheWrite: 10, partialRecords: 0, unknownTokenRecords: 0 }
  const row = (...items) => paint({ records: items.length, observedTokens: 50, dimensions: { items } })
  assert.match(row(item), /p\/m 1 50 10 5 2 50%/)
  assert.match(row({ ...item, partialRecords: 1 }), /10 5 2 unknown/)
  assert.match(row(item, { ...item, variant: "high", unknownTokenRecords: 1 }), /20 10 4 unknown/)
  assert.match(row({ ...item, cacheWrite: undefined }), /10 5 2 unknown/)
  assert.match(row({ ...item, partialRecords: undefined }), /10 5 2 unknown/)
})

test("weighted previews label a repeated share as belonging to the quota group", async () => {
  const h = await pageHarness()
  h.run(`
    saved={categories:{mix:{models:['alpha/m1','beta/m1','alpha/m2'],pick:{by:'weighted-pace'}}}}
    usageData=usageFromSources(Object.fromEntries(['alpha','beta'].map(id=>[id,{sourceID:id,authenticated:true,stale:false,checkedAt:Date.now()-60000,availability:'available',windows:[{name:'5h',label:'5h',percent:40,usedPercent:40,state:'ok',resetsAt:Date.now()+3600000}]}])),{status:'ok',cached:false})
    paintRouting()
  `)
  const text = h.text("#routing-groups")
  assert.match(text, /Quota group share/)
  assert.match(text, /rows in one group repeat it, and it is not a separate chance for each model/)
  const shares = collect(h.nodes.get("#routing-groups")).map(node => node.textContent).filter(value => /^\d+%$/.test(value))
  assert.deepEqual(shares, ["50%", "50%", "50%"], "sibling models repeat their group's share")
})

test("overage and single-model weekly limits do not hide weekly reset advice", async () => {
  const h = await pageHarness()
  const advice = (names) => h.run(`(()=>{const now=Date.now();return bankedSpendSuggestion({kind:'weekly',expiresAt:now+5*86400000},{authenticated:true,stale:false,checkedAt:now-60000,availability:'available',windows:${JSON.stringify(names)}.map(([name,percent])=>({name,percent,state:'ok',resetsAt:now+3*86400000}))},now,86400000)})()`)
  const plain = advice([["7d", 95]])
  assert.match(plain, /95% of the weekly quota is used/)
  assert.equal(advice([["7d", 95], ["7d_overage_included", 10], ["7d_opus", 100]]), plain)
})

test("providers tab explains missing tokens, stray errors and unknown cache rates", async () => {
  const h = await pageHarness()
  h.run(`
    activeRange='all'
    currentReport={totals:{observedTokens:1000,partialTokenRecords:1,unknownTokenRecords:1},archived:{unsplitObservedTokens:100},
      dimensions:{items:[
        {dimension:'provider',value:'a',records:1,observedTokens:600,unknownCacheRecords:1,cacheHitRate:null,hostCostMissing:1},
        {dimension:'provider',value:'b',records:4,observedTokens:200,unknownCacheRecords:0,cacheHitRate:0.5},
        {dimension:'provider',value:null,records:2,observedTokens:100,unknownCacheRecords:0,cacheHitRate:null}]},
      errors:{byProvider:[{providerID:'a',total:5,byClassification:{rate:5},byStatus:{429:5}},{providerID:'probe',total:7,byClassification:{},byStatus:{}}]}}
    expandedProviders.add('a');paintProviders()
  `)
  const text = h.text("#providers-table"), stats = h.text("#providers-stats")
  assert.match(text, /100 archived tokens were saved before usage was split by provider, so no row or total on this tab includes them/)
  assert.doesNotMatch(text, /more tokens are in the report total/)
  assert.match(stats, /Reported errors 12 2 providers · includes 7 errors from 1 provider with no token rows/)
  assert.match(stats, /Providers in use 2 Distinct providers in the ledger · unattributed usage listed separately/)
  assert.match(text, /1 type 1 status(?!es)/)
  assert.match(text, /1 step · 600 tokens .* 1 step unpriced/)
  assert.match(text, /1 step reported partial counters.*1 step reported no token counts and is not in the totals/)
  const cells = collect(h.nodes.get("#providers-table"))
  const unknown = cells.filter(node => node.textContent === "unknown")
  assert.equal(unknown.length, 1)
  assert.equal(unknown[0].attributes.title, "1 of 1 step left a cache count unknown.")
  assert.match(cells.find(node => node.textContent === "Cache hit").attributes.title, /cache read divided by input plus cache read plus cache write/)
  h.run("currentReport.errors.byProvider.pop();paintProviders()")
  assert.doesNotMatch(h.text("#providers-stats"), /no token rows/)
})

test("agents table names the tracked ratio and says it is not Tokens over Turns", async () => {
  const h = await pageHarness()
  h.run(`currentReport={agentAttribution:{dimensions:{items:[{agentID:'root',sessions:1,records:1,observedTokens:400,prompts:2,trackedTokens:20,models:[]}]}}};paintAgents()`)
  const text = h.text("#agents-table")
  assert.match(text, /Tracked tok\/turn/)
  assert.match(text, /it is not Tokens ÷ Turns/)
})

test("ledger styles keep names whole, figures on one line and number headings wrappable", async () => {
  const page = await readPage()
  assert.match(page, /\.ledger td\.mono,\.ledger td \.mono\{overflow-wrap:break-word\}/)
  assert.match(page, /\.ledger \.num\{[^}]*white-space:nowrap\}/)
  assert.match(page, /\.ledger th\.num\{[^}]*white-space:normal\}/)
  assert.match(page, /class:'num mono prose'/, "sentence values in the cost table still wrap")
})
