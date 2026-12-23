import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import { TokenBudgetGate } from "../../src/telemetry/budget-gate.ts"
import { rawLedgerRevision, TokenLedger } from "../../src/telemetry/ledger.ts"
import { performanceSample } from "../../src/telemetry/performance.ts"
import type { TokenTelemetryRecord } from "../../src/telemetry/types.ts"

class MemoryStorage implements StorageDomain {
  values = new Map<string, Schema.Json>()
  failNextSet = false

  async get(key: string) {
    return this.values.get(key)
  }

  async set(key: string, value: Schema.Json) {
    if (this.failNextSet) {
      this.failNextSet = false
      throw new Error("synthetic write failure")
    }
    this.values.set(key, value)
  }

  async remove(key: string) {
    this.values.delete(key)
  }

  async scan(options: Parameters<StorageDomain["scan"]>[0]) {
    const keys = [...this.values.keys()]
      .filter((key) => key.startsWith(options.prefix) && (!options.after || key > options.after))
      .sort()
    const limit = options.limit ?? 100
    const keysPage = keys.slice(0, limit)
    return {
      entries: keysPage.map((key) => ({ key, value: this.values.get(key)! })),
      ...(keys.length > limit && keysPage.length ? { next: keysPage[keysPage.length - 1] } : {}),
    }
  }
}

// Stored rows, without the raw cache's own bookkeeping keys.
const dataKeys = (storage: MemoryStorage) => [...storage.values.keys()].filter((key) => !key.startsWith("quartermaster:telemetry:change:"))

function record(hostEventID: string, projectID: string | null, completedAt = 2_000_000_000_000): TokenTelemetryRecord {
  return {
    hostContractVersion: "2.0.18",
    hostEventID,
    sourceEvent: "session.step.ended",
    hostSessionID: `session-${projectID ?? "unknown"}`,
    hostMessageID: `message-${hostEventID}`,
    hostProjectID: projectID,
    parentSessionID: null,
    hostAgentID: null,
    providerID: null,
    modelID: null,
    variant: null,
    completedAt,
    counts: { input: 10, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported",
    partial: false,
  }
}

test("removes every row for one project", async () => {
  const storage = new MemoryStorage()
  const ledger = new TokenLedger(storage)
  await ledger.ingest(record("a", "project-a"))
  await ledger.ingest(record("b", "project-b"))

  const removed = await ledger.removeProject("project-a")
  assert.equal(removed.records, 1)
  assert.deepEqual((await ledger.list({ projectID: "project-b" })).map((row) => row.hostEventID), ["b"])
  assert.deepEqual(await ledger.list({ projectID: "project-a" }), [])
})

test("removes rows whose project the host no longer lists", async () => {
  const storage = new MemoryStorage()
  const ledger = new TokenLedger(storage)
  await ledger.ingest(record("kept", "project-a"))
  await ledger.ingest(record("gone", "project-gone"))
  await ledger.ingest(record("none", null))

  const removed = await ledger.removeUnlisted(["project-a"])
  assert.equal(removed.records, 2)
  assert.deepEqual((await ledger.list({})).map((row) => row.hostEventID), ["kept"])
})

test("removes unattributed rows and keeps attributed ones", async () => {
  const storage = new MemoryStorage()
  const ledger = new TokenLedger(storage)
  await ledger.ingest(record("unattributed", "project-a"))
  const attributed = record("attributed", "project-a")
  attributed.providerID = "opencode"
  attributed.modelID = "mimo"
  await ledger.ingest(attributed)

  const removed = await ledger.removeUnattributed({ projectID: "project-a" })
  assert.equal(removed.records, 1)
  assert.deepEqual((await ledger.list({ projectID: "project-a" })).map((row) => row.hostEventID), ["attributed"])
})

test("removeUnattributed bumps rawLedgerRevision when a raw delete succeeds before a later failure", async () => {
  const storage = new MemoryStorage()
  const ledger = new TokenLedger(storage)
  await ledger.ingest(record("unattributed-1", "project-a"))
  await ledger.ingest(record("unattributed-2", "project-a"))

  const originalRemove = storage.remove.bind(storage)
  let calls = 0
  storage.remove = async (key: string) => {
    calls += 1
    if (calls === 2) throw new Error("delete failed")
    return originalRemove(key)
  }

  const before = rawLedgerRevision()
  await assert.rejects(ledger.removeUnattributed({ projectID: "project-a" }), /delete failed/)
  assert.ok(rawLedgerRevision() > before, "successful raw delete must bump revision even on partial failure")
})

test("upserts replayed and revised host events across ledger instances", async () => {
  const storage = new MemoryStorage()
  const first = new TokenLedger(storage)
  await first.ingest(record("event-1", "project-a"))

  const revised = record("event-1", "project-a")
  revised.counts = { ...revised.counts!, output: 7 }
  await new TokenLedger(storage).ingest(revised)
  await new TokenLedger(storage).ingest(revised)

  const rows = await new TokenLedger(storage).list({ projectID: "project-a" })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].counts?.output, 7)
})

test("concurrent project writes remain isolated and missing project stays explicit", async () => {
  const storage = new MemoryStorage()
  const left = new TokenLedger(storage)
  const right = new TokenLedger(storage)
  await Promise.all([
    left.ingest(record("event-a", "project-a")),
    right.ingest(record("event-b", "project-b")),
    left.ingest({ ...record("event-unknown", null), counts: null, usageStatus: "missing" }),
  ])

  assert.deepEqual((await left.list({ projectID: "project-a" })).map((row) => row.hostEventID), ["event-a"])
  assert.deepEqual((await right.list({ projectID: "project-b" })).map((row) => row.hostEventID), ["event-b"])
  const unknown = await left.list({ projectID: null })
  assert.equal(unknown[0].hostProjectID, null)
  assert.equal(unknown[0].counts, null)
  assert.equal(unknown[0].usageStatus, "missing")
})

test("retries failed writes, keeps every row inside the window, and folds an expired row into its lifetime total", async () => {
  const storage = new MemoryStorage()
  const now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now, retentionMs: 100 })

  storage.failNextSet = true
  await assert.rejects(ledger.ingest(record("event-failed", "project-a", now - 1)))
  await ledger.ingest(record("event-old", "project-a", now - 101))
  await ledger.ingest(record("event-new-1", "project-a", now - 3))
  await ledger.ingest(record("event-new-2", "project-b", now - 2))
  await ledger.ingest(record("event-new-3", "project-a", now - 1))

  const rows = await ledger.list()
  assert.deepEqual(rows.map((row) => row.hostEventID), ["event-new-1", "event-new-2", "event-new-3"])
  assert.deepEqual((await ledger.list({ projectID: "project-a" })).map((row) => row.hostEventID), ["event-new-1", "event-new-3"])
  assert.deepEqual((await ledger.list({ projectID: "project-b" })).map((row) => row.hostEventID), ["event-new-2"])
  // No row cap: three raw rows, one lifetime total, and the folded id's tombstone.
  assert.equal(dataKeys(storage).length, 5)
  assert.deepEqual(await ledger.listRollups({ projectID: "project-a" }), [])
  const lifetime = await ledger.listLifetime({ projectID: "project-a" })
  assert.equal(lifetime.length, 1)
  assert.equal(lifetime[0].records, 1)
  assert.equal(lifetime[0].observedTokens, 12)
  assert.equal(lifetime[0].providerID, null)
  assert.equal(lifetime[0].input, 10)
  assert.equal(lifetime[0].cacheRead, 0)
  assert.equal(lifetime[0].unknownCacheRecords, 0)
  assert.equal(lifetime[0].hostCostMissing, 1)
})

test("an expired row and a fresh row with the same combination share one lifetime total", async () => {
  const storage = new MemoryStorage()
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now, retentionMs: 100 })
  await ledger.ingest({ ...record("old-1", "project-a", now - 300), hostAgentID: "build" })
  now += 86_400_000
  await ledger.ingest({ ...record("old-2", "project-a", now - 200), hostAgentID: "build" })
  await ledger.ingest({ ...record("held", "project-a", now - 1), hostAgentID: "build" })

  const lifetime = await ledger.listLifetime({ projectID: "project-a" })
  assert.equal(lifetime.length, 1)
  assert.equal(lifetime[0].agentID, "build")
  assert.equal(lifetime[0].records, 2)
  assert.deepEqual((await ledger.list({ projectID: "project-a" })).map((row) => row.hostEventID), ["held"])
  // Re-pruning the same rows does not add them twice.
  await ledger.list({ projectID: "project-a" })
  assert.equal((await ledger.listLifetime({ projectID: "project-a" }))[0].records, 2)
})

test("folds expired rows per session and keeps the session ids", async () => {
  const storage = new MemoryStorage()
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now, retentionMs: 100 })
  await ledger.ingest({ ...record("old-root", "project-a", now - 300), hostSessionID: "session-root" })
  now += 86_400_000
  await ledger.ingest({
    ...record("old-child", "project-a", now - 200),
    hostSessionID: "session-child",
    parentSessionID: "session-root",
  })
  await ledger.ingest(record("held", "project-a", now - 1))

  const lifetime = await ledger.listLifetime({ projectID: "project-a" })
  assert.equal(lifetime.length, 2)
  assert.equal(lifetime.find((row) => row.hostSessionID === "session-root")?.records, 1)
  assert.equal(lifetime.find((row) => row.hostSessionID === "session-child")?.parentSessionID, "session-root")
})

test("host pruning scans once per day and keeps pending expiry in totals", async () => {
  const storage = new MemoryStorage()
  let scans = 0
  const scan = storage.scan.bind(storage)
  // Raw row scans only; change-marker reads are a handful of keys.
  storage.scan = async (options) => { if (options.prefix === "quartermaster:telemetry:v1:") scans++; return scan(options) }
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now, retentionMs: 100 })
  await ledger.ingest(record("aging", "project-a", now))
  const initialScans = scans
  now += 86_400_000 - 1
  await ledger.ingest(record("fresh", "project-a", now))
  assert.equal(scans, initialScans)
  assert.equal((await ledger.list()).length, 2)
  assert.equal(scans, initialScans + 1) // The read scans; pruning does not.
  now += 1
  await ledger.list()
  assert.equal((await ledger.listLifetime())[0].records, 1)
  assert.deepEqual((await ledger.list()).map((row) => row.hostEventID), ["fresh"])
})

test("partial flag round-trips and defaults when omitted in storage", async () => {
  const storage = new MemoryStorage()
  const ledger = new TokenLedger(storage)
  const withPartial = { ...record("event-partial", "project-a"), partial: true }
  await ledger.ingest(withPartial)
  assert.equal((await ledger.list({ projectID: "project-a" }))[0].partial, true)

  const key = `quartermaster:telemetry:v1:${encodeURIComponent("event-legacy")}`
  storage.values.set(key, {
    ...record("event-legacy", "project-a"),
    partial: undefined,
  } as unknown as Schema.Json)
  delete (storage.values.get(key) as Record<string, unknown>).partial
  await ledger.reload() // Written behind the ledger's back.
  assert.equal((await ledger.list({ projectID: "project-a" })).find((row) => row.hostEventID === "event-legacy")?.partial, false)
})

test("stored and exported rows whitelist telemetry metadata", async () => {
  const storage = new MemoryStorage()
  const ledger = new TokenLedger(storage)
  const unsafe = { ...record("event-safe", "project-a"), prompt: "secret prompt", credentials: "secret" }
  await ledger.ingest(unsafe as TokenTelemetryRecord)

  assert.doesNotMatch(JSON.stringify([...storage.values.values()]), /secret/)
  assert.doesNotMatch(JSON.stringify(await ledger.list()), /secret|prompt|credentials/)
})


test("recordsBetween reads completedAt in (from, through] without pruning or removing rows", async () => {
  const storage = new MemoryStorage()
  const ledger = new TokenLedger(storage)
  const base = Date.now() - 3_600_000
  await ledger.ingest(record("before", "project-a", base))
  await ledger.ingest(record("at-from", "project-a", base + 1_000))
  await ledger.ingest(record("inside", "project-a", base + 2_000))
  await ledger.ingest(record("at-through", "project-a", base + 3_000))
  await ledger.ingest(record("after", "project-a", base + 4_000))
  const rows = await ledger.recordsBetween(base + 1_000, base + 3_000)
  assert.deepEqual(rows.map((row) => row.hostEventID), ["inside", "at-through"])
  assert.equal(dataKeys(storage).length, 5, "a range read never prunes or deletes")
  assert.deepEqual(await ledger.recordsBetween(base + 3_000, base + 1_000), [], "a reversed range is empty")
})

test("prunes fold tombstones after tombstoneRetentionMs and maxTombstones while preserving replay protection within the window", async () => {
  const storage = new MemoryStorage()
  const DAY = 86_400_000
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, {
    now: () => now,
    retentionMs: 100,
    tombstoneRetentionMs: DAY,
    maxTombstones: 2,
  })
  const tombstoneKeys = () => [...storage.values.keys()].filter((key) => key.startsWith("quartermaster:telemetry:tombstone:v1:"))

  await ledger.ingest(record("e1", "project-a", now - 200))
  await ledger.ingest(record("e2", "project-a", now - 200))
  now += DAY
  await ledger.list()
  assert.equal(tombstoneKeys().length, 2)

  // Within tombstoneRetentionMs: replay is still blocked by tombstones.
  now += DAY - 1
  await ledger.ingest(record("e1", "project-a", now - 200))
  assert.equal((await ledger.listLifetime({ projectID: "project-a" }))[0]?.records, 2)

  // Past tombstoneRetentionMs: old tombstones are pruned.
  now += 2
  await ledger.list()
  assert.equal(tombstoneKeys().length, 0)

  // Cap pruning: folding 3 events in a later prune keeps only the 2 newest tombstones.
  await ledger.ingest(record("c1", "project-a", now - 200))
  now += DAY
  await ledger.ingest(record("c2", "project-a", now - 200))
  await ledger.ingest(record("c3", "project-a", now - 200))
  now += DAY
  await ledger.list()
  assert.equal(tombstoneKeys().length, 2)
  assert.equal(tombstoneKeys().some((key) => key.endsWith("c1")), false)
  assert.equal(tombstoneKeys().some((key) => key.endsWith("c2")), true)
  assert.equal(tombstoneKeys().some((key) => key.endsWith("c3")), true)

  // Replay of kept tombstone c2 is still blocked.
  await ledger.ingest(record("c2", "project-a", now - 200))
  assert.equal((await ledger.listLifetime({ projectID: "project-a" }))[0]?.records, 5)
})

test("compacts old or excess lifetime session rows into sessionless aggregates without losing metrics", async () => {
  const storage = new MemoryStorage()
  const DAY = 86_400_000
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, {
    now: () => now,
    retentionMs: 100,
    sessionLifetimeRetentionMs: DAY,
    maxLifetimeSessionRows: 2,
  })
  const lifetimeKeys = () => [...storage.values.keys()].filter((key) => key.startsWith("quartermaster:telemetry:lifetime:v1:"))

  await ledger.ingest({ ...record("s1", "project-a", now - 200), hostSessionID: "sess-1" })
  now += DAY
  await ledger.ingest({ ...record("s2", "project-a", now - 200), hostSessionID: "sess-2" })
  await ledger.ingest({ ...record("s3", "project-a", now - 200), hostSessionID: "sess-3" })
  now += DAY
  await ledger.list()

  // sess-1 is past sessionLifetimeRetentionMs and compacted; sess-2 and sess-3 remain (<= maxLifetimeSessionRows).
  const lifetime = await ledger.listLifetime({ projectID: "project-a" })
  assert.equal(lifetime.reduce((sum, row) => sum + row.records, 0), 3)
  assert.equal(lifetime.reduce((sum, row) => sum + row.observedTokens, 0), 36)
  const sessionless = lifetime.find((row) => row.hostSessionID === null && row.parentSessionID === null)
  assert.equal(sessionless?.records, 1)
  assert.equal(lifetime.some((row) => row.hostSessionID === "sess-1"), false)
  assert.equal(lifetimeKeys().length, 3)

  // Exceeding maxLifetimeSessionRows compacts the oldest excess session rows.
  await ledger.ingest({ ...record("s4", "project-a", now - 200), hostSessionID: "sess-4" })
  await ledger.ingest({ ...record("s5", "project-a", now - 200), hostSessionID: "sess-5" })
  now += DAY
  await ledger.list()
  const afterCap = await ledger.listLifetime({ projectID: "project-a" })
  assert.equal(afterCap.reduce((sum, row) => sum + row.records, 0), 5)
  assert.equal(afterCap.reduce((sum, row) => sum + row.observedTokens, 0), 60)
  assert.equal(afterCap.filter((row) => row.hostSessionID !== null).length, 2)
})

test("compactLifetimeSessionsLocked fails closed on malformed sessionless aggregate at targetKey", async () => {
  const storage = new MemoryStorage()
  const DAY = 86_400_000
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, {
    now: () => now,
    retentionMs: 100,
    sessionLifetimeRetentionMs: DAY,
    maxLifetimeSessionRows: 10,
  })
  await ledger.ingest({ ...record("s1", "project-a", now - 200), hostSessionID: "sess-1" })
  now += DAY
  await ledger.list()

  const targetKey = `quartermaster:telemetry:lifetime:v1:${encodeURIComponent(JSON.stringify(["project-a", null, null, null, null, null, null]))}`
  storage.values.set(targetKey, { corrupted: true } as unknown as Schema.Json)

  now += DAY + 1
  await assert.rejects(ledger.list(), /Malformed token lifetime row/)
  assert.deepEqual(storage.values.get(targetKey), { corrupted: true })
  assert.equal(
    [...storage.values.keys()].some((key) => key.startsWith("quartermaster:telemetry:lifetime:v1:") && key.includes("sess-1")),
    true,
  )
})

test("a malformed unrelated lifetime row does not block pruning or compaction", async () => {
  const storage = new MemoryStorage()
  const DAY = 86_400_000
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, {
    now: () => now,
    retentionMs: 100,
    sessionLifetimeRetentionMs: DAY,
    maxLifetimeSessionRows: 10,
  })
  await ledger.ingest({ ...record("s1", "project-a", now - 200), hostSessionID: "sess-1" })
  const junkKey = "quartermaster:telemetry:lifetime:v1:junk"
  storage.values.set(junkKey, { corrupted: true } as unknown as Schema.Json)
  now += DAY
  await ledger.list()
  now += DAY + 1
  await ledger.ingest({ ...record("s2", "project-a", now), hostSessionID: "sess-2" })
  const lifetime = await ledger.listLifetime({ projectID: "project-a" })
  assert.equal(lifetime.some((row) => row.hostSessionID === "sess-1"), false)
  assert.equal(lifetime.reduce((sum, row) => sum + row.records, 0), 1)
  assert.deepEqual(storage.values.get(junkKey), { corrupted: true })
})

test("a malformed tombstone is kept and restamped during pruning instead of deleted", async () => {
  const storage = new MemoryStorage()
  const DAY = 86_400_000
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now, retentionMs: 100, tombstoneRetentionMs: DAY })
  const prefix = "quartermaster:telemetry:tombstone:v1:"
  storage.values.set(`${prefix}bad-version`, { version: 99, foldedAt: now - 10 * DAY } as unknown as Schema.Json)
  storage.values.set(`${prefix}bad-time`, { version: 1, foldedAt: "nope" } as unknown as Schema.Json)
  now += DAY
  await ledger.list()
  assert.deepEqual(storage.values.get(`${prefix}bad-version`), { version: 1, foldedAt: now })
  assert.deepEqual(storage.values.get(`${prefix}bad-time`), { version: 1, foldedAt: now })
})

test("compactLifetimeSessionsLocked recovers pending COMPACT_JOURNAL_KEY without double-counting and preserves apiCost and performance", async () => {
  const storage = new MemoryStorage()
  const DAY = 86_400_000
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, {
    now: () => now,
    retentionMs: 100,
    sessionLifetimeRetentionMs: DAY,
    maxLifetimeSessionRows: 10,
  })
  const priced: TokenTelemetryRecord = {
    ...record("p1", "project-a", now - 200),
    hostSessionID: "sess-priced",
    providerID: "openai",
    modelID: "gpt-5",
    apiPrice: { recordedAt: now - 200, source: "catalog", prices: [{ tierSize: null, input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }] },
    performance: {
      providerID: "openai",
      modelID: "gpt-5",
      variant: null,
      histogram: performanceSample(50, 500)!,
    },
  }
  await ledger.ingest(priced)
  now += DAY
  await ledger.list()

  // Simulate crash right after writing COMPACT_JOURNAL_KEY by failing the first target write during compaction.
  const origSet = storage.set.bind(storage)
  let wroteCompactJournal = false
  storage.set = async (key: string, value: Schema.Json) => {
    await origSet(key, value)
    if (key === "quartermaster:telemetry:compact-journal:v1") {
      wroteCompactJournal = true
      storage.failNextSet = true
    }
  }
  now += DAY + 1
  await assert.rejects(ledger.list(), /synthetic write failure/)
  assert.equal(wroteCompactJournal, true)
  assert.equal(storage.values.has("quartermaster:telemetry:compact-journal:v1"), true)

  // Restart with a fresh ledger instance and verify idempotent recovery preserves counts, apiCost, and performance.
  storage.set = origSet
  const restarted = new TokenLedger(storage, {
    now: () => now,
    retentionMs: 100,
    sessionLifetimeRetentionMs: DAY,
    maxLifetimeSessionRows: 10,
  })
  const lifetime = await restarted.listLifetime({ projectID: "project-a" })
  assert.equal(storage.values.has("quartermaster:telemetry:compact-journal:v1"), false)
  assert.equal(lifetime.length, 1)
  assert.equal(lifetime[0]?.hostSessionID, null)
  assert.equal(lifetime[0]?.records, 1)
  assert.equal(lifetime[0]?.apiCost?.pricedRecords, 1)
  assert.equal(Object.values(lifetime[0]?.performance?.observedTtftMs ?? {}).reduce((a, b) => a + b, 0), 1)
})

test("legacy tombstones without foldedAt are evicted before newer timestamped ones and surviving legacy tombstones are stamped", async () => {
  const storage = new MemoryStorage()
  const DAY = 86_400_000
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, {
    now: () => now,
    retentionMs: 100,
    tombstoneRetentionMs: 10 * DAY,
    maxTombstones: 2,
  })
  const tombstonePrefix = "quartermaster:telemetry:tombstone:v1:"

  await ledger.ingest(record("recent-1", "project-a", now))
  storage.values.set(`${tombstonePrefix}legacy-a`, { version: 1 } as unknown as Schema.Json)
  storage.values.set(`${tombstonePrefix}legacy-b`, { version: 1 } as unknown as Schema.Json)

  now += DAY
  await ledger.list()

  // Cap of 2 keeps recent-1 (timestamped) + legacy-b (sorted after legacy-a), evicts legacy-a.
  assert.equal(storage.values.has(`${tombstonePrefix}legacy-a`), false)
  assert.equal(storage.values.has(`${tombstonePrefix}recent-1`), true)
  assert.deepEqual(storage.values.get(`${tombstonePrefix}legacy-b`), { version: 1, foldedAt: now })
})

test("legacy lifetime session rows missing lastFoldedAt are evicted first under cap and surviving ones are stamped", async () => {
  const storage = new MemoryStorage()
  const DAY = 86_400_000
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, {
    now: () => now,
    retentionMs: 100,
    sessionLifetimeRetentionMs: 10 * DAY,
    maxLifetimeSessionRows: 2,
  })
  const legacyKey = (sessionID: string) =>
    `quartermaster:telemetry:lifetime:v1:${encodeURIComponent(JSON.stringify(["project-a", null, null, null, null, sessionID, null]))}`
  const legacyRow = (sessionID: string) => ({
    projectID: "project-a",
    hostSessionID: sessionID,
    parentSessionID: null,
    agentID: null,
    providerID: null,
    modelID: null,
    variant: null,
    records: 1,
    observedTokens: 12,
    unknownTokenRecords: 0,
    partialRecords: 0,
    input: 10,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    unknownCacheRecords: 0,
    hostCostUSD: 0,
    hostCostMissing: 0,
  })

  await ledger.ingest({ ...record("recent-s", "project-a", now), hostSessionID: "recent-sess" })
  storage.values.set(legacyKey("leg-a"), legacyRow("leg-a") as unknown as Schema.Json)
  storage.values.set(legacyKey("leg-b"), legacyRow("leg-b") as unknown as Schema.Json)

  now += DAY
  await ledger.list()

  // Cap of 2 keeps recent-sess and leg-b, compacts leg-a, and stamps surviving leg-b with lastFoldedAt: now.
  assert.equal(storage.values.has(legacyKey("leg-a")), false)
  assert.equal(storage.values.has(legacyKey("recent-sess")), true)
  assert.equal((storage.values.get(legacyKey("leg-b")) as { lastFoldedAt?: number } | undefined)?.lastFoldedAt, now)
})

const RAW_PREFIX = "quartermaster:telemetry:v1:"
const LIFETIME_PREFIX = "quartermaster:telemetry:lifetime:v1:"
const TOMBSTONE_PREFIX = "quartermaster:telemetry:tombstone:v1:"

function countRawScans(storage: MemoryStorage) {
  const state = { rawScans: 0 }
  const scan = storage.scan.bind(storage)
  storage.scan = async (options) => {
    if (options.prefix === RAW_PREFIX && options.after === undefined) state.rawScans++
    return scan(options)
  }
  return state
}

// Each row: 120 report tokens (100 input + 20 output).
const tokenRow = (hostEventID: string, completedAt: number): TokenTelemetryRecord => ({
  ...record(hostEventID, "project-a", completedAt),
  counts: { input: 100, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
})

const sessionlessLifetimeKey = `${LIFETIME_PREFIX}${encodeURIComponent(JSON.stringify(["project-a", null, null, null, null, null, null]))}`

function sessionlessLifetime(records: number, lastFoldedAt?: number) {
  return {
    projectID: "project-a", hostSessionID: null, parentSessionID: null,
    agentID: null, providerID: null, modelID: null, variant: null,
    records, observedTokens: records * 120, unknownTokenRecords: 0, partialRecords: 0,
    input: records * 100, output: records * 20, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    unknownCacheRecords: 0, hostCostUSD: 0, hostCostMissing: records,
    ...(lastFoldedAt === undefined ? {} : { lastFoldedAt }),
  }
}

// What an older build leaves behind (no change marker, no in-process mark):
// the raw keys gone, tombstones written, and their totals in one lifetime row.
function foreignFold(storage: MemoryStorage, ids: readonly string[], foldedAt: number, intoExisting = 0) {
  for (const id of ids) {
    storage.values.delete(`${RAW_PREFIX}${encodeURIComponent(id)}`)
    storage.values.set(`${TOMBSTONE_PREFIX}${encodeURIComponent(id)}`, { version: 1, foldedAt } as unknown as Schema.Json)
  }
  storage.values.set(sessionlessLifetimeKey, sessionlessLifetime(intoExisting + ids.length, foldedAt) as unknown as Schema.Json)
}

test("a cold list or snapshot folds due rows from the one scan that fills the copy", async () => {
  const DAY = 86_400_000
  for (const mode of ["list", "snapshot"] as const) {
    const storage = new MemoryStorage()
    const scans = countRawScans(storage)
    let now = 2_000_000_000_000
    const ledger = new TokenLedger(storage, { now: () => now, retentionMs: 2 * DAY })
    // Inside the window when written; aged past it once the day turns.
    await ledger.ingest(record("aging", "project-a", now - 2 * DAY + 1_000))
    await ledger.ingest(record("held", "project-a", now))
    assert.deepEqual((await ledger.list()).map((row) => row.hostEventID), ["aging", "held"])
    const before = scans.rawScans
    now += DAY // retention is due and aging is past the window
    const page = mode === "list" ? { records: await ledger.list() } : await ledger.snapshot()
    assert.deepEqual(page.records.map((row) => row.hostEventID), ["held"], `${mode}: folded row is not returned`)
    assert.equal(scans.rawScans, before + 1, `${mode}: one raw scan for the pass and the read`)
    const lifetime = await ledger.listLifetime()
    assert.equal(lifetime.reduce((sum, row) => sum + row.records, 0), 1)
    assert.deepEqual((await ledger.list()).map((row) => row.hostEventID), ["held"], `${mode}: survivors stay cached`)
    assert.equal(scans.rawScans, before + 1, `${mode}: warm read does not scan`)
  }
})

test("a retention pass that folds while filling a cold snapshot still takes one scan", async () => {
  const DAY = 86_400_000
  const storage = new MemoryStorage()
  const scans = countRawScans(storage)
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now, retentionMs: 2 * DAY })
  await ledger.ingest(record("aging", "project-a", now - 2 * DAY + 1_000))
  await ledger.ingest(record("held", "project-a", now))
  const before = scans.rawScans
  now += DAY
  const snap = await ledger.snapshot()
  assert.deepEqual(snap.records.map((row) => row.hostEventID), ["held"])
  assert.equal(snap.lifetime.reduce((sum, row) => sum + row.records, 0), 1)
  assert.equal(scans.rawScans, before + 1, "history recaptured after the pass, no second scan")
})

test("a marker failure on a cold read replays the due retention pass in its plain-scan fallback", async () => {
  const DAY = 86_400_000
  const storage = new MemoryStorage()
  const scans = countRawScans(storage)
  let now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now, retentionMs: 2 * DAY })
  await ledger.ingest(record("aging", "project-a", now - 2 * DAY + 1_000))
  await ledger.ingest(record("held", "project-a", now))
  const before = scans.rawScans
  const scan = storage.scan.bind(storage)
  let failMarkers = true
  storage.scan = async (options) => {
    if (failMarkers && options.prefix === "quartermaster:telemetry:change:") {
      failMarkers = false
      throw new Error("marker scan failed")
    }
    return scan(options)
  }
  now += DAY
  const rows = await ledger.list()
  assert.deepEqual(rows.map((row) => row.hostEventID), ["held"], "fallback still runs the pass")
  assert.equal(scans.rawScans, before + 1)
  const lifetime = await ledger.listLifetime()
  assert.equal(lifetime.reduce((sum, row) => sum + row.records, 0), 1)
})

test("a failed retention pass during a cold snapshot publishes nothing and rejects", async () => {
  const storage = new MemoryStorage()
  const set = storage.set.bind(storage)
  let failLifetime = true
  storage.set = async (key: string, value: Schema.Json) => {
    if (failLifetime && key.startsWith(LIFETIME_PREFIX)) throw new Error("lifetime write failed")
    return set(key, value)
  }
  let now = 2_000_000_000_000
  const DAY = 86_400_000
  const ledger = new TokenLedger(storage, { now: () => now, retentionMs: 100 })
  await ledger.ingest(record("aging", "project-a", now))
  now += DAY
  await assert.rejects(ledger.snapshot(), /lifetime write failed/)
  assert.equal([...storage.values.keys()].some((key) => key.startsWith(LIFETIME_PREFIX)), false)
  failLifetime = false
  // Replays the journal left by the failed pass, then reads the folded result once.
  const snap = await ledger.snapshot()
  assert.equal(snap.records.length, 0)
  assert.equal(snap.lifetime.reduce((sum, row) => sum + row.records, 0), 1)
  assert.equal(snap.lifetime.reduce((sum, row) => sum + row.observedTokens, 0), 12)
})

test("a fresh list reads storage directly, sees unmarked writes, and does not use or fill the copy", async () => {
  const storage = new MemoryStorage()
  const scans = countRawScans(storage)
  const now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now })
  await ledger.ingest(record("own", "project-a", now))
  await ledger.ingest(record("other", "project-b", now))
  assert.deepEqual((await ledger.list()).map((row) => row.hostEventID), ["other", "own"], "warms the copy")
  // An unmarked foreign write: the cache cannot see it, a fresh read can.
  storage.values.set(`${RAW_PREFIX}${encodeURIComponent("foreign")}`, record("foreign", "project-a", now) as unknown as Schema.Json)
  assert.deepEqual((await ledger.list({ projectID: "project-a" })).map((row) => row.hostEventID), ["own"], "the cache misses the unmarked row")
  const warm = scans.rawScans
  assert.deepEqual((await ledger.list({ projectID: "project-a" }, { fresh: true })).map((row) => row.hostEventID), ["foreign", "own"])
  assert.equal(scans.rawScans, warm + 1, "a fresh read scans the store itself")

  // On a handle with no copy, a fresh read scans once (with the due pass) and leaves no copy.
  const coldStorage = new MemoryStorage()
  const coldScans = countRawScans(coldStorage)
  let clock = 2_000_000_000_000
  const DAY = 86_400_000
  const cold = new TokenLedger(coldStorage, { now: () => clock, retentionMs: 2 * DAY })
  await cold.ingest(record("aging", "project-a", clock - 2 * DAY + 1_000))
  await cold.ingest(record("held", "project-a", clock))
  const afterIngest = coldScans.rawScans
  clock += DAY // the pass is due; aging is past the window, held is not
  assert.deepEqual((await cold.list({ projectID: "project-a" }, { fresh: true })).map((row) => row.hostEventID), ["held"])
  assert.equal(coldScans.rawScans, afterIngest + 1, "one scan for the due pass and the fresh read")
  assert.equal((await cold.listLifetime()).reduce((sum, row) => sum + row.records, 0), 1)
  assert.deepEqual((await cold.list({ projectID: "project-a" })).map((row) => row.hostEventID), ["held"])
  assert.equal(coldScans.rawScans, afterIngest + 2, "the fresh read published no copy, so the cached read fills one")
})

test("fresh budget reads see an unmarked write cross the threshold, and a failed refresh keeps the gate state", async () => {
  const storage = new MemoryStorage()
  const scan = storage.scan.bind(storage)
  let failScan = false
  storage.scan = async (options) => {
    if (failScan) throw new Error("storage down")
    return scan(options)
  }
  const DAY = 86_400_000
  // TokenBudgetGate.update evaluates its window at Date.now().
  const now = Date.now()
  const ledger = new TokenLedger(storage, { now: () => now })
  // One row is 12 tokens (budget counts input + output); the cap is 20.
  const budgets = [{ id: "cap", dimension: "project" as const, limitTokens: 20, windowMs: DAY }]
  await ledger.ingest(record("own", "project-a", now))
  await ledger.list({ projectID: "project-a" }) // warms the copy at the same clock
  const freshBudgetRows = () => ledger.list({ projectID: "project-a", includeUnknownProject: true }, { fresh: true })
  const gate = new TokenBudgetGate(budgets, "project-a", await freshBudgetRows())
  assert.deepEqual(gate.reasons(now), [])
  // A foreign write with no marker: the cached list misses it, the fresh read crosses the cap.
  storage.values.set(`${RAW_PREFIX}${encodeURIComponent("foreign")}`, record("foreign", "project-a", now) as unknown as Schema.Json)
  storage.values.set(`${RAW_PREFIX}unknown-project`, record("unknown-project", null, now) as unknown as Schema.Json)
  assert.equal((await ledger.list({ projectID: "project-a" })).length, 1, "the cache still misses the unmarked row")
  const changed = await gate.refresh(await freshBudgetRows())
  assert.equal(changed, true)
  assert.deepEqual(gate.reasons(now).map(({ code, observedTokens, unknownRecords }) => [code, observedTokens, unknownRecords]), [
    ["budget-limit-reached", 24, 1], ["budget-usage-unknown", 24, 1],
  ])
  // A failing refresh leaves the previous gate state in place.
  failScan = true
  await assert.rejects(freshBudgetRows(), /storage down/)
  assert.deepEqual(gate.reasons(now).map((reason) => reason.code), ["budget-limit-reached", "budget-usage-unknown"])
  failScan = false
})

test("a snapshot after a ranged-only warm-up detects an unmarked fold and counts folded rows once", async () => {
  const storage = new MemoryStorage()
  const scans = countRawScans(storage)
  const now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now })
  for (const [id, at] of [["old-1", now - 50], ["old-2", now - 40], ["old-3", now - 30], ["new-1", now - 20], ["new-2", now - 10]] as const) {
    await ledger.ingest(tokenRow(id, at))
  }
  assert.deepEqual((await ledger.list()).map((row) => row.hostEventID), ["old-1", "old-2", "old-3", "new-1", "new-2"])
  foreignFold(storage, ["old-1", "old-2", "old-3"], now - 5)
  const before = scans.rawScans
  const snap = await ledger.snapshot()
  assert.deepEqual(snap.records.map((row) => row.hostEventID), ["new-1", "new-2"])
  assert.equal(snap.lifetime.length, 1)
  assert.equal(snap.lifetime[0]?.records, 3)
  const records = snap.records.length + snap.lifetime.reduce((sum, row) => sum + row.records, 0)
  const tokens = snap.records.reduce((sum, row) => sum + row.counts!.input + row.counts!.output, 0) +
    snap.lifetime.reduce((sum, row) => sum + row.input + row.output, 0)
  assert.deepEqual([records, tokens], [5, 600], "folded rows counted once, not twice")
  assert.equal(scans.rawScans, before + 1, "one fresh scan after the mismatch")
  const warm = scans.rawScans
  assert.equal((await ledger.snapshot()).records.length, 2)
  assert.equal(scans.rawScans, warm, "an unchanged history reuses the copy")
})

test("a snapshot detects a fold that only updates an existing lifetime row's content", async () => {
  const storage = new MemoryStorage()
  const now = 2_000_000_000_000
  storage.values.set(sessionlessLifetimeKey, sessionlessLifetime(1, now - 100) as unknown as Schema.Json)
  const ledger = new TokenLedger(storage, { now: () => now })
  for (const [id, at] of [["old-1", now - 50], ["old-2", now - 40], ["new-1", now - 30]] as const) await ledger.ingest(tokenRow(id, at))
  const first = await ledger.snapshot()
  assert.deepEqual(first.records.map((row) => row.hostEventID), ["old-1", "old-2", "new-1"])
  assert.equal(first.lifetime[0]?.records, 1)
  // Same lifetime key, same lastFoldedAt, only its totals grow.
  for (const id of ["old-1", "old-2"]) {
    storage.values.delete(`${RAW_PREFIX}${encodeURIComponent(id)}`)
    storage.values.set(`${TOMBSTONE_PREFIX}${encodeURIComponent(id)}`, { version: 1, foldedAt: now - 100 } as unknown as Schema.Json)
  }
  storage.values.set(sessionlessLifetimeKey, sessionlessLifetime(3, now - 100) as unknown as Schema.Json)
  const after = await ledger.snapshot()
  assert.deepEqual(after.records.map((row) => row.hostEventID), ["new-1"])
  assert.equal(after.lifetime.length, 1)
  assert.equal(after.lifetime[0]?.records, 3)
  assert.equal(after.lifetime[0]?.lastFoldedAt, now - 100)
  const records = after.records.length + (after.lifetime[0]?.records ?? 0)
  const tokens = after.records.reduce((sum, row) => sum + row.counts!.input + row.counts!.output, 0) +
    (after.lifetime[0]?.input ?? 0) + (after.lifetime[0]?.output ?? 0)
  assert.deepEqual([records, tokens], [4, 480])
})

test("a fold landing during a snapshot's raw scan is detected and retried, not mixed", async () => {
  const storage = new MemoryStorage()
  const now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now })
  for (const [id, at] of [["old-1", now - 50], ["old-2", now - 40], ["old-3", now - 30], ["new-1", now - 20], ["new-2", now - 10]] as const) {
    await ledger.ingest(tokenRow(id, at))
  }
  const scan = storage.scan.bind(storage)
  let fired = false
  storage.scan = async (options) => {
    const result = await scan(options)
    if (!fired && options.prefix === RAW_PREFIX && options.after === undefined) {
      fired = true
      foreignFold(storage, ["old-1", "old-2", "old-3"], now - 5)
    }
    return result
  }
  const snap = await ledger.snapshot()
  assert.equal(fired, true)
  assert.deepEqual(snap.records.map((row) => row.hostEventID), ["new-1", "new-2"])
  assert.equal(snap.lifetime[0]?.records, 3)
  const records = snap.records.length + (snap.lifetime[0]?.records ?? 0)
  const tokens = snap.records.reduce((sum, row) => sum + row.counts!.input + row.counts!.output, 0) +
    (snap.lifetime[0]?.observedTokens ?? 0)
  assert.deepEqual([records, tokens], [5, 600])
})

test("a paused legacy fold blocks snapshots instead of being replayed or mixed", async () => {
  const FOLD_JOURNAL = "quartermaster:telemetry:fold-journal:v1"
  const now = 2_000_000_000_000
  const session = "session-project-a"
  const lifetimeKey = `${LIFETIME_PREFIX}${encodeURIComponent(JSON.stringify(["project-a", null, null, null, null, session, null]))}`
  const oldIds = ["old-1", "old-2", "old-3"] as const
  // What a paused older build leaves after writing its journal and lifetime target, before removing raw rows.
  const lifetimeRow = {
    projectID: "project-a", hostSessionID: session, parentSessionID: null,
    agentID: null, providerID: null, modelID: null, variant: null,
    records: 3, observedTokens: 360, unknownTokenRecords: 0, partialRecords: 0,
    input: 300, output: 60, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    unknownCacheRecords: 0, hostCostUSD: 0, hostCostMissing: 3,
  }
  const oldJournal = {
    version: 1, // no owner: an older build, which wrote none
    targets: [{ key: lifetimeKey, row: lifetimeRow }],
    rawKeys: oldIds.map((id) => `${RAW_PREFIX}${encodeURIComponent(id)}`),
    tombstones: [...oldIds],
  }
  for (const warm of [false, true]) {
    const storage = new MemoryStorage()
    const ledger = new TokenLedger(storage, { now: () => now })
    for (const [id, at] of [["old-1", now - 50], ["old-2", now - 40], ["old-3", now - 30], ["new-1", now - 20], ["new-2", now - 10]] as const) {
      await ledger.ingest(tokenRow(id, at))
    }
    if (warm) assert.equal((await ledger.snapshot()).records.length, 5)
    storage.values.set(FOLD_JOURNAL, oldJournal as unknown as Schema.Json)
    storage.values.set(lifetimeKey, lifetimeRow as unknown as Schema.Json)
    await assert.rejects(ledger.snapshot(), /Token fold is in progress/, `warm=${warm}`)
    // Never a second writer on the pending journal: it stays, the raw rows stay.
    assert.equal(storage.values.has(FOLD_JOURNAL), true, `warm=${warm}: journal left to its writer`)
    assert.equal([...storage.values.keys()].filter((key) => key.startsWith(RAW_PREFIX)).length, 5, `warm=${warm}: raw rows not removed`)
    // The writer resumes and finishes: tombstones, raw removals, journal cleared.
    for (const id of oldIds) {
      storage.values.delete(`${RAW_PREFIX}${encodeURIComponent(id)}`)
      storage.values.set(`${TOMBSTONE_PREFIX}${encodeURIComponent(id)}`, { version: 1, foldedAt: now } as unknown as Schema.Json)
    }
    storage.values.delete(FOLD_JOURNAL)
    const snap = await ledger.snapshot()
    assert.deepEqual(snap.records.map((row) => row.hostEventID), ["new-1", "new-2"], `warm=${warm}`)
    assert.equal(snap.lifetime[0]?.records, 3)
    const records = snap.records.length + (snap.lifetime[0]?.records ?? 0)
    const tokens = snap.records.reduce((sum, row) => sum + row.counts!.input + row.counts!.output, 0) +
      (snap.lifetime[0]?.observedTokens ?? 0)
    assert.deepEqual([records, tokens], [5, 600], `warm=${warm} totals`)
  }
})

test("a snapshot fails explicitly when the folded history keeps moving", async () => {
  const storage = new MemoryStorage()
  const now = 2_000_000_000_000
  storage.values.set(sessionlessLifetimeKey, sessionlessLifetime(1, now) as unknown as Schema.Json)
  const ledger = new TokenLedger(storage, { now: () => now })
  await ledger.ingest(tokenRow("new-1", now - 10))
  await ledger.snapshot() // warms the copy
  const scan = storage.scan.bind(storage)
  let moved = 1
  storage.scan = async (options) => {
    if (options.prefix === LIFETIME_PREFIX) {
      moved += 1
      storage.values.set(sessionlessLifetimeKey, sessionlessLifetime(moved, now) as unknown as Schema.Json)
    }
    return scan(options)
  }
  await assert.rejects(ledger.snapshot(), /Token history changed while reading the snapshot/)
})
