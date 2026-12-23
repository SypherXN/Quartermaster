import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import plugin, { startCheckoutLocalUi } from "../src/index.ts"
import { MODULE_COOLDOWN_STORAGE_KEY, type ModuleSelection } from "../src/modules.ts"
import { TokenLedger } from "../src/telemetry/ledger.ts"
import { fixtureConfiguration } from "./configuration-fixture.ts"

function fakeRpc(status = async () => ({})) {
  return Object.assign(() => ({ status }), {
    register: async () => ({ dispose() {} }),
  })
}

async function* noEvents() {}

/** The TCP port a listening server bound; fails loudly if it is a pipe or not yet listening. */
function portOf(server: Server): number {
  const address = server.address()
  assert.ok(address && typeof address === "object", "server is listening on a TCP port")
  return address.port
}

const storage = {
  get: async () => undefined,
  set: async () => {},
  remove: async () => {},
  scan: async () => ({ entries: [] }),
}

function fakeContext(extra: Record<string, unknown> = {}) {
  return {
    location: { project: { id: "project-test" } },
    event: { subscribe: () => noEvents() },
    session: {
      get: async () => { throw new Error("not used") },
      hook: async () => ({ dispose() {} }),
    },
    storage,
    // A real context always exposes the catalog; routing registration reads it.
    model: { list: async () => ({ data: [] }) },
    quartermasterLocalUi: async () => "skipped",
    ...extra,
  }
}

async function settingsProject(settings: unknown) {
  const directory = await mkdtemp(join(tmpdir(), "qm-plugin-"))
  await writeFile(join(directory, "opencode.json"), JSON.stringify({ plugins: [{ package: "quartermaster" }] }))
  await writeFile(join(directory, "quartermaster.jsonc"), `${JSON.stringify(settings, null, 2)}\n`)
  return directory
}

test("plugin loads and disposes without changing agent configuration", async () => {
  assert.equal(plugin.id, "quartermaster")
  assert.equal(typeof plugin.setup, "function")

  const cleanup = await plugin.setup(fakeContext({ rpc: fakeRpc() }) as never)
  if (typeof cleanup === "function") await cleanup()
})

test("plugin disposal releases the in-memory rows of its own storage handle only", async () => {
  const RAW = "quartermaster:telemetry:v1:"
  const values = new Map<string, unknown>()
  let rawScans = 0
  const domain = () => ({
    get: async (key: string) => structuredClone(values.get(key)),
    set: async (key: string, value: unknown) => { values.set(key, structuredClone(value)) },
    remove: async (key: string) => { values.delete(key) },
    scan: async ({ prefix, after, limit = 100 }: { prefix: string; after?: string; limit?: number }) => {
      if (prefix === RAW && after === undefined) rawScans++
      const keys = [...values.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
      const page = keys.slice(0, limit)
      return { entries: page.map((key) => ({ key, value: structuredClone(values.get(key)) })), ...(keys.length > limit ? { next: page.at(-1)! } : {}) }
    },
  })
  const storage = domain()
  const ledger = new TokenLedger(storage as never)
  await ledger.ingest({
    hostContractVersion: "2.0.18", sourceEvent: "session.step.ended", hostEventID: "one", hostMessageID: "message-one",
    hostSessionID: "session", hostProjectID: "project-x", parentSessionID: null, hostAgentID: null,
    providerID: "p", modelID: "m", variant: null, completedAt: Date.now(),
    counts: { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, usageStatus: "reported", partial: false, hostCostUSD: null,
  })
  const other = new TokenLedger(domain() as never) // Another instance's handle over the same store.
  await other.list()
  await ledger.list() // This handle's rows are now held in memory.
  const scans = rawScans

  const cleanup = await plugin.setup(fakeContext({ rpc: fakeRpc(), storage }) as never)
  if (typeof cleanup !== "function") throw new Error("plugin setup did not return cleanup")
  await cleanup()
  assert.deepEqual((await ledger.list()).map((row) => row.hostEventID), ["one"])
  assert.equal(rawScans, scans + 1, "disposal released this instance's rows, so the read scanned again")
  await other.list()
  assert.equal(rawScans, scans + 1, "the other handle keeps its rows")
})

// Setup's configured budget read is fresh and fills no copy, so there is no
// real setup step that warms the token raw cache before the injected failure.
// The copy is therefore warmed on the same handle by an independent read here;
// the failure must release that handle's rows and leave another handle's copy.
test("failed setup releases the cached rows warmed on its own handle, leaving another handle's cache", async () => {
  const RAW = "quartermaster:telemetry:v1:"
  const values = new Map<string, unknown>()
  let rawScans = 0
  const domain = () => ({
    get: async (key: string) => structuredClone(values.get(key)),
    set: async (key: string, value: unknown) => { values.set(key, structuredClone(value)) },
    remove: async (key: string) => { values.delete(key) },
    scan: async ({ prefix, after, limit = 100 }: { prefix: string; after?: string; limit?: number }) => {
      if (prefix === RAW && after === undefined) rawScans++
      const keys = [...values.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
      const page = keys.slice(0, limit)
      return { entries: page.map((key) => ({ key, value: structuredClone(values.get(key)) })), ...(keys.length > limit ? { next: page.at(-1)! } : {}) }
    },
  })
  const storage = domain()
  const ledger = new TokenLedger(storage as never)
  await ledger.ingest({
    hostContractVersion: "2.0.18", sourceEvent: "session.step.ended", hostEventID: "one", hostMessageID: "message-one",
    hostSessionID: "session", hostProjectID: "project-x", parentSessionID: null, hostAgentID: null,
    providerID: "p", modelID: "m", variant: null, completedAt: Date.now(),
    counts: { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, usageStatus: "reported", partial: false, hostCostUSD: null,
  })
  const other = new TokenLedger(domain() as never)
  await other.list()
  await ledger.list()
  const directory = await settingsProject({
    budgets: [{ id: "cap", dimension: "project", limitTokens: 1, windowMs: 10000 }],
  })
  try {
    await assert.rejects(
      async () => plugin.setup(fakeContext({
        location: { directory, project: { id: "project-x" } },
        quartermasterConfigurationReader: fixtureConfiguration,
        rpc: Object.assign(() => ({ status: async () => ({}) }), {
          register: async () => { throw new Error("rpc boom") },
        }),
        storage,
      }) as never),
      /rpc boom/,
    )
    const scansAfterSetup = rawScans
    assert.deepEqual((await ledger.list()).map((row) => row.hostEventID), ["one"])
    assert.equal(rawScans, scansAfterSetup + 1, "failed setup released this instance's rows, so the read scanned again")
    await other.list()
    assert.equal(rawScans, scansAfterSetup + 1, "the other handle keeps its rows")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("plugin rejects settings left on the plugin entry", async () => {
  await assert.rejects(
    async () => plugin.setup(fakeContext({ options: { plans: { review: [] } } }) as never),
    /quartermaster\.jsonc beside the OpenCode config/,
  )
})

test("an invalid settings file does not stop startup", async () => {
  const directory = await settingsProject({ plans: { review: [] } })
  try {
    const cleanup = await plugin.setup(fakeContext({
      location: { directory, project: { id: "project-test" } },
      quartermasterConfigurationReader: fixtureConfiguration,
      rpc: fakeRpc(),
    }) as never)
    if (typeof cleanup === "function") await cleanup()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("missing usage RPC does not prevent plugin startup", async () => {
  const directory = await settingsProject({ usageSources: { "provider-a": "codex" } })
  const warnings: unknown[][] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    const ctx = fakeContext({
      location: { directory, project: { id: "project-test" } },
      quartermasterConfigurationReader: fixtureConfiguration,
      rpc: fakeRpc(async () => { throw new Error("RPC not found") }),
    })
    const cleanup = await plugin.setup(ctx as never)
    if (typeof cleanup === "function") await cleanup()
    assert.match(warnings.map((entry) => entry.join(" ")).join("\n"), /opencode-usage status unavailable/)
  } finally {
    console.warn = warn
    await rm(directory, { recursive: true, force: true })
  }
})

test("modules-only startup supports recommendation status without native capabilities", async () => {
  const directory = await settingsProject({ modules: { opr: { models: ["opencode/jev-free", "opencode/jev-paid"] } } })
  let handlers: Record<string, (input: unknown) => Promise<Record<string, unknown>>> | undefined
  let disposed = false
  const reads: string[] = []
  const forbidden = new Proxy({}, { get: () => { throw new Error("native access forbidden") } })
  const rpc = Object.assign(() => { throw new Error("external RPC forbidden") }, {
    register: async (_definition: unknown, methods: typeof handlers) => {
      handlers = methods
      return { dispose: async () => { disposed = true; handlers = undefined } }
    },
  })
  const ctx = fakeContext({
    location: { directory, project: { id: "project-test" } },
    quartermasterConfigurationReader: fixtureConfiguration,
    agent: forbidden, model: forbidden, session: undefined, rpc,
    storage: { ...storage, get: async (key: string) => {
      reads.push(key)
      return { cooldowns: [{ module: "opr", providerID: "opencode", modelID: "jev-free", until: Number.MAX_SAFE_INTEGER }] }
    } },
  })
  const cleanup = await plugin.setup(ctx as never)
  try {
    assert.deepEqual(reads, [`${MODULE_COOLDOWN_STORAGE_KEY}/project-test`])
    const status = await handlers!.status({})
    assert.equal(status.status, "unconfigured", "native status is unchanged")
    const result = (status.modules as Record<string, ModuleSelection>).opr
    if (result.status !== "selected") throw new Error("expected paid recommendation")
    assert.deepEqual(result.selected, { providerID: "opencode", modelID: "jev-paid" })
    assert.equal(result.candidates[0].reason, "cooldown")
    assert.equal(result.candidates[1].health, "unknown")
    assert.equal((await handlers!.select({ agent: "reviewer" })).status, "no-plan")
    assert.equal(typeof handlers!.selectModule, "function")
  } finally {
    if (typeof cleanup === "function") await cleanup()
    await rm(directory, { recursive: true, force: true })
  }
  assert.equal(disposed, true)
})

test("plugin setup starts the local UI for the loaded project", async () => {
  const calls: string[] = []
  const cleanup = await plugin.setup(fakeContext({
    location: { directory: "C:\\work", project: { id: "project-test" } },
    quartermasterLocalUi: async (directory: string) => {
      calls.push(directory)
      return "running"
    },
    rpc: fakeRpc(),
  }) as never)
  if (typeof cleanup === "function") await cleanup()
  assert.deepEqual(calls, ["C:\\work"])
})

test("plugin shutdown stops the local UI it started", async () => {
  let stopped = false
  const cleanup = await plugin.setup(fakeContext({
    location: { directory: "C:\\work", project: { id: "project-test" } },
    quartermasterLocalUi: async (_directory: string, options?: { retain?: (stop: () => void) => void }) => {
      options?.retain?.(() => { stopped = true })
      return "started"
    },
    rpc: fakeRpc(),
  }) as never)
  assert.equal(stopped, false)
  if (typeof cleanup !== "function") throw new Error("plugin setup did not return cleanup")
  await cleanup()
  assert.equal(stopped, true)
})

test("plugin setup failure stops the local UI it started", async () => {
  let stopped = false
  await assert.rejects(async () => plugin.setup(fakeContext({
    location: { directory: "C:\\work", project: { id: "project-test" } },
    quartermasterLocalUi: async (_directory: string, options?: { retain?: (stop: () => void) => void }) => {
      options?.retain?.(() => { stopped = true })
      return "started"
    },
    storage: { ...storage, get: async () => { throw new Error("storage down") } },
    rpc: fakeRpc(),
  }) as never), /storage down/)
  assert.equal(stopped, true)
})

test("a local UI startup failure does not stop the plugin", async () => {
  const warnings: unknown[][] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    const cleanup = await plugin.setup(fakeContext({
      location: { directory: "C:\\work", project: { id: "project-test" } },
      quartermasterLocalUi: async () => { throw new Error("ui down") },
      rpc: fakeRpc(),
    }) as never)
    if (typeof cleanup === "function") await cleanup()
    assert.match(warnings.map((entry) => entry.join(" ")).join("\n"), /ui down/)
  } finally {
    console.warn = warn
  }
})

test("checkout local UI startup skips, disables, and reports the loopback URL", async () => {
  let loaded = false
  const load = async () => { loaded = true; return { ensureLocalUi: async () => "started" } }
  assert.equal(await startCheckoutLocalUi(undefined, { env: {}, load }), "skipped")
  assert.equal(await startCheckoutLocalUi("  ", { env: {}, load }), "skipped")
  assert.equal(loaded, false)
  assert.equal(await startCheckoutLocalUi("C:\\work", {
    env: { QUARTERMASTER_LOCAL_UI: "0" },
    load,
  }), "disabled")
  assert.equal(loaded, false)
  assert.equal(await startCheckoutLocalUi("C:\\work", {
    env: {},
    scriptUrl: new URL("./missing-local-ui.mjs", import.meta.url),
    load,
  }), "absent")
  assert.equal(loaded, false)
  assert.equal(await startCheckoutLocalUi("C:\\work", {
    env: {},
    load: async () => ({}),
  }), "absent")

  const calls: { projectDirectory: string }[] = []
  const notes: string[] = []
  const info = console.info
  console.info = (...args: unknown[]) => { notes.push(args.join(" ")) }
  try {
    assert.equal(await startCheckoutLocalUi("C:\\work", {
      env: { QUARTERMASTER_LOCAL_UI_PORT: "4188" },
      load: async () => ({
        ensureLocalUi: async (options: { projectDirectory: string }) => {
          calls.push(options)
          return "started"
        },
      }),
    }), "started")
    assert.equal(await startCheckoutLocalUi("C:\\work", {
      env: {},
      load: async () => ({ ensureLocalUi: async () => "running" }),
    }), "running")
    assert.equal(await startCheckoutLocalUi("C:\\work", {
      env: {},
      load: async () => ({ ensureLocalUi: async () => "nope" }),
    }), "unavailable")
    const warn = console.warn
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
    try {
      assert.equal(await startCheckoutLocalUi("C:\\work", {
        env: {},
        load: async () => ({ ensureLocalUi: async () => { throw new Error("bind failed") } }),
      }), "unavailable")
    } finally {
      console.warn = warn
    }
    assert.match(warnings.join("\n"), /bind failed/)
  } finally {
    console.info = info
  }
  assert.deepEqual(calls, [{ projectDirectory: "C:\\work" }])
  assert.match(notes.join("\n"), /http:\/\/127\.0\.0\.1:4188\//)
  assert.equal(notes.filter((note) => /local UI at /.test(note)).length, 1)
})

test("checkout UI keeps the receiving host when its credential verifies", async (t) => {
  const host = createServer((req, res) => {
    const expected = `Basic ${Buffer.from("opencode:fake-host-password").toString("base64")}`
    if (req.headers.authorization !== expected) return void res.writeHead(401).end()
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pid: 1 }))
  })
  host.listen(0, "127.0.0.1")
  await once(host, "listening")
  t.after(() => new Promise((done) => host.close(done)))
  let endpoint: unknown
  await startCheckoutLocalUi("C:\\work", {
    argv: ["opencode", "serve", "--port", String(portOf(host)), "--hostname", "127.0.0.1"],
    env: { OPENCODE_PASSWORD: "fake-host-password", OPENCODE_SERVER_PASSWORD: "fake-stale-password" },
    discover: async () => undefined,
    load: async () => ({ ensureLocalUi: async (options) => {
      endpoint = options.hostEndpoint
      return "running"
    } }),
  })
  assert.deepEqual(endpoint, {
    url: `http://127.0.0.1:${portOf(host)}`,
    auth: { type: "basic", username: "opencode", password: "fake-host-password" },
  })
})

test("checkout UI uses the registered service when the receiving host rejects the credential", async (t) => {
  const host = createServer((_req, res) => void res.writeHead(401).end())
  host.listen(0, "127.0.0.1")
  await once(host, "listening")
  t.after(() => new Promise((done) => host.close(done)))
  const service = createServer((req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from("opencode:service-password").toString("base64")}`)
      return void res.writeHead(401).end()
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pid: 2 }))
  })
  service.listen(0, "127.0.0.1")
  await once(service, "listening")
  t.after(() => new Promise((done) => service.close(done)))
  let endpoint: unknown
  await startCheckoutLocalUi("C:\\work", {
    argv: ["opencode", "serve", "--port", String(portOf(host)), "--hostname", "127.0.0.1"],
    env: { OPENCODE_PASSWORD: "wrong-password" },
    discover: async () => ({
      url: `http://127.0.0.1:${portOf(service)}`,
      auth: { type: "basic", username: "opencode", password: "service-password" },
    }) as never,
    load: async () => ({ ensureLocalUi: async (options) => {
      endpoint = options.hostEndpoint
      return "running"
    } }),
  })
  assert.deepEqual(endpoint, {
    url: `http://127.0.0.1:${portOf(service)}`,
    auth: { type: "basic", username: "opencode", password: "service-password" },
  })
})

test("checkout UI forwards no unverified guess and never reads an OpenChamber origin", async (t) => {
  const host = createServer((_req, res) => void res.writeHead(401).end())
  host.listen(0, "127.0.0.1")
  await once(host, "listening")
  t.after(() => new Promise((done) => host.close(done)))
  let proxyHits = 0
  const proxy = createServer((_req, res) => {
    proxyHits += 1
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pid: 3 }))
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  t.after(() => new Promise((done) => proxy.close(done)))
  let received: { hostEndpoint?: unknown } | undefined
  const lines: string[] = []
  const { info, warn } = console
  console.info = (...args: unknown[]) => { lines.push(args.join(" ")) }
  console.warn = (...args: unknown[]) => { lines.push(args.join(" ")) }
  try {
    await startCheckoutLocalUi("C:\\work", {
      argv: ["opencode", "serve", "--port", String(portOf(host)), "--hostname", "127.0.0.1"],
      env: {
        OPENCODE_PASSWORD: "secret-guess-one",
        OPENCHAMBER_UI_PASSWORD: "secret-guess-two",
        OPENCHAMBER_URL: `http://127.0.0.1:${portOf(proxy)}`,
        OPENCHAMBER_PORT: String(portOf(proxy)),
      },
      discover: async () => undefined,
      load: async () => ({ ensureLocalUi: async (options) => { received = options; return "running" } }),
    })
  } finally {
    console.info = info
    console.warn = warn
  }
  assert.ok(received)
  assert.equal("hostEndpoint" in received, false)
  assert.equal(proxyHits, 0)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /local UI host credential: none verified/)
  assert.match(lines[0], /OPENCODE_PASSWORD, OPENCHAMBER_UI_PASSWORD rejected \(HTTP 401\)/)
  assert.match(lines[0], /registered service: not registered/)
  assert.doesNotMatch(lines[0], /secret-guess/)
})

test("checkout UI logs one secret-free line naming the verified branch", async (t) => {
  const host = createServer((req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from("opencode:fake-host-password").toString("base64")}`)
      return void res.writeHead(401).end()
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pid: 1 }))
  })
  host.listen(0, "127.0.0.1")
  await once(host, "listening")
  t.after(() => new Promise((done) => host.close(done)))
  const lines: string[] = []
  const { info, warn } = console
  console.info = (...args: unknown[]) => { lines.push(args.join(" ")) }
  console.warn = (...args: unknown[]) => { lines.push(args.join(" ")) }
  try {
    await startCheckoutLocalUi("C:\\work", {
      argv: ["opencode", "serve", "--port", String(portOf(host))],
      env: { OPENCODE_SERVER_PASSWORD: "fake-host-password" },
      discover: async () => undefined,
      load: async () => ({ ensureLocalUi: async () => "running" }),
    })
  } finally {
    console.info = info
    console.warn = warn
  }
  assert.deepEqual(lines, ["[quartermaster] local UI host credential: verified from environment variable OPENCODE_SERVER_PASSWORD"])
})

test("checkout UI never presents the registered service credential to a non-loopback address", async () => {
  const lines: string[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => { lines.push(args.join(" ")) }
  let received: { hostEndpoint?: unknown } | undefined
  try {
    await startCheckoutLocalUi("C:\\work", {
      argv: ["opencode", "serve", "--port", "1"],
      env: {},
      discover: async () => ({ url: "http://192.0.2.1:9", auth: { type: "basic", username: "opencode", password: "service-password" } }) as never,
      load: async () => ({ ensureLocalUi: async (options) => { received = options; return "running" } }),
    })
  } finally {
    console.warn = warn
  }
  assert.equal("hostEndpoint" in (received ?? {}), false)
  assert.match(lines[0], /registered service: rejected \(not a loopback address\)/)
  assert.doesNotMatch(lines[0], /service-password/)
})

test("checkout UI notes a process without a loopback serve endpoint", async () => {
  const lines: string[] = []
  const info = console.info
  console.info = (...args: unknown[]) => { lines.push(args.join(" ")) }
  try {
    await startCheckoutLocalUi("C:\\work", {
      argv: ["opencode", "serve", "--stdio"],
      env: {},
      load: async () => ({ ensureLocalUi: async () => "running" }),
    })
  } finally {
    console.info = info
  }
  assert.equal(lines.length, 1)
  assert.match(lines[0], /no loopback serve endpoint/)
})

test("a module-driven settings adoption also clears the banked reset latch", async () => {
  const day = 24 * 60 * 60_000
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const base = { authenticated: true, checkedAt: nowIso, stale: false, error: null, windows: [], nextAvailableAt: null, availability: "unknown" }
  const snapshot = (usedPercent: number) => ({
    schemaVersion: 1, updatedAt: nowIso, models: { go: {} },
    sources: {
      go: base,
      codex: {
        ...base,
        windows: [{ name: "secondary_7d", usedPercent, state: "ok", resetsAt: new Date(nowMs + 3 * day).toISOString() }],
        bankedResets: [{ kind: "weekly", count: 1, expiresAt: new Date(nowMs + 2 * day).toISOString() }],
      },
      cursor: base,
    },
  })
  const settings = (preferExpiringBankedResets: boolean) => ({
    categories: { main: { models: ["provider-a/primary"] } },
    plans: { review: [{ category: "main" }] },
    agents: { reviewer: "review" },
    usageSources: { "provider-a": "codex" },
    modules: { opr: { models: ["provider-a/primary"] } },
    preferExpiringBankedResets,
    bankedResetExpiryHorizonMs: day,
  })
  const directory = await settingsProject(settings(true))
  const path = join(directory, "quartermaster.jsonc")
  let current = snapshot(30) // behind pace, so startup latches
  let handlers!: Record<string, (input: unknown, call?: unknown) => Promise<Record<string, unknown>>>
  const rpc = Object.assign(() => ({ status: async () => current }), {
    register: async (_definition: unknown, methods: typeof handlers) => {
      handlers = methods
      return { dispose: async () => {} }
    },
  })
  const cleanup = await plugin.setup(fakeContext({
    location: { directory, project: { id: "project-test" } },
    quartermasterConfigurationReader: fixtureConfiguration,
    model: { list: async () => ({ data: [{ providerID: "provider-a", id: "primary", enabled: true }] }) },
    agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
    rpc,
  }) as never)
  try {
    const boosted = async () => (await handlers.status({})).boostedModels as unknown[] | undefined
    assert.equal((await boosted())?.length, 1, "sanity: latch is active initially")

    await writeFile(path, JSON.stringify(settings(false)))
    await handlers.selectModule({ module: "opr" }, { signal: new AbortController().signal })

    // A different size, so the change is seen whatever the mtime resolution.
    await writeFile(path, `${JSON.stringify(settings(true))}\n\n`)
    current = snapshot(70) // 105% projection: boosted only by a surviving latch
    await handlers.explain({ agent: "reviewer" })
    assert.equal(await boosted(), undefined)
  } finally {
    if (typeof cleanup === "function") await cleanup()
    await rm(directory, { recursive: true, force: true })
  }
})
