import assert from "node:assert/strict"
import { createServer } from "node:http"
import test from "node:test"
import { createLocalUiServer } from "../src/local-ui.mjs"

function deferred() {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}

function makePlans(updatedAt, usedPercent, extra = {}) {
  return {
    apiVersion: 1,
    status: "ok",
    updatedAt,
    plans: { primary: ["demo/model-a"] },
    agents: { "qm-test": "primary" },
    workTypes: { code: "primary" },
    bankedResetExpiryHorizonMs: 7 * 86_400_000,
    failureCooldowns: [{ providerID: "demo", modelID: "model-a", until: updatedAt + 60_000 }],
    boostedModels: [
      { providerID: "demo", modelID: "model-a", expiresAt: Date.now() + 3_600_000 },
    ],
    sources: {
      demo: {
        sourceID: "codex",
        authenticated: true,
        checkedAt: updatedAt,
        stale: false,
        availability: "available",
        nextAvailableAt: null,
        windows: [{ name: "weekly", usedPercent, state: "ok", resetsAt: updatedAt + 86_400_000 }],
      },
    },
    ...extra,
  }
}

function makeReport(generatedAt = Date.now()) {
  return {
    apiVersion: 1,
    status: "ok",
    generatedAt,
    totals: { records: 1, observedTokens: 100, unobservedRecords: 0 },
    costs: { estimatedUSD: 0.01, pricedRecords: 1, unpricedRecords: 0, partialRecords: 0 },
    sessions: { items: [], total: 0, limit: 100, offset: 0 },
  }
}

async function startFixture(t, handler) {
  const upstream = createServer(handler)
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({
    openCodeURL: `http://127.0.0.1:${upstream.address().port}`,
    token: "server-only-test-token",
    projectDirectory: process.cwd(),
    port: 0,
  })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const headers = { origin, "sec-fetch-site": "same-origin" }
  return { origin, headers }
}

test("GET /api/workspace-status returns sanitized routing/quota/boost envelope without report, project, config, or session calls", async (t) => {
  const seen = []
  const { origin, headers } = await startFixture(t, (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname
    seen.push(path)
    res.writeHead(200, { "content-type": "application/json" })
    if (path === "/api/location") return res.end(JSON.stringify({
      directory: process.cwd(), project: { id: "project-a", directory: process.cwd() },
    }))
    if (path === "/api/config" || path === "/api/project" || path === "/api/session" || path.endsWith("/report")) {
      res.writeHead(500)
      return res.end(JSON.stringify({ error: "must not be called by workspace-status" }))
    }
    if (path.endsWith("/status")) return res.end(JSON.stringify({ output: makePlans(2_000, 35) }))
    return res.end(JSON.stringify({ output: null }))
  })

  const response = await fetch(`${origin}/api/workspace-status`, { headers })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.apiVersion, 1)
  assert.equal(body.projectID, "project-a")
  assert.equal(typeof body.generatedAt, "string")
  assert.deepEqual(body.plans, { primary: ["demo/model-a"] })
  assert.deepEqual(body.agents, { "qm-test": "primary" })
  assert.deepEqual(body.workTypes, { code: "primary" })
  assert.equal(body.bankedResetExpiryHorizonMs, 7 * 86_400_000)
  assert.equal(body.cooldowns.length, 1)
  assert.equal(body.boostedModels.length, 1)
  assert.equal(body.availability.cached, false)
  assert.equal(body.availability.updatedAt, 2_000)
  assert.equal(body.availability.sources.demo.windows[0].usedPercent, 35)
  assert.equal("report" in body, false)
  assert.equal("reportError" in body, false)
  assert.equal("reportReused" in body, false)
  assert.equal(seen.some((p) => p === "/api/config" || p === "/api/project" || p === "/api/session" || p.endsWith("/report")), false)
})

test("workspace-status completes while dashboard report is held pending and slow dashboard does not overwrite newer quota cache", async (t) => {
  const reportGate = deferred()
  t.after(() => reportGate.resolve())
  const reportStarted = deferred()
  let statusCalls = 0
  let currentPlans = makePlans(1_000, 20)

  const upstream = createServer(async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname
    res.writeHead(200, { "content-type": "application/json" })
    if (path === "/api/location") return res.end(JSON.stringify({
      directory: process.cwd(), project: { id: "project-a", directory: process.cwd() },
    }))
    if (path === "/api/project") return res.end(JSON.stringify({
      data: [{ id: "project-a", canonical: process.cwd() }],
    }))
    if (path === "/api/session") return res.end(JSON.stringify({ data: [] }))
    if (path.endsWith("/status")) {
      statusCalls++
      return res.end(JSON.stringify({ output: currentPlans }))
    }
    if (path.endsWith("/report")) {
      reportStarted.resolve()
      await reportGate.promise
      return res.end(JSON.stringify({ output: makeReport() }))
    }
    return res.end(JSON.stringify({ output: null }))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())))
  const local = createLocalUiServer({
    openCodeURL: `http://127.0.0.1:${upstream.address().port}`,
    token: "server-only-test-token",
    projectDirectory: process.cwd(),
    port: 0,
  })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${local.address().port}`
  const headers = { origin, "sec-fetch-site": "same-origin" }

  // 1. Start full /api/dashboard with older snapshot (updatedAt: 1000, usedPercent: 20)
  //    and hold its report pending.
  const dashboardPromise = fetch(`${origin}/api/dashboard`, { headers })
  await reportStarted.promise

  // 2. While /api/dashboard is still waiting on report, /api/workspace-status
  //    succeeds immediately with a newer snapshot (updatedAt: 2000, usedPercent: 55).
  currentPlans = makePlans(2_000, 55)
  const fastStatus = await (await fetch(`${origin}/api/workspace-status`, { headers })).json()
  assert.equal(fastStatus.availability.updatedAt, 2_000)
  assert.equal(fastStatus.availability.sources.demo.windows[0].usedPercent, 55)
  assert.equal(fastStatus.availability.cached, false)
  assert.equal(fastStatus.boostedModels.length, 1)

  // 3. Release the slow /api/dashboard report; it must return its full envelope
  //    and must not regress lastAvailability back to updatedAt: 1000.
  reportGate.resolve()
  const fullDashboard = await (await dashboardPromise).json()
  assert.equal(fullDashboard.availability.updatedAt, 1_000)
  assert.equal(fullDashboard.report.totals.records, 1)
  assert.equal(typeof fullDashboard.reportReused, "boolean")
  assert.equal("reportError" in fullDashboard, false)

  // 4. An empty-source refresh falls back to the newer cached snapshot (2000, 55%),
  //    marks it cached, and strips boostedModels.
  currentPlans = makePlans(2_500, 0, { sources: {} })
  const cachedStatus = await (await fetch(`${origin}/api/workspace-status`, { headers })).json()
  assert.equal(cachedStatus.availability.cached, true)
  assert.equal(cachedStatus.availability.updatedAt, 2_000)
  assert.equal(cachedStatus.availability.sources.demo.windows[0].usedPercent, 55)
  assert.equal("boostedModels" in cachedStatus, false)
  assert.equal(statusCalls, 3)
})

test("an older status resolving after a newer status does not replace the quota cache", async (t) => {
  const gate = deferred()
  const started = deferred()
  t.after(() => gate.resolve())
  let calls = 0
  const { origin, headers } = await startFixture(t, async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname
    res.writeHead(200, { "content-type": "application/json" })
    if (path === "/api/location") return res.end(JSON.stringify({
      directory: process.cwd(), project: { id: "project-a", directory: process.cwd() },
    }))
    if (path.endsWith("/status")) {
      const call = ++calls
      if (call === 1) {
        started.resolve()
        await gate.promise
      }
      const plans = call === 1 ? makePlans(1_000, 20)
        : call === 2 ? makePlans(2_000, 55) : makePlans(2_500, 0, { sources: {} })
      return res.end(JSON.stringify({ output: plans }))
    }
    return res.end(JSON.stringify({ output: null }))
  })

  const oldRequest = fetch(`${origin}/api/workspace-status`, { headers })
  await started.promise
  const newer = await (await fetch(`${origin}/api/workspace-status`, { headers })).json()
  assert.equal(newer.availability.updatedAt, 2_000)
  gate.resolve()
  const older = await (await oldRequest).json()
  assert.equal(older.availability.updatedAt, 1_000)
  const cached = await (await fetch(`${origin}/api/workspace-status`, { headers })).json()
  assert.equal(cached.availability.cached, true)
  assert.equal(cached.availability.updatedAt, 2_000)
  assert.equal(cached.availability.sources.demo.windows[0].usedPercent, 55)
  assert.equal(calls, 3)
})
