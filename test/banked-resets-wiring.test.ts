import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import { registerAgentRouting } from "../src/agent-routing.ts"
import { parseConfig } from "../src/config.ts"
import { QUARTERMASTER_RPC, registerQuartermasterRpc } from "../src/rpc.ts"
import { USAGE_RPC, normalizeUsageSnapshot } from "../src/usage.ts"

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

function rawSnapshot(at: number, codexResets?: unknown[]) {
  const source = (bankedResets?: unknown[]) => ({
    authenticated: true,
    checkedAt: new Date(at).toISOString(),
    stale: false,
    error: null,
    windows: [],
    nextAvailableAt: null,
    availability: "available",
    ...(bankedResets === undefined ? {} : { bankedResets }),
  })
  return {
    schemaVersion: 1,
    updatedAt: new Date(at).toISOString(),
    models: { go: {} },
    sources: { go: source(), codex: source(codexResets), cursor: source() },
  }
}

function rpcHarness(getSnapshot: () => unknown) {
  let handlers: Record<string, (input: unknown, call: never) => unknown> | undefined
  const call = {
    signal: new AbortController().signal,
    error: (code: string, message: string, data: unknown) => Object.assign(new Error(message), { code, data }),
  }
  const rpc = Object.assign((definition: { id: string }) => {
    if (definition.id === USAGE_RPC.id) return { status: async () => getSnapshot() }
    if (definition.id !== QUARTERMASTER_RPC.id || !handlers) throw new Error("RPC service missing")
    return new Proxy({}, { get: (_target, name: string) => (input: unknown) => handlers?.[name](input, call as never) })
  }, {
    register: async (_definition: unknown, methods: typeof handlers) => {
      handlers = methods
      return { dispose: async () => {} }
    },
  })
  return { rpc, client: () => rpc(QUARTERMASTER_RPC) as Record<string, (input: unknown) => Promise<Record<string, unknown>>> }
}

test("usage snapshots feed bankedResetHistory through the status RPC additively", async () => {
  const storage = new MemoryStorage()
  const base = Date.now() - 60_000
  const future = base + DAY
  const expiresAt = new Date(future).toISOString()
  let raw = rawSnapshot(base, [{ kind: "weekly", count: 1, expiresAt }])
  const { rpc, client } = rpcHarness(() => raw)
  const config = parseConfig({
    plans: { review: ["provider-a/primary"] },
    agents: { reviewer: "review" },
    usageSources: { "provider-a": "codex", "provider-b": "go" },
  })
  const context = {
    model: {
      list: async () => ({
        data: [
          { providerID: "provider-a", id: "primary", enabled: true },
          { providerID: "provider-b", id: "backup", enabled: true },
        ],
      }),
    },
    storage,
    rpc,
    agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
  } as never
  const initial = normalizeUsageSnapshot(raw)
  assert.equal(initial.status, "ok")
  const routing = await registerAgentRouting(context, config, initial)
  assert.ok(routing)
  const rpcHandle = await registerQuartermasterRpc(context, config, routing, initial)
  try {
    type StatusSource = Record<string, unknown>
    const statusOf = async () => {
      const status = await client().status({}) as { sources: Record<string, StatusSource> }
      assert.ok(status.sources["provider-a"], JSON.stringify(status))
      return status.sources
    }

    // Baseline: stored as history, but no event is fabricated for existing inventory.
    let sources = await statusOf()
    assert.deepEqual(sources["provider-a"].bankedResetHistory, {
      lastCheckedAt: base,
      events: [],
      totals: { earned: 0, used: 0, expired: 0 },
    })
    assert.equal("bankedResetHistory" in sources["provider-b"], false, "a source never observed with inventory stays absent")
    assert.equal("bankedResets" in sources["provider-b"], false)

    // A newer snapshot with a count increase records one earned event.
    raw = rawSnapshot(base + 1_000, [{ kind: "weekly", count: 2, expiresAt }])
    await routing.refresh()
    sources = await statusOf()
    assert.deepEqual(sources["provider-a"].bankedResetHistory, {
      lastCheckedAt: base + 1_000,
      events: [{ observedAt: base + 1_000, type: "earned", kind: "weekly", count: 1, expiresAt: future }],
      totals: { earned: 1, used: 0, expired: 0 },
    })

    // A checked-none snapshot before expiry records one used-or-removed event.
    raw = rawSnapshot(base + 2_000, [])
    await routing.refresh()
    sources = await statusOf()
    assert.deepEqual(sources["provider-a"].bankedResetHistory, {
      lastCheckedAt: base + 2_000,
      events: [
        { observedAt: base + 1_000, type: "earned", kind: "weekly", count: 1, expiresAt: future },
        { observedAt: base + 2_000, type: "used", kind: "weekly", count: 2, expiresAt: future },
      ],
      totals: { earned: 1, used: 2, expired: 0 },
    })
    assert.deepEqual(sources["provider-a"].bankedResets, [])
    assert.equal("bankedResetHistory" in sources["provider-b"], false)
  } finally {
    await rpcHandle.dispose()
    await routing.dispose()
  }
})
