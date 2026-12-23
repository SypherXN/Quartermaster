import assert from "node:assert/strict"
import test from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import {
  normalizeUsageSnapshot, readUsageStatus, retainUsage, USAGE_RPC,
} from "../src/usage.ts"
import { buildQuotaEligibility } from "../src/eligibility.ts"
import { parseConfig } from "../src/config.ts"

const time = new Date().toISOString()
const resetAt = new Date(Date.parse(time) + 86_400_000).toISOString()

function source(availability: "available" | "limited" | "unknown" = "available"): Record<string, unknown> {
  const limited = availability === "limited"
  return {
    authenticated: true,
    checkedAt: time,
    stale: false,
    error: null,
    windows: [{
      name: "weekly",
      usedPercent: limited ? 100 : 40,
      state: limited ? "rate-limited" : "ok",
      resetsAt: limited ? resetAt : null,
      ...(limited ? { resetEstimated: true } : {}),
    }],
    nextAvailableAt: limited ? resetAt : null,
    availability,
  }
}

function snapshot() {
  return {
    schemaVersion: 1,
    updatedAt: time,
    sources: { go: source(), codex: source("limited"), cursor: source("unknown") },
    models: { go: {} },
  }
}

test("normalizes available, limited and unknown sources with reset data", () => {
  const result = normalizeUsageSnapshot(snapshot(), Date.parse(time))
  assert.equal(result.status, "ok")
  if (result.status !== "ok") return

  assert.equal(result.snapshot.sources.go.availability, "available")
  assert.equal(result.snapshot.sources.codex.availability, "limited")
  assert.equal(result.snapshot.sources.codex.windows[0].resetEstimated, true)
  assert.equal(result.snapshot.sources.codex.nextAvailableAt, Date.parse(resetAt))
  assert.equal(result.snapshot.sources.cursor.availability, "unknown")
})

test("bankedResets: absent stays undefined, [] is kept, valid entries convert expiresAt", () => {
  const read = (bankedResets?: unknown) => {
    const data = snapshot()
    const result = normalizeUsageSnapshot({ ...data, sources: { ...data.sources, go: { ...source(), ...(bankedResets === undefined ? {} : { bankedResets }) } } }, Date.parse(time))
    assert.equal(result.status, "ok")
    if (result.status !== "ok") throw new Error("unreachable")
    return result.snapshot.sources.go
  }
  assert.equal("bankedResets" in read(), false)
  assert.deepEqual(read([]).bankedResets, [])
  assert.equal(read("nope").bankedResets, undefined)
  assert.deepEqual(read([
    { kind: "weekly", count: 2, expiresAt: resetAt, spendable: true },
    { kind: "model", model: "  gpt-x  ", count: 1, expiresAt: null },
    { kind: "session", model: "ignored", count: 3, expiresAt: null, spendable: false },
  ]).bankedResets, [
    { kind: "weekly", count: 2, expiresAt: Date.parse(resetAt), spendable: true },
    { kind: "model", model: "gpt-x", count: 1, expiresAt: null },
    { kind: "session", count: 3, expiresAt: null },
  ])
})

test("bankedResets: an empty list is checked-none, but a non-empty list of only invalid entries is unknown", () => {
  const read = (bankedResets: unknown) => {
    const data = snapshot()
    const result = normalizeUsageSnapshot({ ...data, sources: { ...data.sources, go: { ...source(), bankedResets } } }, Date.parse(time))
    assert.equal(result.status, "ok")
    if (result.status !== "ok") throw new Error("unreachable")
    return result.snapshot.sources.go
  }
  assert.deepEqual(read([]).bankedResets, [])
  assert.equal(read([]).bankedResets?.length, 0)
  assert.equal(read([{ kind: "bogus", count: 1, expiresAt: null }]).bankedResets, undefined)
  assert.equal(read([{ kind: "weekly", count: 0, expiresAt: null }, { kind: "weekly", count: 1.5, expiresAt: null }]).bankedResets, undefined)
  assert.equal(read(["nope", null]).bankedResets, undefined)
  assert.equal(read([{ kind: "weekly", count: 1, expiresAt: null }, { kind: "bogus", count: 1, expiresAt: null }]).bankedResets?.length, 1)
})

test("bankedResets: invalid entries are dropped without failing the source; length and model are bounded", () => {
  const entries: unknown[] = [
    null, "x", { kind: "bogus", count: 1, expiresAt: null }, { kind: "weekly", count: 0, expiresAt: null },
    { kind: "weekly", count: 1.5, expiresAt: null }, { kind: "weekly", count: "1", expiresAt: null },
    { kind: "weekly", count: 1, expiresAt: "tomorrow" }, { kind: "weekly", count: 1, expiresAt: 5 },
    { kind: "general", count: 4, expiresAt: null },
    { kind: "model", model: "m".repeat(500), count: 1, expiresAt: null },
    ...Array.from({ length: 40 }, () => ({ kind: "session", count: 1, expiresAt: null })),
  ]
  const data = snapshot()
  const result = normalizeUsageSnapshot({ ...data, sources: { ...data.sources, go: { ...source(), bankedResets: entries } } }, Date.parse(time))
  assert.equal(result.status, "ok")
  if (result.status !== "ok") return
  const banked = result.snapshot.sources.go.bankedResets!
  assert.equal(banked.length, 20)
  assert.deepEqual(banked[0], { kind: "general", count: 4, expiresAt: null })
  assert.equal(banked[1].model?.length, 80)
  assert.equal(result.snapshot.sources.go.windows.length, 1)
})

test("Claude quota is additive, validated, and blocks only on fresh limits", () => {
  const config = parseConfig({ usageSources: { "claude-agent": "claude-agent" } })
  const data = snapshot()
  const claude = source("limited")
  const normalize = () => normalizeUsageSnapshot({ ...data, sources: { ...data.sources, "claude-agent": claude } }, Date.parse(time))
  const result = normalize()
  assert.equal(result.status, "ok")
  if (result.status !== "ok") return
  assert.equal(result.snapshot.sources["claude-agent"]?.availability, "limited")
  const model = { providerID: "claude-agent", modelID: "test-model" }
  assert.equal([...buildQuotaEligibility([model], config.usageSources, [], result).values()][0].status, "limited")
  claude.stale = true
  const stale = normalize()
  assert.equal(stale.status, "ok")
  if (stale.status !== "ok") return
  assert.equal(stale.snapshot.sources["claude-agent"]?.availability, "unknown")
  assert.equal([...buildQuotaEligibility([model], config.usageSources, [], stale).values()][0].status, "available")
  const legacy = normalizeUsageSnapshot(data, Date.parse(time))
  assert.equal(legacy.status, "ok")
  if (legacy.status === "ok") assert.equal(legacy.snapshot.sources["claude-agent"], undefined)
  claude.checkedAt = "invalid"
  assert.equal(normalize().status, "unavailable")
})

test("Antigravity quota is additive and optional", () => {
  const data = snapshot()
  const config = parseConfig({ usageSources: { "google-agy-acp": "antigravity" } })
  const antigravity = {
    ...source("limited"),
    windows: [
      { name: "gemini_5h", usedPercent: 100, state: "rate-limited", resetsAt: resetAt },
      { name: "gemini_weekly", usedPercent: 40, state: "ok", resetsAt: null },
    ],
  }
  const result = normalizeUsageSnapshot({ ...data, sources: { ...data.sources, antigravity } }, Date.parse(time))
  assert.equal(result.status, "ok")
  if (result.status !== "ok") return
  assert.equal(result.snapshot.sources.antigravity?.availability, "limited")
  assert.deepEqual(result.snapshot.sources.antigravity?.windows.map((window) => window.name), ["gemini_5h", "gemini_weekly"])
  const model = { providerID: "google-agy-acp", modelID: "test-model" }
  assert.equal([...buildQuotaEligibility([model], config.usageSources, [], result).values()][0].status, "limited")
  const legacy = normalizeUsageSnapshot(data, Date.parse(time))
  assert.equal(legacy.status, "ok")
  if (legacy.status === "ok") assert.equal(legacy.snapshot.sources.antigravity, undefined)
  antigravity.windows[0].state = "broken"
  assert.equal(normalizeUsageSnapshot({ ...data, sources: { ...data.sources, antigravity } }, Date.parse(time)).status, "unavailable")
})

test("stale, unauthenticated, and errored sources cannot remain limited", () => {
  const data = snapshot()
  data.sources.go.stale = true
  data.sources.codex.checkedAt = new Date(Date.parse(time) - 6 * 60_000).toISOString()
  data.sources.cursor.authenticated = false
  data.sources.cursor.error = "authentication failed"
  const result = normalizeUsageSnapshot(data, Date.parse(time))

  assert.equal(result.status, "ok")
  if (result.status !== "ok") return
  for (const id of ["go", "codex", "cursor"] as const) {
    assert.equal(result.snapshot.sources[id].availability, "unknown")
    assert.equal(result.snapshot.sources[id].stale, true)
  }
})

test("schema versions and malformed timestamps fail explicitly", () => {
  assert.deepEqual(normalizeUsageSnapshot({ ...snapshot(), schemaVersion: 2 }), {
    status: "unavailable",
    reason: "schema-mismatch",
  })

  const data = snapshot()
  data.sources.go.checkedAt = "not a timestamp"
  assert.deepEqual(normalizeUsageSnapshot(data), {
    status: "unavailable",
    reason: "invalid-snapshot",
    path: "sources.go.checkedAt",
  })
})

function rpcContext(status: (input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>) {
  return {
    rpc: (definition: unknown) => {
      assert.equal((definition as { id: string }).id, USAGE_RPC.id)
      return { status }
    },
  } as unknown as Pick<Context, "rpc">
}

test("reads status with an empty input and abort signal while every source is fresh", async () => {
  let input: unknown
  let signal: AbortSignal | undefined
  const ctx = rpcContext(async (received, options) => {
    input = received
    signal = options?.signal
    return snapshot()
  })

  const result = await readUsageStatus(ctx)
  assert.deepEqual(input, {})
  assert.ok(signal instanceof AbortSignal)
  assert.equal(result.status, "ok")
})

test("a stale source asks for one refresh and keeps the newer reading per source", async () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  const stale = (checkedAt: string) => ({ ...source(), checkedAt })

  const inputs: unknown[] = []
  let call = 0
  const ctx = rpcContext(async (input) => {
    inputs.push(input)
    call += 1
    if (call === 1) {
      return {
        schemaVersion: 1,
        updatedAt: minutesAgo(10),
        sources: { go: stale(minutesAgo(10)), codex: stale(minutesAgo(8)), cursor: stale(minutesAgo(0)) },
        models: { go: {} },
      }
    }
    // The poll refreshed go but lost codex, so the merge must keep the cached codex.
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      sources: { go: stale(minutesAgo(0)), codex: stale(minutesAgo(30)), cursor: stale(minutesAgo(30)) },
      models: { go: {} },
    }
  })

  const result = await readUsageStatus(ctx)
  assert.equal(result.status, "ok")
  if (result.status !== "ok") return
  assert.deepEqual(inputs, [{}, { refresh: true }])
  assert.equal(result.snapshot.sources.go.stale, false, "the refreshed source replaces the stale reading")
  assert.equal(result.snapshot.sources.codex.stale, true, "a source the poll lost keeps the older observation")
})

test("a stale source whose refresh fails keeps the cached snapshot", async () => {
  const old = new Date(Date.now() - 10 * 60_000).toISOString()
  let call = 0
  const ctx = rpcContext(async () => {
    call += 1
    if (call > 1) throw new Error("refresh failed")
    return {
      schemaVersion: 1,
      updatedAt: old,
      sources: { go: { ...source(), checkedAt: old }, codex: { ...source(), checkedAt: old }, cursor: { ...source(), checkedAt: old } },
      models: { go: {} },
    }
  })

  const result = await readUsageStatus(ctx)
  assert.equal(result.status, "ok")
  if (result.status !== "ok") return
  assert.equal(result.snapshot.sources.go.stale, true)
  assert.equal(call, 2)
})

test("an equal-clock refresh cannot degrade a fresh source into stale", async () => {
  // A poll for one stale source re-reports another at the same observation clock,
  // now with an error. The cached fresh, limited reading must survive, and the
  // equal-clock path must still accept a genuine freshness recovery.
  const staleGo = new Date(Date.now() - 10 * 60_000).toISOString()
  let call = 0
  const ctx = rpcContext(async () => {
    call += 1
    if (call === 1) {
      return {
        schemaVersion: 1,
        updatedAt: time,
        sources: { go: { ...source(), checkedAt: staleGo }, codex: source("limited"), cursor: source("unknown") },
        models: { go: {} },
      }
    }
    return {
      schemaVersion: 1,
      updatedAt: time,
      sources: {
        go: { ...source(), checkedAt: staleGo, error: "poll failed" },
        codex: { ...source("limited"), error: "poll failed" },
        cursor: source("unknown"),
      },
      models: { go: {} },
    }
  })

  const result = await readUsageStatus(ctx)
  assert.equal(result.status, "ok")
  if (result.status !== "ok") return
  assert.equal(call, 2)
  assert.equal(result.snapshot.sources.go.stale, true, "the poll's failed observation still wins for its own clock")
  assert.equal(result.snapshot.sources.codex.stale, false, "an equal-clock failure does not replace fresh evidence")
  assert.equal(result.snapshot.sources.codex.availability, "limited", "and the limit stays visible to routing")

  // Equal clock, but the newer reading is the healthy one: recovery is accepted.
  let recovery = 0
  const recovering = rpcContext(async () => {
    recovery += 1
    return recovery === 1
      ? {
        schemaVersion: 1,
        updatedAt: time,
        sources: { go: { ...source(), checkedAt: staleGo }, codex: { ...source("limited"), error: "poll failed" }, cursor: source("unknown") },
        models: { go: {} },
      }
      : {
        schemaVersion: 1,
        updatedAt: time,
        sources: { go: { ...source(), checkedAt: staleGo }, codex: source("limited"), cursor: source("unknown") },
        models: { go: {} },
      }
  })
  const recovered = await readUsageStatus(recovering)
  assert.equal(recovered.status, "ok")
  if (recovered.status !== "ok") return
  assert.equal(recovered.snapshot.sources.codex.stale, false, "an equal-clock success clears an earlier failure")
  assert.equal(recovered.snapshot.sources.codex.error, null)
})

test("retainUsage accepts a current clockless sign-out, not an old or failed one", () => {
  const at = Date.parse(time)
  const data = snapshot()
  const previous = normalizeUsageSnapshot(data, at)
  const signOut = (updatedAt: number, error: string | null = "credential not found", authenticated = false) => normalizeUsageSnapshot({
    ...data, updatedAt: new Date(updatedAt).toISOString(),
    sources: { ...data.sources, codex: { ...source(), authenticated, checkedAt: null, error, windows: [] } },
  }, at + 3)
  assert.equal(previous.status, "ok")
  if (previous.status !== "ok") return
  for (const next of [signOut(at - 1), signOut(at + 1, "poll failed", true), { status: "unavailable", reason: "rpc-error" } as const]) {
    const result = retainUsage(previous, next, at + 3)
    assert.equal(result.status === "ok" && result.snapshot.sources.codex.availability, "limited")
  }
  const signedOut = retainUsage(previous, signOut(at + 1), at + 3)
  // Receiving the old successful sample again must not undo the sign-out.
  for (const result of [signedOut, retainUsage(signedOut, previous, at + 3)]) {
    assert.equal(result.status, "ok")
    if (result.status !== "ok") return
    assert.equal(result.snapshot.sources.codex.authenticated, false)
    assert.equal(result.snapshot.sources.codex.checkedAt, null)
  }
  const checkedAt = new Date(at + 2).toISOString()
  const signedIn = retainUsage(signedOut, normalizeUsageSnapshot({
    ...data, updatedAt: checkedAt, sources: { ...data.sources, codex: { ...source(), checkedAt } },
  }, at + 3), at + 3)
  assert.equal(signedIn.status === "ok" && signedIn.snapshot.sources.codex.availability, "available")
})

test("a forced refresh accepts a newer clockless sign-out over a fresh limited reading", async () => {
  const data = snapshot()
  data.sources.go.stale = true // Triggers a forced refresh of all sources.
  const refreshed = { ...data, updatedAt: new Date(Date.parse(time) + 1).toISOString(), sources: {
    ...data.sources, codex: { ...source(), authenticated: false, checkedAt: null, windows: [] },
  } }
  const inputs: unknown[] = []
  const result = await readUsageStatus(rpcContext(async (input) => {
    inputs.push(input)
    return inputs.length === 1 ? data : refreshed
  }))
  assert.deepEqual(inputs, [{}, { refresh: true }])
  assert.equal(result.status, "ok")
  if (result.status !== "ok") return
  assert.equal(result.snapshot.sources.codex.authenticated, false)
  assert.equal(result.snapshot.sources.codex.checkedAt, null)
  assert.equal(result.snapshot.sources.codex.availability, "unknown")
})

test("missing RPC and timeout are explicit and bounded", async () => {
  const missing = await readUsageStatus(rpcContext(async () => { throw new Error("not found") }))
  assert.deepEqual(missing, { status: "unavailable", reason: "rpc-error" })

  let signal: AbortSignal | undefined
  const hanging = rpcContext(async (_input, options) => {
    signal = options?.signal
    return new Promise(() => {})
  })
  const timeout = await readUsageStatus(hanging, 5)
  assert.deepEqual(timeout, { status: "unavailable", reason: "timeout" })
  assert.equal(signal?.aborted, true)
})
