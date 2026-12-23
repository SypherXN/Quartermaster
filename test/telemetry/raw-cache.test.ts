import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import { frozenApiCost } from "../../src/telemetry/costs.ts"
import { TokenLedger } from "../../src/telemetry/ledger.ts"
import { markRawChanged, RAW_CACHE_IDLE_MS, RAW_CACHE_MAX_AGE_MS, RAW_CACHE_MAX_COPIES, RAW_CACHE_MAX_MARKED } from "../../src/telemetry/raw-cache.ts"
import type { ReadonlyTokenRecord, TokenTelemetryRecord } from "../../src/telemetry/types.ts"

const RAW = "quartermaster:telemetry:v1:"
const MARKERS = "quartermaster:telemetry:change:v1:writer:"
const DAY = 86_400_000

// One backing map; every `domain()` is a separate storage object over it, the
// way each plugin instance gets its own.
function backing(values = new Map<string, Schema.Json>()) {
  const state = {
    rawScans: 0,
    rawGets: 0,
    scanning: 0,
    maxScanning: 0,
    gate: undefined as Promise<void> | undefined,
    // Return true to make that call throw.
    fail: undefined as ((op: "get" | "scan", key: string) => boolean) | undefined,
    // Runs once a get has read its value, before it is handed over.
    onGet: undefined as ((key: string) => Promise<void> | void) | undefined,
    // Runs once a set or remove has committed, before its promise settles.
    after: undefined as ((op: "set" | "remove", key: string) => Promise<void> | void) | undefined,
    failMarkerUpkeep: false,
  }
  const upkeep = (key: string) => {
    if (state.failMarkerUpkeep && key.startsWith(MARKERS)) throw new Error("marker write refused")
  }
  const domain = (): StorageDomain => ({
    get: async (key: string) => {
      if (state.fail?.("get", key)) throw new Error("get failed")
      if (key.startsWith(RAW)) state.rawGets++
      const value = structuredClone(values.get(key))
      await state.onGet?.(key)
      return value
    },
    set: async (key: string, value: Schema.Json) => {
      upkeep(key)
      values.set(key, structuredClone(value))
      await state.after?.("set", key)
    },
    remove: async (key: string) => {
      upkeep(key)
      values.delete(key)
      await state.after?.("remove", key)
    },
    scan: async ({ prefix, after, limit = 100 }) => {
      if (state.fail?.("scan", prefix)) throw new Error("scan failed")
      const keys = [...values.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
      const page = keys.slice(0, limit)
      // The rows are read now and handed over once the gate opens.
      const entries = page.map((key) => ({ key, value: structuredClone(values.get(key)!) }))
      if (prefix === RAW && after === undefined) {
        state.rawScans++
        state.maxScanning = Math.max(state.maxScanning, ++state.scanning)
        await state.gate
        state.scanning--
      }
      return { entries, ...(keys.length > limit ? { next: page.at(-1)! } : {}) }
    },
  }) as StorageDomain
  return { values, state, domain }
}

const BASE = 2_000_000_000_000

function record(hostEventID: string, completedAt = BASE, projectID = "project-a", output = 2): TokenTelemetryRecord {
  return {
    hostContractVersion: "2.0.18", hostEventID, sourceEvent: "session.step.ended",
    hostSessionID: "session", hostMessageID: `message-${hostEventID}`, hostProjectID: projectID,
    parentSessionID: null, hostAgentID: null, providerID: "openai", modelID: "gpt", variant: null,
    completedAt, counts: { input: 10, output, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported", partial: false,
  }
}

const ids = (rows: readonly ReadonlyTokenRecord[]) => rows.map((row) => row.hostEventID)
const outputs = (rows: readonly ReadonlyTokenRecord[]) => rows.map((row) => [row.hostEventID, row.counts!.output])
const all = (ledger: TokenLedger) => ledger.recordsBetween(0, Number.MAX_SAFE_INTEGER)
const key = (id: string) => `${RAW}${encodeURIComponent(id)}`
const turn = () => new Promise((resolve) => setImmediate(resolve))

function latch() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => { open = resolve })
  return { open, opened }
}

/** Hold the next `op` on `key` after it commits; its caller resumes on `release`. */
function hold(store: ReturnType<typeof backing>, op: "set" | "remove", heldKey: string) {
  const committed = latch(), release = latch()
  store.state.after = async (seen, seenKey) => {
    if (seen !== op || seenKey !== heldKey) return
    store.state.after = undefined
    committed.open()
    await release.opened
  }
  return { committed: committed.opened, release: release.open }
}

/** What a second process does: write the row, then move its own marker. */
function foreignWrite(values: Map<string, Schema.Json>, row: TokenTelemetryRecord, writes: number) {
  values.set(key(row.hostEventID), row as unknown as Schema.Json)
  values.set(`${MARKERS}${Math.floor(Date.now() / DAY)}:other-process`, { writes })
}

test("ledgers on one handle share one copy that follows ingests, replays and removals without rescanning", async () => {
  const store = backing()
  const handle = store.domain()
  const writer = new TokenLedger(handle)
  const reader = new TokenLedger(handle)
  await writer.ingest(record("b", BASE + 2))
  await writer.ingest(record("x", BASE + 9, "project-b"))
  assert.deepEqual(ids(await all(reader)), ["b", "x"])
  const scans = store.state.rawScans

  await writer.ingest(record("c", BASE + 3))
  await writer.ingest(record("a", BASE + 1))
  assert.deepEqual(ids(await all(reader)), ["a", "b", "c", "x"])

  await writer.ingest(record("b", BASE + 4, "project-a", 7))
  const rows = await all(reader)
  assert.deepEqual(ids(rows), ["a", "c", "b", "x"])
  assert.equal(rows[2]!.counts!.output, 7)
  assert.equal(store.state.rawScans, scans)

  await writer.removeProject("project-b") // Scans the store itself, once.
  const afterRemoval = store.state.rawScans
  assert.deepEqual(ids(await all(reader)), ["a", "c", "b"])
  assert.equal(store.state.rawScans, afterRemoval)
  assert.deepEqual(ids(await reader.recordsBetween(BASE + 1, BASE + 3)), ["c"])
})

test("another instance's writes are followed without a rescan", async () => {
  const store = backing()
  const here = new TokenLedger(store.domain())
  const there = new TokenLedger(store.domain())
  await here.ingest(record("a", BASE, "project-a"))
  await all(here)
  const scans = store.state.rawScans

  await there.ingest(record("b", BASE + 1, "project-b"))
  const prunes = store.state.rawScans - scans // Its own first-ingest prune.
  await there.ingest(record("a", BASE, "project-a", 7))
  assert.deepEqual(outputs(await all(here)), [["a", 7], ["b", 2]])
  assert.equal(store.state.rawScans, scans + prunes)
})

test("records are read-only at every depth", async () => {
  const store = backing()
  store.values.set(key("a"), {
    ...record("a"),
    apiPrice: { recordedAt: 1, source: "catalog", prices: [{ tierSize: null, input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }] },
    performance: { providerID: "openai", modelID: "gpt", variant: null, histogram: { version: 1, observedTtftMs: { 8: 1 } } },
  } as unknown as Schema.Json)
  const [row] = await all(new TokenLedger(store.domain()))
  // Each edit is refused by the types as well as at run time.
  // @ts-expect-error
  assert.throws(() => { row!.counts!.output = 99 }, TypeError)
  // @ts-expect-error
  assert.throws(() => { row!.apiPrice!.prices[0]!.input = 99 }, TypeError)
  // @ts-expect-error
  assert.throws(() => { row!.apiPrice!.prices.push(row!.apiPrice!.prices[0]!) }, TypeError)
  // @ts-expect-error
  assert.throws(() => { row!.performance!.histogram.observedTtftMs![8] = 99 }, TypeError)
  // @ts-expect-error
  assert.throws(() => { row!.performance!.histogram.version = 1 }, TypeError)
  const listed = await new TokenLedger(store.domain()).list()
  // @ts-expect-error
  assert.throws(() => { listed[0]!.providerID = "other" }, TypeError)
})

test("a replay that enriches a cached row changes its frozen cost", async () => {
  const store = backing()
  const ledger = new TokenLedger(store.domain(), {
    apiPrice: async () => [{ tierSize: null, input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }],
  })
  await ledger.ingest({ ...record("a"), counts: null, usageStatus: "missing" })
  const before = frozenApiCost((await all(ledger))[0]!)!
  const scans = store.state.rawScans

  await ledger.ingest(record("a"))
  const after = frozenApiCost((await all(ledger))[0]!)!
  assert.equal(before.total, 0)
  assert.ok(Math.abs(after.total - (10 * 1 + 2 * 2) / 1_000_000) < 1e-12, String(after.total))
  assert.equal(store.state.rawScans, scans)
})

test("a write that settles late cannot bring back a row another instance deleted", async () => {
  const store = backing()
  const here = new TokenLedger(store.domain())
  const there = new TokenLedger(store.domain())
  await here.ingest(record("a"))
  await all(here)

  const held = hold(store, "set", key("late"))
  const ingest = here.ingest(record("late", BASE + 1))
  await held.committed
  await there.removeProject("project-a")
  held.release()
  await ingest

  assert.deepEqual(ids(await all(here)), [])
})

test("a delete that settles late cannot hide a newer replay", async () => {
  const store = backing()
  const here = new TokenLedger(store.domain())
  const there = new TokenLedger(store.domain())
  await here.ingest(record("a"))
  await all(here)

  const held = hold(store, "remove", key("a"))
  const removal = there.removeProject("project-a")
  await held.committed
  await here.ingest(record("a", BASE, "project-a", 7))
  held.release()
  await removal

  assert.deepEqual(outputs(await all(here)), [["a", 7]])
})

test("another process's newer replay wins over a local write reported after it", async () => {
  const store = backing()
  const handle = store.domain()
  const ledger = new TokenLedger(handle)
  await ledger.ingest(record("seed"))
  await ledger.reload()

  const held = hold(store, "set", key("a"))
  const ingest = ledger.ingest(record("a", BASE + 1))
  await held.committed
  foreignWrite(store.values, record("a", BASE + 1, "project-a", 99), 1)
  // `reader` has its own queue: the held ingest does not block it.
  const reader = new TokenLedger(handle)
  assert.deepEqual(outputs(await all(reader)), [["seed", 2], ["a", 99]])
  held.release()
  await ingest
  assert.deepEqual(outputs(await all(reader)), [["seed", 2], ["a", 99]])
})

test("a scan that read old rows is corrected by both local and foreign writes made during it", async () => {
  const store = backing()
  const handle = store.domain()
  const writer = new TokenLedger(handle)
  await writer.ingest(record("a"))
  await writer.ingest(record("b", BASE + 1))
  const gate = latch()
  store.state.gate = gate.opened
  store.state.rawScans = 0

  const first = all(new TokenLedger(handle))
  while (store.state.rawScans === 0) await turn()
  await writer.ingest(record("a", BASE, "project-a", 7))
  foreignWrite(store.values, record("b", BASE + 1, "project-a", 99), 1)
  const second = all(new TokenLedger(handle))
  await turn()
  store.state.gate = undefined
  gate.open()

  assert.deepEqual(outputs(await first), [["a", 7], ["b", 2]])
  assert.deepEqual(outputs(await second), [["a", 7], ["b", 99]])
})

test("readers share one scan, and writes made while it runs are in the result", async () => {
  const store = backing()
  const handle = store.domain()
  const writer = new TokenLedger(handle)
  await writer.ingest(record("a"))
  const gate = latch()
  store.state.gate = gate.opened
  store.state.rawScans = 0 // Not counting the first ingest's prune.

  const first = all(new TokenLedger(handle))
  while (store.state.rawScans === 0) await turn()
  await writer.ingest(record("late", BASE + 1)) // Not in the rows the scan already read.
  const second = all(new TokenLedger(handle))
  gate.open()

  assert.deepEqual(ids(await first), ["a", "late"])
  assert.deepEqual(ids(await second), ["a", "late"])
  assert.equal(store.state.rawScans, 1)
})

test("a write that fails after committing is still read, without a rescan", async () => {
  const store = backing()
  const ledger = new TokenLedger(store.domain())
  await ledger.ingest(record("a"))
  await all(ledger)
  const scans = store.state.rawScans

  store.state.after = (op, seen) => { if (op === "set" && seen === key("b")) throw new Error("lost reply") }
  await assert.rejects(ledger.ingest(record("b", BASE + 1)), /lost reply/)
  assert.deepEqual(ids(await all(ledger)), ["a", "b"])
  assert.equal(store.state.rawScans, scans)
})

test("a write from another process is read on the next call", async () => {
  const store = backing()
  const ledger = new TokenLedger(store.domain())
  await ledger.ingest(record("a"))
  await all(ledger)
  const scans = store.state.rawScans

  foreignWrite(store.values, record("b", BASE + 1), 1)
  assert.deepEqual(ids(await all(ledger)), ["a", "b"])
  foreignWrite(store.values, record("c", BASE + 2), 2)
  assert.deepEqual(ids(await all(ledger)), ["a", "b", "c"])
  await all(ledger)
  assert.equal(store.state.rawScans, scans + 2)
})

test("an unmarked write is read by a fresh range, after the age limit or after a reload", async () => {
  const store = backing()
  let now = BASE
  const ledger = new TokenLedger(store.domain(), { now: () => now })
  await ledger.ingest(record("a"))
  await all(ledger)

  store.values.set(key("b"), record("b", BASE + 1) as unknown as Schema.Json)
  assert.deepEqual(ids(await all(ledger)), ["a"])
  assert.deepEqual(ids(await ledger.recordsBetween(0, Number.MAX_SAFE_INTEGER, { fresh: true })), ["a", "b"])
  now += RAW_CACHE_MAX_AGE_MS - 1
  assert.deepEqual(ids(await all(ledger)), ["a"])
  now += 1
  assert.deepEqual(ids(await all(ledger)), ["a", "b"])

  store.values.set(key("c"), record("c", BASE + 2) as unknown as Schema.Json)
  await ledger.reload()
  assert.deepEqual(ids(await all(ledger)), ["a", "b", "c"])
})

test("a copied store never reads the original's rows", async () => {
  const original = backing()
  const first = new TokenLedger(original.domain())
  await first.ingest(record("shared"))
  await all(first)

  const copied = backing(new Map(original.values)) // Markers and all.
  const second = new TokenLedger(copied.domain())
  await second.ingest(record("only-copy", BASE + 1))

  assert.deepEqual(ids(await all(second)), ["shared", "only-copy"])
  assert.deepEqual(ids(await all(first)), ["shared"])
})

test("marker upkeep never fails a write, and only retires markers nobody writes again", async () => {
  const store = backing()
  let now = Date.now()
  const day = Math.floor(now / DAY)
  const stale = `${MARKERS}${day - 30}:gone`, recent = `${MARKERS}${day - 1}:alive`
  store.values.set(stale, { writes: 1 })
  store.values.set(recent, { writes: 1 })
  store.state.failMarkerUpkeep = true
  const ledger = new TokenLedger(store.domain(), { now: () => now })

  await ledger.ingest(record("a", now)) // Prunes: the remove and the set both fail.
  assert.equal(store.values.has(key("a")), true)
  assert.equal(store.values.has(stale), true)
  assert.deepEqual(ids(await all(ledger)), ["a"])

  store.state.failMarkerUpkeep = false
  now += 2 * DAY
  await ledger.ingest(record("b", now))
  assert.equal(store.values.has(stale), false)
  assert.equal(store.values.has(recent), true)
})

test("ids that collate as equal stay separate rows", async () => {
  const composed = "caf\u00e9", decomposed = "cafe\u0301"
  assert.equal(composed.localeCompare(decomposed), 0)
  const store = backing()
  const ledger = new TokenLedger(store.domain())
  await ledger.ingest(record(composed))
  await ledger.ingest(record(decomposed))
  await all(ledger)

  for (const [id, output] of [[composed, 7], [decomposed, 8]] as const) {
    await ledger.ingest(record(id, BASE, "project-a", output))
    const rows = await all(ledger)
    assert.equal(rows.length, 2)
    assert.equal(rows.find((row) => row.hostEventID === id)!.counts!.output, output)
  }
  assert.deepEqual(new Set(ids(await all(ledger))), new Set([composed, decomposed]))
})

test("every dropped copy clears its timer, and only a few copies are held", async (t) => {
  const live = new Set<unknown>()
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout
  t.mock.method(globalThis, "setTimeout", ((run: () => void, ms?: number) => {
    const timer = set(run, ms)
    if (ms === RAW_CACHE_IDLE_MS) live.add(timer)
    return timer
  }) as typeof setTimeout)
  t.mock.method(globalThis, "clearTimeout", ((timer: ReturnType<typeof setTimeout>) => {
    live.delete(timer)
    clear(timer)
  }) as typeof clearTimeout)

  const stores = Array.from({ length: RAW_CACHE_MAX_COPIES + 1 }, () => backing())
  const ledgers = stores.map((store) => new TokenLedger(store.domain()))
  for (let round = 0; round < 5; round++) {
    await ledgers[0]!.reload()
    await all(ledgers[0]!)
    await all(ledgers[0]!)
  }
  assert.equal(live.size, 1)

  for (const ledger of ledgers) await all(ledger)
  assert.equal(live.size, RAW_CACHE_MAX_COPIES)
  const scans = stores[0]!.state.rawScans
  await all(ledgers[0]!) // The least recently read copy was the one dropped.
  assert.equal(stores[0]!.state.rawScans, scans + 1)
  for (const ledger of ledgers) await ledger.reload()
  assert.equal(live.size, 0)
})

test("an idle copy is dropped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const store = backing()
  const ledger = new TokenLedger(store.domain())
  await all(ledger)
  const scans = store.state.rawScans
  t.mock.timers.tick(RAW_CACHE_IDLE_MS - 1)
  await all(ledger)
  assert.equal(store.state.rawScans, scans)
  t.mock.timers.tick(RAW_CACHE_IDLE_MS)
  await all(ledger)
  assert.equal(store.state.rawScans, scans + 1)
})

test("a write or delete that lands while its key is being reread is picked up by the next read", async () => {
  const store = backing()
  const ledger = new TokenLedger(store.domain())
  const writer = new TokenLedger(store.domain())
  await writer.ingest(record("a"))
  await all(ledger)

  for (const change of ["write", "delete"] as const) {
    await writer.ingest(record("a", BASE, "project-a", 3))
    const reached = latch(), release = latch()
    store.state.onGet = async (seen) => {
      if (seen !== key("a")) return
      store.state.onGet = undefined
      reached.open()
      await release.opened
    }
    const read = all(ledger)
    await reached.opened
    if (change === "write") await writer.ingest(record("a", BASE, "project-a", 9))
    else await writer.removeProject("project-a")
    release.open()
    await read // It had already read the older value.
    assert.deepEqual(outputs(await all(ledger)), change === "write" ? [["a", 9]] : [])
  }
})

test("a failed marker scan or key fetch falls back to a plain scan, and fails only if that fails", async () => {
  const store = backing()
  const ledger = new TokenLedger(store.domain())
  await ledger.ingest(record("a"))

  store.state.fail = (op, seen) => op === "scan" && seen === MARKERS
  assert.deepEqual(ids(await all(ledger)), ["a"]) // Nothing held yet.
  store.values.set(key("b"), record("b", BASE + 1) as unknown as Schema.Json)
  assert.deepEqual(ids(await all(ledger)), ["a", "b"])
  store.state.fail = undefined
  await all(ledger)

  await ledger.ingest(record("c", BASE + 2))
  store.state.fail = (op, seen) => op === "get" && seen === key("c")
  assert.deepEqual(ids(await all(ledger)), ["a", "b", "c"])

  store.state.fail = (op) => op === "scan"
  await assert.rejects(all(ledger), /scan failed/)
  store.state.fail = undefined
  assert.deepEqual(ids(await all(ledger)), ["a", "b", "c"])
})

test("too many marked keys costs one scan instead of a fetch each, also when they pile up during a fill", async () => {
  const store = backing()
  const handle = store.domain()
  const writer = new TokenLedger(store.domain())
  const bulk = RAW_CACHE_MAX_MARKED + 1
  const seed = () => {
    for (let i = 0; i < bulk; i++) store.values.set(key(`bulk-${i}`), record(`bulk-${i}`) as unknown as Schema.Json)
  }
  store.values.set(key("kept"), record("kept", BASE + 1, "project-b") as unknown as Schema.Json)

  // During a fill.
  seed()
  const gate = latch()
  store.state.gate = gate.opened
  const first = all(new TokenLedger(handle))
  while (store.state.rawScans === 0) await turn()
  store.state.gate = undefined
  await writer.removeProject("project-a")
  const second = all(new TokenLedger(handle))
  const scans = store.state.rawScans
  gate.open()
  assert.ok(ids(await first).includes("bulk-0")) // Read before the deletes.
  assert.deepEqual(ids(await second), ["kept"])
  assert.equal(store.state.rawScans, scans + 1)
  assert.equal(store.state.rawGets, 0)

  // Against a copy that is already held.
  seed()
  await new TokenLedger(handle).reload()
  await all(new TokenLedger(handle))
  await writer.removeProject("project-a")
  const before = store.state.rawScans
  assert.deepEqual(ids(await all(new TokenLedger(handle))), ["kept"])
  assert.equal(store.state.rawScans, before + 1)
  assert.equal(store.state.rawGets, 0)
})

test("with every slot busy, another store is read plainly: no fill is dropped, doubled or waited for", async () => {
  const stores = [backing(), backing(), backing()] as const
  const handles = stores.map((store, index) => {
    store.values.set(key(`row-${index}`), record(`row-${index}`) as unknown as Schema.Json)
    return store.domain()
  })
  const gates = [latch(), latch(), latch()] as const
  stores.forEach((store, index) => { store.state.gate = gates[index]!.opened })
  const read = (index: number) => all(new TokenLedger(handles[index]!))
  const started = async (index: number) => { while (stores[index]!.state.rawScans === 0) await turn() }

  const first = read(0), second = read(1)
  await started(0)
  await started(1)
  const third = read(2)
  await started(2)
  await new TokenLedger(handles[0]!).reload() // While its fill is running.
  const again = read(0), joined = read(0)
  await turn()
  assert.deepEqual(stores.map((store) => store.state.rawScans), [1, 1, 1])

  stores.forEach((store) => { store.state.gate = undefined })
  gates[2].open() // Finishes while both held copies are still filling.
  assert.deepEqual(ids(await third), ["row-2"])
  gates[0].open()
  gates[1].open()
  assert.deepEqual([ids(await first), ids(await again), ids(await joined), ids(await second)],
    [["row-0"], ["row-0"], ["row-0"], ["row-1"]])
  assert.equal(stores[0].state.rawScans, 2) // The reload's rescan, shared by both.
  assert.equal(stores[0].state.maxScanning, 1)

  await read(2) // A slot is free again, so this one is kept.
  const kept = stores[2].state.rawScans
  await read(2)
  assert.equal(stores[2].state.rawScans, kept)
})

test("a mark made while a due retention pass fills the copy survives into that read", async () => {
  const store = backing()
  const handle = store.domain()
  let now = BASE
  // The first prune keeps a row only if it is newer than BASE-100ms.
  const reader = new TokenLedger(handle, { now: () => now, retentionMs: 100 })
  const writer = new TokenLedger(store.domain(), { now: () => now, retentionMs: 100 })
  await writer.ingest(record("aging", BASE))
  await writer.ingest(record("held", BASE + 120))
  now = BASE + 150 // reader's first pass is due; aging is past the 100ms window, held is not

  let written: Promise<void> | undefined
  store.state.after = async (op, seen) => {
    if (op !== "remove" || !seen.startsWith(RAW) || written) return
    store.state.after = undefined
    // Another ledger writes while the reader's pass is removing the folded row.
    written = writer.ingest(record("late", now))
    await written
  }
  const rows = await reader.list()
  assert.deepEqual(ids(rows), ["held", "late"], "the concurrent write is in this read")
  assert.equal((await reader.listLifetime())[0]?.records, 1, "the due pass folded aging once")
})

test("a snapshot is not mixed when a local fold overlaps a mark after catchUp's key snapshot", async () => {
  const store = backing()
  const now = BASE + 1_000
  const reader = new TokenLedger(store.domain(), { now: () => now, retentionMs: 2 * DAY })
  const writer = new TokenLedger(store.domain(), { now: () => now, retentionMs: 100 })
  const rows = [["old-1", BASE], ["old-2", BASE + 1], ["old-3", BASE + 2], ["new-1", BASE + 990], ["new-2", BASE + 995]] as const
  const lifetimePrefix = "quartermaster:telemetry:lifetime:"
  const rawIds = () => [...store.values.keys()].filter((entry) => entry.startsWith(RAW)).map((entry) => entry.slice(RAW.length))
  for (const [id, at] of rows) store.values.set(key(id), record(id, at) as unknown as Schema.Json)
  const first = await reader.snapshot()
  assert.deepEqual(ids(first.records), ["old-1", "old-2", "old-3", "new-1", "new-2"])
  assert.equal(first.lifetime.length, 0)
  // A marked key makes the next warm snapshot enter catchUp.
  markRawChanged(key("new-1"))

  // The reader pauses in catchUp after it snapshotted its marked keys.
  const catchUpReached = latch(), releaseCatchUp = latch()
  store.state.onGet = async (seen) => {
    if (seen !== key("new-1")) return
    store.state.onGet = undefined
    catchUpReached.open()
    await releaseCatchUp.opened
  }
  const snapshot = reader.snapshot()
  await catchUpReached.opened

  // A local fold starts and pauses right after writing its lifetime target, before removing raw rows.
  const foldReached = latch(), resumeFold = latch()
  store.state.after = async (op, seen) => {
    if (op !== "set" || !seen.startsWith(lifetimePrefix)) return
    store.state.after = undefined
    foldReached.open()
    await resumeFold.opened
  }
  const writerList = writer.list()
  await foldReached.opened

  releaseCatchUp.open()
  for (let i = 0; i < 8; i++) await turn()
  resumeFold.open()
  const result = await snapshot
  await writerList
  // The fold's raw removals mark keys after catchUp's snapshot; they must not leave a mixed result.
  assert.deepEqual(ids(result.records), ["new-1", "new-2"])
  assert.equal(result.lifetime.reduce((sum, row) => sum + row.records, 0), 3)
  const records = result.records.length + result.lifetime.reduce((sum, row) => sum + row.records, 0)
  const tokens = result.records.reduce((sum, row) => sum + row.counts!.input + row.counts!.output, 0) +
    result.lifetime.reduce((sum, row) => sum + row.observedTokens, 0)
  assert.deepEqual([records, tokens], [5, 60], "each row counted once")
  assert.equal(rawIds().length, 2, "the fold removed the three old rows")
})

test("release frees only its own handle; a copy busy at release goes when its read ends", async (t) => {
  const live = new Set<unknown>()
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout
  t.mock.method(globalThis, "setTimeout", ((run: () => void, ms?: number) => {
    const timer = set(run, ms)
    if (ms === RAW_CACHE_IDLE_MS) live.add(timer)
    return timer
  }) as typeof setTimeout)
  t.mock.method(globalThis, "clearTimeout", ((timer: ReturnType<typeof setTimeout>) => {
    live.delete(timer)
    clear(timer)
  }) as typeof clearTimeout)

  const store = backing()
  const handleA = store.domain(), handleB = store.domain()
  const a = new TokenLedger(handleA), b = new TokenLedger(handleB)
  const writer = new TokenLedger(store.domain())
  await writer.ingest(record("seed"))
  assert.deepEqual(ids(await all(a)), ["seed"])
  assert.deepEqual(ids(await all(b)), ["seed"])
  assert.equal(live.size, 2)
  let scans = store.state.rawScans

  await a.release() // Idle: dropped at once, timer cleared.
  assert.equal(live.size, 1)
  assert.deepEqual(ids(await all(b)), ["seed"])
  assert.equal(store.state.rawScans, scans, "another handle keeps its rows")
  assert.deepEqual(ids(await all(a)), ["seed"])
  assert.equal(store.state.rawScans, scans + 1)
  assert.equal(live.size, 2)
  scans = store.state.rawScans

  // A read on A's handle is in flight, waiting to fetch a marked key, when A is released.
  await writer.ingest(record("late", BASE + 1))
  const reached = latch(), finish = latch()
  store.state.onGet = async (seen) => {
    if (seen !== key("late")) return
    store.state.onGet = undefined
    reached.open()
    await finish.opened
  }
  const read = all(new TokenLedger(handleA)) // As a second ledger sharing the handle would.
  await reached.opened
  await a.release() // The read is still running, so the copy goes when it ends.
  finish.open()
  assert.deepEqual(ids(await read), ["seed", "late"])
  await turn()
  assert.equal(live.size, 1, "no idle timer for the released copy")
  await all(a)
  assert.equal(store.state.rawScans, scans + 1, "a fresh copy scanned the store")
  assert.equal(live.size, 2)

  // Released while another handle's read is running: that other handle is untouched.
  store.state.onGet = undefined
  await writer.ingest(record("later", BASE + 2))
  const reachedB = latch(), finishB = latch()
  store.state.onGet = async (seen) => {
    if (seen !== key("later")) return
    store.state.onGet = undefined
    reachedB.open()
    await finishB.opened
  }
  const readB = all(b)
  await reachedB.opened
  await a.release()
  finishB.open()
  assert.deepEqual(ids(await readB), ["seed", "late", "later"])
  scans = store.state.rawScans
  await all(b)
  assert.equal(store.state.rawScans, scans, "B's rows stay")
  await a.release()
  await b.release()
  assert.equal(live.size, 0)
})
