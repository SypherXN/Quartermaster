import assert from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import test from "node:test"
import { registerAgentRouting } from "../src/agent-routing.ts"
import { parseConfig } from "../src/config.ts"
import { createGoAllowanceLookup } from "../src/go-allowance-catalog.ts"

const HOUR = 60 * 60_000
const RETRY = 10 * 60_000
const paid = (id: string, go: unknown = 100, plus: unknown = 200, teams: unknown = 300) =>
  ({ id, go: { monthly_usage: { go, "go-plus": plus, "go-teams": teams } } })
const free = { id: "free", go: { monthly_usage: null } }
const reply = (...data: unknown[]) => Response.json({ data })
function deferredReply() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((accept) => { resolve = accept })
  return { promise, resolve }
}

test("Go catalog is cold and nonblocking, with one fetch shared across tiers", async () => {
  const { promise, resolve } = deferredReply()
  const calls: { input: unknown; init?: RequestInit }[] = []
  const peek = createGoAllowanceLookup({ fetch: (input, init) => {
    calls.push({ input, init })
    return promise
  } })
  assert.equal(peek("codex", "go-plus"), undefined)
  assert.equal(peek("go", undefined), undefined)
  assert.equal(calls.length, 0)
  assert.equal(peek("go", "go"), undefined)
  assert.equal(peek("go", "go-plus"), undefined)
  assert.equal(peek("go", "go-teams"), undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input, "https://opencode.ai/inference/go/v1/models")
  assert.equal(calls[0].init?.credentials, "omit")
  assert.equal(calls[0].init?.redirect, "error")
  assert.ok(calls[0].init?.signal instanceof AbortSignal)
  assert.equal(calls[0].init?.headers, undefined)

  resolve(new Response(JSON.stringify({ data: [
    paid("model-a"), free, null, paid("bad id"), paid("zero", 0), paid("negative", -1),
    paid("string", "200"), paid("overflow", "OVERFLOW"), paid("incomplete", 100, null),
  ] }).replace('"OVERFLOW"', "1e999")))
  await setImmediate()
  assert.deepEqual([...peek("go", "go")!], [["model-a", 100]])
  assert.deepEqual([...peek("go", "go-plus")!], [["model-a", 200]])
  assert.deepEqual([...peek("go", "go-teams")!], [["model-a", 300]])
  assert.equal(peek("go", undefined), undefined, "clearing the tier hides even warm data")
  assert.equal(calls.length, 1)
})

test("refresh keeps the last good catalog through failed, empty and oversized replies", async () => {
  let now = 0
  let calls = 0
  const { promise, resolve } = deferredReply()
  let canceled = false
  const responses = [
    () => reply(paid("model-a")),
    () => { throw new Error("offline") },
    () => new Response("redirect", { status: 302 }),
    () => new Response("{"),
    () => new Response(new Uint8Array([0xff])),
    () => reply(free, paid("malformed", -1)),
    () => reply(paid("model-a", 999), paid("model-a", 123)),
    () => new Response("{}", { headers: { "content-length": String(256 * 1024 + 1) } }),
    () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(256 * 1024 + 1)) },
      cancel() { canceled = true },
    })),
    () => promise,
  ]
  const peek = createGoAllowanceLookup({ now: () => now, fetch: async () => responses[calls++]() })

  assert.equal(peek("go", "go"), undefined)
  await setImmediate()
  const cap = () => peek("go", "go")?.get("model-a")
  now = 6 * HOUR - 1
  assert.equal(cap(), 100)
  assert.equal(calls, 1, "fresh catalog does not fetch")
  now++
  for (let attempt = 2; attempt < responses.length; attempt++) {
    assert.equal(cap(), 100)
    assert.equal(calls, attempt)
    await setImmediate()
    now += RETRY - 1
    assert.equal(cap(), 100)
    assert.equal(calls, attempt, "retry is throttled after failure")
    now++
  }
  assert.equal(canceled, true, "a streamed body over the limit is canceled")
  assert.equal(cap(), 100, "returns stale data while refresh is still pending")
  assert.equal(peek("go", "go-plus")?.get("model-a"), 200)
  assert.equal(calls, responses.length)
  resolve(reply(paid("model-a", 125)))
  await setImmediate()
  assert.equal(cap(), 125)
})

test("routing only triggers the public fetch from Go model-rates demand with an explicit tier", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => reply(paid("model-a")))
  const usageSources = { "opencode-go": "go" }
  const config = parseConfig({ usageSources, goAllowanceTier: "go-plus", fetchApiPrices: false })
  const routing = await registerAgentRouting({
    model: { list: async () => ({ data: [] }) },
    storage: { get: async () => undefined, set: async () => {}, remove: async () => {}, scan: async () => ({ entries: [] }) },
    rpc: () => ({ status: async () => undefined }),
    agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
  } as never, config)
  assert.ok(routing)
  try {
    await routing.status()
    assert.equal((await routing.quotaModelRates("codex", "weekly")).status, "ok")
    Object.assign(config, parseConfig({ usageSources }))
    assert.equal((await routing.quotaModelRates("go", "weekly")).status, "ok")
    assert.equal(fetch.mock.callCount(), 0)
    config.goAllowanceTier = "go-plus"
    assert.equal((await routing.quotaModelRates("go", "weekly")).status, "ok")
    assert.equal(fetch.mock.callCount(), 1)
  } finally {
    await routing.dispose()
  }
})
