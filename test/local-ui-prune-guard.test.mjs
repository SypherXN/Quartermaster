import assert from "node:assert/strict"
import { createServer } from "node:http"
import test from "node:test"
import { createLocalUiServer } from "../src/local-ui.mjs"

// A host project id is 40 lowercase hex chars.
const hexID = (value) => value.toString(16).padStart(40, "0")

// A gateway whose /api/project answer and ledger project set are both scripted.
async function harness(t, { project, known }) {
  let pruneCalls = 0
  let pruneInput
  const upstream = createServer(async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    res.setHeader("content-type", "application/json")
    if (path === "/api/project") return res.end(JSON.stringify(project))
    if (path.endsWith("/report")) {
      return res.end(JSON.stringify({ output: { apiVersion: 1, status: "ok", totals: {}, costs: {},
        projects: { items: known.map((projectID) => ({ projectID })) } } }))
    }
    if (path.endsWith("/pruneUnlisted")) {
      pruneCalls++
      pruneInput = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()).input : undefined
      return res.end(JSON.stringify({ output: { apiVersion: 1, status: "ok", records: 0 } }))
    }
    res.statusCode = 404
    res.end("{}")
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => upstream.close(resolve)))
  const local = createLocalUiServer({ openCodeURL: `http://127.0.0.1:${upstream.address().port}`,
    token: "test-only", projectDirectory: process.cwd(), port: 0 })
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => local.close(resolve)))
  const origin = `http://127.0.0.1:${local.address().port}`
  return {
    prune: (body) => fetch(`${origin}/api/prune-unlisted`, {
      method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    calls: () => pruneCalls,
    input: () => pruneInput,
  }
}

test("prune refuses a body that is not a project list", async (t) => {
  const lines = []
  const original = console.error
  console.error = (...args) => lines.push(args.join(" "))
  t.after(() => { console.error = original })
  for (const project of [{}, { data: {} }, { data: "nope" }, []]) {
    const ui = await harness(t, { project, known: [hexID(1)] })
    const response = await ui.prune()
    assert.equal(response.status, 409, JSON.stringify(project))
    const body = await response.json()
    assert.match(body.error, /could not be trusted/)
    assert.match(body.error, /Nothing was deleted/)
    assert.equal(ui.calls(), 0)
  }
  assert.equal(lines.length, 4, "one stderr line per refusal")
  for (const line of lines) {
    assert.match(line, /prune-unlisted refused/)
    assert.doesNotMatch(line, /[0-9a-f]{40}|[A-Za-z]:[\\/]/, "a refusal names no ids or paths")
  }
})

test("prune refuses an entry without an id", async (t) => {
  const ui = await harness(t, {
    project: [{ id: hexID(1), canonical: "C:/work/alpha" }, { canonical: "C:/work/beta" }],
    known: [hexID(1), hexID(2)],
  })
  const response = await ui.prune()
  assert.equal(response.status, 409)
  assert.match((await response.json()).error, /could not be trusted \(a project entry had no id\)/)
  assert.equal(ui.calls(), 0)
})

test("prune refuses entries the host could not have listed", async (t) => {
  const noDirectories = await harness(t, {
    project: [{ id: hexID(1) }, { id: hexID(2) }, { id: hexID(3), canonical: "C:/work/gamma" }],
    known: [hexID(1)],
  })
  assert.equal((await noDirectories.prune()).status, 409)
  assert.equal(noDirectories.calls(), 0)
  const badID = await harness(t, {
    project: [{ id: "not-a-host-id", canonical: "C:/work/alpha" }, { id: hexID(2), canonical: "C:/work/beta" }],
    known: [hexID(2)],
  })
  const response = await badID.prune()
  assert.equal(response.status, 409)
  assert.match((await response.json()).error, /an id was not a host project id/)
  assert.equal(badID.calls(), 0)
})

test("prune proceeds on a valid inventory with a body-less request", async (t) => {
  const alpha = hexID(1)
  const beta = hexID(2)
  const ui = await harness(t, {
    project: [{ id: alpha, canonical: "C:/work/alpha" }, { id: beta, canonical: "C:/work/beta" }],
    known: [alpha, beta],
  })
  const response = await ui.prune()
  assert.equal(response.status, 200)
  assert.equal(ui.calls(), 1)
  assert.equal(ui.input().confirm, "delete-unlisted")
  assert.deepEqual(ui.input().projects, [alpha, beta, "openchamber-chats"])
})

test("prune demands a second confirmation before dropping most known projects", async (t) => {
  const project = [
    { id: hexID(1), canonical: "C:/work/alpha" },
    { id: hexID(2), canonical: "C:/work/beta" },
  ]
  const known = [...Array(6)].map((_, index) => hexID(index + 1))
  const ui = await harness(t, { project, known })
  const refused = await ui.prune()
  assert.equal(refused.status, 409)
  const body = await refused.json()
  assert.match(body.error, /4 of 6 known projects would be deleted/)
  assert.equal(body.known, 6)
  assert.equal(body.dropped, 4)
  assert.equal(ui.calls(), 0)
  assert.equal((await ui.prune({ confirm: "delete-unlisted", dropMost: true })).status, 200)
  assert.equal(ui.calls(), 1)
  assert.equal(ui.input().confirm, "delete-unlisted")
})
