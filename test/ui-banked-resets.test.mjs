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
