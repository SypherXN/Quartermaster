import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import { performanceSample } from "../../src/telemetry/performance.ts"
import { consumeTokenEvents } from "../../src/telemetry/collector.ts"
import { TokenLedger } from "../../src/telemetry/ledger.ts"
import { quotaPricesFromModels, readServedModelPrice, resetPriceCache, type CatalogPrice } from "../../src/telemetry/prices.ts"
import { buildQuartermasterReport } from "../../src/telemetry/report.ts"
import { observeServedModel, recordServedModel, registerServedModelObserver, servedModelFor } from "../../src/telemetry/served-model.ts"

const E = 2_000_000_000_000
const DAY = 86_400_000
const rows = (input: number): CatalogPrice[] => [{ tierSize: null, input, output: input, cacheRead: 0, cacheWrite: 0 }]

function memory(): StorageDomain {
  const values = new Map<string, unknown>()
  return {
    get: async (key: string) => values.get(key) as Schema.Json | undefined,
    set: async (key: string, value: Schema.Json) => { values.set(key, structuredClone(value)) },
    remove: async (key: string) => { values.delete(key) },
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...values].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: value as Schema.Json })),
    }),
  } as unknown as StorageDomain
}

const language = (parts: unknown[]) => ({
  modelId: "sonnet",
  async doStream() {
    return { stream: new ReadableStream({ start(c) { for (const part of parts) c.enqueue(part); c.close() } }) }
  },
})
const call = async (model: ReturnType<typeof language>, sessionID: string, kind = "primary") => {
  const { stream } = await (model.doStream as (options: unknown) => Promise<{ stream: ReadableStream<unknown> }>).call(model, { headers: { "x-opencode-session-id": sessionID, "x-opencode-claude-agent-kind": kind } })
  const seen: unknown[] = []
  for await (const part of stream as unknown as AsyncIterable<unknown>) seen.push(part)
  return seen
}

test("the hook observes only the response model id and passes every part through", async () => {
  let hook: ((event: any) => void) | undefined
  await registerServedModelObserver({ aisdk: { hook: async (name: string, fn: (event: any) => void) => {
    assert.equal(name, "language")
    hook = fn
    return { dispose: async () => {} }
  } } } as never)
  const parts = [{ type: "response-metadata", id: "msg", modelId: "claude-sonnet-5-6" }, { type: "text-delta", id: "t", delta: "x" }]
  const event: any = { model: { providerID: "claude-agent", id: "sonnet" }, sdk: { languageModel: () => language(parts) } }
  hook!(event)
  assert.deepEqual(await call(event.language, "hook-session"), parts)
  assert.equal(servedModelFor("hook-session", "sonnet", 0, Date.now()), "claude-sonnet-5-6")

  await call(event.language, "title-session", "title")
  assert.equal(servedModelFor("title-session", "sonnet", 0, Date.now()), undefined)

  const other: any = { model: { providerID: "openai", id: "gpt" }, sdk: {} }
  hook!(other)
  assert.equal(other.language, undefined)
})

test("a window with two different models, or none, is unknown", () => {
  recordServedModel("window", "sonnet", "claude-sonnet-5-5", 10)
  recordServedModel("window", "sonnet", "claude-sonnet-5-6", 20)
  assert.equal(servedModelFor("window", "sonnet", 0, 15), "claude-sonnet-5-5")
  assert.equal(servedModelFor("window", "sonnet", 0, 30), undefined)
  assert.equal(servedModelFor("window", "opus", 0, 30), undefined)
  assert.equal(servedModelFor("window", "sonnet", 21, 30), undefined)
  assert.equal(typeof observeServedModel({}, "sonnet"), "object")
})

const started = (step: string, at: number) => ({ id: `s-${step}`, type: "session.step.started", created: at,
  data: { sessionID: "session", assistantMessageID: step, started: at, model: { providerID: "claude-agent", id: "sonnet" } } })
const ended = (step: string, at: number) => ({ id: `e-${step}`, type: "session.step.ended", created: at,
  data: { sessionID: "session", assistantMessageID: step, finish: "stop", tokens: { input: 1_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } })

async function collect(ledger: TokenLedger) {
  const ctx = {
    event: {} as never,
    storage: memory(),
    session: { get: async () => ({ projectID: "p" }) as never, context: async () => [] as never },
  }
  async function* events() {
    yield started("a", E)
    recordServedModel("session", "sonnet", "claude-sonnet-5-5", E + 1)
    yield ended("a", E + 2)
    yield started("b", E + DAY)
    recordServedModel("session", "sonnet", "claude-sonnet-5-6", E + DAY + 1)
    yield ended("b", E + DAY + 2)
    yield started("c", E + DAY + 10)
    yield ended("c", E + DAY + 12)
  }
  await consumeTokenEvents(ctx, ledger, events(), new AbortController().signal)
}

test("served models are recorded, priced, reported by day and kept through folding", async () => {
  const storage = memory()
  let now = E + DAY + 100
  const options = {
    now: () => now,
    apiPrice: async () => rows(2),
    servedPrice: async (id: string) => id === "claude-sonnet-5-6" ? rows(7) : undefined,
  }
  const ledger = new TokenLedger(storage, options)
  await collect(ledger)
  const records = await ledger.list()
  assert.deepEqual(records.map((r) => [r.modelID, r.servedModel, r.apiPrice?.basis, r.apiPrice?.prices[0]?.input]), [
    ["sonnet", "claude-sonnet-5-5", "alias-fallback", 2],
    ["sonnet", "claude-sonnet-5-6", "served-model", 7],
    ["sonnet", undefined, "alias-fallback", 2],
  ])

  // A replay without the observation cannot erase or relabel the first write.
  const { servedModel: _served, apiPrice: _price, ...replay } = records[1]!
  await ledger.ingest(replay)
  assert.equal((await ledger.get("e-b"))?.servedModel, "claude-sonnet-5-6")

  const report = () => buildQuartermasterReport({ projectID: "p", tokenLedger: ledger,
    errorLedger: { list: async () => [] }, attributionLedger: { list: async () => [] }, budgets: undefined, tokenRates: undefined, now: () => now }, { limit: 50, offset: 0 }, false)
  const summary = (items: NonNullable<Awaited<ReturnType<typeof report>>["servedModels"]>["items"]) =>
    items.map((item) => [item.servedModel, item.records, item.input, item.apiCostUSD])
  // The third step recorded no version, so it is assumed to be the last one recorded before it.
  const expected = [["claude-sonnet-5-5", 1, 1_000_000, 2], ["claude-sonnet-5-6", 2, 2_000_000, 9]]
  const live = (await report()).servedModels!
  assert.deepEqual(summary(live.items), expected)
  assert.deepEqual(live.items.map((item) => item.assumedVersionRecords), [0, 1])
  assert.deepEqual(live.days.map((day) => [day.day, day.servedModel, day.records]), [
    [Math.floor(E / DAY) * DAY, "claude-sonnet-5-5", 1],
    [Math.floor((E + DAY) / DAY) * DAY, "claude-sonnet-5-6", 2],
  ])

  now = E + 200 * DAY
  const later = new TokenLedger(storage, options)
  assert.equal((await later.list()).length, 0)
  assert.equal((await later.listLifetime()).length, 3)
  now = E + 400 * DAY
  const compacted = new TokenLedger(storage, options)
  assert.deepEqual((await compacted.listLifetime()).map((row) => [row.hostSessionID, row.servedModel ?? null]).sort(),
    [[null, null], [null, "claude-sonnet-5-5"], [null, "claude-sonnet-5-6"]])
  const archived = (await buildQuartermasterReport({ projectID: "p", tokenLedger: compacted,
    errorLedger: { list: async () => [] }, attributionLedger: { list: async () => [] }, budgets: undefined, tokenRates: undefined, now: () => now }, { limit: 50, offset: 0 }, false)).servedModels!
  // Archived rows have no record time, so the unrecorded one counts as old and is assumed.
  assert.deepEqual(summary(archived.items), [["claude-sonnet-5-5", 2, 2_000_000, 4], ["claude-sonnet-5-6", 1, 1_000_000, 7]])
  assert.deepEqual(archived.items.map((item) => item.assumedVersionRecords), [1, 0])
  assert.deepEqual(archived.days, [])
})

test("a served model is priced only by its own exact catalog row", async () => {
  resetPriceCache()
  const list = async () => [{ providerID: "opencode", modelID: "claude-sonnet-5-6", cost: [{ input: 2, output: 10, cache: { read: 0.1, write: 2.5 } }] }]
  assert.equal((await readServedModelPrice(list, "claude-sonnet-5-6"))?.[0]?.output, 10)
  assert.equal(await readServedModelPrice(list, "claude-sonnet-5-7"), undefined)
  resetPriceCache()
})

const headers = (sessionID: string, kind = "primary") => ({ headers: { "x-opencode-session-id": sessionID, "x-opencode-claude-agent-kind": kind } })
const drain = async (stream: ReadableStream<unknown>) => {
  for await (const _part of stream as unknown as AsyncIterable<unknown>) { /* consume */ }
}

class PrivateModel {
  #id: string
  label = "a"
  constructor(id: string) { this.#id = id }
  get modelId() { return this.#id }
  set modelId(value: string) { this.#id = value }
  async doGenerate() { return this.#id }
  async doStream(_options?: unknown) {
    const id = this.#id
    return { id, stream: new ReadableStream({ start(c) { c.enqueue({ type: "response-metadata", modelId: id }); c.close() } }) }
  }
}

test("the wrapper is transparent to private fields, accessors, writes and other methods", async () => {
  const source = new PrivateModel("claude-sonnet-5-6")
  const wrapped = observeServedModel(source, "sonnet")
  assert.ok(wrapped instanceof PrivateModel)
  assert.equal(wrapped.modelId, "claude-sonnet-5-6")
  assert.equal(await wrapped.doGenerate(), "claude-sonnet-5-6")
  wrapped.modelId = "claude-sonnet-5-7"
  wrapped.label = "b"
  assert.deepEqual([source.modelId, source.label, { ...wrapped }.label], ["claude-sonnet-5-7", "b", "b"])
  const result = await wrapped.doStream(headers("private"))
  assert.equal(result.id, "claude-sonnet-5-7")
  await drain(result.stream)
  assert.equal(servedModelFor("private", "sonnet", 0, Date.now()), "claude-sonnet-5-7")

  // A later consumer may replace doStream and still call the observed one.
  const observed = wrapped.doStream
  let replaced = 0
  wrapped.doStream = async (options) => { replaced += 1; return observed(options) }
  await drain((await wrapped.doStream(headers("private"))).stream)
  assert.equal(replaced, 1)
})

test("missing or partial headers leave the provider result untouched", async () => {
  const result = { stream: new ReadableStream() }
  const wrapped = observeServedModel({ async doStream(_options?: unknown) { return result } }, "sonnet")
  for (const options of [undefined, {}, { headers: {} }, { headers: { "x-opencode-session-id": "s" } },
    { headers: { "x-opencode-claude-agent-kind": "primary" } }]) {
    assert.equal(await wrapped.doStream(options), result)
  }
})

test("cancel and source errors pass through the wrapper", async () => {
  let cancelled: unknown
  const pending = observeServedModel({ async doStream(_options?: unknown) {
    return { stream: new ReadableStream({ cancel: (reason) => { cancelled = reason } }) }
  } }, "sonnet")
  await (await pending.doStream(headers("cancel"))).stream.cancel("stop")
  assert.equal(cancelled, "stop")

  const failing = observeServedModel({ async doStream(_options?: unknown) {
    return { stream: new ReadableStream({ pull: (c) => c.error(new Error("provider failed")) }) }
  } }, "sonnet")
  await assert.rejects(drain((await failing.doStream(headers("error"))).stream), /provider failed/)

  const rejecting = observeServedModel({ async doStream(_options?: unknown): Promise<never> { throw new Error("no stream") } }, "sonnet")
  await assert.rejects(rejecting.doStream(headers("error")), /no stream/)
})

test("a failing hook leaves the event to the host, and an existing language is the one wrapped", async (t) => {
  let hook: ((event: any) => void) | undefined
  await registerServedModelObserver({ aisdk: { hook: async (_name: string, fn: (event: any) => void) => {
    hook = fn
    return { dispose: async () => {} }
  } } } as never)
  t.mock.method(console, "warn", () => {})
  const model = { providerID: "claude-agent", id: "sonnet" }
  const broken: any = { model, sdk: { languageModel: () => { throw new Error("boom") } } }
  hook!(broken)
  assert.equal("language" in broken, false)

  const existing: any = { model, language: new PrivateModel("claude-sonnet-5-6"), sdk: { languageModel: () => assert.fail("not rebuilt") } }
  hook!(existing)
  assert.equal(await existing.language.doGenerate(), "claude-sonnet-5-6")
})

test("a timing row for a different model does not inherit the served model", async () => {
  const storage = memory()
  let now = E
  const ledger = () => new TokenLedger(storage, { now: () => now })
  await ledger().ingest({
    hostContractVersion: "2.0.18", hostEventID: "timed", sourceEvent: "session.step.ended", hostSessionID: "s",
    hostMessageID: "m", hostProjectID: "p", parentSessionID: null, hostAgentID: null, providerID: "claude-agent",
    modelID: "sonnet", variant: null, servedModel: "claude-sonnet-5-6", completedAt: E,
    counts: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, usageStatus: "reported", partial: false,
    performance: { providerID: "claude-agent", modelID: "opus", variant: null, histogram: performanceSample(10, 100)! },
  })
  now = E + 200 * DAY
  assert.deepEqual((await ledger().listLifetime()).map((row) => [row.modelID, row.records, row.servedModel ?? null]).sort(),
    [["opus", 0, null], ["sonnet", 1, "claude-sonnet-5-6"]])
})

test("a catalog name that already says Claude is not prefixed twice", () => {
  const api = { openai: new Map(), anthropicByName: new Map([["Claude Sonnet 5", rows(2)]]) }
  for (const name of ["Claude Sonnet 5", "Sonnet 5"]) {
    const table = quotaPricesFromModels([{ providerID: "claude-agent", modelID: "claude-sonnet-5", name }], api)
    assert.equal(table.get("claude-agent/claude-sonnet-5")?.[0]?.input, 2, name)
  }
})

test("a second instance fills in what the first writer missed, and nothing relabels it", async () => {
  const options = { now: () => E, apiPrice: async () => rows(2), servedPrice: async () => rows(7) }
  const bare = {
    hostContractVersion: "2.0.18", hostEventID: "race", sourceEvent: "session.step.ended", hostSessionID: "s",
    hostMessageID: "m", hostProjectID: "p", parentSessionID: null, hostAgentID: null, providerID: "claude-agent",
    modelID: "sonnet", variant: null, completedAt: E, counts: null, usageStatus: "missing", partial: false, hostCostUSD: null,
  } as const
  const performance = { providerID: "claude-agent", modelID: "sonnet", variant: null, histogram: performanceSample(10, 100)! }
  const full = { ...bare, servedModel: "claude-sonnet-5-6", performance }
  const expected = ["claude-sonnet-5-6", performance, "served-model", 7]
  const stored = async (ledger: TokenLedger, id: string) => {
    const r = (await ledger.get(id))!
    return [r.servedModel, r.performance, r.apiPrice?.basis, r.apiPrice?.prices[0]?.input]
  }
  for (const [id, writes] of [["bare-first", [bare, full]], ["full-first", [full, bare]]] as const) {
    const storage = memory()
    const ledger = new TokenLedger(storage, options)
    for (const item of writes) await ledger.ingest({ ...item, hostEventID: id })
    assert.deepEqual(await stored(ledger, id), expected, id)
    await ledger.ingest({ ...full, hostEventID: id, servedModel: "claude-sonnet-5-5",
      performance: { ...performance, histogram: performanceSample(99, 9)! } })
    assert.deepEqual(await stored(ledger, id), expected, id)

    // Two instances over one store, interleaved.
    const concurrent = memory()
    await Promise.all(writes.map((item) => new TokenLedger(concurrent, options).ingest({ ...item, hostEventID: id })))
    assert.deepEqual(await stored(new TokenLedger(concurrent, options), id), expected, id)
  }
})

test("steps sharing a message, and a redelivered start, keep their served model", async () => {
  const ledger = new TokenLedger(memory(), { now: () => E + 100 })
  const start = (id: string, at: number) => ({ ...started("m", at), id, data: { ...started("m", at).data, sessionID: "shared" } })
  const end = (id: string, at: number) => ({ ...ended("m", at), id, data: { ...ended("m", at).data, sessionID: "shared" } })
  async function* events() {
    yield start("s1", E)
    recordServedModel("shared", "sonnet", "claude-sonnet-5-6", E + 1)
    yield start("s2", E + 2)
    yield start("s1", E)
    recordServedModel("shared", "sonnet", "claude-sonnet-5-6", E + 3)
    yield end("t1", E + 4)
    yield end("t2", E + 5)
  }
  await consumeTokenEvents({ event: {} as never, storage: memory(),
    session: { get: async () => ({ projectID: "p" }) as never, context: async () => [] as never } },
    ledger, events(), new AbortController().signal)
  assert.deepEqual((await ledger.list()).map((r) => r.servedModel), ["claude-sonnet-5-6", "claude-sonnet-5-6"])
})

const step = (id: string) => ({
  hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended", hostSessionID: "s",
  hostMessageID: "m", hostProjectID: "p", parentSessionID: null, hostAgentID: null, providerID: "claude-agent",
  modelID: "sonnet", variant: null, completedAt: E, counts: null, usageStatus: "missing", partial: false, hostCostUSD: null,
} as const)

test("a write that missed the start never displaces the start-derived one, in either order", async () => {
  const options = { now: () => E, apiPrice: async () => rows(2), servedPrice: async () => rows(7) }
  const full = { ...step("x"), variant: "high", servedModel: "claude-sonnet-5-6",
    performance: { providerID: "claude-agent", modelID: "sonnet", variant: "high", histogram: performanceSample(10, 100)! } }
  const counts = { input: 1, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  const fallbacks = [step("x"), { ...step("x"), providerID: null, modelID: null }]
  for (const bare of fallbacks) {
    for (const writes of [[bare, full], [full, { ...bare, counts, usageStatus: "reported" as const }]]) {
      const ledger = new TokenLedger(memory(), options)
      for (const item of writes) await ledger.ingest(item)
      const r = (await ledger.get("x"))!
      assert.deepEqual([r.providerID, r.modelID, r.variant, r.servedModel, r.performance, r.apiPrice?.basis],
        ["claude-agent", "sonnet", "high", "claude-sonnet-5-6", full.performance, "served-model"])
      if (writes[0] === full) assert.deepEqual(r.counts, counts)
    }
  }
})

test("a replay only upgrades a price to a usable served-model table", async () => {
  const served = { ...step("price"), servedModel: "claude-sonnet-5-6" }
  const noServedPrice = { now: () => E, apiPrice: async () => rows(2), servedPrice: async () => [] }
  const unpriced = memory()
  await new TokenLedger(unpriced).ingest(step("price"))
  await new TokenLedger(unpriced, noServedPrice).ingest(served)
  const first = (await new TokenLedger(unpriced).get("price"))!
  assert.deepEqual([first.servedModel, first.apiPrice], ["claude-sonnet-5-6", undefined])

  const fallback = memory()
  await new TokenLedger(fallback, noServedPrice).ingest(step("price"))
  const before = (await new TokenLedger(fallback).get("price"))!.apiPrice
  await new TokenLedger(fallback, { ...noServedPrice, now: () => E + 1, apiPrice: async () => rows(9) }).ingest(served)
  await new TokenLedger(fallback).ingest({ ...served, apiPrice: { recordedAt: E, source: "catalog", prices: [], basis: "served-model" } })
  assert.deepEqual((await new TokenLedger(fallback).get("price"))!.apiPrice, before)
})

const onMessage = async (session: string, events: () => AsyncGenerator<unknown>) => {
  const ledger = new TokenLedger(memory(), { now: () => E + 100 })
  await consumeTokenEvents({ event: {} as never, storage: memory(),
    session: { get: async () => ({ projectID: "p" }) as never, context: async () => [] as never } },
    ledger, events(), new AbortController().signal)
  return (await ledger.list()).map((r) => [r.hostEventID, r.modelID, r.servedModel])
}
const inSession = <T extends { data: object }>(event: T, session: string, id: string) =>
  ({ ...event, id, data: { ...event.data, sessionID: session } })

test("a terminal without a start skips only its own late start, not later steps", async () => {
  assert.deepEqual(await onMessage("mid", async function* () {
    yield inSession(ended("mid-message", E), "mid", "t0")
    yield inSession(started("mid-message", E - 1), "mid", "s0")
    yield inSession(started("mid-message", E + 1), "mid", "s1")
    recordServedModel("mid", "sonnet", "claude-sonnet-5-6", E + 2)
    yield inSession(ended("mid-message", E + 3), "mid", "t1")
  }), [["t0", null, undefined], ["t1", "sonnet", "claude-sonnet-5-6"]])
})

test("an invalid start timestamp falls back to the event time", async () => {
  for (const [session, bad] of [["nan", Number.NaN], ["negative", -1]] as const) {
    assert.deepEqual(await onMessage(session, async function* () {
      recordServedModel(session, "sonnet", "claude-sonnet-5-5", E - 1)
      const start = inSession(started(session, E), session, `s-${session}`)
      yield { ...start, data: { ...start.data, started: bad } }
      recordServedModel(session, "sonnet", "claude-sonnet-5-6", E + 1)
      yield inSession(ended(session, E + 2), session, `t-${session}`)
    }), [[`t-${session}`, "sonnet", "claude-sonnet-5-6"]])
  }
})
