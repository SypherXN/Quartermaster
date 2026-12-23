import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { applyProjectQuartermasterOptions, parseProjectConfig, readProjectQuartermasterOptions } from "../src/project-options.ts"
import { createServer } from "node:http"
import { connect as connectNet } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { createLocalUiServer, ensureLocalUi, localUiListenError, redactDetail, localUiOwnerCount, shouldOpenLocalUiBrowser, watchLocalUiParent } from "../src/local-ui.mjs"
import { fixtureConfiguration } from "./configuration-fixture.ts"

const report = { apiVersion: 1, status: "ok", projectID: "project-a", generatedAt: 1, totals: {}, costs: {} }
const plans = { apiVersion: 1, status: "unconfigured", plans: { review: ["provider/model"] }, agents: { reviewer: "review" }, workTypes: {}, sources: {} }

function locationBody() {
  return { directory: process.cwd(), project: { id: "project-a", directory: process.cwd() } }
}

test("local gateway scopes authenticated report RPC to its configured project", async (t) => {
  let upstreamRequest
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (url.pathname === "/api/rpc/quartermaster/report") {
      upstreamRequest = {
        method: request.method,
        url,
        authorization: request.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString()),
      }
    }
    response.writeHead(200, { "content-type": "application/json" })
    if (url.pathname === "/api/location") response.end(JSON.stringify(locationBody()))
    else if (url.pathname.endsWith("/status")) response.end(JSON.stringify({ output: plans }))
    else response.end(JSON.stringify({ output: report }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))

  const upstreamPort = upstream.address().port
  const local = createLocalUiServer({
    openCodeURL: `http://127.0.0.1:${upstreamPort}`,
    token: "server-only-test-token",
    projectDirectory: process.cwd(),
    port: 0,
  })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))

  const origin = `http://127.0.0.1:${local.address().port}`
  const response = await fetch(`${origin}/api/report`, {
    headers: { origin, "sec-fetch-site": "same-origin" },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    ...report,
    plans: plans.plans,
    agents: plans.agents,
    workTypes: plans.workTypes,
    availability: { status: "unconfigured", sources: {} },
  })
  assert.equal(upstreamRequest.method, "POST")
  assert.equal(upstreamRequest.url.pathname, "/api/rpc/quartermaster/report")
  assert.equal(upstreamRequest.url.searchParams.get("location[directory]"), process.cwd())
  assert.equal(upstreamRequest.authorization, `Basic ${Buffer.from("opencode:server-only-test-token").toString("base64")}`)
  assert.deepEqual(upstreamRequest.body, { input: { limit: 50, offset: 0 } })

  const denied = await fetch(`${origin}/api/report`, {
    headers: { origin: "http://attacker.invalid", "sec-fetch-site": "cross-site" },
  })
  assert.equal(denied.status, 403)
})

test("local gateway allows direct navigation and rejects a bad or oversized report", async (t) => {
  let reports = 0
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    if (url.pathname === "/api/location") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify(reports === 0 ? locationBody() : { directory: process.cwd(), project: { id: "other-project", directory: process.cwd() } }))
      return
    }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(++reports === 1
      ? JSON.stringify({ output: { apiVersion: 1, status: "ok", projectID: "other-project", totals: {}, costs: {} } })
      : `{"pad":"${"x".repeat(2_000_001)}"}`)
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({
    openCodeURL: `http://127.0.0.1:${upstream.address().port}`,
    token: "token",
    projectDirectory: process.cwd(),
    port: 0,
  })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  assert.equal((await fetch(origin, { headers: { "sec-fetch-site": "none" } })).status, 200)
  assert.equal((await fetch(`${origin}/api/report`, { headers: { "sec-fetch-site": "none" } })).status, 403)
  assert.equal((await fetch(`${origin}/api/report`)).status, 502)
  assert.equal((await fetch(`${origin}/api/report`)).status, 502)
  assert.equal((await fetch(`${origin}/missing`)).status, 404)
})

test("local gateway applies options only for its project", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qm-ui-"))
  const other = await mkdtemp(join(tmpdir(), "qm-ui-other-"))
  const text = `{
    "model": "keep",
    "plugins": [{ "package": "quartermaster" }]
  }
`
  const settingsText = `{
  "plans": {
    "review": [
      "provider-a/old"
    ]
  }
}
`
  await writeFile(join(root, "opencode.json"), text)
  await writeFile(join(other, "opencode.json"), text)
  await writeFile(join(root, "quartermaster.jsonc"), settingsText)
  await writeFile(join(other, "quartermaster.jsonc"), settingsText)
  let locationDirectory = root
  let configReads = 0
  const upstream = createServer(async (request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    if (new URL(request.url, "http://127.0.0.1").pathname === "/api/config") {
      configReads += 1
      assert.equal(request.headers.authorization, `Basic ${Buffer.from("opencode:token").toString("base64")}`)
      assert.equal(new URL(request.url, "http://127.0.0.1").searchParams.get("location[directory]"), root)
      response.end(JSON.stringify(await fixtureConfiguration(root)))
    } else {
      response.end(JSON.stringify({ directory: locationDirectory, project: { id: "project-a", directory: locationDirectory } }))
    }
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({
    openCodeURL: `http://127.0.0.1:${upstream.address().port}`,
    token: "token",
    projectDirectory: root,
    port: 0,
  })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    await new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
    await rm(other, { recursive: true, force: true })
  })
  const origin = `http://127.0.0.1:${local.address().port}`
  const headers = { origin, "sec-fetch-site": "same-origin" }
  const loaded = await fetch(`${origin}/api/options`, { headers })
  assert.equal(loaded.status, 200)
  const current = await loaded.json()
  assert.equal(current.path, undefined, "the settings path stays on this machine")
  const applied = await fetch(`${origin}/api/options`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ revision: current.revision, options: { plans: { review: ["provider-a/new"] } } }),
  })
  assert.equal(applied.status, 200)
  assert.equal((await applied.json()).path, undefined, "an apply never answers with the settings path")
  assert.equal(await readFile(join(root, "opencode.json"), "utf8"), text)
  assert.match(await readFile(join(root, "quartermaster.jsonc"), "utf8"), /provider-a\/new/)
  assert.equal(await readFile(join(other, "opencode.json"), "utf8"), text)
  assert.equal(await readFile(join(other, "quartermaster.jsonc"), "utf8"), settingsText)
  const before = await readFile(join(root, "quartermaster.jsonc"), "utf8")
  const stale = await fetch(`${origin}/api/options`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ revision: 1, options: { plans: { review: ["provider-a/stale"] } } }),
  })
  assert.equal(stale.status, 409)
  assert.equal(await readFile(join(root, "opencode.json"), "utf8"), text)
  assert.equal(await readFile(join(root, "quartermaster.jsonc"), "utf8"), before)
  const denied = await fetch(`${origin}/api/options`, {
    method: "POST",
    headers: { origin: "http://attacker.invalid", "sec-fetch-site": "cross-site", "content-type": "application/json" },
    body: JSON.stringify({ revision: current.revision, options: { plans: { review: ["provider-a/stolen"] } } }),
  })
  assert.equal(denied.status, 403)
  assert.equal(await readFile(join(root, "opencode.json"), "utf8"), text)
  assert.equal(await readFile(join(root, "quartermaster.jsonc"), "utf8"), before)
  locationDirectory = other
  const previousReads = configReads
  assert.equal((await fetch(`${origin}/api/options`, { headers })).status, 409)
  assert.equal((await fetch(`${origin}/api/options`, {
    method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ revision: current.revision, options: {} }),
  })).status, 400)
  assert.equal(configReads, previousReads, "wrong location never reaches configuration sources")
  assert.equal(await readFile(join(root, "opencode.json"), "utf8"), text)
  assert.equal(await readFile(join(root, "quartermaster.jsonc"), "utf8"), before)
  assert.equal(await readFile(join(other, "opencode.json"), "utf8"), text)
  assert.equal(await readFile(join(other, "quartermaster.jsonc"), "utf8"), settingsText)
})

test("local gateway normalizes a localhost upstream to 127.0.0.1 and reaches it", async (t) => {
  const seen = []
  const upstream = createServer((request, response) => {
    seen.push(request.headers.host)
    response.writeHead(200, { "content-type": "application/json" })
    const url = new URL(request.url, "http://127.0.0.1")
    if (url.pathname === "/api/location") response.end(JSON.stringify(locationBody()))
    else if (url.pathname.endsWith("/status")) response.end(JSON.stringify({ output: plans }))
    else response.end(JSON.stringify({ output: report }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const upstreamPort = upstream.address().port
  // "localhost" may resolve to ::1 where nothing listens; the gateway pins it to 127.0.0.1 instead of throwing.
  const local = createLocalUiServer({
    openCodeURL: `http://localhost:${upstreamPort}`, token: "token", projectDirectory: process.cwd(), port: 0,
  })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const response = await fetch(`${origin}/api/report`, { headers: { origin, "sec-fetch-site": "same-origin" } })
  assert.equal(response.status, 200)
  assert.ok(seen.length > 0, "the upstream was reached")
  assert.ok(seen.every((host) => host === `127.0.0.1:${upstreamPort}`), `upstream saw only the pinned host: ${seen.join(",")}`)
})

test("local gateway rejects non-loopback upstreams and unsupported routes", () => {
  for (const openCodeURL of ["http://example.com:4096", "http://10.0.0.8:4096", "ftp://127.0.0.1:4096", "http://user:secret@127.0.0.1:4096"]) {
    assert.throws(() => createLocalUiServer({
      openCodeURL, token: "token", projectDirectory: process.cwd(),
    }), /loopback HTTP\(S\) origin without embedded credentials/)
  }
  for (const suffix of ["/prefix", "?query=1", "#fragment"]) {
    assert.throws(() => createLocalUiServer({
      openCodeURL: `http://127.0.0.1:4096${suffix}`, token: "token", projectDirectory: process.cwd(),
    }), /without embedded credentials/)
  }
})

test("dashboard gateway exposes allowlisted provider metadata and cached quota despite report failure", async (t) => {
  const secret = "never-forward-this-secret"
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    response.writeHead(200, { "content-type": "application/json" })
    if (url.pathname === "/api/location") return response.end(JSON.stringify(locationBody()))
    if (url.pathname === "/api/provider") return response.end(JSON.stringify({
      location: { directory: process.cwd(), project: { id: "project-a" } },
      data: [{ id: "demo", name: "Demo", options: { apiKey: secret }, headers: { authorization: secret } }],
    }))
    if (url.pathname === "/api/model") return response.end(JSON.stringify({
      location: { directory: process.cwd(), project: { id: "project-a" } },
      data: [{ id: "internal-row", modelID: "model-a", providerID: "demo", name: "Model A", enabled: true,
        limit: { context: 12000, input: 10000, output: 2000, secret: secret },
        capabilities: { tools: true, input: ["text", "image"], output: ["text"], temperature: false, headers: { key: secret } },
        cost: [
          { input: 0.000001, output: 0, cache: { read: 0, write: 0.000002 }, secret: secret },
          { input: 1.25, output: 2.5, cache: { read: 0.1, write: 0.2 }, tier: { type: "context", size: 128000, secret: secret } },
          { input: -1, output: 1, cache: { read: 1, write: 1 } },
          { input: 1, output: 1, cache: { read: 1, write: 1 }, tier: { type: "unknown", size: 10 } },
          { input: 1, output: 1, cache: { read: -1, write: 1 } },
          { input: null, output: 1, cache: { read: 1, write: 1 } },
        ], variants: [
          { id: "high reasoning", settings: { apiKey: secret }, headers: { authorization: secret }, body: { token: secret } },
          { id: "low" },
        ] },
        { id: "bad-optional", providerID: "demo", name: "Invalid optional metadata", limit: { context: -1, input: null, output: "bad" },
          capabilities: { tools: "yes", input: ["text", 1], output: null, temperature: 1 }, cost: [{ input: 1 }] }],
    }))
    if (url.pathname.endsWith("/status")) return response.end(JSON.stringify({ output: {
      ...plans, updatedAt: 111, reason: "cached status", bankedResetExpiryHorizonMs: 259_200_000,
      boostedModels: [
        { providerID: "demo", modelID: "no-expiry", expiresAt: null },
        { providerID: "demo", modelID: "missing-expiry" },
        { providerID: "demo", modelID: "m", expiresAt: 9_000_000_000_000, token: secret },
        { providerID: "demo", modelID: "expired", expiresAt: 99 }, { providerID: "demo", expiresAt: 9_000_000_000_000 },
      ], failureCooldowns: [
        { providerID: "demo", until: 999, classification: "hidden" },
      ], sources: { demo: { sourceID: "codex", authenticated: true, checkedAt: 123, stale: false,
        availability: "limited", nextAvailableAt: 456, bankedResets: [
          { kind: "model", model: "m", count: 2, expiresAt: 99, spendable: true, token: secret },
          { kind: "bogus", count: 1, expiresAt: null }, { kind: "weekly", count: 0, expiresAt: null },
          { kind: "session", count: 1, expiresAt: "soon" }, { kind: "general", count: 1, expiresAt: null },
        ], windows: [{ name: "weekly", usedPercent: 82,
          state: "rate-limited", resetsAt: 789, resetEstimated: true, token: secret }] } },
    } }))
    return response.end(JSON.stringify({ output: { status: "unavailable", reason: secret } }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({ openCodeURL: `http://127.0.0.1:${upstream.address().port}`, token: secret,
    projectDirectory: process.cwd(), port: 0 })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const headers = { origin, "sec-fetch-site": "same-origin" }
  const catalogResponse = await fetch(`${origin}/api/providers`, { headers })
  assert.equal(catalogResponse.status, 200)
  const catalog = await catalogResponse.json()
  assert.equal(catalog.providers[0].models[0].name, "Model A")
  assert.deepEqual(catalog.providers[0].models[0], { id: "internal-row", name: "Model A", enabled: true,
    variants: ["high reasoning", "low"], context: 12000, input: 10000, output: 2000,
    capabilities: { tools: true, input: ["text", "image"], output: ["text"], temperature: false },
    cost: [
      { input: 0.000001, output: 0, cache: { read: 0, write: 0.000002 } },
      { input: 1.25, output: 2.5, cache: { read: 0.1, write: 0.2 }, tier: { type: "context", size: 128000 } },
    ] })
  assert.deepEqual(catalog.providers[0].models[1], { id: "bad-optional", name: "Invalid optional metadata", variants: [] })
  assert.equal(JSON.stringify(catalog).includes(secret), false)
  const dashboardResponse = await fetch(`${origin}/api/dashboard`, { headers })
  assert.equal(dashboardResponse.status, 200)
  const dashboard = await dashboardResponse.json()
  assert.equal(dashboard.projectID, "project-a")
  assert.deepEqual(dashboard.plans, plans.plans)
  assert.deepEqual(dashboard.agents, plans.agents)
  assert.equal(dashboard.availability.updatedAt, 111)
  assert.equal(dashboard.availability.reason, "cached status")
  assert.equal(dashboard.bankedResetExpiryHorizonMs, 259_200_000)
  assert.deepEqual(dashboard.boostedModels, [
    { providerID: "demo", modelID: "m", expiresAt: 9_000_000_000_000 },
    { providerID: "demo", modelID: "no-expiry", expiresAt: null },
  ], "a null expiry is kept and sorts last; an absent one is malformed")
  assert.deepEqual(dashboard.cooldowns, [{ providerID: "demo", until: 999 }])
  assert.equal(dashboard.report, null)
  assert.equal(dashboard.availability.sources.demo.windows[0].name, "weekly")
  assert.deepEqual(dashboard.availability.sources.demo.bankedResets, [
    { kind: "model", model: "m", count: 2, expiresAt: 99, spendable: true },
    { kind: "general", count: 1, expiresAt: null },
  ])
  assert.equal(JSON.stringify(dashboard).includes(secret), false)
})

test("dashboard omits boostedModels when availability is served from the cached snapshot", async (t) => {
  let statusCalls = 0
  const boost = [{ providerID: "demo", modelID: "m", expiresAt: 9_000_000_000_000 }]
  const source = { sourceID: "codex", authenticated: true, checkedAt: 123, stale: false, availability: "available",
    nextAvailableAt: null, windows: [{ name: "weekly", usedPercent: 10, state: "ok", resetsAt: 789 }] }
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    response.writeHead(200, { "content-type": "application/json" })
    if (url.pathname === "/api/location") return response.end(JSON.stringify(locationBody()))
    if (url.pathname.endsWith("/status")) {
      statusCalls += 1
      // The host empties its source list while it refreshes quota on the second poll.
      return response.end(JSON.stringify({ output: { ...plans, updatedAt: 111, boostedModels: boost,
        sources: statusCalls === 1 ? { demo: source } : {} } }))
    }
    return response.end(JSON.stringify({ output: report }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({ openCodeURL: `http://127.0.0.1:${upstream.address().port}`, token: "server-only-test-token",
    projectDirectory: process.cwd(), port: 0 })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const headers = { origin, "sec-fetch-site": "same-origin" }

  const live = await (await fetch(`${origin}/api/dashboard`, { headers })).json()
  assert.equal(live.availability.cached, false)
  assert.deepEqual(live.boostedModels, [{ providerID: "demo", modelID: "m", expiresAt: 9_000_000_000_000 }])

  const cached = await (await fetch(`${origin}/api/dashboard`, { headers })).json()
  assert.equal(statusCalls, 2)
  assert.equal(cached.availability.cached, true)
  assert.equal("boostedModels" in cached, false, "boost is not paired with cached quota")
})

test("dashboard strips the report sections the page never reads and keeps the rest", async (t) => {
  const upstreamReport = {
    ...report,
    breakdown: { items: [{ agentID: "reviewer", observedTokens: 10 }] },
    planAttribution: { status: "model-match-unique", complete: false },
    pluginAttribution: { attribution: "self-reported-unverified", verified: false },
    range: { since: 1, until: 2 },
    sessions: { items: [] },
  }
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    response.writeHead(200, { "content-type": "application/json" })
    if (url.pathname === "/api/location") return response.end(JSON.stringify(locationBody()))
    if (url.pathname === "/api/session") return response.end(JSON.stringify([]))
    if (url.pathname.endsWith("/status")) return response.end(JSON.stringify({ output: { ...plans, sources: {} } }))
    if (url.pathname.endsWith("/report")) return response.end(JSON.stringify({ output: upstreamReport }))
    return response.end(JSON.stringify({ output: { status: "unavailable" } }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({ openCodeURL: `http://127.0.0.1:${upstream.address().port}`, token: "token",
    projectDirectory: process.cwd(), port: 0 })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const dashboard = await (await fetch(`${origin}/api/dashboard`, { headers: { origin, "sec-fetch-site": "same-origin" } })).json()

  assert.equal(dashboard.report.breakdown, undefined, "breakdown is not sent to the page")
  assert.equal(dashboard.report.planAttribution, undefined, "plan attribution is not sent to the page")
  assert.equal(dashboard.report.pluginAttribution, undefined, "plugin attribution is not sent to the page")
  assert.deepEqual(Object.keys(dashboard.report).sort(),
    ["apiVersion", "costs", "generatedAt", "projectID", "range", "sessions", "status", "totals"])
  assert.deepEqual(dashboard.report.range, { since: 1, until: 2 }, "every other report section is unchanged")
  assert.deepEqual(dashboard.report.totals, upstreamReport.totals)
})

test("redactDetail strips credentials and absolute paths, preserves URLs, joins lines and caps the length", () => {
  assert.equal(redactDetail("failed http://user:secret@127.0.0.1:4096/x"), "failed http://[redacted]@127.0.0.1:4096/x")
  assert.equal(redactDetail("failed https://token@host/x"), "failed https://[redacted]@host/x")
  assert.equal(redactDetail("bad opencode:hunter2@127.0.0.1 here"), "bad [redacted]@127.0.0.1 here")
  assert.equal(redactDetail("line one\r\nline two\nthree"), "line one line two three")
  assert.equal(redactDetail("x".repeat(500)).length, 200)
  for (const text of ["http://a:b@h", "a:b@h", "//tok@h"]) assert.doesNotMatch(redactDetail(text), /\bb@|tok@|a:b/)
  for (const [input, leak] of [
    ["EACCES: permission denied, open '/home/u/.config/opencode/opencode.json'", "/home/u"],
    ["EACCES: permission denied, open /tmp/secret/opencode.json", "/tmp/secret"],
    ["EACCES: permission denied, open 'C:\\Users\\u\\opencode.json'", "Users"],
    ["failed reading C:/Users/u/opencode.json", "Users"],
    ["failed reading \\\\fileserver\\share\\opencode.json", "fileserver"],
  ]) {
    const out = redactDetail(input)
    assert.ok(!out.includes(leak), `expected ${JSON.stringify(input)} to redact ${leak}, got ${JSON.stringify(out)}`)
    assert.match(out, /\[redacted\]/)
  }
})

test("a failing status RPC reaches the 502 body as its own sanitised words", async (t) => {
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    if (url.pathname === "/api/location") {
      response.writeHead(200, { "content-type": "application/json" })
      return response.end(JSON.stringify(locationBody()))
    }
    if (url.pathname.endsWith("/status")) {
      response.writeHead(500, { "content-type": "application/json" })
      // A body far larger than the slice the gateway reads, with a credential in it.
      return response.end(JSON.stringify({ error: { message: `ledger scan exploded at http://u:pw@127.0.0.1/x ${"y".repeat(5000)}` } }))
    }
    response.writeHead(200, { "content-type": "application/json" })
    return response.end(JSON.stringify({ output: { status: "unavailable" } }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({ openCodeURL: `http://127.0.0.1:${upstream.address().port}`, token: "token",
    projectDirectory: process.cwd(), port: 0 })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const response = await fetch(`${origin}/api/dashboard`, { headers: { origin, "sec-fetch-site": "same-origin" } })
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.error, "Quartermaster status unavailable")
  assert.match(body.detail, /returned HTTP 500: ledger scan exploded/, "the RPC's own message, not just the status code")
  assert.doesNotMatch(body.detail, /u:pw|pw@/)
  assert.ok(body.detail.length <= 200)
  assert.deepEqual(Object.keys(body).sort(), ["detail", "error"])
})

test("dashboard forwards an explicit refresh and flags a report built before the request", async (t) => {
  const inputs = []
  let generatedAt = 1
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    response.writeHead(200, { "content-type": "application/json" })
    if (url.pathname === "/api/location") return response.end(JSON.stringify(locationBody()))
    if (url.pathname === "/api/session") return response.end(JSON.stringify([]))
    if (url.pathname.endsWith("/status")) return response.end(JSON.stringify({ output: { ...plans, sources: {} } }))
    if (url.pathname.endsWith("/report")) {
      inputs.push(JSON.parse(Buffer.concat(chunks).toString()).input)
      return response.end(JSON.stringify({ output: { ...report, generatedAt: generatedAt === "now" ? Date.now() + 60_000 : generatedAt } }))
    }
    return response.end(JSON.stringify({ output: { status: "unavailable" } }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({ openCodeURL: `http://127.0.0.1:${upstream.address().port}`, token: "token",
    projectDirectory: process.cwd(), port: 0 })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const get = async (path) => (await fetch(`${origin}${path}`, { headers: { origin, "sec-fetch-site": "same-origin" } })).json()

  const polled = await get("/api/dashboard")
  assert.equal(inputs.at(-1).refresh, undefined, "the silent poll does not force a rebuild")
  assert.equal(polled.reportReused, true, "an older report is labelled as reused")
  const clicked = await get("/api/dashboard?refresh=1")
  assert.equal(inputs.at(-1).refresh, true, "an explicit refresh reaches the report RPC")
  generatedAt = "now"
  assert.equal((await get("/api/dashboard?refresh=1")).reportReused, false, "a report built for this request is not reused")
  assert.equal(clicked.apiVersion, 1)
})

test("dashboard marks quota reused from the last snapshot as cached and fresh quota as not cached", async (t) => {
  let statusSources = { demo: { sourceID: "codex", authenticated: true, checkedAt: 123, stale: false,
    availability: "available", windows: [{ name: "5 hours", usedPercent: 30, state: "ok", resetsAt: 789 }] } }
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    response.writeHead(200, { "content-type": "application/json" })
    if (url.pathname === "/api/location") return response.end(JSON.stringify(locationBody()))
    if (url.pathname.endsWith("/status")) return response.end(JSON.stringify({ output: { ...plans, updatedAt: 111, sources: statusSources } }))
    return response.end(JSON.stringify({ output: { status: "unavailable" } }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({ openCodeURL: `http://127.0.0.1:${upstream.address().port}`, token: "token",
    projectDirectory: process.cwd(), port: 0 })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const headers = { origin, "sec-fetch-site": "same-origin" }
  const dashboard = async () => (await fetch(`${origin}/api/dashboard`, { headers })).json()

  const fresh = await dashboard()
  assert.equal(fresh.availability.cached, false, "a populated host status list is fresh")
  assert.equal(fresh.availability.sources.demo.windows[0].usedPercent, 30)

  statusSources = {}
  const reused = await dashboard()
  assert.equal(reused.availability.cached, true, "an empty host list reuses the old sources and flags them cached")
  assert.equal(reused.availability.sources.demo.windows[0].usedPercent, 30, "the old observation is still shown")

  statusSources = { demo: { sourceID: "antigravity", authenticated: true, checkedAt: 456, stale: false,
    availability: "available", windows: [{ name: "5 hours", usedPercent: 40, state: "ok", resetsAt: 789 }] } }
  const refreshed = await dashboard()
  assert.equal(refreshed.availability.cached, false, "a fresh host list clears the cached flag")
  assert.equal(refreshed.availability.sources.demo.windows[0].usedPercent, 40)
  assert.equal(refreshed.availability.sources.demo.sourceID, "antigravity", "an additive source ID is accepted")
})

test("provider catalog rejects malformed or cross-project model envelopes", async (t) => {
  let mode = "malformed"
  const upstream = createServer((request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname
    response.writeHead(200, { "content-type": "application/json" })
    if (path === "/api/location") return response.end(JSON.stringify(locationBody()))
    if (path === "/api/provider") return response.end(JSON.stringify({
      location: { directory: process.cwd(), project: { id: "project-a" } }, data: [{ id: "demo", name: "Demo" }],
    }))
    return response.end(JSON.stringify(mode === "malformed"
      ? { location: { directory: process.cwd(), project: { id: "project-a" } }, data: [{ id: "x", providerID: "demo" }] }
      : { location: { directory: process.cwd(), project: { id: "other-project" } }, data: [] }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({ openCodeURL: `http://127.0.0.1:${upstream.address().port}`, token: "token", projectDirectory: process.cwd(), port: 0 })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const headers = { origin, "sec-fetch-site": "same-origin" }
  assert.equal((await fetch(`${origin}/api/providers`, { headers })).status, 502)
  mode = "cross-project"
  assert.equal((await fetch(`${origin}/api/providers`, { headers })).status, 502)
})

test("local gateway saves the winning settings file outside the project", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qm-ui-project-"))
  const home = await mkdtemp(join(tmpdir(), "qm-ui-home-"))
  const registration = '{\n  "model": "keep",\n  "plugins": [{ "package": "quartermaster" }]\n}\n'
  const projectSettings = '{\n  "plans": { "review": ["provider-a/project"] }\n}\n'
  const outsideSettings = '{\n  "plans": { "review": ["provider-a/outside"] }\n}\n'
  await writeFile(join(root, "opencode.json"), registration)
  await writeFile(join(root, "quartermaster.jsonc"), projectSettings)
  await writeFile(join(home, "opencode.json"), registration)
  await writeFile(join(home, "quartermaster.jsonc"), outsideSettings)
  let pathless = false
  const sources = async () => pathless
    ? [{ type: "document", info: { plugins: [{ package: "quartermaster" }] } }]
    : [
      { type: "document", path: join(root, "opencode.json"), info: parseProjectConfig(registration) },
      { type: "document", path: join(home, "opencode.json"), info: parseProjectConfig(registration) },
    ]
  const upstream = createServer(async (request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    const path = new URL(request.url, "http://127.0.0.1").pathname
    if (path === "/api/config") response.end(JSON.stringify(await sources()))
    else response.end(JSON.stringify({ directory: root, project: { id: "project-a", directory: root } }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({
    openCodeURL: `http://127.0.0.1:${upstream.address().port}`, token: "token", projectDirectory: root, port: 0,
  })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    await new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  })
  const origin = `http://127.0.0.1:${local.address().port}`
  const headers = { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }
  const loaded = await (await fetch(`${origin}/api/options`, { headers })).json()
  const pluginView = await readProjectQuartermasterOptions(root, sources)
  assert.equal(pluginView.writable, false)
  assert.equal(loaded.writable, true)
  assert.equal(loaded.path, undefined, "the gateway never names the settings file it writes")
  assert.deepEqual(loaded.options.plans.review, ["provider-a/outside"])
  await assert.rejects(() => applyProjectQuartermasterOptions({
    directory: root, revision: loaded.revision, options: { plans: { review: ["provider-a/plugin"] } }, readConfiguration: sources,
  }), /outside the writable project/)
  assert.equal(await readFile(join(home, "quartermaster.jsonc"), "utf8"), outsideSettings)
  const applied = await fetch(`${origin}/api/options`, {
    method: "POST", headers, body: JSON.stringify({ revision: loaded.revision, options: { plans: { review: ["provider-a/saved"] } } }),
  })
  assert.equal(applied.status, 200)
  const saved = await applied.json()
  assert.equal(saved.writable, true)
  assert.equal(saved.path, undefined)
  assert.deepEqual(saved.options.plans.review, ["provider-a/saved"])
  assert.match(await readFile(join(home, "quartermaster.jsonc"), "utf8"), /provider-a\/saved/)
  assert.equal(await readFile(join(home, "quartermaster.jsonc.quartermaster.bak"), "utf8"), outsideSettings)
  assert.equal(await readFile(join(root, "quartermaster.jsonc"), "utf8"), projectSettings)
  assert.equal(await readFile(join(root, "opencode.json"), "utf8"), registration)
  assert.equal(await readFile(join(home, "opencode.json"), "utf8"), registration)
  const stale = await fetch(`${origin}/api/options`, {
    method: "POST", headers, body: JSON.stringify({ revision: loaded.revision, options: { plans: { review: ["provider-a/stale"] } } }),
  })
  assert.equal(stale.status, 409)
  assert.match(await readFile(join(home, "quartermaster.jsonc"), "utf8"), /provider-a\/saved/)
  pathless = true
  const readonly = await (await fetch(`${origin}/api/options`, { headers })).json()
  assert.equal(readonly.writable, false)
  assert.equal(readonly.path, undefined)
  const refused = await fetch(`${origin}/api/options`, {
    method: "POST", headers, body: JSON.stringify({ revision: readonly.revision, options: { plans: { review: ["provider-a/created"] } } }),
  })
  assert.equal(refused.status, 409)
  assert.match(await readFile(join(home, "quartermaster.jsonc"), "utf8"), /provider-a\/saved/)
})

test("options and prune failures answer without filesystem paths or internal error text", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qm-ui-errors-"))
  const missing = join(root, "gone")
  const registration = '{\n  "plugins": [{ "package": "quartermaster" }]\n}\n'
  await writeFile(join(root, "opencode.json"), registration)
  await writeFile(join(root, "quartermaster.jsonc"), "{}\n")
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    const location = url.searchParams.get("location[directory]")
    // A native failure the host would relay verbatim if nothing mapped it.
    if (url.pathname === "/api/project") {
      response.writeHead(500, { "content-type": "application/json" })
      return response.end(JSON.stringify({ error: `EACCES: permission denied, open '${join(missing, "projects.db")}'` }))
    }
    response.writeHead(200, { "content-type": "application/json" })
    if (url.pathname === "/api/config") return response.end(JSON.stringify(await fixtureConfiguration(root)))
    response.end(JSON.stringify({ directory: location, project: { id: "project-a", directory: location } }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const start = async (projectDirectory) => {
    const local = createLocalUiServer({
      openCodeURL: `http://127.0.0.1:${upstream.address().port}`, token: "token", projectDirectory, port: 0,
    })
    await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
    return `http://127.0.0.1:${local.address().port}`
  }
  t.after(() => rm(root, { recursive: true, force: true }))

  // A directory that vanished makes the reader throw a native ENOENT naming it.
  const broken = await start(missing)
  const headers = { origin: broken, "sec-fetch-site": "same-origin", "content-type": "application/json" }
  const read = await fetch(`${broken}/api/options`, { headers })
  assert.equal(read.status, 409)
  assert.equal((await read.json()).error, "Project options could not be read")
  const write = await fetch(`${broken}/api/options`, {
    method: "POST", headers, body: JSON.stringify({ revision: 0, options: {} }),
  })
  assert.equal(write.status, 400)
  assert.equal((await write.json()).error, "Project options could not be updated")
  const prune = await fetch(`${broken}/api/prune-unlisted`, { method: "POST", headers, body: "{}" })
  assert.equal(prune.status, 502)
  assert.equal((await prune.json()).error, "Prune failed")

  // Safe, actionable wording survives: a validation error and the lock note.
  const origin = await start(root)
  const liveHeaders = { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }
  const current = await (await fetch(`${origin}/api/options`, { headers: liveHeaders })).json()
  assert.equal(current.path, undefined)
  const invalid = await fetch(`${origin}/api/options`, {
    method: "POST", headers: liveHeaders, body: JSON.stringify({ revision: current.revision, options: { bogus: true } }),
  })
  assert.equal(invalid.status, 409)
  assert.equal((await invalid.json()).error, "options.bogus: unknown field")
  for (const [options, expected] of [
    [{ agents: { "code-reviewer": "missing" } }, 'agents.code-reviewer: unknown plan "missing"'],
    [{ usageSources: { "claude-agent": "bogus" } }, "usageSources.claude-agent: expected one of go, codex, cursor, claude-agent, antigravity"],
    [{ categories: { fast: { models: ["provider-a/one"], pick: { by: "weighted-priority", weights: { "provider-a/other": 2 } } } } }, "categories.fast.pick.weights.provider-a/other: not a model in this category"],
  ]) {
    const rejected = await fetch(`${origin}/api/options`, {
      method: "POST", headers: liveHeaders, body: JSON.stringify({ revision: current.revision, options }),
    })
    assert.equal(rejected.status, 400)
    assert.equal((await rejected.json()).error, expected)
  }
  const lock = join(root, ".quartermaster-options.lock")
  await mkdir(lock)
  const busy = await fetch(`${origin}/api/options`, {
    method: "POST", headers: liveHeaders, body: JSON.stringify({ revision: current.revision, options: {} }),
  })
  assert.equal(busy.status, 409)
  assert.equal((await busy.json()).error,
    "Project options update already in progress; if no apply is running, delete .quartermaster-options.lock")
  await rm(lock, { recursive: true, force: true })

  // Reader refusals keep their own wording on GET too, and never a paths or engine detail.
  await writeFile(join(root, "quartermaster.jsonc"), '{ "plans": {} /* unterminated')
  const unterminated = await fetch(`${origin}/api/options`, { headers: liveHeaders })
  assert.equal(unterminated.status, 409)
  assert.equal((await unterminated.json()).error, "Project config has an unterminated comment")
  await writeFile(join(root, "quartermaster.jsonc"), '{ "plans": }')
  const syntax = await fetch(`${origin}/api/options`, { headers: liveHeaders })
  assert.equal(syntax.status, 409)
  const syntaxMessage = (await syntax.json()).error
  assert.match(syntaxMessage, /^Project config is not valid JSON: /)
  assert.ok(!syntaxMessage.includes(root), `no filesystem path in the JSON refusal: ${syntaxMessage}`)
})

test("plugin startup leaves a busy local UI port alone and stops the process it starts", async () => {
  assert.equal(localUiListenError({ code: "EADDRINUSE" }), "running")
  assert.equal(localUiListenError({ code: "EACCES" }), "error")
  assert.equal(shouldOpenLocalUiBrowser({}), true)
  assert.equal(shouldOpenLocalUiBrowser({ QUARTERMASTER_LOCAL_UI_OPEN_BROWSER: "0" }), false)

  const directory = process.cwd()
  const env = { QUARTERMASTER_LOCAL_UI_PORT: "43111" }
  let spawned = 0
  const seen = []
  const spawnImpl = (exe, args, options) => {
    spawned += 1
    const child = {
      killed: false,
      exitCode: null,
      kill() { this.killed = true },
      unref() {},
      stderr: { setEncoding() {}, on() {}, unref() {} },
    }
    seen.push({ exe, args, options, child })
    return child
  }
  assert.equal(await ensureLocalUi({
    projectDirectory: "  ", env, spawnImpl, connect: async () => { throw new Error("probed") },
  }), "skipped")
  assert.equal(await ensureLocalUi({
    projectDirectory: directory,
    env: { ...env, QUARTERMASTER_LOCAL_UI: "0" },
    spawnImpl,
    connect: async () => { throw new Error("probed") },
  }), "disabled")
  let adopted = false
  assert.equal(await ensureLocalUi({
    projectDirectory: directory, env, spawnImpl, connect: async () => true,
    retain() { adopted = true },
  }), "running")
  assert.equal(spawned, 0)
  assert.equal(adopted, false)
  assert.equal(localUiOwnerCount(), 0)

  let probes = 0
  let stop
  let extraStop
  try {
    const started = ensureLocalUi({
      projectDirectory: directory,
      env,
      scriptPath: "src/local-ui.mjs",
      attempts: 3,
      sleep: async () => {},
      connect: async (port) => {
        assert.equal(port, 43111)
        probes += 1
        return probes > 1
      },
      retain(fn) { stop = fn },
      spawnImpl,
    })
    const shared = ensureLocalUi({
      projectDirectory: directory,
      env,
      spawnImpl: () => { throw new Error("second spawn") },
      connect: async () => { throw new Error("second probe") },
    })
    assert.equal(shared, started)
    assert.equal(await started, "started")
    assert.equal(spawned, 1)
    assert.equal(probes, 2)
    const child = seen[0]
    assert.equal(child.exe, process.execPath)
    assert.deepEqual(child.args, ["src/local-ui.mjs"])
    assert.equal(child.options.detached, false)
    assert.equal(child.options.windowsHide, true)
    assert.equal(child.options.cwd, resolve(directory))
    assert.equal(child.options.env.QUARTERMASTER_PROJECT_DIR, resolve(directory))
    assert.equal(child.options.env.QUARTERMASTER_GATEWAY_CHILD, "1")
    assert.equal(child.options.env.QUARTERMASTER_LOCAL_UI_OPEN_BROWSER, "0")
    assert.equal(child.options.env.QUARTERMASTER_LOCAL_UI_PARENT_PID, String(process.pid))
    assert.deepEqual(child.options.stdio, ["ignore", "ignore", "pipe"])
    assert.equal(localUiOwnerCount(), 1)

    assert.equal(await ensureLocalUi({
      projectDirectory: directory,
      env,
      connect: async () => true,
      spawnImpl: () => { throw new Error("owned spawn") },
      retain(fn) { extraStop = fn },
    }), "running")
    assert.equal(localUiOwnerCount(), 2)
    extraStop()
    assert.equal(child.child.killed, false)
    assert.equal(localUiOwnerCount(), 1)
    stop()
    assert.equal(child.child.killed, true)
    assert.equal(localUiOwnerCount(), 0)

    await assert.rejects(() => ensureLocalUi({
      projectDirectory: directory,
      env: { QUARTERMASTER_LOCAL_UI_PORT: "0" },
      spawnImpl,
      connect: async () => false,
    }), /Invalid local UI port/)
    await assert.rejects(() => ensureLocalUi({
      projectDirectory: directory,
      env,
      attempts: 2,
      sleep: async () => {},
      connect: async () => false,
      spawnImpl: () => ({
        unref() {},
        stderr: {
          setEncoding() {},
          on(event, callback) { if (event === "data") callback("port closed\n") },
          unref() {},
        },
      }),
    }), /port closed/)
  } finally {
    extraStop?.()
    stop?.()
  }
})

test("local UI parent watch stops when the parent is gone", async () => {
  assert.equal(watchLocalUiParent(0), undefined)
  assert.equal(watchLocalUiParent(process.pid), undefined)
  let immediate = 0
  const stopNow = watchLocalUiParent(4321, { isAlive: () => false, onGone: () => { immediate += 1 } })
  assert.equal(immediate, 1)
  stopNow?.()
  assert.equal(immediate, 1)

  let alive = true
  let gone = 0
  const stop = watchLocalUiParent(4321, {
    isAlive: () => alive,
    onGone: () => { gone += 1 },
    intervalMs: 15,
  })
  assert.equal(gone, 0)
  alive = false
  await new Promise((done) => setTimeout(done, 50))
  assert.equal(gone, 1)
  stop?.()
  await new Promise((done) => setTimeout(done, 40))
  assert.equal(gone, 1)
})

// Isolated gateway for the request-body tests. The upstream only counts requests,
// so a test can prove a refused body never reached it; the project directory is a
// throwaway temp dir, never the live configuration.
async function bodyFixture(t) {
  const hits = []
  const upstream = createServer((request, response) => {
    hits.push(request.url)
    response.writeHead(404, { "content-type": "application/json" })
    response.end("{}")
  })
  await new Promise((done) => upstream.listen(0, "127.0.0.1", done))
  const directory = await mkdtemp(join(tmpdir(), "quartermaster-body-"))
  const ui = createLocalUiServer({
    openCodeURL: `http://127.0.0.1:${upstream.address().port}`,
    token: "test-token",
    projectDirectory: directory,
    port: 0,
  })
  await new Promise((done) => ui.listen(0, "127.0.0.1", done))
  t.after(async () => {
    ui.closeAllConnections?.()
    await new Promise((done) => ui.close(done))
    upstream.closeAllConnections?.()
    await new Promise((done) => upstream.close(done))
    await rm(directory, { recursive: true, force: true })
  })
  const port = ui.address().port
  return { hits, port, origin: `http://127.0.0.1:${port}` }
}

// A raw HTTP/1.1 exchange, so the test sees exactly how the connection ends.
// `send` receives the socket and a `stopped()` probe and may write as it likes.
function rawExchange(port, send, { onData, halfClose = true } = {}) {
  return new Promise((resolveExchange, rejectExchange) => {
    const socket = connectNet({ host: "127.0.0.1", port })
    let data = ""
    let ended = false
    let errorBeforeComplete
    const complete = () => {
      const split = data.indexOf("\r\n\r\n")
      if (split < 0) return false
      const headText = data.slice(0, split)
      if (/transfer-encoding: chunked/i.test(headText)) return data.endsWith("\r\n0\r\n\r\n")
      const length = /content-length: (\d+)/i.exec(headText)
      return Boolean(length) && data.length - split - 4 >= Number(length[1])
    }
    const decode = (head, body) => {
      if (!/transfer-encoding: chunked/i.test(head)) return body
      let out = ""
      for (let rest = body; rest;) {
        const eol = rest.indexOf("\r\n")
        const size = Number.parseInt(rest.slice(0, eol), 16)
        if (!size) break
        out += rest.slice(eol + 2, eol + 2 + size)
        rest = rest.slice(eol + 2 + size + 2)
      }
      return out
    }
    socket.setEncoding("utf8")
    socket.on("data", (chunk) => { data += chunk; onData?.(data) })
    socket.on("end", () => { ended = true })
    socket.on("error", (error) => { if (!complete()) errorBeforeComplete = error })
    socket.on("close", () => {
      if (errorBeforeComplete) return rejectExchange(errorBeforeComplete)
      const split = data.indexOf("\r\n\r\n")
      const head = data.slice(0, split)
      resolveExchange({
        raw: data, ended, head, body: decode(head, data.slice(split + 4)),
        status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1]),
      })
    })
    // Once the client has nothing more to send it half-closes, so a connection the
    // server kept open still finishes; a server that already closed is unaffected.
    socket.on("connect", () => {
      send(socket, () => socket.destroyed || ended)
        .then(() => { if (halfClose) socket.end() }, rejectExchange)
    })
  })
}

const optionsHead = (port, length) =>
  `POST /api/options HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nSec-Fetch-Site: same-origin\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`

test("POST /api/options keeps its error semantics for malformed handler bodies", { timeout: 10_000 }, async (t) => {
  const { origin, port } = await bodyFixture(t)
  const post = (body) => fetch(`${origin}/api/options`, {
    method: "POST", headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body, signal: AbortSignal.timeout(3000),
  })
  const malformed = await post("{not json")
  assert.equal(malformed.status, 400)
  assert.equal(typeof (await malformed.json()).error, "string")
  const shape = await post(JSON.stringify([]))
  assert.equal(shape.status, 400)
  assert.deepEqual(await shape.json(), { error: "expected options and revision" })
  const empty = await post("")
  assert.equal(empty.status, 400)
  // The gateway is still serving after each of them.
  assert.equal((await fetch(`${origin}/`, { headers: { "sec-fetch-site": "none" } })).status, 200)
  assert.ok(port > 0)
})

test("a malformed request target is a 400 and the gateway keeps serving", { timeout: 10_000 }, async (t) => {
  const { origin, port } = await bodyFixture(t)
  const result = await rawExchange(port, async (socket) => {
    socket.write(`GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
  })
  assert.equal(result.status, 400)
  assert.deepEqual(JSON.parse(result.body), { error: "bad request" })
  assert.equal((await fetch(`${origin}/`, { headers: { "sec-fetch-site": "none" } })).status, 200)
})

test("POST /api/options answers an oversized multi-chunk body with 413 and no socket reset", { timeout: 10_000 }, async (t) => {
  const { origin, port } = await bodyFixture(t)
  const chunk = "x".repeat(10_000)
  const total = 300_000
  const result = await rawExchange(port, async (socket, stopped) => {
    socket.write(optionsHead(port, total))
    // The declared body is much larger than the cap and arrives in many pieces.
    for (let sent = 0; sent < total && !stopped(); sent += chunk.length) {
      await new Promise((done) => socket.write(chunk, () => done()))
      await new Promise((done) => setImmediate(done))
    }
  })
  // The whole oversized body was drained and the client read a complete 413 with no
  // reset (rawExchange rejects on any socket error before the response is whole).
  assert.equal(result.status, 413)
  assert.deepEqual(JSON.parse(result.body), { error: "options are too large" })
  assert.equal((await fetch(`${origin}/`, { headers: { "sec-fetch-site": "none" } })).status, 200)
})

// A mocked clock for the request-body deadlines, so a 10 s wait is a single tick.
// `timer(n)` resolves once the nth deadline timer exists: 1 is the collector's
// deadline, 2 is the 413 grace. `realDelay` still waits on the real clock, and
// `reset` forgets timers created by an earlier exchange on the same mock.
function bodyClock(t) {
  const realSetTimeout = globalThis.setTimeout
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const mocked = globalThis.setTimeout
  t.after(() => { globalThis.setTimeout = mocked })
  let created = []
  const waiters = []
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 10_000) {
      created.push(fn)
      for (const waiter of [...waiters]) waiter()
    }
    return mocked(fn, ms, ...args)
  }
  return {
    reset: () => { created = [] },
    tick: (ms) => t.mock.timers.tick(ms),
    realDelay: (ms) => new Promise((done) => realSetTimeout(done, ms)),
    timer: (nth) => new Promise((done) => {
      const check = () => {
        if (created.length < nth) return
        const at = waiters.indexOf(check)
        if (at >= 0) waiters.splice(at, 1)
        done()
      }
      if (created.length >= nth) return done()
      waiters.push(check)
    }),
  }
}

test("a stalled request body gets a 408 and a clean close, and a stalled prune deletes nothing", { timeout: 10_000 }, async (t) => {
  const { hits, origin, port } = await bodyFixture(t)
  const clock = bodyClock(t)
  const stalled = async (head) => {
    clock.reset()
    return rawExchange(port, async (socket) => {
      socket.write(head)
      await clock.timer(1)
      clock.tick(10_000)
    })
  }

  const options = await stalled(`${optionsHead(port, 50)}{"revision":`)
  assert.equal(options.status, 408)
  assert.match(options.head, /connection: close/i)
  assert.ok(options.ended, "the server closed the connection gracefully")

  const prune = await stalled(
    `POST /api/prune-unlisted HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nSec-Fetch-Site: same-origin\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{"confirm":`)
  assert.equal(prune.status, 408)
  assert.match(prune.head, /connection: close/i)
  assert.deepEqual(hits, [], "a body that never finished must not reach the prune")
})

test("an oversized body still arriving is drained, and the 413 is never cut off", { timeout: 10_000 }, async (t) => {
  const { port } = await bodyFixture(t)
  const clock = bodyClock(t)
  // The client keeps a declared-but-unfinished body open; the server answers 413 on
  // the live connection and only cuts it at the grace deadline, after the response.
  const result = await rawExchange(port, async (socket) => {
    socket.write(optionsHead(port, 300_000))
    socket.write("x".repeat(120_000))
    await clock.timer(2)
    clock.tick(10_000)
  }, { halfClose: false })
  assert.equal(result.status, 413, "the 413 arrived before the connection was cut")
  assert.deepEqual(JSON.parse(result.body), { error: "options are too large" })
})

test("a finished oversized body leaves its connection usable past the grace deadline", { timeout: 10_000 }, async (t) => {
  const { port } = await bodyFixture(t)
  const clock = bodyClock(t)
  const socket = connectNet({ host: "127.0.0.1", port })
  t.after(() => socket.destroy())
  let data = ""
  const waiters = []
  socket.setEncoding("utf8")
  socket.on("data", (chunk) => {
    data += chunk
    for (const waiter of [...waiters]) waiter()
  })
  const waitFor = (pattern) => new Promise((done) => {
    const check = () => {
      if (!pattern.test(data)) return
      const at = waiters.indexOf(check)
      if (at >= 0) waiters.splice(at, 1)
      done()
    }
    if (pattern.test(data)) return done()
    waiters.push(check)
  })
  await new Promise((done) => socket.on("connect", done))
  socket.write(optionsHead(port, 300_000))
  socket.write("x".repeat(120_000))
  await clock.timer(2)
  // Deliver the rest of the declared body: the request ends, so the grace is
  // cancelled. A spurious grace would cut the socket on the next tick.
  socket.write("x".repeat(180_000))
  await clock.realDelay(100)
  clock.tick(10_000)
  socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`)
  await waitFor(/HTTP\/1\.1 200/)
  socket.end()
})

test("an oversized prune confirmation is refused with its own 413 before any inventory read", { timeout: 10_000 }, async (t) => {
  const { hits, origin } = await bodyFixture(t)
  const response = await fetch(`${origin}/api/prune-unlisted`, {
    method: "POST",
    headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ confirm: "delete-unlisted", dropMost: true, pad: "x".repeat(150_000) }),
    signal: AbortSignal.timeout(3000),
  })
  assert.equal(response.status, 413)
  assert.deepEqual(await response.json(), { error: "prune confirmation is too large" })
  assert.deepEqual(hits, [], "nothing read the inventory and no prune was attempted")
})

test("a complete within-limit prune confirmation still runs the normal checks", { timeout: 10_000 }, async (t) => {
  const { hits, origin } = await bodyFixture(t)
  const response = await fetch(`${origin}/api/prune-unlisted`, {
    method: "POST",
    headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ confirm: "delete-unlisted" }),
    signal: AbortSignal.timeout(3000),
  })
  // The stub host cannot supply a trusted inventory or ledger, so the prune is
  // refused — after the body was read and the inventory was consulted.
  assert.ok([409, 502].includes(response.status), `status ${response.status}`)
  assert.ok(hits.length > 0, "the normal inventory check ran")
})

test("ensureLocalUi default probe recognizes a real createLocalUiServer without upstream", async (t) => {
  const ui = createLocalUiServer({
    openCodeURL: "http://127.0.0.1:1",
    token: "test-token",
    projectDirectory: process.cwd(),
    port: 0,
  })
  await new Promise((done) => ui.listen(0, "127.0.0.1", done))
  t.after(async () => {
    ui.closeAllConnections?.()
    await new Promise((done) => ui.close(done))
  })
  const port = ui.address().port
  const status = await ensureLocalUi({
    projectDirectory: process.cwd(),
    env: { QUARTERMASTER_LOCAL_UI_PORT: String(port) },
    spawnImpl: () => { throw new Error("unexpected spawn") },
  })
  assert.equal(status, "running")
})

test("ensureLocalUi default probe rejects foreign HTTP listeners instead of reporting running", async (t) => {
  const redirectPaths = []
  const cases = [
    { name: "200 empty json", respond: (_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}") } },
    { name: "404 not found", respond: (_req, res) => { res.writeHead(404); res.end("not found") } },
    { name: "302 redirect", respond: (req, res) => { redirectPaths.push(req.url); res.writeHead(302, { location: "/login" }); res.end() } },
  ]
  for (const { name, respond } of cases) {
    const foreign = createServer(respond)
    await new Promise((done) => foreign.listen(0, "127.0.0.1", done))
    t.after(async () => {
      foreign.closeAllConnections?.()
      await new Promise((done) => foreign.close(done))
    })
    const port = foreign.address().port
    await assert.rejects(
      () => ensureLocalUi({
        projectDirectory: process.cwd(),
        env: { QUARTERMASTER_LOCAL_UI_PORT: String(port) },
        spawnImpl: () => { throw new Error(`unexpected spawn for ${name}`) },
      }),
      /not Quartermaster local UI/,
      `foreign listener (${name}) must not be treated as running`,
    )
  }
  assert.deepEqual(redirectPaths, ["/api/health"], "redirect target /login must never be requested")
})

async function freeLoopbackPort() {
  const probe = createServer()
  await new Promise((done) => probe.listen(0, "127.0.0.1", done))
  const port = probe.address().port
  await new Promise((done) => probe.close(done))
  return port
}

test("ensureLocalUi default probe treats ECONNREFUSED as closed and triggers spawn", async () => {
  const port = await freeLoopbackPort()
  let spawned = false
  await assert.rejects(
    () => ensureLocalUi({
      projectDirectory: process.cwd(),
      env: { QUARTERMASTER_LOCAL_UI_PORT: String(port) },
      attempts: 1,
      sleep: async () => {},
      spawnImpl: () => {
        spawned = true
        return {
          exitCode: null,
          killed: false,
          kill() { this.killed = true },
          unref() {},
          stderr: { setEncoding() {}, on() {}, unref() {} },
        }
      },
    }),
    /local UI did not accept connections/,
  )
  assert.equal(spawned, true)
})

test("ensureLocalUi rejects and kills spawned child if a foreign listener appears during polling", async (t) => {
  const port = await freeLoopbackPort()
  let killed = false
  let foreign
  let listening
  t.after(async () => {
    if (!foreign) return
    foreign.closeAllConnections?.()
    await new Promise((done) => foreign.close(done))
  })
  await assert.rejects(
    () => ensureLocalUi({
      projectDirectory: process.cwd(),
      env: { QUARTERMASTER_LOCAL_UI_PORT: String(port) },
      attempts: 3,
      sleep: async () => { await listening },
      spawnImpl: () => {
        foreign = createServer((_req, res) => { res.writeHead(404); res.end("foreign") })
        listening = new Promise((done) => foreign.listen(port, "127.0.0.1", done))
        return {
          exitCode: null,
          killed: false,
          kill() { killed = true; this.killed = true },
          unref() {},
          stderr: { setEncoding() {}, on() {}, unref() {} },
        }
      },
    }),
    /not Quartermaster local UI/,
  )
  assert.equal(killed, true)
})

test("ensureLocalUi default probe does not reject Fetch-blocked ports as foreign before loopback TCP", async (t) => {
  let port
  for (const candidate of [10080, 6000, 6665, 6666]) {
    const server = createServer()
    const bound = await new Promise((done) => {
      server.once("error", () => done(false))
      server.listen(candidate, "127.0.0.1", () => done(true))
    })
    if (bound) {
      await new Promise((done) => server.close(done))
      port = candidate
      break
    }
  }
  if (!port) return t.skip("no free Fetch-blocked port available")
  let spawned = false
  await assert.rejects(
    () => ensureLocalUi({
      projectDirectory: process.cwd(),
      env: { QUARTERMASTER_LOCAL_UI_PORT: String(port) },
      attempts: 1,
      sleep: async () => {},
      spawnImpl: () => {
        spawned = true
        return {
          exitCode: null,
          killed: false,
          kill() { this.killed = true },
          unref() {},
          stderr: { setEncoding() {}, on() {}, unref() {} },
        }
      },
    }),
    /local UI did not accept connections/,
  )
  assert.equal(spawned, true)
})

test("GET /api/options redacts filesystem paths from upstream /api/config 500 errors", async (t) => {
  const upstream = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    if (url.pathname === "/api/location") {
      response.writeHead(200, { "content-type": "application/json" })
      return response.end(JSON.stringify(locationBody()))
    }
    response.writeHead(500, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: { message: "EACCES: permission denied, open '/tmp/secret/opencode.json'" } }))
  })
  await new Promise((done) => upstream.listen(0, "127.0.0.1", done))
  t.after(() => new Promise((done, reject) => upstream.close((error) => error ? reject(error) : done())))
  const local = createLocalUiServer({
    openCodeURL: `http://127.0.0.1:${upstream.address().port}`,
    token: "token",
    projectDirectory: process.cwd(),
    port: 0,
  })
  await new Promise((done) => local.listen(0, "127.0.0.1", done))
  t.after(() => new Promise((done, reject) => local.close((error) => error ? reject(error) : done())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const response = await fetch(`${origin}/api/options`, { headers: { origin, "sec-fetch-site": "same-origin" } })
  assert.equal(response.status, 409)
  const body = await response.json()
  assert.match(body.error, /^OpenCode \/api\/config returned HTTP 500: EACCES: permission denied, open '\[redacted\]'$/)
  assert.ok(!body.error.includes("/tmp/secret"), `path leaked: ${body.error}`)
})

test("ensureLocalUi default probe treats a >500 ms /api/health timeout as retryable instead of foreign", { timeout: 10_000 }, async (t) => {
  const port = await freeLoopbackPort()
  let hits = 0
  let killed = false
  let stop
  let slowServer
  let listening
  const pendingTimers = []
  t.after(async () => {
    for (const timer of pendingTimers) clearTimeout(timer)
    stop?.()
    if (!slowServer) return
    slowServer.closeAllConnections?.()
    await new Promise((done) => slowServer.close(done))
  })
  const status = await ensureLocalUi({
    projectDirectory: process.cwd(),
    env: { QUARTERMASTER_LOCAL_UI_PORT: String(port) },
    attempts: 4,
    sleep: async () => { await listening },
    retain(fn) { stop = fn },
    spawnImpl: () => {
      slowServer = createServer((_req, res) => {
        hits += 1
        if (hits === 1) {
          const timer = setTimeout(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(200, { "content-type": "application/json" })
              res.end(JSON.stringify({ ok: true, service: "quartermaster-local-ui" }))
            }
          }, 700)
          timer.unref?.()
          pendingTimers.push(timer)
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true, service: "quartermaster-local-ui" }))
      })
      listening = new Promise((done) => slowServer.listen(port, "127.0.0.1", done))
      return {
        exitCode: null,
        killed: false,
        kill() { killed = true; this.killed = true },
        unref() {},
        stderr: { setEncoding() {}, on() {}, unref() {} },
      }
    },
  })
  assert.equal(status, "started")
  assert.equal(killed, false, "a slow /api/health probe must not kill the spawned local UI")
  assert.ok(hits >= 2, `expected retry after slow probe, saw ${hits} hit(s)`)
})



test("dashboard asks for a compact report and falls back for a plugin that rejects the flag", async (t) => {
  let acceptsCompact = true
  const inputs = []
  const full = { ...report, breakdown: {}, planAttribution: {}, pluginAttribution: {} }
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const answer = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)) }
    if (url.pathname === "/api/location") return answer(200, locationBody())
    if (url.pathname.endsWith("/status")) return answer(200, { output: plans })
    if (url.pathname.endsWith("/report")) {
      const input = JSON.parse(Buffer.concat(chunks).toString()).input
      inputs.push(input)
      if (!acceptsCompact && "compact" in input) return answer(400, { _tag: "RpcError", type: "invalid_input", message: "Unknown report field.", data: { path: "compact", message: "unknown field" } })
      return answer(200, { output: full })
    }
    return answer(200, [])
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({ openCodeURL: `http://127.0.0.1:${upstream.address().port}`, token: "token",
    projectDirectory: process.cwd(), port: 0 })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const dashboard = async () => (await fetch(`${origin}/api/dashboard`, { headers: { origin, "sec-fetch-site": "same-origin" } })).json()

  const current = await dashboard()
  assert.deepEqual(inputs.map((input) => input.compact), [true])
  assert.deepEqual(current.report, report)
  acceptsCompact = false
  inputs.length = 0
  const older = await dashboard()
  assert.deepEqual(inputs.map((input) => input.compact), [true, undefined])
  assert.deepEqual(older.report, report)
  assert.equal(older.reportError, undefined)
})

async function dashboardFixture(t, handle, options = {}) {
  const hosts = []
  const listen = async () => {
    const host = createServer(async (request, response) => {
      const url = new URL(request.url, "http://127.0.0.1")
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const answer = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)) }
      if (url.pathname === "/api/location") return answer(200, locationBody())
      handle({ host: hosts.indexOf(host), path: url.pathname, search: url.searchParams, input: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()).input : undefined, answer })
    })
    hosts.push(host)
    await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise((resolve) => { host.closeAllConnections(); host.close(resolve) }))
    return { url: `http://127.0.0.1:${host.address().port}` }
  }
  const endpoints = [await listen(), await listen()]
  const local = createLocalUiServer({ openCodeURL: endpoints[0].url, token: "token", projectDirectory: process.cwd(), port: 0,
    ...options.server?.(endpoints) })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  return () => fetch(`${origin}/api/dashboard`, { headers: { origin, "sec-fetch-site": "same-origin" }, signal: AbortSignal.timeout(5_000) })
}

test("dashboard joins titles beyond the first host session page and stops on a repeated cursor", async (t) => {
  const key = (id) => createHash("sha256").update(id).digest("hex").slice(0, 12)
  const cursors = []
  const fetchDashboard = await dashboardFixture(t, ({ path, search, answer }) => {
    if (path.endsWith("/status")) return answer(200, { output: plans })
    if (path.endsWith("/report")) return answer(200, { output: {
      ...report, sessions: { items: ["older", "deleted"].map((id) => ({ sessionKey: key(id) })) },
    } })
    if (path === "/api/session") {
      assert.equal(search.get("limit"), "200")
      const cursor = search.get("cursor")
      cursors.push(cursor)
      return answer(200, {
        data: cursor ? [{ id: "older", title: "Older session" }] : [{ id: "unrelated", title: "Do not return me" }],
        cursor: { next: "page + 2" },
      })
    }
    return answer(200, [])
  })
  const body = await (await fetchDashboard()).json()
  assert.deepEqual(cursors, [null, "page + 2"])
  assert.deepEqual(body.report.sessions.items.map((item) => item.sessionTitle), ["Older session", undefined])
  assert.doesNotMatch(JSON.stringify(body), /Do not return me/)
})

test("a failed or invalid status answers 502 without waiting for a stalled report", async (t) => {
  let status = [500, { message: "status broke" }]
  const dashboard = await dashboardFixture(t, ({ path, answer }) => {
    if (path.endsWith("/status")) return answer(...status)
    if (!path.endsWith("/report")) answer(200, [])
  })
  for (const next of [status, [200, { output: {} }], [200, { output: { ...plans, sources: [] } }]]) {
    status = next
    assert.equal((await dashboard()).status, 502)
  }
})

test("a rejection unrelated to compact is not retried", async (t) => {
  let reports = 0
  let rejection
  const dashboard = await dashboardFixture(t, ({ path, answer }) => {
    if (path.endsWith("/status")) return answer(200, { output: plans })
    if (!path.endsWith("/report")) return answer(200, [])
    reports += 1
    answer(400, rejection)
  })
  for (const next of [
    { type: "invalid_input", message: "Invalid time range.", data: { path: "since" } },
    { type: "rpc.invalid_input", message: "Expected a value at [\"limit\"]" },
  ]) {
    rejection = next
    reports = 0
    assert.equal((await (await dashboard()).json()).reportError, "Quartermaster report unavailable")
    assert.equal(reports, 1)
  }
})

test("the compact retry stays on the host that rejected the flag", async (t) => {
  let current = 0
  const reports = []
  const dashboard = await dashboardFixture(t, ({ host, path, input, answer }) => {
    if (path.endsWith("/status")) return answer(200, { output: plans })
    if (!path.endsWith("/report")) return answer(200, [])
    reports.push([host, input.compact])
    if (input.compact === undefined) return answer(200, { output: report })
    current = 1
    answer(400, { type: "invalid_input", message: "Unknown report field.", data: { path: "compact" } })
  }, { server: (endpoints) => ({ resolveEndpoint: async () => endpoints[current] }) })
  assert.equal((await dashboard()).status, 200)
  assert.deepEqual(reports, [[0, true], [0, undefined]])
})

test("a failed status posts no report when the project and config reads finish late", async (t) => {
  let reports = 0
  let releaseConfig
  const dashboard = await dashboardFixture(t, ({ path, answer }) => {
    if (path.endsWith("/status")) return answer(500, { message: "status broke" })
    if (path.endsWith("/report")) reports += 1
    if (path === "/api/config") releaseConfig = () => answer(200, [])
    else answer(200, [])
  })
  assert.equal((await dashboard()).status, 502)
  assert.equal(typeof releaseConfig, "function", "the config read was still pending at the 502")
  releaseConfig()
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(reports, 0)
})
