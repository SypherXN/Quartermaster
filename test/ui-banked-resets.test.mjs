import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { createContext, runInContext } from "node:vm"

// Banked resets are a read-only inventory shown on the Quota page. Absent means not
// checked (nothing shows), [] means checked and none banked, entries become chips.
async function harness() {
  const page = await readFile(new URL("../web/index.html", import.meta.url), "utf8")
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1]
  const nodes = new Map()
  const node = (tag) => ({
    tag, children: [], textContent: "", value: "", attributes: {}, dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(k, v) { this.attributes[k] = v }, getAttribute(k) { return this.attributes[k] ?? null },
    hasAttribute(k) { return k in this.attributes }, removeAttribute(k) { delete this.attributes[k] },
    append(...kids) { this.children.push(...kids) }, replaceChildren(...kids) { this.children = kids },
    addEventListener() {}, focus() {}, closest() { return null },
  })
  const document = {
    createElement: node, querySelector(key) { if (!nodes.has(key)) nodes.set(key, node("div")); return nodes.get(key) },
    querySelectorAll() { return [] }, getElementById(id) { return this.querySelector(`#${id}`) },
    visibilityState: "hidden", addEventListener() {},
  }
  const context = createContext({ document, fetch: () => new Promise(() => {}), addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, setInterval() {}, clearInterval() {},
    location: { hash: "", protocol: "file:" }, window: { location: { hash: "" }, addEventListener() {} } })
  runInContext(script, context)
  return { context, nodes }
}

const walk = (node, out = []) => { if (node && typeof node === "object") { out.push(node); for (const kid of node.children || []) walk(kid, out) } return out }
const text = (node) => walk(node).map(item => item.textContent).join("")
const chips = (card) => walk(card).filter(item => item.tag === "li")
const chipLabel = (chip) => chip.children.filter(child => child.attributes.class !== "banked-advice").map(text).join("")
const cardFor = (nodes, id) => nodes.get("#quota-providers").children.find(card => walk(card).some(item => item.textContent === id))

test("banked resets parse from availability sources and render as informational chips", async () => {
  const { context, nodes } = await harness()
  const now = Date.now(), day = 86_400_000
  const sources = {
    claude: { status: "ok", windows: [], bankedResets: [
      { kind: "weekly", count: 2, expiresAt: now + 3 * day - 60_000, spendable: true },
      { kind: "model", model: "<img src=x onerror=alert(1)>", count: 1, expiresAt: null },
      { kind: "session", count: 1, expiresAt: now - day + 60_000 },
      { kind: "weekly", count: 0, expiresAt: null },
      { kind: "bogus", count: 1, expiresAt: null },
    ] },
    codex: { status: "ok", windows: [], bankedResets: [] },
    other: { status: "ok", windows: [] },
  }
  runInContext(`renderDashboard(${JSON.stringify({ projectID: "fixture", availability: { status: "ok", sources } })})`, context)
  const parsed = JSON.parse(runInContext("JSON.stringify(usageData)", context))
  const claude = parsed.find(item => item.providerID === "claude")
  assert.equal(claude.bankedResets.length, 3, "invalid count and unknown kind are dropped")
  assert.equal(parsed.find(item => item.providerID === "codex").bankedResets.length, 0)
  assert.ok(!("bankedResets" in parsed.find(item => item.providerID === "other")), "absent stays absent")

  const claudeCard = cardFor(nodes, "claude")
  const list = chips(claudeCard)
  assert.deepEqual(list.map(chipLabel), [
    "2× weekly · expires in 3d · spendable",
    "1× model (<img src=x onerror=alert(1)>)",
    "1× session · expired 1d ago",
  ], "live first, then no expiry, then expired; the model name is text, never markup")
  assert.match(list[0].attributes.title, /^Expires .+\. The provider reports this reset as spendable\. Quartermaster does not spend it\.$/)
  assert.equal(list[1].attributes.title, "No expiry reported")
  assert.match(list[2].attributes.class, /expired/)
  assert.match(text(claudeCard), /Banked resets · display-only by default; used for routing only when enabled, never spent/)

  assert.match(text(cardFor(nodes, "codex")), /Banked resets · none banked/)
  assert.doesNotMatch(text(cardFor(nodes, "other")), /Banked resets/)
})

const classesOf = (node) => node.attributes?.class ?? ""
const byClass = (root, name) => walk(root).filter(item => classesOf(item).split(/\s+/).includes(name))
const byText = (root, value) => walk(root).find(item => item.textContent === value)

test("spend suggestions weigh the matching quota, refill and expiry without guessing", async () => {
  const { context } = await harness()
  const suggest = runInContext("bankedSpendSuggestion", context)
  const now = 1_800_000_000_000, hour = 3_600_000, horizon = 72 * hour
  const reset = { kind: "weekly", expiresAt: now + horizon }
  const deadline = `Use before ${new Date(reset.expiresAt).toLocaleString()}`
  const weekly = { name: "7d", percent: 55, resetsAt: now + 80 * hour }
  const session = { name: "5h", percent: 90, resetsAt: now + hour }
  const advice = (item = {}, window = {}, source = {}) => suggest(
    { ...reset, ...item }, { observedAt: now, windows: [session, { ...weekly, ...window }], ...source }, now, horizon)

  assert.equal(advice(), `${deadline}, ideally after using more of the weekly quota.`)
  assert.match(advice({ kind: "general" }, { resetsAt: now + 48 * hour }), /^No rush — the weekly quota refills first/)
  assert.equal(advice({}, { resetsAt: now + 48 * hour + 1 }), `${deadline}.`, "a refill just before expiry is not a reason to wait")
  assert.equal(advice({ kind: "session" }), "Use now — 90% of the 5h quota is used.")
  for (const percent of [55, 100]) {
    assert.equal(advice({}, { state: "rate-limited", percent }), "Use now — the weekly limit is active.")
  }
  assert.match(advice({}, { percent: 20 }), /Little weekly quota to regain.*lapses/)
  assert.match(advice({ expiresAt: reset.expiresAt + 1 }, { percent: 20 }), /ideally after/)
  assert.equal(advice({ expiresAt: now }), "")
  for (const kind of ["model", "unknown"]) {
    assert.equal(advice({ kind }), `${deadline}.`)
    assert.equal(advice({ kind, expiresAt: null }), "")
  }
  for (const source of [{ stale: true }, { cached: true }, { authenticated: false }, { observedAt: undefined },
    { stale: false, observedAt: now - hour }, { windows: [weekly, weekly] }]) {
    assert.equal(advice({}, { percent: 95 }, source), `${deadline}.`)
  }
  for (const window of [{ name: "custom_7d" }, { percent: undefined, state: "rate-limited" }, { resetsAt: now, percent: 95 }]) {
    assert.equal(advice({}, window), `${deadline}.`)
  }
  assert.match(advice({}, { percent: 95, resetsAt: undefined }), /^Use now/)
  for (const blocker of [{ percent: 100 }, { state: "rate-limited" }]) {
    const windows = [{ ...session, percent: 95 }, { ...weekly, ...blocker }]
    assert.match(advice({ kind: "session" }, {}, { windows }), /^Hold this reset/)
  }
  for (const family of [{ name: "opus_weekly", percent: 90 }, { name: "sonnet_7d", state: "rate-limited" }]) {
    assert.equal(advice({}, {}, { windows: [weekly, family] }), `${deadline}.`)
  }
  for (const percent of [15, 55]) {
    const windows = [{ ...session, state: "rate-limited" }, { ...weekly, percent }]
    assert.equal(advice({ kind: "general" }, {}, { windows }), `${deadline}.`)
  }
})

test("spend suggestions avoid the normal refill unless the banked reset is about to expire", async () => {
  const { context } = await harness()
  const suggest = runInContext("bankedSpendSuggestion", context)
  const now = 1_800_000_000_000, hour = 3_600_000, lastCall = 24 * hour
  const lapsing = "Use now either way — this reset expires in 1d and lapses if unused."

  for (const [kind, name, label, imminent, age] of [
    ["weekly", "7d", "weekly", 6 * hour, "6h"], ["general", "secondary_7d", "weekly", 6 * hour, "6h"],
    ["session", "primary_5h", "5h", hour / 2, "30m"],
  ]) {
    const advice = (expiresAt, window = {}, source = {}) => suggest({ kind, expiresAt },
      { observedAt: now, windows: [{ name, percent: 95, resetsAt: now + imminent, ...window }], ...source }, now, 72 * hour)
    const wait = `Not a good time to reset — the ${label} quota refills on its own in ${age}. Save this reset for later.`

    // Near the refill: wait at any usage, even when limited, for resets with or without an expiry.
    for (const expiresAt of [now + lastCall + 1, now + 72 * hour, null]) {
      for (const window of [{}, { percent: 5 }, { percent: 55 }, { percent: undefined }, { state: "rate-limited", percent: 100 }]) {
        assert.equal(advice(expiresAt, window), wait)
      }
      assert.match(advice(expiresAt, { resetsAt: now + imminent + 1 }), /^Use now — 95%/)
    }
    // An old reading cannot say when the refill is.
    assert.match(advice(now + 72 * hour, {}, { stale: true }), /^Use before (?!.*ideally)/)

    // Last call wins over a near refill, low usage, and old or missing data.
    for (const window of [{}, { percent: 5 }, { percent: undefined }, { resetsAt: undefined }, { name: "custom" }]) {
      assert.equal(advice(now + lastCall, window), lapsing)
    }
    for (const source of [{ stale: true }, { cached: true }, { observedAt: undefined }, { windows: [] },
      { windows: [{ name: "7d", percent: 100 }, { name: "opus_weekly", state: "rate-limited" }, { name: "5h", state: "rate-limited" }] }]) {
      assert.equal(advice(now + lastCall, {}, source), lapsing)
    }
    assert.equal(advice(now), "", "an expired reset gets no suggestion")
  }

  for (const kind of ["model", "unknown"]) {
    assert.equal(suggest({ kind, expiresAt: now + lastCall }, { windows: [] }, now, hour), lapsing, "independent of the highlight horizon")
    assert.match(suggest({ kind, expiresAt: now + lastCall + 1 }, { windows: [] }, now, 72 * hour), /^Use before/)
  }
})

test("Overview and Quota share spend advice and respect a 72h dashboard horizon", async () => {
  const { context, nodes } = await harness()
  const now = Date.now(), hour = 3_600_000
  const codex = {
    checkedAt: now,
    windows: [
      { name: "primary_5h", usedPercent: 95, resetsAt: now + hour },
      { name: "secondary_7d", usedPercent: 15, resetsAt: now + 60 * hour },
    ],
    bankedResets: [
      { kind: "session", count: 1, expiresAt: null },
      { kind: "weekly", count: 1, expiresAt: now + 48 * hour },
      { kind: "model", model: "m", count: 1, expiresAt: now + hour },
      { kind: "session", count: 1, expiresAt: now - hour },
    ],
  }
  const dashboard = { bankedResetExpiryHorizonMs: 72 * hour, availability: { status: "ok", sources: { codex } } }
  runInContext(`renderDashboard(${JSON.stringify(dashboard)})`, context)
  for (const root of [nodes.get("#overview-banked"), cardFor(nodes, "codex")]) {
    assert.deepEqual(byClass(root, "banked-advice").map(text), [
      "Use now either way — this reset expires in 1h and lapses if unused.",
      "Little weekly quota to regain. This reset lapses if unused.",
      "Use now — 95% of the 5h quota is used.",
    ])
  }
})

test("Overview summarizes banked resets per provider and flags ones expiring soon", async () => {
  const { context, nodes } = await harness()
  const now = Date.now(), hour = 3_600_000, day = 86_400_000
  const sources = {
    claude: { status: "ok", windows: [], bankedResets: [
      { kind: "session", count: 1, expiresAt: now - 90 * 60_000 },
      { kind: "weekly", count: 2, expiresAt: now + 3 * day },
      { kind: "model", model: "opus", count: 1, expiresAt: now + 5 * hour },
    ] },
    codex: { status: "ok", windows: [], bankedResets: [] },
    other: { status: "ok", windows: [] },
  }
  runInContext(`renderDashboard(${JSON.stringify({ projectID: "fixture", availability: { status: "ok", sources } })})`, context)
  const panel = nodes.get("#overview-banked").children[0]
  assert.ok(panel, "the Overview banked-reset panel renders")
  assert.ok(classesOf(panel).includes("panel"))
  assert.match(text(panel), /Banked resets/)
  assert.match(text(panel), /Informational · display-only by default; used for routing only when enabled, never spent/)
  assert.match(text(panel), /Expiring soon: expires in 1d or less/)
  const expiringBadge = byText(panel, "1 expiring soon")
  assert.ok(expiringBadge, "the panel counts only the reset within the default 24h horizon")
  assert.match(classesOf(expiringBadge), /amber/)

  const providers = byClass(panel, "banked-provider")
  assert.deepEqual(providers.map(block => block.children[0].children[0].textContent), ["claude", "codex"], "providers with live resets sort soonest first; none-banked last")
  assert.doesNotMatch(text(panel), /other/, "a source without bankedResets is omitted")

  const claudeBlock = providers[0]
  assert.equal(text(byText(claudeBlock, "4 banked")), "4 banked", "total count sums all listed resets for the provider")
  const claudeChips = chips(claudeBlock)
  assert.deepEqual(claudeChips.map(chipLabel), [
    "1× model (opus) · expires in 5h",
    "2× weekly · expires in 3d",
    "1× session · expired 2h ago",
  ], "soonest live first, later live next, expired last")
  assert.match(classesOf(claudeChips[0]), /badge amber/, "a reset inside the horizon gets the warning badge")
  assert.doesNotMatch(classesOf(claudeChips[0]), /expired/)
  assert.match(claudeChips[0].attributes.title, /Expiring soon\./)
  assert.match(classesOf(claudeChips[1]), /badge neutral/)
  assert.doesNotMatch(claudeChips[1].attributes.title, /Expiring soon/)
  assert.match(classesOf(claudeChips[2]), /expired/)
  assert.equal(byText(claudeBlock, "None banked"), undefined)

  const codexBlock = providers[1]
  assert.equal(chips(codexBlock).length, 0, "checked with nothing banked shows no chips")
  assert.ok(byText(codexBlock, "None banked"), "checked with nothing banked is stated")

  const claudeCard = cardFor(nodes, "claude")
  assert.match(classesOf(chips(claudeCard)[0]), /badge amber/, "the Quota card reuses the same expiring chip renderer")
})

test("Overview hides the banked-reset panel when no source reports the field", async () => {
  const { context, nodes } = await harness()
  runInContext(`renderDashboard(${JSON.stringify({ projectID: "fixture", availability: { status: "ok", sources: { other: { status: "ok", windows: [] } } } })})`, context)
  assert.equal(nodes.get("#overview-banked").children.length, 0)
})

test("Overview uses bankedResetExpiryHorizonMs when exposed and falls back to 24h", async () => {
  const { context, nodes } = await harness()
  const now = Date.now(), hour = 3_600_000
  const sources = {
    slow: { status: "ok", windows: [], bankedResets: [{ kind: "weekly", count: 1, expiresAt: now + 8 * hour }] },
    fast: { status: "ok", windows: [], bankedResets: [
      { kind: "general", count: 2, expiresAt: now + 5 * hour },
      { kind: "model", model: "m", count: 1, expiresAt: now + 1 * hour },
    ] },
  }
  runInContext(`renderDashboard(${JSON.stringify({ projectID: "fixture", bankedResetExpiryHorizonMs: 6 * hour, availability: { status: "ok", sources } })})`, context)
  let panel = nodes.get("#overview-banked").children[0]
  assert.match(text(panel), /Expiring soon: expires in 6h or less/)
  assert.ok(byText(panel, "3 expiring soon"), "expiring count sums reset counts inside the 6h horizon")
  const providers = byClass(panel, "banked-provider")
  assert.deepEqual(providers.map(block => block.children[0].children[0].textContent), ["fast", "slow"], "soonest provider first across the panel")
  const fastChips = chips(providers[0])
  assert.deepEqual(fastChips.map(chipLabel), ["1× model (m) · expires in 1h", "2× general · expires in 5h"], "expiring chips sort soonest first")
  for (const chip of fastChips) assert.match(classesOf(chip), /amber/)
  assert.match(classesOf(chips(providers[1])[0]), /neutral/, "a reset outside the exposed horizon stays neutral")

  runInContext(`renderDashboard(${JSON.stringify({ projectID: "fixture", bankedResetExpiryHorizonMs: 0, availability: { status: "ok", sources: { fallback: { status: "ok", windows: [], bankedResets: [{ kind: "model", model: "m", count: 1, expiresAt: now + 12 * hour }] } } } })})`, context)
  panel = nodes.get("#overview-banked").children[0]
  assert.match(text(panel), /Expiring soon: expires in 1d or less/)
  assert.ok(byText(panel, "1 expiring soon"), "an invalid exposed horizon falls back to the 24h default")
})

test("banked inventory shows a quiet last-checked age from observedAt and hides it when missing", async () => {
  const { context, nodes } = await harness()
  const now = Date.now(), day = 86_400_000
  const observedClaude = now - 89 * 60_000
  const observedCodex = now - 2 * day + 60_000
  const sources = {
    claude: { status: "ok", windows: [], observedAt: observedClaude, stale: true, bankedResets: [
      { kind: "weekly", count: 1, expiresAt: now + 3 * day },
    ] },
    codex: { status: "ok", windows: [], checkedAt: observedCodex, bankedResets: [] },
    legacy: { status: "ok", windows: [], bankedResets: [{ kind: "session", count: 1, expiresAt: null }] },
    other: { status: "ok", windows: [] },
  }
  runInContext(`renderDashboard(${JSON.stringify({ projectID: "fixture", availability: { status: "ok", sources } })})`, context)
  const panel = nodes.get("#overview-banked").children[0]
  const providerBlock = (id) => byClass(panel, "banked-provider").find(block => walk(block).some(item => classesOf(item) === "mono" && item.textContent === id))

  const claudeMarker = byClass(providerBlock("claude"), "banked-checked")
  assert.equal(claudeMarker.length, 1)
  assert.equal(claudeMarker[0].textContent, "checked 2h ago")
  assert.equal(claudeMarker[0].attributes.title, `Checked ${new Date(observedClaude).toLocaleString()}`)
  assert.match(classesOf(claudeMarker[0]), /\btime\b/)
  assert.doesNotMatch(classesOf(claudeMarker[0]), /amber|warn|error|red|stale/i, "a stale source's age is muted, never a warning")
  assert.doesNotMatch(text(providerBlock("claude")), /Stale/i, "no Stale badge is added to the banked inventory")

  const codexMarker = byClass(providerBlock("codex"), "banked-checked")
  assert.equal(codexMarker.length, 1, "checkedAt is used when observedAt is absent")
  assert.equal(codexMarker[0].textContent, "checked 2d ago")
  assert.equal(codexMarker[0].attributes.title, `Checked ${new Date(observedCodex).toLocaleString()}`)
  assert.doesNotMatch(classesOf(codexMarker[0]), /amber|warn|error|red|stale/i)

  assert.equal(byClass(providerBlock("legacy"), "banked-checked").length, 0, "no observedAt means no age marker")
  assert.equal(providerBlock("other"), undefined)

  const claudeCard = cardFor(nodes, "claude")
  const quotaMarker = byClass(claudeCard, "banked-checked")
  assert.equal(quotaMarker.length, 1, "the Quota card banked node shows the same age marker")
  assert.equal(quotaMarker[0].textContent, " · checked 2h ago")
  assert.equal(quotaMarker[0].attributes.title, `Checked ${new Date(observedClaude).toLocaleString()}`)
  assert.doesNotMatch(classesOf(quotaMarker[0]), /amber|warn|error|red|stale/i)
  assert.match(text(claudeCard), /Banked resets · display-only by default; used for routing only when enabled, never spent · checked 2h ago/)
  assert.equal(byClass(cardFor(nodes, "legacy"), "banked-checked").length, 0)
  assert.match(text(cardFor(nodes, "codex")), /Banked resets · none banked · checked 2d ago/)
})

test("banked reset history shows each prior reading once and distinguishes an unknown drop from none", async () => {
  const { context, nodes } = await harness()
  const observedAt = Date.now(), windowValuesAt = observedAt - 15 * 60_000
  const used = { observedAt, type: "used", kind: "general", count: 2, expiresAt: null }
  const event = { ...used, windowValuesAt, windowValues: [
    { name: "secondary_7d", usedPercent: 15, dropped: false },
    { name: "primary_5h", usedPercent: 90, dropped: true },
    { name: "monthly", usedPercent: 0 },
    { name: "invalid", usedPercent: 101 }, null,
  ] }
  const events = [event, used, { ...event, type: "earned" }, { ...event, type: "expired" },
    { ...used, windowValues: [{ name: "rolling", usedPercent: 12.5 }] }]
  const sources = { claude: { bankedResetHistory: { events, totals: { used: 6, earned: 2, expired: 2 } } } }
  runInContext(`renderDashboard(${JSON.stringify({ availability: { status: "ok", sources } })})`, context)
  const [history] = byClass(cardFor(nodes, "claude"), "banked-history")
  const values = byClass(history, "banked-values")
  assert.equal(values.length, 2)
  assert.ok(text(values[0]).includes(new Date(windowValuesAt).toLocaleString()))
  assert.match(text(values[0]), /5h: 90% used · usage fell afterward.*weekly: 15% used · no drop observed.*monthly: 0% used · later usage unknown/)
  assert.equal(text(values[0]).match(/%/g).length, 3)
  assert.equal(text(values[1].children[0]), "Before removal")
  assert.match(text(values[1].children[1]), /5h rolling: 12[.,]5% used · later usage unknown/)
  assert.equal(text(history).match(/Older entries have no figure/g).length, 1)
  assert.match(text(history), /not necessarily that it was spent/)
})

test("Quota shows neutral banked history totals and ten newest changes before the disclosure", async () => {
  const { context, nodes } = await harness()
  const lastCheckedAt = Date.now() - 89 * 60_000
  const events = Array.from({ length: 12 }, (_, i) => ({
    observedAt: lastCheckedAt - (11 - i) * 60_000, type: "earned", kind: "weekly", count: 1, expiresAt: null,
  }))
  Object.assign(events[11], { type: "used", kind: "model", model: "<img src=x>", count: 2 })
  Object.assign(events[10], { type: "expired", expiresAt: lastCheckedAt - 120_000 })
  const sources = {
    claude: { bankedResets: [], bankedResetHistory: {
      lastCheckedAt, events: [...events, { ...events[11], type: "bogus" }], totals: { earned: 10, used: 2, expired: 1 },
    } },
    codex: { bankedResets: [] },
    baseline: { bankedResetHistory: { events: [], totals: { earned: 0, used: 0, expired: 0 } } },
  }
  runInContext(`renderDashboard(${JSON.stringify({ availability: { status: "ok", sources } })})`, context)
  const [history] = byClass(cardFor(nodes, "claude"), "banked-history")
  assert.match(text(history), /Banked reset history · last change 2h ago/)
  assert.doesNotMatch(text(history), /checked|bogus/i)
  assert.match(text(history), /first observation/)
  assert.deepEqual(byClass(history, "badge").map(text), ["10 earned", "2 used / removed", "1 expired"])
  assert.ok(walk(history).every(item => item.tag !== "img" && !/amber|warn|error/.test(classesOf(item))))
  const [recent, earlier] = byClass(history, "banked-events")
  assert.equal(recent.children.length, 10)
  assert.ok(byText(recent.children[0], "2× model (<img src=x>) · used / removed"))
  assert.ok(byText(recent.children[1], "1× weekly · expired"))
  assert.ok(byText(recent.children[2], "1× weekly · earned"))
  const details = history.children.find(item => item.tag === "details")
  assert.equal(details.hasAttribute("open"), false)
  assert.equal(details.children[1], earlier)
  assert.equal(earlier.children.length, 2)
  assert.equal(byClass(cardFor(nodes, "codex"), "banked-history").length, 0)
  assert.equal(byClass(nodes.get("#overview-banked"), "banked-history").length, 0)
  assert.match(text(cardFor(nodes, "baseline")), /No changes recorded yet/)
  assert.doesNotMatch(text(cardFor(nodes, "baseline")), /last change/)
})
