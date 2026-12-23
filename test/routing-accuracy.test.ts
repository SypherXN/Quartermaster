import assert from "node:assert/strict"
import test from "node:test"
import type { AgentEditor } from "@opencode/plugin/promise/agent"
import { registerAgentRouting } from "../src/agent-routing.ts"
import { parseConfig } from "../src/config.ts"
import { normalizeUsageSnapshot } from "../src/usage.ts"

const KEY = "availability/cooldowns-v1"
const config = parseConfig({
  plans: { review: ["provider-a/primary", "provider-b/backup"] },
  agents: { reviewer: "review" },
  usageSources: { "provider-a": "codex" },
})
const primary = { providerID: "provider-a", id: "primary" }

function snapshot(codex: { used?: number; error?: string; authenticated?: boolean; checkedAt?: number } = {}) {
  const at = new Date(codex.checkedAt ?? Date.now()).toISOString()
  const source = (used: number) => ({
    authenticated: true, checkedAt: at, stale: false, error: null as string | null,
    availability: used >= 100 ? "limited" : "available",
    windows: [{ name: "weekly", usedPercent: used, state: used >= 100 ? "rate-limited" : "ok", resetsAt: null }],
    nextAvailableAt: null,
  })
  return {
    schemaVersion: 1,
    updatedAt: at,
    sources: {
      go: source(1), cursor: source(1),
      codex: { ...source(codex.used ?? 1), error: codex.error ?? null, authenticated: codex.authenticated ?? true },
    },
    models: { go: {} },
  }
}

interface Options {
  storage?: Map<string, unknown>
  status?: () => Promise<unknown>
  usage?: ReturnType<typeof normalizeUsageSnapshot>
  set?: (key: string) => void
  reload?: () => Promise<void>
}

async function start(options: Options = {}) {
  const stored = options.storage ?? new Map<string, unknown>()
  const hooks: Record<string, Array<(input: unknown) => Promise<void>>> = {}
  const agent: { model?: { providerID: string; id: string } } = {}
  const editor = {
    get: () => agent as never,
    update: (_: string, update: (value: never) => void) => update(agent as never),
  } as unknown as AgentEditor
  let transform: ((editor: AgentEditor) => void) | undefined
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  let handled: (() => void) | undefined
  async function* subscribe({ signal }: { signal: AbortSignal }) {
    signal.addEventListener("abort", () => wake?.())
    while (!signal.aborted) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => { wake = resolve })
        continue
      }
      yield queue.shift()
      handled?.()
    }
  }
  const routing = await registerAgentRouting({
    model: { list: async () => ({ data: [
      { ...primary, enabled: true },
      { providerID: "provider-b", id: "backup", enabled: true },
    ] }) },
    storage: {
      get: async (key: string) => stored.get(key),
      set: async (key: string, value: unknown) => { options.set?.(key); stored.set(key, value) },
      remove: async (key: string) => { stored.delete(key) },
      scan: async () => ({ entries: [] }),
    },
    rpc: () => ({ status: options.status ?? (async () => { throw new Error("not configured") }) }),
    agent: {
      transform: async (callback: (editor: AgentEditor) => void) => { transform = callback; return { dispose: async () => {} } },
      reload: async () => { await options.reload?.(); transform?.(editor) },
    },
    session: {
      hook: async (name: string, callback: (input: unknown) => Promise<void>) => {
        (hooks[name] ??= []).push(callback)
        return { dispose: async () => {} }
      },
      get: async () => ({ data: { agent: "reviewer", model: primary } }),
      switchModel: async () => {},
    },
    event: { subscribe },
  } as never, config, options.usage)
  assert.ok(routing)
  return {
    routing,
    agent,
    stored,
    async request(sessionID: string) {
      for (const callback of hooks["model.request"] ?? []) await callback({ sessionID, kind: "primary", agent: "reviewer", model: primary })
    },
    async push(type: string, sessionID: string) {
      const done = new Promise<void>((resolve) => { handled = resolve })
      queue.push({ type, created: Date.now(), data: { sessionID } })
      wake?.()
      await done
    },
    cooling() {
      const state = stored.get(KEY) as { cooldowns?: { providerID: string; modelID?: string }[] } | undefined
      return (state?.cooldowns ?? []).map((entry) => `${entry.providerID}/${entry.modelID}`).sort()
    },
  }
}

const limit = (providerID: string, modelID: string) => ({ providerID, modelID, classification: "temporary-rate-limit" as const })

test("a failed or errored usage read keeps the last good reading until it ages out", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 })
  const readAt = Date.now()
  let reply: () => Promise<unknown> = async () => { throw new Error("slow source") }
  const app = await start({ usage: normalizeUsageSnapshot(snapshot({ used: 100 })), status: () => reply() })
  assert.equal(app.agent.model?.id, "backup")

  t.mock.timers.setTime(readAt + 60_000)
  await app.routing.refresh()
  assert.equal(app.agent.model?.id, "backup", "a failed read is not evidence that the quota came back")
  const status = await app.routing.status() as { status: string; sources: Record<string, { checkedAt: number; stale: boolean }> }
  assert.equal(status.status, "ok")
  assert.equal(status.sources["provider-a"].checkedAt, readAt, "the old reading keeps its own observation time")
  assert.equal(status.sources["provider-a"].stale, false)

  // The source's own poll failed: the plugin repeats the clock and adds an error.
  reply = async () => snapshot({ used: 100, error: "poll failed", checkedAt: readAt })
  await app.routing.refresh()
  assert.equal(app.agent.model?.id, "backup")

  reply = async () => { throw new Error("slow source") }
  t.mock.timers.setTime(readAt + 5 * 60_000 + 1)
  await app.routing.refresh()
  assert.equal(app.agent.model?.id, "primary", "a reading older than five minutes is not fresh evidence")
  const aged = await app.routing.status() as { status: string; reason?: string }
  assert.deepEqual([aged.status, aged.reason], ["unavailable", "rpc-error"])
  await app.routing.dispose()
})

test("a signed-out source replaces the kept reading at once", async () => {
  const app = await start({
    usage: normalizeUsageSnapshot(snapshot({ used: 100 })),
    status: async () => snapshot({ used: 100, authenticated: false, error: "signed out" }),
  })
  assert.equal(app.agent.model?.id, "backup")
  await app.routing.refresh()
  assert.equal(app.agent.model?.id, "primary")
  await app.routing.dispose()
})

test("a newer successful reading survives an older successful snapshot", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 })
  const readAt = Date.now()
  const app = await start({
    usage: normalizeUsageSnapshot(snapshot({ used: 100, checkedAt: readAt }), readAt),
    status: async () => snapshot({ used: 0, checkedAt: readAt - 60_000 }),
  })
  assert.equal(app.agent.model?.id, "backup")
  await app.routing.refresh()
  assert.equal(app.agent.model?.id, "backup", "an older successful snapshot cannot remove a newer limit")
  const status = await app.routing.status() as { sources: Record<string, { checkedAt: number; availability: string }> }
  assert.equal(status.sources["provider-a"].checkedAt, readAt)
  assert.equal(status.sources["provider-a"].availability, "limited")
  await app.routing.dispose()
})

test("a budget transition during an in-flight cooldown reload runs a follow-up", { timeout: 5_000 }, async () => {
  let release!: () => void
  let started!: () => void
  let reloads = 0
  let armed = false
  const firstStarted = new Promise<void>((resolve) => { started = resolve })
  const app = await start({
    reload: async () => {
      if (!armed) return // Initial host registration reload.
      reloads += 1
      if (reloads === 1) {
        const blocked = new Promise<void>((resolve) => { release = resolve })
        started()
        await blocked
      }
    },
  })
  armed = true
  const first = app.routing.reportFailure(limit("provider-a", "primary"))
  await firstStarted
  const second = app.routing.refreshBudgets()
  release()
  await Promise.all([first, second])
  await app.routing.dispose()
  assert.equal(reloads, 2, "the budget change needs another reload")
})

test("plugin instances sharing storage do not overwrite or revive each other's cooldowns", async () => {
  const storage = new Map<string, unknown>()
  const first = await start({ storage })
  const second = await start({ storage })

  await first.routing.reportFailure(limit("provider-a", "primary"))
  await second.routing.reportFailure(limit("provider-b", "backup"))
  assert.deepEqual(first.cooling(), ["provider-a/primary", "provider-b/backup"])

  await first.routing.reportSuccess({ providerID: "provider-a", scope: "model", modelID: "primary" })
  assert.deepEqual(first.cooling(), ["provider-b/backup"])

  // A third instance restores both, clears one; a holder's next write must not revive it.
  await first.routing.reportFailure(limit("provider-a", "primary"))
  const third = await start({ storage })
  await third.routing.reportSuccess({ providerID: "provider-b", scope: "model", modelID: "backup" })
  await second.routing.reportFailure(limit("provider-c", "other"))
  assert.deepEqual(first.cooling(), ["provider-a/primary", "provider-c/other"])

  await Promise.all([first.routing.dispose(), second.routing.dispose(), third.routing.dispose()])
})

test("a cooldown that could not be saved is written with the next save", async () => {
  let broken = false
  const app = await start({ set: (key) => { if (broken && key === KEY) throw new Error("disk full") } })
  broken = true
  await assert.rejects(app.routing.reportFailure(limit("provider-a", "primary")), /disk full/)
  broken = false
  await app.routing.reportFailure(limit("provider-b", "backup"))
  assert.deepEqual(app.cooling(), ["provider-a/primary", "provider-b/backup"])
  await app.routing.dispose()
})

test("a finished turn clears only cooldowns older than its last request", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 })
  const at = (seconds: number) => t.mock.timers.setTime(1_800_000_000_000 + seconds * 1_000)
  const app = await start()
  // Only a manual session can still send to a cooling model.
  for (const sessionID of ["between", "newer"]) {
    app.stored.set(`routing/ownership-v1/runtime/${sessionID}`, { mode: "manual", agent: "reviewer" })
  }

  await app.request("older")
  at(1)
  await app.routing.reportFailure(limit("provider-a", "primary"))
  at(2)
  await app.push("session.execution.succeeded", "older")
  assert.deepEqual(app.cooling(), ["provider-a/primary"], "the turn was dispatched before the rate limit")

  // A later failure that does not extend the deadline still counts as newer evidence.
  at(3)
  await app.request("between")
  at(4)
  await app.routing.reportFailure(limit("provider-a", "primary"))
  at(5)
  await app.push("session.execution.succeeded", "between")
  assert.deepEqual(app.cooling(), ["provider-a/primary"])

  at(6)
  await app.request("newer")
  at(7)
  await app.push("session.execution.succeeded", "newer")
  assert.deepEqual(app.cooling(), [], "a request sent after the limit proves recovery")
  await app.routing.dispose()
})
