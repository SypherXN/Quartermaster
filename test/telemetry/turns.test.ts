import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import { TurnEventMatcher, TurnLedger, type TurnRecord } from "../../src/telemetry/turns.ts"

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
