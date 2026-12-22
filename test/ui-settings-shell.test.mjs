import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { createContext, runInContext } from "node:vm"

const readPage = () => readFile(new URL("../web/index.html", import.meta.url), "utf8")

const walk = (root, out = []) => {
  if (!root || typeof root !== "object") return out
  out.push(root)
  for (const child of root.children ?? []) walk(child, out)
  return out
}

async function shellHarness(hash = "") {
  const page = await readPage()
  const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const nodes = new Map()
  const node = (tag = "div") => ({
    tag, children: [], textContent: "", value: "", disabled: false, checked: false, type: "",
    attributes: {}, handlers: {}, dataset: {}, style: {}, hidden: false, scrolled: 0, parentNode: null,
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(name, value) { this.attributes[name] = value },
    getAttribute(name) { return this.attributes[name] ?? null },
    hasAttribute(name) { return name in this.attributes },
    removeAttribute(name) { delete this.attributes[name] },
    addEventListener(type, callback) { this.handlers[type] = callback },
    append(...kids) {
      for (const kid of kids) if (kid && typeof kid === "object") {
        if (kid.parentNode) kid.parentNode.children = kid.parentNode.children.filter(child => child !== kid)
        kid.parentNode = this
        this.children.push(kid)
      }
    },
    replaceChildren(...kids) { for (const kid of this.children) kid.parentNode = null; this.children = []; this.append(...kids) },
    contains(kid) { return kid === this || this.children.includes(kid) || this.children.some(child => typeof child.contains === "function" && child.contains(kid)) },
    focus() {}, closest() { return null }, scrollIntoView() { this.scrolled++ },
  })

  const sections = [...page.matchAll(/<section(?: id="([^"]+)")? data-page="([^"]+)"/g)].map(([, id, route]) => {
    const section = node("section")
    section.setAttribute("data-page", route)
    if (id) section.setAttribute("id", id)
    section.hidden = true
    return section
  })
  const nav = page.slice(page.indexOf('<nav class="nav">'), page.indexOf("</nav>"))
  const navLinks = [...nav.matchAll(/<a href="(#[^"]+)"/g)].map(([, href]) => {
    const link = node("a")
    link.setAttribute("href", href)
    return link
  })

  const selectorNode = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, node(selector))
    return nodes.get(selector)
  }
  const toolbar = selectorNode("#options-toolbar")
  const plansSlot = selectorNode("#plans-options-slot")
  const settingsSlot = selectorNode("#settings-options-slot")
  plansSlot.append(toolbar)
  const limits = selectorNode("#limits")
  const groups = {
    ".apply-changes": ["#apply-options", "#apply-routing", "#apply-pools"],
    ".apply-status": ["#routing-apply-status", "#pool-apply-status"],
  }
  const document = {
    createElement: () => node("fresh"),
    querySelector(selector) { return selectorNode(selector) },
    querySelectorAll(selector) {
      if (selector === "[data-page]") return sections
      if (selector === ".nav a") return navLinks
      return (groups[selector] ?? []).map(selectorNode)
    },
    getElementById(id) { return this.querySelector(`#${id}`) },
    title: "",
    visibilityState: "hidden",
    addEventListener() {},
  }
  const location = { hash, protocol: "file:" }
  const fetches = []
  const context = createContext({
    document, location, window: { location, addEventListener() {} },
    fetch: (url) => { fetches.push(String(url)); return new Promise(() => {}) }, addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval() {}, clearInterval() {},
  })
  runInContext(script, context)
  return {
    context, document, sections, navLinks, nodes, toolbar, plansSlot, settingsSlot, limits, location, fetches,
    run: (code) => runInContext(code, context),
    visible: () => sections.filter(section => !section.hidden).map(section => section.getAttribute("data-page")),
    current: () => navLinks.filter(link => link.getAttribute("aria-current") === "page").map(link => link.getAttribute("href")),
  }
}

test("Settings is a top-level page with its own nav link and fieldset, outside Plans & Options", async () => {
  const page = await readPage()
  const nav = page.slice(page.indexOf('<nav class="nav">'), page.indexOf("</nav>"))
  assert.match(nav, /<a href="#settings">/)
  assert.match(nav, /Settings<span class="nav-index" aria-hidden="true">07<\/span><\/a>/)
  const plans = page.slice(page.indexOf('<section id="editor"'), page.indexOf('<section data-page="routing"'))
  const settings = page.slice(page.indexOf('<section id="settings"'), page.indexOf('<footer class="footer">'))
  assert.match(settings, /data-page="settings" hidden class="fade-in" aria-labelledby="settings-heading"/)
  assert.match(settings, /<h1 id="settings-heading">Settings\.<\/h1>/)
  assert.match(settings, /<fieldset id="settings-fields" aria-labelledby="settings-heading"/)
  for (const id of ["panel-settings", "limits", "ignored-projects", "provider-priority", "plan-allowances", "usage-sources", "budget-readings"]) {
    assert.match(settings, new RegExp(`id="${id}"`), `Settings page contains #${id}`)
    assert.doesNotMatch(plans, new RegExp(`id="${id}"`), `Plans & Options no longer contains #${id}`)
  }
  assert.doesNotMatch(plans, /id="tab-settings"/)
  assert.equal((plans.match(/role="tab"/g) ?? []).length, 3, "Plans keeps three tabs")
  const settingsFields = settings.slice(settings.indexOf('id="settings-fields"'), settings.indexOf("</fieldset>", settings.indexOf('id="settings-fields"')))
  for (const id of ["panel-settings", "limits", "ignored-projects", "provider-priority", "plan-allowances", "usage-sources", "budget-readings"]) {
    assert.match(settingsFields, new RegExp(`id="${id}"`), `#${id} locks with the settings fieldset`)
  }
  assert.match(plans, /id="plans-options-slot"/)
  assert.match(settings, /id="settings-options-slot"/)
  for (const id of ["options-toolbar", "options-status", "load-options", "apply-options", "cancel-options", "download-options"]) {
    assert.equal(page.split(`id="${id}"`).length - 1, 1, `#${id} has one shared copy`)
  }
  const optionsFields = plans.slice(plans.indexOf('id="options-fields"'), plans.indexOf("</fieldset>", plans.indexOf('id="options-fields"')))
  for (const id of ["options-toolbar", "load-options", "apply-options", "cancel-options", "download-options", "options-status"]) {
    assert.match(optionsFields, new RegExp(`id="${id}"`), `#${id} stays in the Plans options fieldset`)
  }
})

test("navigate routes #settings and legacy #limits to Settings and slots the shared options toolbar", async () => {
  const h = await shellHarness("#settings")
  assert.deepEqual(h.visible(), ["settings"])
  assert.deepEqual(h.current(), ["#settings"])
  assert.equal(h.nodes.get("#breadcrumb").textContent, "Settings")
  assert.equal(h.document.title, "Settings · Quartermaster")
  assert.ok(h.settingsSlot.contains(h.toolbar), "the shared actions and status sit on the Settings page")
  assert.ok(!h.plansSlot.contains(h.toolbar))

  h.location.hash = "#plans"
  h.run("navigate()")
  assert.deepEqual(h.visible(), ["plans"])
  assert.deepEqual(h.current(), ["#plans"])
  assert.equal(h.nodes.get("#breadcrumb").textContent, "Plans")
  assert.equal(h.document.title, "Plans · Quartermaster")
  assert.ok(h.plansSlot.contains(h.toolbar))
  assert.ok(!h.settingsSlot.contains(h.toolbar))

  h.location.hash = "#limits"
  h.run("navigate()")
  assert.deepEqual(h.visible(), ["settings"])
  assert.deepEqual(h.current(), ["#settings"])
  assert.equal(h.nodes.get("#breadcrumb").textContent, "Settings")
  assert.ok(h.settingsSlot.contains(h.toolbar))
  assert.equal(h.limits.scrolled, 1, "#limits opens Settings and scrolls to the settings summary")

  h.location.hash = "#panel-settings"
  h.run("navigate()")
  assert.deepEqual(h.visible(), ["settings"])
  assert.deepEqual(h.current(), ["#settings"])
  assert.equal(h.nodes.get("#breadcrumb").textContent, "Settings")
  assert.ok(h.settingsSlot.contains(h.toolbar))
  assert.equal(h.nodes.get("#panel-settings").scrolled, 1, "#panel-settings opens Settings and scrolls to the settings section")

  h.location.hash = ""
  h.run("navigate()")
  assert.deepEqual(h.visible(), ["overview"])
  assert.deepEqual(h.current(), ["#overview"])
  assert.ok(h.plansSlot.contains(h.toolbar), "the hidden toolbar returns to its Plans slot")
})

test("autoRefresh treats #settings and its #limits/#panel-settings aliases alike", async () => {
  const h = await shellHarness("#overview")
  h.document.visibilityState = "visible"
  for (const hash of ["#settings", "#limits", "#panel-settings"]) {
    h.location.hash = hash
    const before = h.fetches.length
    h.run("autoRefresh()")
    assert.equal(h.fetches.length, before, `${hash} must not auto-refresh`)
  }
  h.location.hash = "#overview"
  const before = h.fetches.length
  h.run("autoRefresh()")
  assert.equal(h.fetches.length, before + 1, "an ordinary page still auto-refreshes")
})

test("every top-level route still selects its own page and the default stays Overview", async () => {
  const h = await shellHarness("")
  assert.deepEqual(h.visible(), ["overview"])
  assert.deepEqual(h.current(), ["#overview"])
  const labels = { overview: "Overview", usage: "Usage", plans: "Plans", routing: "Routing", providers: "Providers & models", quota: "Quota", settings: "Settings" }
  for (const [route, label] of Object.entries(labels)) {
    h.location.hash = `#${route}`
    h.run("navigate()")
    assert.deepEqual(h.visible(), [route], `#${route} shows only its page`)
    assert.deepEqual(h.current(), [`#${route}`], `#${route} marks its nav link current`)
    assert.equal(h.nodes.get("#breadcrumb").textContent, label)
  }
})

test("edits made on Settings survive navigating to Plans and back", async () => {
  const h = await shellHarness("#settings")
  h.run("show({plans:{review:['fixture/old']},agents:{},workTypes:{},providerCooldownMs:60000,preferExpiringBankedResets:true,bankedResetExpiryHorizonMs:3600000})")
  const prefer = walk(h.limits).find(node => node.attributes?.id === "prefer-expiring-banked-resets")
  const horizon = walk(h.limits).find(node => node.attributes?.id === "banked-reset-horizon")
  assert.ok(prefer, "Settings renders the banked-reset checkbox under #limits")
  assert.ok(horizon, "Settings renders the banked-reset horizon under #limits")
  assert.equal(prefer.checked, true)
  assert.equal(horizon.value, "3600000")

  prefer.checked = false
  prefer.handlers.change()
  horizon.value = "7200000"
  horizon.handlers.input()

  h.location.hash = "#plans"
  h.run("navigate()")
  assert.deepEqual(h.visible(), ["plans"])
  h.location.hash = "#settings"
  h.run("navigate()")
  assert.deepEqual(h.visible(), ["settings"])
  assert.equal(h.run("draft.preferExpiringBankedResets"), false)
  assert.equal(h.run("draft.bankedResetExpiryHorizonMs"), 7200000)
  assert.equal(h.run("editedOptions().preferExpiringBankedResets"), false)
  assert.equal(h.run("editedOptions().bankedResetExpiryHorizonMs"), 7200000)
  assert.ok(h.settingsSlot.contains(h.toolbar), "the same action bar returns with the Settings page")
})
