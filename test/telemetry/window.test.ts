import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import { countPrompts, WindowLedger } from "../../src/telemetry/window.ts"

class MemoryStorage implements StorageDomain {
  values = new Map<string, Schema.Json>()
  async get(key: string) { return this.values.get(key) }
  async set(key: string, value: Schema.Json) { this.values.set(key, value) }
  async remove(key: string) { this.values.delete(key) }
  async scan(options: Parameters<StorageDomain["scan"]>[0]) {
    const keys = [...this.values.keys()].filter((key) => key.startsWith(options.prefix) && (!options.after || key > options.after)).sort()
    const page = keys.slice(0, options.limit ?? 100)
    return { entries: page.map((key) => ({ key, value: this.values.get(key)! })), ...(keys.length > page.length ? { next: page.at(-1)! } : {}) }
  }
}

const base = { projectID: "project-a", sessionID: "session-1", observedAt: 900, user: 1, assistant: 2, tool: 3, other: 4 }

test("countPrompts counts only user entries", () => {
  assert.equal(countPrompts([
    { type: "user", text: "a" }, { type: "assistant", content: [] }, { type: "shell" },
    { type: "compaction" }, { type: "user", text: "b" }, null, "user",
  ]), 2)
  assert.equal(countPrompts([]), 0)
})

test("window ledger keeps the prompt high-water mark and loads legacy rows", async () => {
  const storage = new MemoryStorage()
  const ledger = new WindowLedger(storage, () => 1_000)
  await ledger.ingest({ ...base, prompts: 4 })
  await ledger.ingest({ ...base, observedAt: 950, prompts: 2 })
  await ledger.ingest({ ...base, observedAt: 960 })
  let [row] = await ledger.list("project-a")
  assert.equal(row.prompts, 4)
  assert.equal(row.promptsSince, 1_000)
  assert.equal(row.observedAt, 960)
  await ledger.ingest({ ...base, observedAt: 970, prompts: 6 })
  ;[row] = await ledger.list("project-a")
  assert.equal(row.prompts, 6)
  // The first stamp is kept, even across a later ingest.
  assert.equal(row.promptsSince, 1_000)

  // No prompts seen: the field is omitted, so the record shape is unchanged.
  await ledger.ingest({ ...base, sessionID: "session-2", prompts: 0 })
  const rows = await ledger.list("project-a")
  assert.equal("prompts" in rows.find((item) => item.sessionID === "session-2")!, false)

  // A legacy stored row without prompts still loads.
  storage.values.set("quartermaster:window:v1:legacy", { ...base, sessionID: "legacy" } as unknown as Schema.Json)
  const legacy = (await ledger.list("project-a")).find((item) => item.sessionID === "legacy")
  assert.equal(legacy?.prompts, undefined)
  assert.equal(legacy?.promptsSince, undefined)
  await ledger.ingest({ ...base, sessionID: "legacy", prompts: 1 })
  const upgraded = (await ledger.list("project-a")).find((item) => item.sessionID === "legacy")
  assert.equal(upgraded?.prompts, 1)
  assert.equal(upgraded?.promptsSince, 1_000)

  // An ingest without a prompt count leaves a legacy row's stamp absent.
  await ledger.ingest({ ...base, sessionID: "session-2", observedAt: 980 })
  assert.equal((await ledger.list("project-a")).find((item) => item.sessionID === "session-2")?.promptsSince, undefined)
})
