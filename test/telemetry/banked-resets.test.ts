import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import {
  BANKED_RESET_EXPIRY_TOLERANCE_MS,
  BANKED_RESET_MAX_EVENTS_PER_SOURCE,
  BankedResetLedger,
  type BankedResetEvent,
} from "../../src/telemetry/banked-resets.ts"
import type { BankedReset, UsageReadResult, UsageSnapshot, UsageSource } from "../../src/usage.ts"

class MemoryStorage implements StorageDomain {
  values = new Map<string, Schema.Json>()
  async get(key: string) { return this.values.get(key) }
  async set(key: string, value: Schema.Json) { this.values.set(key, value) }
  async remove(key: string) { this.values.delete(key) }
  async scan({ prefix, after, limit = 100 }: Parameters<StorageDomain["scan"]>[0]) {
    const keys = [...this.values.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
    const page = keys.slice(0, limit)
    return { entries: page.map((key) => ({ key, value: this.values.get(key)! })), ...(keys.length > limit && page.length ? { next: page[page.length - 1] } : {}) }
  }
}

const DAY = 86_400_000

const source = (checkedAt: number | null, bankedResets?: BankedReset[]): UsageSource => ({
  authenticated: true,
  checkedAt,
  stale: false,
  error: null,
  windows: [],
  nextAvailableAt: null,
  availability: "unknown",
  ...(bankedResets === undefined ? {} : { bankedResets }),
})

type SourceKey = "go" | "codex" | "cursor"

function usageFrom(entries: Partial<Record<SourceKey, { at: number | null; resets?: BankedReset[] }>>): UsageReadResult {
  const sources: Record<string, UsageSource> = {
    go: source(null),
    codex: source(null),
    cursor: source(null),
  }
  for (const [id, value] of Object.entries(entries)) {
    if (value) sources[id] = source(value.at, value.resets)
  }
  return {
    status: "ok",
    snapshot: { updatedAt: 1_000, sources: sources as UsageSnapshot["sources"] },
  }
}

const usageAt = (at: number | null, resets: BankedReset[] | undefined, id: SourceKey = "codex") =>
  usageFrom({ [id]: { at, resets } })

const weekly = (count: number, expiresAt: number | null): BankedReset => ({ kind: "weekly", count, expiresAt })
const meaning = (event: BankedResetEvent) =>
  `${event.type}:${event.kind}${event.model ? `(${event.model})` : ""}:${event.count}@${event.expiresAt}`

test("first observation is a baseline only; undefined and null checkedAt never create state", async () => {
  const ledger = new BankedResetLedger(new MemoryStorage(), () => 1_000_000)
  const future = 1_000_000 + DAY
  await ledger.record(usageAt(1_000, [weekly(2, future)]))
  const history = await ledger.history("codex")
  assert.deepEqual(history, { lastCheckedAt: 1_000, events: [], totals: { earned: 0, used: 0, expired: 0 } })
  assert.equal(await ledger.history("go"), undefined)

  // Repeated identical snapshot at the same clock is deduped.
  await ledger.record(usageAt(1_000, [weekly(2, future)]))
  assert.deepEqual((await ledger.history("codex"))?.events, [])

  // undefined is unknown, never a baseline or a change.
  await ledger.record(usageAt(2_000, undefined, "go"))
  assert.equal(await ledger.history("go"), undefined)

  // No observation clock means no ordering evidence, so nothing is stored.
  await ledger.record(usageAt(null, [weekly(1, future)], "cursor"))
  assert.equal(await ledger.history("cursor"), undefined)
})

test("count increases and new keys earn resets", async () => {
  const ledger = new BankedResetLedger(new MemoryStorage(), () => 1_000_000)
  const future = 1_000_000 + DAY
  await ledger.record(usageAt(1_000, [weekly(1, future)]))
  await ledger.record(usageAt(2_000, [
    weekly(3, future),
    { kind: "model", model: "opus", count: 2, expiresAt: null },
  ]))
  const history = await ledger.history("codex")
  assert.ok(history)
  assert.equal(history.lastCheckedAt, 2_000)
  assert.deepEqual(history.events.map(meaning), [
    "earned:model(opus):2@null",
    `earned:weekly:2@${future}`,
  ])
  assert.deepEqual(history.totals, { earned: 4, used: 0, expired: 0 })
})

test("decreases and removals before expiry (or with null expiry) are used", async () => {
  const ledger = new BankedResetLedger(new MemoryStorage(), () => 1_000_000)
  const future = 1_000_000 + DAY
  await ledger.record(usageAt(1_000, [
    weekly(3, future),
    { kind: "session", count: 1, expiresAt: null },
    { kind: "model", model: "m", count: 2, expiresAt: future },
  ]))
  await ledger.record(usageAt(2_000, [weekly(1, future)]))
  const history = await ledger.history("codex")
  assert.ok(history)
  assert.deepEqual(history.events.map(meaning), [
    "used:model(m):2@" + future,
    "used:session:1@null",
    "used:weekly:2@" + future,
  ])
  assert.deepEqual(history.totals, { earned: 0, used: 5, expired: 0 })
})

test("a full removal at/after expiry is expired; clock tolerance applies; early removal is used", async () => {
  const expires = 1_000_000
  const ledger = new BankedResetLedger(new MemoryStorage(), () => expires)
  await ledger.record(usageFrom({
    codex: { at: 1_000, resets: [weekly(1, expires)] },
    go: { at: 1_000, resets: [weekly(1, expires)] },
    cursor: { at: 1_000, resets: [weekly(1, expires)] },
  }))
  await ledger.record(usageFrom({
    codex: { at: expires, resets: [] },
    go: { at: expires - 60_000, resets: [] },
    cursor: { at: expires - BANKED_RESET_EXPIRY_TOLERANCE_MS - 1, resets: [] },
  }))
  const codex = await ledger.history("codex")
  const go = await ledger.history("go")
  const cursor = await ledger.history("cursor")
  assert.equal(codex?.events[0]?.type, "expired", "removal exactly at expiry is expired")
  assert.equal(go?.events[0]?.type, "expired", "a removal within clock tolerance counts as expired")
  assert.equal(cursor?.events[0]?.type, "used", "a removal before the tolerance window is used-or-removed")
  assert.equal(codex?.events[0]?.count, 1)
})

test("[] is checked-none and removes inventory, while undefined leaves state untouched", async () => {
  const ledger = new BankedResetLedger(new MemoryStorage(), () => 1_000_000)
  const future = 1_000_000 + DAY
  await ledger.record(usageAt(1_000, [weekly(1, future)]))
  await ledger.record(usageAt(2_000, undefined))
  let history = await ledger.history("codex")
  assert.equal(history?.lastCheckedAt, 1_000)
  assert.deepEqual(history?.events, [])

  await ledger.record(usageAt(2_500, []))
  history = await ledger.history("codex")
  assert.equal(history?.lastCheckedAt, 2_500)
  assert.deepEqual(history?.events.map(meaning), [`used:weekly:1@${future}`])

  await ledger.record(usageAt(3_000, []))
  history = await ledger.history("codex")
  assert.equal(history?.lastCheckedAt, 2_500, "an unchanged observation is not written, so lastCheckedAt stays at the last change")
  assert.equal(history?.events.length, 1)
})

const withSource = (patch: Partial<UsageSource>, resets: BankedReset[] | undefined, at: number): UsageReadResult => {
  const base = usageAt(at, resets)
  if (base.status !== "ok") throw new Error("unreachable")
  base.snapshot.sources.codex = { ...base.snapshot.sources.codex, ...patch }
  return base
}

test("errored or unauthenticated sources never change state; recovery after a flap yields no false events", async () => {
  const ledger = new BankedResetLedger(new MemoryStorage(), () => 1_000_000)
  const future = 1_000_000 + DAY
  await ledger.record(usageAt(1_000, [weekly(1, future)]))
  await ledger.record(withSource({ error: "boom" }, [], 2_000))
  await ledger.record(withSource({ authenticated: false }, [], 3_000))
  await ledger.record(withSource({ stale: true }, [weekly(1, future)], 4_000))
  const history = await ledger.history("codex")
  assert.deepEqual(history?.events, [], "no false used event from the hollow [] reads")
  assert.equal(history?.lastCheckedAt, 1_000)
  // A stale-but-clean read is still evidence, and matches: nothing emitted.
  await ledger.record(usageAt(5_000, [weekly(1, future)]))
  assert.deepEqual((await ledger.history("codex"))?.events, [])
})

test("a future checkedAt is rejected and cannot freeze the ledger", async () => {
  const now = 1_000_000
  const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
  const future = now + DAY
  await ledger.record(usageAt(now - 1_000, [weekly(1, future)]))
  await ledger.record(usageAt(now + 10 * 60_000, [weekly(5, future)]))
  assert.equal((await ledger.history("codex"))?.lastCheckedAt, now - 1_000)
  await ledger.record(usageAt(now, [weekly(2, future)]))
  const history = await ledger.history("codex")
  assert.equal(history?.lastCheckedAt, now)
  assert.deepEqual(history?.events.map(meaning), [`earned:weekly:1@${future}`])
})

test("removal of a null-expiry entry is used", async () => {
  const ledger = new BankedResetLedger(new MemoryStorage(), () => 1_000_000)
  await ledger.record(usageAt(1_000, [weekly(2, null)]))
  await ledger.record(usageAt(2_000, []))
  assert.deepEqual((await ledger.history("codex"))?.events.map(meaning), ["used:weekly:2@null"])
})

test("corrupt state is handled: bad inventory keeps events and re-baselines; bad envelope is ignored", async () => {
  const storage = new MemoryStorage()
  const ledger = new BankedResetLedger(storage, () => 1_000_000)
  const future = 1_000_000 + DAY
  const key = `quartermaster:banked-reset:v1:${encodeURIComponent("codex")}`
  await ledger.record(usageAt(1_000, [weekly(1, future)]))
  await ledger.record(usageAt(2_000, [weekly(2, future)]))
  const good = storage.values.get(key) as Record<string, unknown>
  storage.values.set(key, { ...good, inventory: [{ kind: "bogus", count: 1, expiresAt: null }] } as never)
  assert.deepEqual((await ledger.history("codex"))?.events.map(meaning), [`earned:weekly:1@${future}`], "events survive a damaged inventory")
  await ledger.record(usageAt(3_000, [weekly(7, future)]))
  assert.deepEqual((await ledger.history("codex"))?.events.map(meaning), [`earned:weekly:1@${future}`], "re-baseline emits nothing")
  await ledger.record(usageAt(4_000, [weekly(8, future)]))
  assert.equal((await ledger.history("codex"))?.events.length, 2)

  storage.values.set(key, { version: 1, sourceID: "codex", checkedAt: "bad", inventory: [], events: [] } as never)
  assert.equal(await ledger.history("codex"), undefined)
})

test("repeated and stale/out-of-order checkedAt snapshots are ignored", async () => {
  const ledger = new BankedResetLedger(new MemoryStorage(), () => 1_000_000)
  const future = 1_000_000 + DAY
  await ledger.record(usageAt(1_000, [weekly(1, future)]))
  await ledger.record(usageAt(1_000, [weekly(1, future)]))
  await ledger.record(usageAt(900, [weekly(9, future)]))
  assert.deepEqual((await ledger.history("codex"))?.events, [])
  assert.equal((await ledger.history("codex"))?.lastCheckedAt, 1_000)

  await ledger.record(usageAt(2_000, [weekly(2, future)]))
  await ledger.record(usageAt(1_500, [weekly(0 as never, future)]))
  const history = await ledger.history("codex")
  assert.equal(history?.lastCheckedAt, 2_000)
  assert.deepEqual(history?.events.map(meaning), [`earned:weekly:1@${future}`])
})

test("duplicate keys in one inventory combine counts; invalid entries are dropped", async () => {
  const ledger = new BankedResetLedger(new MemoryStorage(), () => 1_000_000)
  const future = 1_000_000 + DAY
  await ledger.record(usageAt(1_000, [weekly(1, future)]))
  await ledger.record(usageAt(2_000, [
    weekly(1, future),
    weekly(2, future),
    { kind: "bogus" as never, count: 4, expiresAt: future },
    { kind: "weekly", count: 0, expiresAt: future },
  ]))
  const history = await ledger.history("codex")
  assert.deepEqual(history?.events.map(meaning), [`earned:weekly:2@${future}`])
})

test("events are capped per source and older than retention are pruned", async () => {
  const storage = new MemoryStorage()
  let now = 1_000
  const ledger = new BankedResetLedger(storage, () => now, 1_000, 3)
  const future = 1_000_000
  await ledger.record(usageAt(100, [weekly(1, future)]))
  for (let i = 1; i <= 6; i++) {
    now = 100 + i * 100
    await ledger.record(usageAt(now, [weekly(i % 2 === 1 ? 2 : 1, future)]))
  }
  let history = await ledger.history("codex")
  assert.ok(history)
  assert.equal(history.events.length, 3)
  assert.deepEqual(history.events.map((event) => event.observedAt), [500, 600, 700])
  assert.deepEqual(history.totals, { earned: 1, used: 2, expired: 0 })

  // Advance past retention: read hides old events and the next write prunes them.
  now = 1_000_000
  history = await ledger.history("codex")
  assert.deepEqual(history?.events, [])
  assert.deepEqual(history?.totals, { earned: 0, used: 0, expired: 0 })
  await ledger.record(usageAt(now, [weekly(2, 2_000_000)]))
  const stored = [...storage.values.values()] as { events?: { observedAt: number }[] }[]
  assert.ok(stored.every((state) => (state.events ?? []).every((event) => event.observedAt >= now - 1_000)))
  assert.equal(BANKED_RESET_MAX_EVENTS_PER_SOURCE >= 3, true)
})

test("state persists across ledger instances and drops unknown fields (content-free)", async () => {
  const storage = new MemoryStorage()
  const future = 1_000_000 + DAY
  const ledger = new BankedResetLedger(storage, () => 1_000_000)
  await ledger.record(usageAt(1_000, [{ kind: "weekly", count: 1, expiresAt: future, prompt: "secret prompt" } as never]))
  await ledger.record(usageAt(2_000, [weekly(2, future)]))
  const stored = JSON.stringify([...storage.values.values()])
  assert.doesNotMatch(stored, /prompt|secret/)

  const reread = new BankedResetLedger(storage, () => 1_000_000)
  const before = await reread.history("codex")
  assert.deepEqual(before?.events.map(meaning), [`earned:weekly:1@${future}`])
  await reread.record(usageAt(3_000, [weekly(1, future)]))
  const after = await reread.history("codex")
  assert.deepEqual(after?.events.map(meaning), [
    `earned:weekly:1@${future}`,
    `used:weekly:1@${future}`,
  ])
})

test("storage failures fail soft per source and never throw from record or history", async () => {
  const memory = new MemoryStorage()
  let failing = new Set<string>()
  const storage: StorageDomain = {
    get: async (key) => {
      if (failing.has(key)) throw new Error("read failed")
      return memory.get(key)
    },
    set: async (key, value) => {
      if (failing.has(key)) throw new Error("write failed")
      await memory.set(key, value)
    },
    remove: (key) => memory.remove(key),
    scan: (options) => memory.scan(options),
  }
  const ledger = new BankedResetLedger(storage, () => 1_000_000)
  const future = 1_000_000 + DAY
  const key = (sourceID: string) => `quartermaster:banked-reset:v1:${encodeURIComponent(sourceID)}`
  failing = new Set([key("codex")])
  await ledger.record(usageFrom({
    go: { at: 1_000, resets: [weekly(1, future)] },
    codex: { at: 1_000, resets: [weekly(1, future)] },
  }))
  assert.equal(await ledger.history("codex"), undefined)
  assert.ok(await ledger.history("go"), "a failing source never blocks another source")

  failing = new Set([key("codex")])
  // A failing write leaves the whole record operation resolved.
  await ledger.record(usageAt(2_000, [weekly(2, future)], "codex"))
  failing = new Set()
  await ledger.record(usageFrom({
    go: { at: 2_000, resets: [weekly(2, future)] },
    codex: { at: 2_000, resets: [weekly(2, future)] },
  }))
  const go = await ledger.history("go")
  assert.deepEqual(go?.events.map(meaning), [`earned:weekly:1@${future}`])
  const codex = await ledger.history("codex")
  assert.deepEqual(codex?.events, [], "codex recovers with a fresh baseline after storage heals")
})
