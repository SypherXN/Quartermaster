import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import {
  BANKED_RESET_EXPIRY_TOLERANCE_MS,
  BANKED_RESET_MAX_EVENTS_PER_SOURCE,
  BANKED_RESET_MAX_PRIOR_AGE_MS,
  BankedResetLedger,
  type BankedResetEvent,
} from "../../src/telemetry/banked-resets.ts"
import type { BankedReset, UsageReadResult, UsageSnapshot, UsageSource, UsageWindow } from "../../src/usage.ts"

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
  assert.equal(history?.lastCheckedAt, 2_500, "an unchanged observation keeps lastCheckedAt at the last change")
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

const snapshotWith = (
  sourceID: keyof UsageSnapshot["sources"],
  at: number,
  bankedResets: BankedReset[],
  windows: UsageWindow[],
  extra: Partial<UsageSource> = {},
): UsageReadResult => ({
  status: "ok",
  snapshot: {
    updatedAt: at,
    sources: {
      go: source(null),
      codex: source(null),
      cursor: source(null),
      [sourceID]: {
        authenticated: true,
        checkedAt: at,
        stale: false,
        error: null,
        windows,
        nextAvailableAt: null,
        availability: "available",
        bankedResets,
        ...extra,
      },
    } as UsageSnapshot["sources"],
  },
})

const win = (name: string, usedPercent: number | null, resetsAt: number | null, state: UsageWindow["state"] = "ok"): UsageWindow => ({
  name, usedPercent, state, resetsAt,
})

test("used events record pre-removal windowValues, corroborate dropped, and never multiply by count", async () => {
  let now = 10_000_000
  const expiresAt = now + DAY
  const futureReset = now + 3 * DAY
  const ledger = new BankedResetLedger(new MemoryStorage(), () => now)

  await ledger.record(snapshotWith("codex", now, [weekly(2, expiresAt)], [
    win("primary_5h", 40, now + 3_600_000),
    win("secondary_7d", 90, futureReset),
  ]))
  now += 60_000
  // Earned event must never carry windowValues.
  await ledger.record(snapshotWith("codex", now, [weekly(3, expiresAt)], [
    win("primary_5h", 45, now + 3_600_000),
    win("secondary_7d", 92, futureReset),
  ]))
  now += 60_000
  // count=2 removed at once while secondary_7d dropped from 92 -> 0: value is NOT multiplied.
  await ledger.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [
    win("primary_5h", 45, now + 3_600_000),
    win("secondary_7d", 0, futureReset + DAY),
  ]))
  // Flat/rising percentage: no corroborated drop, so windowValues is omitted.
  const usedFlatAt = now + 60_000
  now = usedFlatAt
  await ledger.record(snapshotWith("codex", now, [], [
    win("primary_5h", 50, now + 3_600_000),
    win("secondary_7d", 15, futureReset + DAY),
  ]))

  const events = (await ledger.history("codex"))?.events ?? []
  assert.equal(events.length, 3)
  assert.equal("windowValues" in events[0], false)
  assert.equal("windowValuesAt" in events[0], false)
  assert.deepEqual(events[1], {
    observedAt: now - 60_000,
    type: "used",
    kind: "weekly",
    count: 2,
    expiresAt,
    windowValues: [{ name: "secondary_7d", usedPercent: 92, dropped: true }],
    windowValuesAt: now - 120_000,
  })
  assert.deepEqual(events[2], {
    observedAt: usedFlatAt,
    type: "used",
    kind: "weekly",
    count: 1,
    expiresAt,
  })
})

test("kind/family mapping keeps multiple model windows and omits ambiguous or unsupported kinds", async () => {
  const start = 20_000_000
  const expiresAt = start + DAY
  const futureReset = start + 3 * DAY
  const windowsBefore = [
    win("gemini_5h", 80, start + 3_600_000),
    win("gemini_weekly", 65, futureReset),
    win("claude_weekly", 20, futureReset),
  ]
  const windowsAfter = [
    win("gemini_5h", 0, start + 3_600_000),
    win("gemini_weekly", 0, futureReset + DAY),
    win("claude_weekly", 20, futureReset),
  ]

  const runOne = async (reset: BankedReset) => {
    let now = start
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("antigravity", now, [reset], windowsBefore))
    now += 60_000
    await ledger.record(snapshotWith("antigravity", now, [], windowsAfter))
    return (await ledger.history("antigravity"))?.events[0]
  }

  assert.equal("windowValues" in ((await runOne({ kind: "weekly", count: 1, expiresAt })) ?? {}), false, "weekly is unverified on antigravity")
  assert.deepEqual((await runOne({ kind: "general", count: 1, expiresAt }))?.windowValues, [{ name: "gemini_weekly", usedPercent: 65, dropped: true }])
  assert.deepEqual((await runOne({ kind: "session", count: 1, expiresAt }))?.windowValues, [{ name: "gemini_5h", usedPercent: 80, dropped: true }])
  assert.deepEqual((await runOne({ kind: "model", model: "gemini-2.5-pro", count: 1, expiresAt }))?.windowValues, [
    { name: "gemini_5h", usedPercent: 80, dropped: true },
    { name: "gemini_weekly", usedPercent: 65, dropped: true },
  ])
  assert.equal("windowValues" in ((await runOne({ kind: "model", model: "unknown-model", count: 1, expiresAt })) ?? {}), false, "unmatched model on multi-family source fails closed")
})

test("windowValues are omitted when prior reading is missing, stale, too old, rolled over, or on expired events", async () => {
  const start = 30_000_000
  const expiresAt = start + DAY

  // Too old prior reading (> 15 min)
  {
    let now = start
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [win("secondary_7d", 88, now + 2 * DAY)]))
    now += BANKED_RESET_MAX_PRIOR_AGE_MS + 1
    await ledger.record(snapshotWith("codex", now, [], [win("secondary_7d", 0, now + 7 * DAY)]))
    const [event] = (await ledger.history("codex"))?.events ?? []
    assert.equal(event.type, "used")
    assert.equal("windowValues" in event, false)
  }

  // Natural rollover between readings (currentCheckedAt >= prior.resetsAt)
  {
    let now = start
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [win("secondary_7d", 88, now + 30_000)]))
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [], [win("secondary_7d", 0, now + 7 * DAY)]))
    const [event] = (await ledger.history("codex"))?.events ?? []
    assert.equal(event.type, "used")
    assert.equal("windowValues" in event, false)
  }

  // Stale prior reading is not captured
  {
    let now = start
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [win("secondary_7d", 88, now + 2 * DAY)], { stale: true }))
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [], [win("secondary_7d", 0, now + 7 * DAY)]))
    const [event] = (await ledger.history("codex"))?.events ?? []
    assert.equal(event.type, "used")
    assert.equal("windowValues" in event, false)
  }

  // Expired event never carries windowValues
  {
    let now = start
    const soonExpiry = start + 120_000
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("codex", now, [weekly(1, soonExpiry)], [win("secondary_7d", 88, now + 2 * DAY)]))
    now = soonExpiry
    await ledger.record(snapshotWith("codex", now, [], [win("secondary_7d", 88, now + 2 * DAY)]))
    const [event] = (await ledger.history("codex"))?.events ?? []
    assert.equal(event.type, "expired")
    assert.equal("windowValues" in event, false)
  }
})

test("window snapshot persists on every observation while lastCheckedAt stays at the last change", async () => {
  const backing = new MemoryStorage()
  let writes = 0
  const storage: StorageDomain = {
    get: (key) => backing.get(key),
    set: async (key, value) => { writes += 1; await backing.set(key, value) },
    remove: (key) => backing.remove(key),
    scan: (options) => backing.scan(options),
  }
  let now = 40_000_000
  const expiresAt = now + DAY
  const futureReset = now + 3 * DAY

  const first = new BankedResetLedger(storage, () => now)
  await first.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [win("secondary_7d", 50, futureReset)]))
  assert.equal(writes, 1, "baseline write")

  // Unchanged inventory at a newer observation clock persists the latest window
  // snapshot without advancing lastCheckedAt.
  now += 60_000
  await first.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [win("secondary_7d", 70, futureReset)]))
  assert.equal(writes, 2, "one write per new observation")
  assert.equal((await first.history("codex"))?.lastCheckedAt, 40_000_000, "lastCheckedAt remains last inventory change")

  now += 60_000
  await first.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [win("secondary_7d", 85, futureReset)]))
  assert.equal(writes, 3)
  assert.equal((await first.history("codex"))?.lastCheckedAt, 40_000_000, "lastCheckedAt remains last inventory change")

  // Restart: a brand new ledger instance uses the persisted window snapshot.
  const second = new BankedResetLedger(storage, () => now)
  now += 60_000
  await second.record(snapshotWith("codex", now, [], [win("secondary_7d", 0, futureReset + DAY)]))
  const [event] = (await second.history("codex"))?.events ?? []
  assert.deepEqual(event, {
    observedAt: now,
    type: "used",
    kind: "weekly",
    count: 1,
    expiresAt,
    windowValues: [{ name: "secondary_7d", usedPercent: 85, dropped: true }],
    windowValuesAt: now - 60_000,
  })
})

test("two ledgers on one store: both observe 90 then both observe 0, and the later removal still records 90", async () => {
  const storage = new MemoryStorage()
  let now = 45_000_000
  const preDropAt = now
  const expiresAt = now + DAY
  const futureReset = now + 7 * DAY
  const a = new BankedResetLedger(storage, () => now)
  const b = new BankedResetLedger(storage, () => now)

  const full = snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 90, futureReset)])
  await Promise.all([a.record(full), b.record(full)])

  now += 60_000
  const empty = snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 0, futureReset)])
  await Promise.all([a.record(empty), b.record(empty)])

  now += 4 * 60 * 60_000
  const removal = snapshotWith("claude-agent", now, [], [win("7d", 10, futureReset)])
  await a.record(removal)
  const [event] = (await a.history("claude-agent"))?.events ?? []
  assert.equal(event.type, "used")
  assert.deepEqual(event.windowValues, [{ name: "7d", usedPercent: 90, dropped: true }])
  assert.equal(event.windowValuesAt, preDropAt)
})

test("concurrent same removal from two ledgers records one used event", async () => {
  const storage = new MemoryStorage()
  let now = 46_000_000
  const preDropAt = now
  const expiresAt = now + DAY
  const futureReset = now + 7 * DAY
  const a = new BankedResetLedger(storage, () => now)
  const b = new BankedResetLedger(storage, () => now)

  const base = snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 90, futureReset)])
  await Promise.all([a.record(base), b.record(base)])
  now += 60_000
  const dropped = snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 0, futureReset)])
  await Promise.all([a.record(dropped), b.record(dropped)])

  now += 60_000
  const removal = snapshotWith("claude-agent", now, [], [win("7d", 10, futureReset)])
  await Promise.all([a.record(removal), b.record(removal)])

  const events = (await a.history("claude-agent"))?.events ?? []
  assert.equal(events.length, 1, "the same removal is recorded once")
  assert.equal(events[0].type, "used")
  assert.deepEqual(events[0].windowValues, [{ name: "7d", usedPercent: 90, dropped: true }])
  assert.equal(events[0].windowValuesAt, preDropAt)
})

test("cached inventory: 90% -> 0% still listed -> removed later records 90 (never 0), survives restart, and consumes once", async () => {
  const storage = new MemoryStorage()
  let now = 50_000_000
  const preDropAt = now
  const expiresAt = now + DAY
  const futureReset = now + 7 * DAY

  const first = new BankedResetLedger(storage, () => now)
  await first.record(snapshotWith("claude-agent", now, [weekly(2, expiresAt)], [
    win("5h", 20, now + 3_600_000),
    win("7d", 90, futureReset),
  ]))
  // Window drops sharply before resetsAt while cached inventory still lists the resets.
  now += 60_000
  await first.record(snapshotWith("claude-agent", now, [weekly(2, expiresAt)], [
    win("5h", 20, now + 3_600_000),
    win("7d", 0, futureReset + DAY),
  ]))

  // Restart and wait 4h (within 6.5h drop TTL, still before original resetsAt).
  const second = new BankedResetLedger(storage, () => now)
  now += 4 * 60 * 60_000
  await second.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [
    win("5h", 10, now + 3_600_000),
    win("7d", 10, futureReset + DAY),
  ]))
  // Second removal must NOT reuse the consumed 90% drop.
  now += 60_000
  await second.record(snapshotWith("claude-agent", now, [], [
    win("5h", 10, now + 3_600_000),
    win("7d", 10, futureReset + DAY),
  ]))

  const events = (await second.history("claude-agent"))?.events ?? []
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], {
    observedAt: now - 60_000,
    type: "used",
    kind: "weekly",
    count: 1,
    expiresAt,
    windowValues: [{ name: "7d", usedPercent: 90, dropped: true }],
    windowValuesAt: preDropAt,
  })
  assert.equal("windowValues" in events[1], false, "pending drop is consumed once")
})

test("Claude model reset maps only to 7d_overage_included; familyless non-Claude model reset omits", async () => {
  let now = 60_000_000
  const expiresAt = now + DAY
  const futureReset = now + 7 * DAY

  const claude = new BankedResetLedger(new MemoryStorage(), () => now)
  await claude.record(snapshotWith("claude-agent", now, [{ kind: "model", model: "claude-opus-4-6", count: 1, expiresAt }], [
    win("5h", 50, now + 3_600_000),
    win("7d", 60, futureReset),
    win("7d_opus", 70, futureReset),
    win("7d_sonnet", 40, futureReset),
    win("7d_overage_included", 85, futureReset),
  ]))
  now += 60_000
  await claude.record(snapshotWith("claude-agent", now, [], [
    win("5h", 0, now + 3_600_000),
    win("7d", 0, futureReset),
    win("7d_opus", 0, futureReset),
    win("7d_sonnet", 0, futureReset),
    win("7d_overage_included", 0, futureReset),
  ]))
  const [claudeEvent] = (await claude.history("claude-agent"))?.events ?? []
  assert.deepEqual(claudeEvent.windowValues, [{ name: "7d_overage_included", usedPercent: 85, dropped: true }])

  const codex = new BankedResetLedger(new MemoryStorage(), () => now)
  await codex.record(snapshotWith("codex", now, [{ kind: "model", model: "gpt-5", count: 1, expiresAt }], [
    win("primary_5h", 80, now + 3_600_000),
    win("secondary_7d", 90, futureReset),
  ]))
  now += 60_000
  await codex.record(snapshotWith("codex", now, [], [
    win("primary_5h", 0, now + 3_600_000),
    win("secondary_7d", 0, futureReset),
  ]))
  const [codexEvent] = (await codex.history("codex"))?.events ?? []
  assert.equal("windowValues" in codexEvent, false, "familyless non-Claude model reset fails closed")
})

test("Claude model reset records the passive path's overage window name", async () => {
  let now = 65_000_000
  const futureReset = now + 7 * DAY
  const reset: BankedReset = { kind: "model", model: "Opus", count: 1, expiresAt: now + DAY }
  const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
  await ledger.record(snapshotWith("claude-agent", now, [reset], [win("seven_day_overage_included", 85, futureReset)]))
  now += 60_000
  await ledger.record(snapshotWith("claude-agent", now, [], [win("seven_day_overage_included", 0, futureReset)]))
  const [event] = (await ledger.history("claude-agent"))?.events ?? []
  assert.deepEqual(event.windowValues, [{ name: "seven_day_overage_included", usedPercent: 85, dropped: true }])
})

test("stale/windowless removal clears prior reading so a second removal cannot reuse it", async () => {
  let now = 70_000_000
  const expiresAt = now + DAY
  const futureReset = now + 3 * DAY
  const ledger = new BankedResetLedger(new MemoryStorage(), () => now)

  await ledger.record(snapshotWith("codex", now, [weekly(2, expiresAt)], [win("secondary_7d", 90, futureReset)]))
  // First removal arrives stale (windowless to captureWindows).
  now += 60_000
  await ledger.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [], { stale: true }))
  // Second removal arrives fresh with 0%: must NOT reuse the 90% from before the first removal.
  now += 60_000
  await ledger.record(snapshotWith("codex", now, [], [win("secondary_7d", 0, futureReset + DAY)]))

  const events = (await ledger.history("codex"))?.events ?? []
  assert.equal(events.length, 2)
  assert.equal("windowValues" in events[0], false)
  assert.equal("windowValues" in events[1], false)
})

test("expiry corrections are metadata, not earned/used events; null resetsAt and conflicting used events omit figures", async () => {
  const start = 80_000_000
  const expiresAt = start + DAY
  const futureReset = start + 3 * DAY

  // Codex expiry learning (null -> date) or losing the date must not read as a reset change.
  {
    let now = start
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("codex", now, [weekly(1, null)], [win("secondary_7d", 90, futureReset)]))
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [win("secondary_7d", 0, futureReset)]))
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [weekly(1, null)], [win("secondary_7d", 0, futureReset)]))
    const history = await ledger.history("codex")
    assert.deepEqual(history?.events, [], "expiry changes alone emit nothing")
    assert.deepEqual(history?.totals, { earned: 0, used: 0, expired: 0 })
    // A real count change with a changed expiry still reports the loss.
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [weekly(2, expiresAt)], [win("secondary_7d", 0, futureReset)]))
    assert.deepEqual((await ledger.history("codex"))?.events.map(meaning), [`earned:weekly:1@${expiresAt}`])
  }

  // Null resetsAt: cannot rule out natural rollover.
  {
    let now = start
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [win("secondary_7d", 90, null)]))
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [], [win("secondary_7d", 0, futureReset)]))
    const [used] = (await ledger.history("codex"))?.events ?? []
    assert.equal("windowValues" in used, false, "null resetsAt omits figure")
  }

  // Two separate used events claiming the same window in one observation omit both figures.
  {
    let now = start
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("codex", now, [
      { kind: "weekly", count: 1, expiresAt },
      { kind: "general", count: 1, expiresAt: expiresAt + DAY },
    ], [win("secondary_7d", 90, futureReset)]))
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [], [win("secondary_7d", 0, futureReset + DAY)]))
    const events = (await ledger.history("codex"))?.events ?? []
    assert.equal(events.length, 2)
    assert.equal("windowValues" in events[0], false)
    assert.equal("windowValues" in events[1], false)
  }
})

test("a drop seen on an expiry-only change is still recorded for the later removal", async () => {
  const start = 85_000_000
  const expiresAt = start + DAY
  const futureReset = start + 7 * DAY

  for (const [before, after] of [[null, expiresAt], [expiresAt, null]]) {
    let now = start
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("codex", now, [weekly(1, before)], [win("secondary_7d", 90, futureReset)]))
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [weekly(1, after)], [win("secondary_7d", 0, futureReset)]))
    const changed = await ledger.history("codex")
    assert.deepEqual(changed?.events, [])
    assert.equal(changed?.lastCheckedAt, now, "an expiry correction is still an inventory change")
    // Flicker back and forth while the removal is delayed.
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [weekly(1, before)], [win("secondary_7d", 0, futureReset)]))
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [weekly(1, after)], [win("secondary_7d", 1, futureReset)]))
    now += 60_000
    await ledger.record(snapshotWith("codex", now, [], [win("secondary_7d", 2, futureReset)]))
    const events = (await ledger.history("codex"))?.events ?? []
    assert.equal(events.length, 1)
    assert.deepEqual(events[0].windowValues, [{ name: "secondary_7d", usedPercent: 90, dropped: true }])
    assert.equal(events[0].windowValuesAt, start)
  }
})

test("grouped resets that expire one at a time are expired, not used", async () => {
  const first = 90_000_000
  const later = first + DAY
  const ledger = new BankedResetLedger(new MemoryStorage(), () => later + DAY)
  await ledger.record(usageAt(first - DAY, [weekly(1, first), weekly(2, later)]))
  // The first date passes and one of the later pair is spent in the same gap.
  await ledger.record(usageAt(first, [weekly(1, later)]))
  assert.deepEqual((await ledger.history("codex"))?.events.map(meaning), [
    `expired:weekly:1@${first}`,
    `used:weekly:1@${later}`,
  ])

  const same = new BankedResetLedger(new MemoryStorage(), () => later)
  await same.record(usageAt(first - DAY, [weekly(2, first)]))
  await same.record(usageAt(first, [weekly(1, later)]))
  assert.deepEqual((await same.history("codex"))?.events.map(meaning), [`expired:weekly:1@${first}`])

  const spent = new BankedResetLedger(new MemoryStorage(), () => later)
  await spent.record(usageAt(first - DAY, [weekly(2, first)]))
  await spent.record(usageAt(first - 60_000, [weekly(1, first)]))
  assert.deepEqual((await spent.history("codex"))?.events.map(meaning), [`used:weekly:1@${first}`], "the date is still listed")
})

test("an earned reset does not discard a pending pre-removal reading", async () => {
  const start = 95_000_000
  const expiresAt = start + DAY
  const futureReset = start + 7 * DAY
  let now = start
  const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
  const read = async (count: number, percent: number) => {
    await ledger.record(snapshotWith("codex", now, [weekly(count, expiresAt)], [win("secondary_7d", percent, futureReset)]))
    now += 60_000
  }
  await read(1, 90)
  await read(1, 0)
  await read(2, 0)
  await read(1, 1)
  const used = (await ledger.history("codex"))?.events.find((event) => event.type === "used")
  assert.deepEqual(used?.windowValues, [{ name: "secondary_7d", usedPercent: 90, dropped: true }])
  assert.equal(used?.windowValuesAt, start)
})

test("stored expiry-flicker earned/used pairs are dropped on read", async () => {
  const storage = new MemoryStorage()
  const observedAt = 2_000
  const expiresAt = 5_000
  storage.values.set("quartermaster:banked-reset:v1:codex", {
    version: 1,
    sourceID: "codex",
    checkedAt: observedAt,
    lastObservedAt: observedAt,
    inventory: [{ kind: "general", count: 1, expiresAt }],
    events: [
      { observedAt, type: "earned", kind: "general", count: 1, expiresAt },
      { observedAt, type: "used", kind: "general", count: 1, expiresAt: null },
      { observedAt: 3_000, type: "earned", kind: "weekly", count: 1, expiresAt },
    ],
  })
  const ledger = new BankedResetLedger(storage, () => 10_000)
  const history = await ledger.history("codex")
  assert.deepEqual(history?.events.map(meaning), [`earned:weekly:1@${expiresAt}`])
  assert.deepEqual(history?.totals, { earned: 1, used: 0, expired: 0 })
})

test("concurrent writes from two ledger instances keep the removal event", async () => {
  const storage = new MemoryStorage()
  let now = 90_000_000
  const expiresAt = now + DAY
  const futureReset = now + 3 * DAY

  const writerA = new BankedResetLedger(storage, () => now)
  await writerA.record(snapshotWith("codex", now, [weekly(1, expiresAt)], [win("secondary_7d", 50, futureReset)]))

  const writerB = new BankedResetLedger(storage, () => now)
  now += 60_000
  // A newer window reading from A races B's removal: the newer clock must win
  // and the removal event must never be overwritten by the older observation.
  const observation = snapshotWith("codex", now, [weekly(1, expiresAt)], [win("secondary_7d", 80, futureReset)])
  now += 60_000
  const removal = snapshotWith("codex", now, [], [win("secondary_7d", 0, futureReset + DAY)])
  await Promise.all([writerA.record(observation), writerB.record(removal)])

  const history = await writerA.history("codex")
  assert.equal(history?.events.length, 1)
  assert.equal(history?.events[0].type, "used")
  assert.equal(history?.events[0].observedAt, now)
})

test("two qualifying drops before removal mark the window ambiguous and omit the figure", async () => {
  const storage = new MemoryStorage()
  let now = 100_000_000
  const expiresAt = now + DAY
  const futureReset = now + 7 * DAY

  const first = new BankedResetLedger(storage, () => now)
  await first.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 90, futureReset)]))
  now += 60_000
  await first.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 0, futureReset)]))
  // Usage climbs again and drops sharply a second time before any removal.
  now += 60_000
  await first.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 80, futureReset)]))
  now += 60_000
  await first.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 2, futureReset)]))

  // Ambiguity survives a restart and suppresses the figure on removal.
  const second = new BankedResetLedger(storage, () => now)
  now += 60_000
  await second.record(snapshotWith("claude-agent", now, [], [win("7d", 2, futureReset)]))
  const [event] = (await second.history("claude-agent"))?.events ?? []
  assert.equal(event.type, "used")
  assert.equal("windowValues" in event, false)
})

test("partial drop (90 -> 70) and claude-agent general resets omit figures", async () => {
  const start = 110_000_000
  const expiresAt = start + DAY
  const futureReset = start + 7 * DAY

  // 90 -> 70 does not land near empty (<= 5%), so no pending drop is captured.
  {
    let now = start
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 90, futureReset)]))
    now += 60_000
    await ledger.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 70, futureReset)]))
    now += 60_000
    await ledger.record(snapshotWith("claude-agent", now, [], [win("7d", 70, futureReset)]))
    const [event] = (await ledger.history("claude-agent"))?.events ?? []
    assert.equal(event.type, "used")
    assert.equal("windowValues" in event, false)
  }

  // claude-agent general reset scope is unstated: record no figure.
  {
    let now = start
    const ledger = new BankedResetLedger(new MemoryStorage(), () => now)
    await ledger.record(snapshotWith("claude-agent", now, [{ kind: "general", count: 1, expiresAt }], [win("7d", 90, futureReset)]))
    now += 60_000
    await ledger.record(snapshotWith("claude-agent", now, [], [win("7d", 0, futureReset + DAY)]))
    const [event] = (await ledger.history("claude-agent"))?.events ?? []
    assert.equal(event.type, "used")
    assert.equal("windowValues" in event, false)
  }
})

test("two distinct qualifying drops across ledger instances mark the window ambiguous", async () => {
  const storage = new MemoryStorage()
  let now = 120_000_000
  const expiresAt = now + DAY
  const futureReset = now + 7 * DAY
  const a = new BankedResetLedger(storage, () => now)
  const b = new BankedResetLedger(storage, () => now)

  await a.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 90, futureReset)]))
  // Instance A captures the first qualifying drop at t+1m.
  now += 60_000
  await a.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 0, futureReset)]))
  // Instance B sees usage climb and drop sharply a second time before removal.
  now += 60_000
  await b.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 80, futureReset)]))
  now += 60_000
  await b.record(snapshotWith("claude-agent", now, [weekly(1, expiresAt)], [win("7d", 2, futureReset)]))

  now += 60_000
  await a.record(snapshotWith("claude-agent", now, [], [win("7d", 2, futureReset)]))
  const [event] = (await a.history("claude-agent"))?.events ?? []
  assert.equal(event.type, "used")
  assert.equal("windowValues" in event, false, "ambiguous across two ledger instances")
})
