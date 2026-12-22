import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import { TurnEventMatcher, TurnExecutionTracker, TurnLedger, type TurnCompletion, type TurnRecord } from "../../src/telemetry/turns.ts"
import type { TokenTelemetryRecord } from "../../src/telemetry/types.ts"

class MemoryStorage implements StorageDomain {
  values = new Map<string, Schema.Json>()
  scans = 0
  async get(key: string) { return this.values.get(key) }
  async set(key: string, value: Schema.Json) { this.values.set(key, value) }
  async remove(key: string) { this.values.delete(key) }
  async scan({ prefix, after, limit = 100 }: Parameters<StorageDomain["scan"]>[0]) {
    this.scans += 1
    const keys = [...this.values.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
    const page = keys.slice(0, limit)
    return { entries: page.map((key) => ({ key, value: this.values.get(key)! })), ...(keys.length > limit && page.length ? { next: page[page.length - 1] } : {}) }
  }
}

const turn = (sessionID: string, inboxID: string, deliveredAt: number, projectID: string | null = "project-a"): TurnRecord =>
  ({ sessionID, inboxID, deliveredAt, projectID, parentSessionID: null, agentID: "build" })

const enqueued = (sessionID: string, inboxID: string, type: string, text?: string) =>
  ({ type: "session.inbox.enqueued", created: 1, data: { sessionID, inboxID, item: { type, delivery: "steer", payload: { text } } } })
const delivered = (sessionID: string, inboxID: string, created = 10) =>
  ({ type: "session.inbox.delivered", created, data: { sessionID, inboxID } })

test("duplicate ingests are idempotent; real ingests and deletes bump the revision", async () => {
  const ledger = new TurnLedger(new MemoryStorage(), () => 1_000)
  assert.equal(ledger.revision, 0)
  await ledger.ingest(turn("s", "i1", 900))
  assert.equal(ledger.revision, 1)
  await ledger.ingest(turn("s", "i1", 950))
  assert.equal(ledger.revision, 1)
  assert.deepEqual((await ledger.list()).map((row) => row.deliveredAt), [900], "the first delivery time wins")
  await ledger.ingest(turn("s", "i2", 910))
  assert.equal(ledger.revision, 2)
  assert.deepEqual(await ledger.removeProject("other"), { turns: 0 })
  assert.equal(ledger.revision, 2)
  assert.deepEqual(await ledger.removeProject("project-a"), { turns: 2 })
  assert.equal(ledger.revision, 3)
})

test("ingest never scans; retention and the cap are persisted when a read prunes", async () => {
  const storage = new MemoryStorage()
  const ledger = new TurnLedger(storage, () => 1_000, 90 * 86_400_000, 2)
  await ledger.ingest(turn("s", "a", 900))
  await ledger.ingest(turn("s", "b", 901))
  await ledger.ingest(turn("s", "c", 902))
  assert.equal(storage.scans, 0, "no global scan or sort on the ingest path")
  assert.equal(storage.values.size, 3)
  assert.deepEqual((await ledger.list()).map((row) => row.inboxID), ["b", "c"])
  assert.ok(storage.scans > 0)
  // The pruned state is durable: a new instance sees the same two rows.
  const reread = new TurnLedger(storage, () => 1_000, 90 * 86_400_000, 2)
  assert.deepEqual((await reread.list()).map((row) => row.inboxID), ["b", "c"])
  assert.equal(storage.values.size, 2)
})

test("keys cannot collide across sessions and inboxes", async () => {
  const storage = new MemoryStorage()
  const ledger = new TurnLedger(storage, () => 1_000)
  await ledger.ingest(turn("a:b", "c", 900))
  await ledger.ingest(turn("a", "b:c", 901))
  assert.equal((await ledger.list()).length, 2)
})

test("retention, per-project cap, list scope and unlisted removal", async () => {
  let now = 1_000
  const day = 86_400_000
  const ledger = new TurnLedger(new MemoryStorage(), () => now, 90 * day, 2)
  await ledger.ingest(turn("s", "a", now))
  await ledger.ingest(turn("s", "b", now + 1))
  await ledger.ingest(turn("s", "c", now + 2))
  assert.deepEqual((await ledger.list("project-a")).map((row) => row.inboxID), ["b", "c"], "cap keeps the newest")
  await ledger.ingest(turn("t", "d", now + 3, "project-b"))
  await ledger.ingest(turn("u", "e", now + 4, null))
  assert.equal((await ledger.list()).length, 4, "list() spans every project")
  assert.deepEqual((await ledger.list("project-b")).map((row) => row.inboxID), ["d"])
  assert.deepEqual(await ledger.removeUnlisted(["project-a"]), { turns: 2 }, "unknown and project-less rows go")
  assert.deepEqual((await ledger.list()).map((row) => row.inboxID), ["b", "c"])
  now += 91 * day
  const before = ledger.revision
  assert.deepEqual(await ledger.list(), [])
  assert.ok(ledger.revision > before, "an expiry prune changes the revision")
})

test("rejects malformed records", async () => {
  const ledger = new TurnLedger(new MemoryStorage())
  await assert.rejects(ledger.ingest({ ...turn("s", "i", 1), inboxID: "" }), TypeError)
  await assert.rejects(ledger.ingest({ ...turn("s", "i", -1) }), TypeError)
})

test("matcher delivers only user items, once, and never persists prompt content", async () => {
  const matcher = new TurnEventMatcher()
  matcher.observe({ type: "session.created", data: { sessionID: "child", projectID: "project-a", parentID: "root" } })
  assert.equal(matcher.observe(enqueued("child", "u1", "user", "secret prompt")), undefined)
  assert.equal(matcher.observe(enqueued("child", "syn", "synthetic", "secret notice")), undefined)
  assert.equal(matcher.observe(enqueued("child", "cmp", "compaction")), undefined)
  assert.equal(matcher.observe(enqueued("child", "mv", "move")), undefined)
  assert.equal(matcher.observe(delivered("child", "syn")), undefined, "synthetic delivery is not a turn")
  assert.equal(matcher.observe(delivered("child", "cmp")), undefined)
  assert.equal(matcher.observe(delivered("child", "mv")), undefined)
  const hit = matcher.observe(delivered("child", "u1", 77))
  assert.deepEqual(hit, { sessionID: "child", inboxID: "u1", deliveredAt: 77, projectID: "project-a", parentSessionID: "root" })
  assert.doesNotMatch(JSON.stringify(hit), /secret/)
  assert.equal(matcher.observe(delivered("child", "u1", 78)), undefined, "a redelivery is not matched twice")
})

test("matcher fails closed on unmatched, cancelled, same-inbox-other-session and invalid-time deliveries", () => {
  const matcher = new TurnEventMatcher()
  assert.equal(matcher.observe(delivered("s", "never-enqueued")), undefined)
  matcher.observe(enqueued("s", "x", "user"))
  matcher.observe({ type: "session.inbox.cancelled", data: { sessionID: "s", inboxID: "x" } })
  assert.equal(matcher.observe(delivered("s", "x")), undefined)
  matcher.observe(enqueued("s", "y", "user"))
  assert.equal(matcher.observe(delivered("other", "y")), undefined)
  assert.equal(matcher.observe({ type: "session.inbox.delivered", data: { sessionID: "s", inboxID: "y" } }), undefined, "no timestamp, no turn")
  const unseen = matcher.observe(enqueued("s", "z", "user"))
  assert.equal(unseen, undefined)
  assert.deepEqual(matcher.observe(delivered("s", "z", 5)), { sessionID: "s", inboxID: "z", deliveredAt: 5, projectID: null, parentSessionID: null })
})

test("matcher bounds its pending queue FIFO", () => {
  const matcher = new TurnEventMatcher(3)
  for (const id of ["a", "b", "c", "d"]) matcher.observe(enqueued("s", id, "user"))
  assert.equal(matcher.observe(delivered("s", "a")), undefined, "the oldest enqueue was evicted")
  assert.ok(matcher.observe(delivered("s", "d")))
})

const pricedStep = (
  overrides: Partial<TokenTelemetryRecord> & { hostEventID: string; hostSessionID: string; hostMessageID: string },
): TokenTelemetryRecord => ({
  hostContractVersion: "2.0.18",
  sourceEvent: "session.step.ended",
  hostProjectID: "project-a",
  parentSessionID: null,
  hostAgentID: "build",
  providerID: "openai",
  modelID: "gpt-5",
  variant: null,
  completedAt: 100,
  counts: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  usageStatus: "reported",
  partial: false,
  apiPrice: {
    recordedAt: 100,
    source: "catalog",
    prices: [{ tierSize: null, input: 2, output: 8, cacheRead: 0.5, cacheWrite: 1, cacheReadKnown: true, cacheWriteKnown: true }],
  },
  ...overrides,
})

test("TurnLedger.complete attaches completion once, bumps revision, and rejects invalid shapes", async () => {
  const storage = new MemoryStorage()
  const ledger = new TurnLedger(storage, () => 1_000)
  await ledger.ingest(turn("s", "i1", 900))
  const before = ledger.revision
  const completion: TurnCompletion = {
    completedAt: 950,
    models: ["openai/gpt-5"],
    steps: 2,
    fullyPriced: true,
    apiCostUSD: 0.42,
    hasUnknownModel: false,
  }
  assert.equal(await ledger.complete("s", "missing", completion), false)
  assert.equal(ledger.revision, before)
  assert.equal(await ledger.complete("s", "i1", completion), true)
  assert.equal(ledger.revision, before + 1)
  // Idempotent on repeat complete and preserved on duplicate ingest.
  assert.equal(await ledger.complete("s", "i1", { ...completion, apiCostUSD: 99 }), false)
  assert.equal(ledger.revision, before + 1)
  await ledger.ingest(turn("s", "i1", 999))
  const [saved] = await ledger.list()
  assert.deepEqual(saved.completion, completion)

  // Validation rejects contradictory or malformed completions.
  await assert.rejects(ledger.complete("s", "i1", { ...completion, fullyPriced: true, apiCostUSD: null }), TypeError)
  await assert.rejects(ledger.complete("s", "i1", { ...completion, fullyPriced: false, apiCostUSD: 1 }), TypeError)
  await assert.rejects(ledger.complete("s", "i1", { ...completion, fullyPriced: true, hasUnknownModel: true }), TypeError)
  await assert.rejects(ledger.complete("s", "i1", { ...completion, steps: 0 }), TypeError)
  await assert.rejects(ledger.complete("s", "i1", { ...completion, models: ["no-slash"] }), TypeError)
})

test("TurnExecutionTracker handles both delivery/start orders, tool loops, retries, child sessions, and idempotent redeliveries", () => {
  const matcher = new TurnEventMatcher()
  const tracker = new TurnExecutionTracker()
  const feed = (event: unknown) => tracker.observe(event, matcher.observe(event))

  // Order A: execution.started -> inbox.delivered -> multi-step tool loop + retry with reported usage + child session.
  feed({ id: "ex-r1", type: "session.execution.started", created: 100, data: { sessionID: "root" } })
  feed(enqueued("root", "u1", "user"))
  feed(delivered("root", "u1", 101))
  // Idempotent redelivery of same inboxID does not taint.
  feed(delivered("root", "u1", 101))
  feed({ id: "st-1", type: "session.step.started", created: 102, data: { sessionID: "root", assistantMessageID: "m1" } })
  // Interleaved child session uses order B: inbox.delivered -> execution.started.
  feed(enqueued("child", "c1", "user"))
  feed(delivered("child", "c1", 103))
  feed({ id: "ex-c1", type: "session.execution.started", created: 104, data: { sessionID: "child" } })
  feed({ id: "st-c1", type: "session.step.started", created: 105, data: { sessionID: "child", assistantMessageID: "cm1" } })
  tracker.recordStep(pricedStep({
    hostEventID: "ev-c1", hostSessionID: "child", hostMessageID: "cm1",
    providerID: "anthropic", modelID: "claude-sonnet",
    counts: { input: 500_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  }))
  const childDone = feed({ id: "ex-c1-ok", type: "session.execution.succeeded", created: 106, data: { sessionID: "child" } })
  assert.deepEqual(childDone, {
    sessionID: "child",
    inboxID: "c1",
    completion: {
      completedAt: 106,
      models: ["anthropic/claude-sonnet"],
      steps: 1,
      fullyPriced: true,
      apiCostUSD: 1,
      hasUnknownModel: false,
    },
  })

  // Root has a failed step with reported usage (cost $0.50), retry succeeded ($2.00), then tool loop step 2 ($2.00).
  tracker.recordStep(pricedStep({
    hostEventID: "ev-r1-fail", hostSessionID: "root", hostMessageID: "m1",
    sourceEvent: "session.step.failed",
    counts: { input: 250_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  }))
  tracker.recordStep(pricedStep({
    hostEventID: "ev-r1-ok", hostSessionID: "root", hostMessageID: "m1",
  }))
  // Redelivery of same hostEventID deduplicates instead of double counting.
  tracker.recordStep(pricedStep({
    hostEventID: "ev-r1-ok", hostSessionID: "root", hostMessageID: "m1",
  }))
  feed({ id: "st-2", type: "session.step.started", created: 110, data: { sessionID: "root", assistantMessageID: "m2" } })
  tracker.recordStep(pricedStep({
    hostEventID: "ev-r2-ok", hostSessionID: "root", hostMessageID: "m2",
  }))
  const rootDone = feed({ id: "ex-r1-ok", type: "session.execution.succeeded", created: 120, data: { sessionID: "root" } })
  assert.deepEqual(rootDone, {
    sessionID: "root",
    inboxID: "u1",
    completion: {
      completedAt: 120,
      models: ["openai/gpt-5"],
      steps: 3,
      fullyPriced: true,
      apiCostUSD: 4.5,
      hasUnknownModel: false,
    },
  })
})

test("TurnExecutionTracker marks mixed models and partial/unpriced/missing-usage steps honestly", () => {
  const matcher = new TurnEventMatcher()
  const tracker = new TurnExecutionTracker()
  const feed = (event: unknown) => tracker.observe(event, matcher.observe(event))

  // Mixed-model turn.
  feed({ id: "ex-m", type: "session.execution.started", created: 10, data: { sessionID: "s1" } })
  feed(enqueued("s1", "u1", "user"))
  feed(delivered("s1", "u1", 11))
  tracker.recordStep(pricedStep({ hostEventID: "e1", hostSessionID: "s1", hostMessageID: "m1", providerID: "openai", modelID: "gpt-5" }))
  tracker.recordStep(pricedStep({ hostEventID: "e2", hostSessionID: "s1", hostMessageID: "m2", providerID: "anthropic", modelID: "claude" }))
  const mixed = feed({ id: "ex-m-ok", type: "session.execution.succeeded", created: 20, data: { sessionID: "s1" } })
  assert.deepEqual(mixed?.completion, {
    completedAt: 20,
    models: ["anthropic/claude", "openai/gpt-5"],
    steps: 2,
    fullyPriced: true,
    apiCostUSD: 4,
    hasUnknownModel: false,
  })

  // Retry with missing usage on step.failed -> fullyPriced: false, apiCostUSD: null.
  feed({ id: "ex-u", type: "session.execution.started", created: 30, data: { sessionID: "s2" } })
  feed(enqueued("s2", "u2", "user"))
  feed(delivered("s2", "u2", 31))
  tracker.recordStep(pricedStep({
    hostEventID: "e3", hostSessionID: "s2", hostMessageID: "m3",
    sourceEvent: "session.step.failed", counts: null, usageStatus: "missing",
  }))
  tracker.recordStep(pricedStep({ hostEventID: "e4", hostSessionID: "s2", hostMessageID: "m3" }))
  const unpriced = feed({ id: "ex-u-ok", type: "session.execution.succeeded", created: 40, data: { sessionID: "s2" } })
  assert.deepEqual(unpriced?.completion, {
    completedAt: 40,
    models: ["openai/gpt-5"],
    steps: 2,
    fullyPriced: false,
    apiCostUSD: null,
    hasUnknownModel: false,
  })

  // Unpriced cache read -> fullyPriced: false, apiCostUSD: null.
  feed({ id: "ex-c", type: "session.execution.started", created: 50, data: { sessionID: "s3" } })
  feed(enqueued("s3", "u3", "user"))
  feed(delivered("s3", "u3", 51))
  tracker.recordStep(pricedStep({
    hostEventID: "e5", hostSessionID: "s3", hostMessageID: "m4",
    counts: { input: 1000, output: 100, reasoning: 0, cacheRead: 500, cacheWrite: 0 },
    apiPrice: { recordedAt: 50, source: "catalog", prices: [{ tierSize: null, input: 2, output: 8, cacheRead: 0, cacheWrite: 0, cacheReadKnown: false, cacheWriteKnown: true }] },
  }))
  const cacheGap = feed({ id: "ex-c-ok", type: "session.execution.succeeded", created: 60, data: { sessionID: "s3" } })
  assert.equal(cacheGap?.completion.fullyPriced, false)
  assert.equal(cacheGap?.completion.apiCostUSD, null)
})

test("TurnExecutionTracker fails closed on steer, multi-delivery, mid-flight, dropped terminal, lost step, and non-succeeded endings", () => {
  const matcher = new TurnEventMatcher()
  const tracker = new TurnExecutionTracker()
  const feed = (event: unknown) => tracker.observe(event, matcher.observe(event))

  // 1. Mid-turn steer delivery taints execution.
  feed({ id: "e1", type: "session.execution.started", created: 10, data: { sessionID: "steer" } })
  feed(enqueued("steer", "u1", "user"))
  feed(delivered("steer", "u1", 11))
  tracker.recordStep(pricedStep({ hostEventID: "s-1", hostSessionID: "steer", hostMessageID: "m1" }))
  feed(enqueued("steer", "u2", "user"))
  feed(delivered("steer", "u2", 12))
  assert.equal(feed({ id: "e1-ok", type: "session.execution.succeeded", created: 15, data: { sessionID: "steer" } }), undefined)

  // 2. Two user deliveries before execution.started taints execution.
  feed(enqueued("dbl", "d1", "user"))
  feed(delivered("dbl", "d1", 20))
  feed(enqueued("dbl", "d2", "user"))
  feed(delivered("dbl", "d2", 21))
  feed({ id: "e2", type: "session.execution.started", created: 22, data: { sessionID: "dbl" } })
  tracker.recordStep(pricedStep({ hostEventID: "s-2", hostSessionID: "dbl", hostMessageID: "m2" }))
  assert.equal(feed({ id: "e2-ok", type: "session.execution.succeeded", created: 25, data: { sessionID: "dbl" } }), undefined)

  // 3. Dropped step terminal (started m3b never ended).
  feed({ id: "e3", type: "session.execution.started", created: 30, data: { sessionID: "drop" } })
  feed(enqueued("drop", "u3", "user"))
  feed(delivered("drop", "u3", 31))
  feed({ id: "st-3a", type: "session.step.started", created: 32, data: { sessionID: "drop", assistantMessageID: "m3a" } })
  tracker.recordStep(pricedStep({ hostEventID: "s-3a", hostSessionID: "drop", hostMessageID: "m3a" }))
  feed({ id: "st-3b", type: "session.step.started", created: 33, data: { sessionID: "drop", assistantMessageID: "m3b" } })
  assert.equal(feed({ id: "e3-ok", type: "session.execution.succeeded", created: 35, data: { sessionID: "drop" } }), undefined)

  // 4. Mid-flight subscribe (no execution.started).
  feed(enqueued("mid", "u4", "user"))
  feed(delivered("mid", "u4", 41))
  tracker.recordStep(pricedStep({ hostEventID: "s-4", hostSessionID: "mid", hostMessageID: "m4" }))
  assert.equal(feed({ id: "e4-ok", type: "session.execution.succeeded", created: 45, data: { sessionID: "mid" } }), undefined)

  // 5. Interrupted / failed / lost step produce no completion.
  feed({ id: "e5", type: "session.execution.started", created: 50, data: { sessionID: "int" } })
  feed(enqueued("int", "u5", "user"))
  feed(delivered("int", "u5", 51))
  tracker.recordStep(pricedStep({ hostEventID: "s-5", hostSessionID: "int", hostMessageID: "m5" }))
  assert.equal(feed({ id: "e5-int", type: "session.execution.interrupted", created: 55, data: { sessionID: "int", reason: "user" } }), undefined)

  feed({ id: "e6", type: "session.execution.started", created: 60, data: { sessionID: "lost" } })
  feed(enqueued("lost", "u6", "user"))
  feed(delivered("lost", "u6", 61))
  tracker.recordStep(pricedStep({ hostEventID: "s-6", hostSessionID: "lost", hostMessageID: "m6" }))
  tracker.markStepLost("lost")
  assert.equal(feed({ id: "e6-ok", type: "session.execution.succeeded", created: 65, data: { sessionID: "lost" } }), undefined)

  // 6. Non-user enqueue+delivered before user enqueue+delivered taints pending execution.
  feed(enqueued("nonuser", "sys1", "synthetic"))
  feed(delivered("nonuser", "sys1", 70))
  feed(enqueued("nonuser", "u7", "user"))
  feed(delivered("nonuser", "u7", 71))
  feed({ id: "e7", type: "session.execution.started", created: 72, data: { sessionID: "nonuser" } })
  tracker.recordStep(pricedStep({ hostEventID: "s-7", hostSessionID: "nonuser", hostMessageID: "m7" }))
  assert.equal(feed({ id: "e7-ok", type: "session.execution.succeeded", created: 75, data: { sessionID: "nonuser" } }), undefined)

  // 7. Never-enqueued delivery taints pending execution (both before user delivery and alone).
  feed(delivered("unseen", "ghost1", 80))
  feed(enqueued("unseen", "u8", "user"))
  feed(delivered("unseen", "u8", 81))
  feed({ id: "e8", type: "session.execution.started", created: 82, data: { sessionID: "unseen" } })
  tracker.recordStep(pricedStep({ hostEventID: "s-8", hostSessionID: "unseen", hostMessageID: "m8" }))
  assert.equal(feed({ id: "e8-ok", type: "session.execution.succeeded", created: 85, data: { sessionID: "unseen" } }), undefined)

  feed(delivered("unseen-solo", "ghost2", 86))
  feed({ id: "e8b", type: "session.execution.started", created: 87, data: { sessionID: "unseen-solo" } })
  tracker.recordStep(pricedStep({ hostEventID: "s-8b", hostSessionID: "unseen-solo", hostMessageID: "m8b" }))
  assert.equal(feed({ id: "e8b-ok", type: "session.execution.succeeded", created: 88, data: { sessionID: "unseen-solo" } }), undefined)

  // 8. Retry reusing assistantMessageID where the second attempt's terminal is lost -> undefined.
  feed({ id: "e9", type: "session.execution.started", created: 90, data: { sessionID: "retry-drop" } })
  feed(enqueued("retry-drop", "u9", "user"))
  feed(delivered("retry-drop", "u9", 91))
  feed({ id: "st-9a", type: "session.step.started", created: 92, data: { sessionID: "retry-drop", assistantMessageID: "m9" } })
  tracker.recordStep(pricedStep({
    hostEventID: "s-9a", hostSessionID: "retry-drop", hostMessageID: "m9",
    sourceEvent: "session.step.failed",
  }))
  // Duplicate redelivery of the first terminal must not clear the second start.
  feed({ id: "st-9b", type: "session.step.started", created: 93, data: { sessionID: "retry-drop", assistantMessageID: "m9" } })
  tracker.recordStep(pricedStep({
    hostEventID: "s-9a", hostSessionID: "retry-drop", hostMessageID: "m9",
    sourceEvent: "session.step.failed",
  }))
  assert.equal(feed({ id: "e9-ok", type: "session.execution.succeeded", created: 95, data: { sessionID: "retry-drop" } }), undefined)
})

test("TurnLedger preserves delivered turns when persisted completion is corrupt, while rejecting malformed ingest", async () => {
  const storage = new MemoryStorage()
  const ledger = new TurnLedger(storage, () => 1_000)
  await ledger.ingest(turn("s1", "i1", 900))
  const [key] = [...storage.values.keys()]
  assert.ok(key)
  // Corrupt only the stored completion field on an existing delivered turn.
  const raw = storage.values.get(key) as Record<string, unknown>
  storage.values.set(key, { ...raw, completion: { completedAt: "bad", steps: 0 } } as unknown as Schema.Json)

  const listed = await ledger.list()
  assert.equal(listed.length, 1, "delivered turn is preserved when completion is corrupt")
  assert.equal(listed[0].inboxID, "i1")
  assert.equal(listed[0].deliveredAt, 900)
  assert.equal(listed[0].completion, undefined, "corrupt completion is dropped")

  // A valid completion can still be attached after dropping the corrupt one.
  const valid: TurnCompletion = {
    completedAt: 950, models: ["openai/gpt-5"], steps: 1, fullyPriced: true, apiCostUSD: 0.25, hasUnknownModel: false,
  }
  assert.equal(await ledger.complete("s1", "i1", valid), true)
  assert.deepEqual((await ledger.list())[0].completion, valid)

  // Direct ingest with an explicitly malformed completion still rejects.
  await assert.rejects(
    ledger.ingest({ ...turn("s2", "i2", 910), completion: { completedAt: -1 } as unknown as TurnCompletion }),
    TypeError,
  )
})
