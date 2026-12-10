import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import test from "node:test"
import { createLocalUiServer } from "../src/local-ui.mjs"

const directory = process.cwd()
const staleAuth = { type: "basic", username: "opencode", password: "stale" }

async function listen(server) {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return `http://127.0.0.1:${server.address().port}`
}

// A host whose pinned credentials no longer work: every path answers 401.
async function rejectedHost(t) {
  const paths = []
  const server = createServer((request, response) => {
    paths.push(`${request.method} ${new URL(request.url, "http://127.0.0.1").pathname}`)
    response.writeHead(401, { "content-type": "application/json" })
    response.end("{}")
  })
  const url = await listen(server)
  t.after(() => new Promise((done) => server.close(done)))
  return { paths, endpoint: { url, auth: staleAuth } }
}

async function workingHost(t) {
  const server = createServer((request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname
    response.writeHead(200, { "content-type": "application/json" })
    if (path === "/api/info") return response.end(JSON.stringify({ pid: 123 }))
    if (path === "/api/location")
      return response.end(JSON.stringify({ directory, project: { id: "project-a", directory } }))
    if (path === "/api/config")
      return response.end(JSON.stringify([{ type: "document", info: { plugins: [{ package: "quartermaster" }] } }]))
    response.end(JSON.stringify({ data: [], output: {} }))
  })
  const url = await listen(server)
  t.after(() => new Promise((done) => server.close(done)))
  return { url, auth: { type: "basic", username: "opencode", password: "fresh" } }
}

async function gateway(t, options) {
  const server = createLocalUiServer({ projectDirectory: directory, port: 0, ...options })
  const origin = await listen(server)
  t.after(() => new Promise((done) => server.close(done)))
  return origin
}

const headers = (origin) => ({ origin, "sec-fetch-site": "same-origin" })

test("local UI reconnects a pinned endpoint whose credentials were rejected", async (t) => {
  const dead = await rejectedHost(t)
  const live = await workingHost(t)
  let rediscoveries = 0
  const origin = await gateway(t, {
    resolveEndpoint: async () => dead.endpoint,
    rediscover: async () => { rediscoveries += 1; return live },
  })

  const first = await fetch(`${origin}/api/options`, { headers: headers(origin) })
  assert.equal(first.status, 200)
  assert.equal(rediscoveries, 1)
  assert.deepEqual(dead.paths, ["GET /api/location"])

  const second = await fetch(`${origin}/api/options`, { headers: headers(origin) })
  assert.equal(second.status, 200)
  assert.equal(rediscoveries, 1, "the recovered endpoint is cached as the primary")
  assert.deepEqual(dead.paths, ["GET /api/location"], "the dead endpoint is never used again")
})

test("local UI never replays a write against a rediscovered host", async (t) => {
  const dead = await rejectedHost(t)
  const live = await workingHost(t)
  const origin = await gateway(t, {
    resolveEndpoint: async () => dead.endpoint,
    rediscover: async () => live,
  })

  const failed = await fetch(`${origin}/api/quota-history?sourceID=codex&windowName=weekly`, {
    headers: headers(origin),
  })
  assert.equal(failed.status, 502)
  assert.deepEqual(dead.paths, ["POST /api/rpc/quartermaster/quotaHistory"],
    "the write is attempted once and is not retried")

  const options = await fetch(`${origin}/api/options`, { headers: headers(origin) })
  assert.equal(options.status, 200, "the fresh endpoint is cached for the next call")
  assert.deepEqual(dead.paths, ["POST /api/rpc/quartermaster/quotaHistory"])
})

test("local UI keeps the rejected-credential error when rediscovery finds nothing", async (t) => {
  const dead = await rejectedHost(t)
  const origin = await gateway(t, {
    resolveEndpoint: async () => dead.endpoint,
    rediscover: async () => undefined,
  })

  const response = await fetch(`${origin}/api/options`, { headers: headers(origin) })
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), {
    error: "OpenCode /api/location returned HTTP 401 (host rejected the supplied credentials)",
  })
})

test("local UI refuses a rediscovered endpoint whose identity probe is malformed", async (t) => {
  const dead = await rejectedHost(t)
  const paths = []
  const impostor = createServer((request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname
    paths.push(path)
    response.writeHead(200, { "content-type": "application/json" })
    if (path === "/api/info") return response.end(JSON.stringify({ pid: "123" }))
    response.end(JSON.stringify({ directory, project: { id: "project-a", directory } }))
  })
  const impostorURL = await listen(impostor)
  t.after(() => new Promise((done) => impostor.close(done)))
  const origin = await gateway(t, {
    resolveEndpoint: async () => dead.endpoint,
    rediscover: async () => ({ url: impostorURL }),
  })

  const response = await fetch(`${origin}/api/options`, { headers: headers(origin) })
  assert.equal(response.status, 409)
  assert.deepEqual(paths, ["/api/info"], "a listener without a numeric pid is never adopted")
})

test("local UI refuses a rediscovered endpoint whose /api/info redirects", async (t) => {
  const dead = await rejectedHost(t)
  const live = await workingHost(t)
  const paths = []
  const redirector = createServer((request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname
    paths.push(path)
    response.writeHead(302, { location: `${live.url}${path}` })
    response.end()
  })
  const redirectorURL = await listen(redirector)
  t.after(() => new Promise((done) => redirector.close(done)))
  const origin = await gateway(t, {
    resolveEndpoint: async () => dead.endpoint,
    rediscover: async () => ({ url: redirectorURL }),
  })

  const response = await fetch(`${origin}/api/options`, { headers: headers(origin) })
  assert.equal(response.status, 409)
  assert.deepEqual(paths, ["/api/info"], "a 302 redirect from /api/info is rejected")
})
