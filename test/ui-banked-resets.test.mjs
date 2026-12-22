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
  assert.deepEqual(list.map(text), [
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
  assert.deepEqual(claudeChips.map(text), [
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
  assert.deepEqual(fastChips.map(text), ["1× model (m) · expires in 1h", "2× general · expires in 5h"], "expiring chips sort soonest first")
  for (const chip of fastChips) assert.match(classesOf(chip), /amber/)
  assert.match(classesOf(chips(providers[1])[0]), /neutral/, "a reset outside the exposed horizon stays neutral")

  runInContext(`renderDashboard(${JSON.stringify({ projectID: "fixture", bankedResetExpiryHorizonMs: 0, availability: { status: "ok", sources: { fallback: { status: "ok", windows: [], bankedResets: [{ kind: "model", model: "m", count: 1, expiresAt: now + 12 * hour }] } } } })})`, context)
  panel = nodes.get("#overview-banked").children[0]
  assert.match(text(panel), /Expiring soon: expires in 1d or less/)
  assert.ok(byText(panel, "1 expiring soon"), "an invalid exposed horizon falls back to the 24h default")
})
