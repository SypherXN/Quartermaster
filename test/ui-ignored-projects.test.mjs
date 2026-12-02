import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { createContext, runInContext } from "node:vm"

const readPage = () => readFile(new URL("../web/index.html", import.meta.url), "utf8")
const findNode = (root, predicate) => {
  if (!root) return null
  if (predicate(root)) return root
  for (const child of root.children ?? []) {
    const hit = findNode(child, predicate)
    if (hit) return hit
  }
  return null
}

async function pageHarness(initial) {
  const page = await readPage()
  const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const nodes = new Map()
  const node = (key) => ({
    key, children: [], textContent: "", value: "", disabled: false, checked: false, type: "",
    attributes: {}, handlers: {}, hidden: false, open: false, tabIndex: 0, dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(name, value) { this.attributes[name] = value },
    getAttribute(name) { return this.attributes[name] ?? null },
    hasAttribute(name) { return name in this.attributes },
    removeAttribute(name) { delete this.attributes[name] },
    focus() {},
    closest() { return null },
    append(...kids) { this.children.push(...kids) },
    replaceChildren(...kids) { this.children = kids },
    addEventListener(type, callback) { this.handlers[type] = callback },
  })
  const groups = {
    ".apply-changes": ["#apply-options", "#apply-routing", "#apply-pools"],
    ".apply-status": ["#routing-apply-status", "#pool-apply-status"],
  }
  const doc = {
    createElement: () => node("fresh-" + Math.random()),
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, node(selector))
      return nodes.get(selector)
    },
    querySelectorAll(selector) {
      return (groups[selector] ?? []).map((key) => this.querySelector(key))
    },
    getElementById(id) { return this.querySelector(`#${id}`) },
    title: "",
    visibilityState: "hidden",
    addEventListener() {},
  }
  let resolveFetch = null
  const paths = []
  let lastBody = null
  const fetch = async (path, init) => {
    paths.push(path)
    if (path === "/api/dashboard") return new Promise(() => {})
    assert.equal(path, "/api/options")
    assert.equal(init?.method, "POST")
    lastBody = init?.body ? JSON.parse(init.body) : null
    return new Promise((resolve) => { resolveFetch = resolve })
  }
  const context = createContext({
    initial: JSON.stringify(initial),
    document: doc,
    fetch,
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
    setInterval() { return 0 },
    clearInterval() {},
    window: { location: { hash: "" }, addEventListener() {} },
  })
  runInContext(script, context)
  const editor = () => findNode(nodes.get("#ignored-projects"), (entry) => entry.attributes?.id === "ignored-projects-input")
  const hint = () => findNode(nodes.get("#ignored-projects"), (entry) => entry.attributes?.id === "ignored-projects-hint")
  const priorityEditor = () => findNode(nodes.get("#provider-priority"), (entry) => entry.attributes?.id === "provider-priority-input")
  const usageSourcesEditor = () => findNode(nodes.get("#usage-sources"), (entry) => entry.attributes?.id === "usage-sources-input")
  return {
    page, context, nodes, editor, hint, priorityEditor, usageSourcesEditor,
    click: (selector) => nodes.get(selector)?.handlers.click?.(),
    load: () => runInContext("saved=JSON.parse(initial);revision=1;canWrite=true;show(saved)", context),
    type: (text) => {
      const field = editor()
      assert.ok(field, "the ignored project directories editor renders")
      field.value = text
      field.handlers.input?.()
    },
    field: (selector) => nodes.get(selector),
    requests: () => paths,
    body: () => lastBody,
    respond: (response) => resolveFetch(response),
    draft: () => JSON.parse(runInContext("JSON.stringify(draft)", context)),
  }
}

const baseOptions = {
  plans: { review: ["fixture/old"] },
  agents: { reviewer: "review" },
  workTypes: {},
  categories: { side: ["fixture/untouched"] },
  sharedRateLimits: [["fixture/a", "fixture/b"]],
  probeRateLimits: ["fixture/a"],
  providerCooldownMs: 60000,
}

test("Go tier loads, clears and reapplies without changing manual allowances", async () => {
  const allowances = { "opencode-go/example": 123 }
  const harness = await pageHarness({ ...baseOptions, goAllowanceTier: "go-plus", planAllowances: allowances })
  harness.load()
  const find = id => findNode(harness.nodes.get("#plan-allowances"), entry => entry.attributes?.id === id)
  let tier = find("go-allowance-tier")
  assert.equal(tier.value, "go-plus")
  assert.deepEqual(tier.children.map(option => [option.value, option.textContent]), [
    ["", "Disabled"], ["go", "Go"], ["go-plus", "Go Plus"], ["go-teams", "Go Teams"],
  ])
  assert.equal(find("plan-allowances-input").value, "opencode-go/example: 123")
  tier.value = ""
  tier.handlers.change()
  let pending = harness.click("#apply-options")
  assert.equal(Object.hasOwn(harness.body().options, "goAllowanceTier"), false)
  assert.deepEqual(harness.body().options.planAllowances, allowances)
  harness.respond({ ok: true, json: async () => ({ revision: 2, options: harness.body().options, writable: true }) })
  await pending
  tier = find("go-allowance-tier")
  assert.equal(tier.value, "")
  tier.value = "go-teams"
  tier.handlers.change()
  pending = harness.click("#apply-options")
  assert.equal(harness.body().options.goAllowanceTier, "go-teams")
  assert.deepEqual(harness.body().options.planAllowances, allowances)
  harness.respond({ ok: true, json: async () => ({ revision: 3, options: harness.body().options, writable: true }) })
  await pending
  assert.equal(find("go-allowance-tier").value, "go-teams")
  const empty = await pageHarness(baseOptions)
  empty.load()
  assert.equal(findNode(empty.nodes.get("#plan-allowances"), entry => entry.attributes?.id === "plan-allowances-input").value, "")
})

test("invalid allowance text survives repaint and blocks Apply and Download", async () => {
  const harness = await pageHarness({ ...baseOptions, planAllowances: { "provider/model": 42 } })
  harness.load()
  const editor = () => findNode(harness.nodes.get("#plan-allowances"), entry => entry.attributes?.id === "plan-allowances-input")
  editor().value = "provider/model: 42\nprovider/other: $100"
  editor().handlers.input()
  runInContext("renderBoard()", harness.context)
  assert.equal(editor().value, "provider/model: 42\nprovider/other: $100")
  await harness.click("#apply-options")
  assert.deepEqual(harness.requests(), [])
  assert.match(harness.field("#options-status").textContent, /line 2/)
  harness.click("#download-options")
  assert.match(harness.field("#options-status").textContent, /line 2/)
  assert.deepEqual(harness.draft().planAllowances, { "provider/model": 42 })
  editor().value = "provider/model: 42\nprovider/other: 100"
  editor().handlers.input()
  const pending = harness.click("#apply-options")
  assert.deepEqual(harness.body().options.planAllowances, { "provider/model": 42, "provider/other": 100 })
  harness.respond({ ok: true, json: async () => ({ revision: 2, options: harness.body().options, writable: true }) })
  await pending
})

test("settings renders the ignored directories editor, empty by default and with existing paths", async () => {
  const page = await readPage()
  const settings = page.slice(page.indexOf('id="panel-settings"'), page.indexOf('id="budget-readings"'))
  assert.match(settings, /id="ignored-projects"/)
  assert.ok(settings.indexOf('id="ignored-projects"') > settings.indexOf('id="limits"'), "editor sits after the settings summary")
  const fields = page.slice(page.indexOf('id="options-fields"'), page.indexOf("</fieldset>", page.indexOf('id="options-fields"')))
  assert.match(fields, /id="ignored-projects"/, "editor locks with the draft fieldset")

  const legacy = await pageHarness(baseOptions)
  legacy.load()
  assert.equal(legacy.editor().value, "")
  assert.equal(legacy.editor().getAttribute("aria-describedby"), "ignored-projects-hint")
  const hint = legacy.hint()
  assert.ok(hint, "the hint is rendered")
  assert.match(hint.textContent, /hides matching project directories currently listed here, and their descendants/)
  assert.match(hint.textContent, /including Sessions/)
  assert.match(hint.textContent, /Usage is still recorded and history is kept/)
  assert.match(hint.textContent, /Remove an entry to show it again/)
  assert.match(hint.textContent, /Budgets, routing and error counts are unchanged/)
  assert.match(hint.textContent, /Windows paths ignore case/)
  assert.match(hint.textContent, /An empty list ignores nothing/)

  const existing = await pageHarness({ ...baseOptions, ignoredProjectDirectories: ["C:/work/one", "/srv/two"] })
  existing.load()
  assert.equal(existing.editor().value, "C:/work/one\n/srv/two")
})

test("typing edits the shared draft and sends no API call before Apply", async () => {
  const harness = await pageHarness(baseOptions)
  harness.load()
  harness.type("  C:/work/one  \n\n/srv/two \r\n")
  assert.deepEqual(harness.requests(), [], "typing alone must not call the gateway")
  assert.deepEqual(harness.draft().ignoredProjectDirectories, ["C:/work/one", "/srv/two"])
})

test("Apply posts the edited paths with every other draft option preserved", async () => {
  const harness = await pageHarness({ ...baseOptions, ignoredProjectDirectories: ["C:/work/keep"] })
  harness.load()
  harness.type("C:/work/one\nC:/work/two")
  const pending = harness.click("#apply-options")
  assert.deepEqual(harness.requests(), ["/api/options"])
  assert.equal(harness.field("#options-fields").disabled, true, "the draft fieldset locks while saving")
  assert.equal(harness.field("#apply-options").disabled, true, "a pending save keeps Apply disabled")
  harness.click("#apply-options")
  assert.deepEqual(harness.requests(), ["/api/options"], "a second click must not start another save")
  harness.respond({
    ok: true,
    json: async () => ({ revision: 2, options: harness.body().options, writable: true, path: "fixture/settings.jsonc" }),
  })
  await pending
  assert.deepEqual(harness.body(), {
    options: { ...baseOptions, ignoredProjectDirectories: ["C:/work/one", "C:/work/two"] },
    revision: 1,
  })
  assert.equal(harness.field("#options-fields").disabled, false)
  assert.equal(harness.field("#apply-options").disabled, false)
  assert.match(harness.field("#options-status").textContent, /^Applied\. The current session is unchanged/)
})

test("a successful Apply refreshes an open dashboard once through the existing fetch path", async () => {
  const harness = await pageHarness(baseOptions)
  harness.load()
  runInContext("dashboardData={}", harness.context)
  harness.type("C:/work/one")
  const pending = harness.click("#apply-options")
  harness.respond({
    ok: true,
    json: async () => ({ revision: 2, options: harness.body().options, writable: true }),
  })
  await pending
  await Promise.resolve()
  assert.deepEqual(harness.requests(), ["/api/options", "/api/dashboard"], "one refresh, no poller")
})

test("Apply keeps a standalone imported report without fetching the dashboard", async () => {
  const harness = await pageHarness(baseOptions)
  harness.load()
  runInContext("currentReport={projectID:'imported'}", harness.context)
  harness.type("C:/work/one")
  const pending = harness.click("#apply-options")
  harness.respond({ ok: true, json: async () => ({ revision: 2, options: harness.body().options, writable: true }) })
  await pending
  assert.deepEqual(harness.requests(), ["/api/options"])
  assert.equal(runInContext("currentReport.projectID", harness.context), "imported")
})

test("read-only disables Apply while a failure keeps the edited paths", async () => {
  const harness = await pageHarness(baseOptions)
  harness.load()
  runInContext("canWrite=false;paintAccess()", harness.context)
  assert.equal(harness.field("#apply-options").disabled, true, "read-only disables Apply")
  runInContext("canWrite=true;paintAccess()", harness.context)
  assert.equal(harness.field("#apply-options").disabled, false)
  harness.type("C:/work/kept")
  const pending = harness.click("#apply-options")
  harness.respond({ ok: false, json: async () => ({ error: "Fixture failure" }) })
  await pending
  assert.equal(harness.field("#options-status").textContent, "Fixture failure")
  assert.deepEqual(harness.draft().ignoredProjectDirectories, ["C:/work/kept"], "a failed save keeps the draft")
  assert.equal(harness.field("#options-fields").disabled, false, "a failed save unlocks the fieldset")
  assert.equal(harness.field("#apply-options").disabled, false, "a failed save re-enables Apply")
})

test("removing every path applies an empty list", async () => {
  const harness = await pageHarness({ ...baseOptions, ignoredProjectDirectories: ["C:/work/one"] })
  harness.load()
  harness.type("")
  const pending = harness.click("#apply-options")
  harness.respond({ ok: true, json: async () => ({ revision: 2, options: harness.body().options, writable: true }) })
  await pending
  assert.deepEqual(harness.body().options.ignoredProjectDirectories, [])
})

test("invalid paths fail closed before any request", async () => {
  const harness = await pageHarness(baseOptions)
  harness.load()
  for (const value of ["relative/path", "C:/", "C:/work/*", "C:/work/../other", " //server/share "]) {
    harness.type(value)
    harness.click("#apply-options")
    assert.deepEqual(harness.requests(), [], `no save for ${JSON.stringify(value)}`)
    assert.match(harness.field("#options-status").textContent, /Ignored project director/, `${JSON.stringify(value)} is rejected`)
  }
})

test("preferred providers render in Settings and round-trip through Load and Apply", async () => {
  const page = await readPage()
  const settings = page.slice(page.indexOf('id="panel-settings"'), page.indexOf('id="budget-readings"'))
  assert.match(settings, /id="provider-priority"/, "the editor sits in the settings panel")

  const harness = await pageHarness({ ...baseOptions, providerPriority: ["claude-agent", "openai"] })
  harness.load()
  assert.equal(harness.priorityEditor().value, "claude-agent\nopenai")
  assert.equal(harness.priorityEditor().getAttribute("aria-describedby"), "provider-priority-hint")

  const field = harness.priorityEditor()
  field.value = "  openai  \n\nclaude-agent \r\n openai "
  field.handlers.input()
  assert.deepEqual(harness.requests(), [], "typing alone must not call the gateway")
  assert.deepEqual(harness.draft().providerPriority, ["openai", "claude-agent"], "typed entries are trimmed and deduplicated")

  const pending = harness.click("#apply-options")
  harness.respond({ ok: true, json: async () => ({ revision: 2, options: harness.body().options, writable: true }) })
  await pending
  assert.deepEqual(harness.body().options.providerPriority, ["openai", "claude-agent"])
})

test("usage sources render from the loaded draft with an untouched round-trip", async () => {
  const page = await readPage()
  const settings = page.slice(page.indexOf('id="panel-settings"'), page.indexOf('id="budget-readings"'))
  assert.match(settings, /id="usage-sources"/, "the editor sits in the settings panel")

  const empty = await pageHarness(baseOptions)
  empty.load()
  assert.equal(empty.usageSourcesEditor().value, "")

  const loaded = { openai: "codex", "google-agy-acp": "antigravity" }
  const harness = await pageHarness({ ...baseOptions, usageSources: loaded })
  harness.load()
  assert.equal(harness.usageSourcesEditor().value, "openai: codex\ngoogle-agy-acp: antigravity")
  assert.equal(harness.usageSourcesEditor().getAttribute("aria-describedby"), "usage-sources-hint")
  const hint = findNode(harness.nodes.get("#usage-sources"), entry => entry.attributes?.id === "usage-sources-hint")
  assert.match(hint.textContent, /openai: codex/)
  assert.match(hint.textContent, /An empty list maps no provider, which is a valid change/)

  assert.deepEqual(harness.requests(), [], "an untouched load makes no save")
  assert.deepEqual(harness.draft().usageSources, loaded, "an untouched load leaves the loaded mapping unchanged")
})

test("usage sources parse typed lines, drop blanks and keep the last repeat", async () => {
  const harness = await pageHarness({ ...baseOptions, usageSources: { openai: "codex" } })
  harness.load()
  const field = harness.usageSourcesEditor()
  field.value = "  openai: codex \n\n google-agy-acp: antigravity \r\n openai: go "
  field.handlers.input()
  assert.deepEqual(harness.requests(), [], "typing alone must not call the gateway")
  assert.deepEqual(harness.draft().usageSources, { openai: "go", "google-agy-acp": "antigravity" })

  const pending = harness.click("#apply-options")
  harness.respond({ ok: true, json: async () => ({ revision: 2, options: harness.body().options, writable: true }) })
  await pending
  assert.deepEqual(harness.body().options.usageSources, { openai: "go", "google-agy-acp": "antigravity" })
})

test("an unknown usage source is reported before Apply sends nothing", async () => {
  const harness = await pageHarness(baseOptions)
  harness.load()
  const field = harness.usageSourcesEditor()
  field.value = "openai: codex\nopenai-extra: quux"
  field.handlers.input()
  harness.click("#apply-options")
  assert.deepEqual(harness.requests(), [], "an unknown source blocks the save")
  assert.match(harness.field("#options-status").textContent, /line 2/)
  assert.match(harness.field("#options-status").textContent, /unknown source "quux"/)
  assert.match(harness.field("#options-status").textContent, /antigravity/)

  field.value = "openai: codex\nopenai-extra: cursor"
  field.handlers.input()
  const pending = harness.click("#apply-options")
  harness.respond({ ok: true, json: async () => ({ revision: 2, options: harness.body().options, writable: true }) })
  await pending
  assert.deepEqual(harness.body().options.usageSources, { openai: "codex", "openai-extra": "cursor" })
})

test("an empty usage sources editor applies no mappings", async () => {
  const harness = await pageHarness({ ...baseOptions, usageSources: { openai: "codex" } })
  harness.load()
  const field = harness.usageSourcesEditor()
  field.value = ""
  field.handlers.input()
  assert.deepEqual(harness.draft().usageSources, {})
  const pending = harness.click("#apply-options")
  harness.respond({ ok: true, json: async () => ({ revision: 2, options: harness.body().options, writable: true }) })
  await pending
  assert.deepEqual(harness.body().options.usageSources, {})
})
