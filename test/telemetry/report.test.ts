import assert from "node:assert/strict"
import test from "node:test"
import type { Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/promise/storage"
import { expandPlans, parseConfig } from "../../src/config.ts"
import { projectRetryError, ProviderErrorLedger } from "../../src/telemetry/errors.ts"
import { PluginAttributionLedger } from "../../src/telemetry/attribution.ts"
import { DirectUsageLedger } from "../../src/telemetry/direct-usage.ts"
import { TokenLedger } from "../../src/telemetry/ledger.ts"
import { CompactionLedger } from "../../src/telemetry/compaction.ts"
import { buildQuartermasterReport } from "../../src/telemetry/report.ts"
import { sessionKey } from "../../src/telemetry/session-key.ts"
import type { TokenTelemetryRecord } from "../../src/telemetry/types.ts"
import type { TurnRecord } from "../../src/telemetry/turns.ts"
import { cachedReport, writeReportCache } from "../../src/telemetry/report-cache.ts"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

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

function token(id: string, projectID: string, providerID: string | null, modelID: string | null, input: number | null, at: number): TokenTelemetryRecord {
  return {
    hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
    hostSessionID: `session-${id}`, hostMessageID: `message-${id}`, hostProjectID: projectID,
    parentSessionID: null, hostAgentID: id === "a" || id === "child" ? "reviewer" : null,
    providerID, modelID, variant: null, completedAt: at,
    counts: input === null ? null : { input, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: input === null ? "missing" : "reported",
    partial: false,
  }
}

const retry = (status: number) => ({ sessionID: "session", model: { providerID: "provider-a", id: "model-a" }, error: { status }, attempt: 1 })

test("reports include over 10000 retained rows, yield between pages, and export only safe aggregates", async () => {
  const storage = new MemoryStorage()
  for (let i = 0; i < 10_005; i++) {
    const row = token(`bulk-${i}`, "project-a", "p", "m", 1, 900)
    storage.values.set(`quartermaster:telemetry:v1:${row.hostEventID}`, row as unknown as Schema.Json)
  }
  let yielded = false
  setImmediate(() => { yielded = true })
  const ledger = new TokenLedger(storage, { now: () => 1000 })
  assert.equal((await ledger.list({ projectID: "project-a", limit: 2 })).length, 2)
  const page = await buildQuartermasterReport({ projectID: "project-a", tokenLedger: ledger,
    errorLedger: { list: async () => [] }, attributionLedger: { list: async () => [] },
    budgets: undefined, tokenRates: undefined, now: () => 1000 }, { limit: 100, offset: 0 }, false)
  assert.equal(yielded, true)
  assert.equal(page.totals.records, 10_005)
  assert.equal(page.totals.observedTokens, 60_030)
  assert.equal(page.costs.unpricedTokenPercentage, 100)
  const safe = cachedReport(page)
  assert.equal(JSON.stringify(safe).includes("session-bulk"), false)
  assert.equal(JSON.stringify(safe).includes("hostMessageID"), false)
  await mkdir("artifacts", { recursive: true })
  const directory = await mkdtemp(join("artifacts", "report-cache-test-"))
  try {
    const file = join(directory, "report.json")
    await writeReportCache(file, page)
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), safe)
    await writeReportCache(file, page) // atomic replacement works on Windows too
    const offline = spawnSync(process.execPath, ["src/telemetry/report-cache.ts", file], { encoding: "utf8" })
    assert.equal(offline.status, 0, offline.stderr)
    assert.deepEqual(JSON.parse(offline.stdout), safe)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("report is project-scoped, bounded, unknown-aware, and rereads ledgers", async () => {
  const storage = new MemoryStorage()
  const tokenLedger = new TokenLedger(storage, { now: () => 1_000 })
  const errorLedger = new ProviderErrorLedger(storage, () => 1_000)
  const attributionLedger = new PluginAttributionLedger(storage, () => 1_000)
  await tokenLedger.ingest(token("a", "project-a", "provider-a", "model-a", 10, 900))
  await tokenLedger.ingest(token("b", "project-a", null, null, null, 950))
  await tokenLedger.ingest(token("child", "project-a", "provider-a", "model-a", 4, 925))
  await tokenLedger.ingest(token("other", "project-b", "provider-b", "model-b", 900, 975))
  await attributionLedger.claim("project-a", "plugin-a", "Plugin A", ["session-a", "session-child"])
  await attributionLedger.claim("project-a", "plugin-a", "Plugin A", ["session-a"])
  await attributionLedger.claim("project-a", "plugin-b", "Plugin B", ["session-b"])
  await attributionLedger.claim("project-a", "plugin-c", "Plugin C", ["session-b"])
  await attributionLedger.claim("project-a", "plugin-a", "Plugin A", ["session-other"])
  await attributionLedger.claim("project-a", "unmatched-plugin", "Unmatched", ["unused-session"])
  await errorLedger.ingest(projectRetryError(retry(429), "error-a", 960, "project-a")!)
  await errorLedger.ingest(projectRetryError(retry(503), "error-b", 970, "project-b")!)
  await errorLedger.ingest(projectRetryError(retry(429), "error-unknown", 980)!)
  const config = parseConfig({
    plans: { p: ["provider-a/model-a"] },
    tokenRates: [{ providerID: "provider-a", modelID: "model-a", inputPerMillion: 0.5, outputPerMillion: 1.5, currency: "USD", source: "test fixture", asOf: 800 }],
    budgets: [
      { id: "project-cap", dimension: "project", limitTokens: 10, windowMs: 10_000 },
      { id: "plugin-cap", dimension: "plugin", target: "plugin-a", limitTokens: 10, windowMs: 10_000 },
      { id: "provider-cap", dimension: "provider", target: "provider-b", limitTokens: 10, windowMs: 10_000 },
      { id: "model-cap", dimension: "model", target: "provider-b/model-b", limitTokens: 10, windowMs: 10_000 },
    ],
  })
  const deps = { projectID: "project-a", tokenLedger, errorLedger, attributionLedger, budgets: config.budgets, tokenRates: config.tokenRates, plans: expandPlans(config), now: () => 1_000 }
  const page = await buildQuartermasterReport(deps, { since: 850, until: 999, limit: 2, offset: 0 }, true)
  assert.equal(page.projectID, "project-a")
  assert.deepEqual(page.totals, {
    records: 4, observedTokens: 929, unknownTokenRecords: 1, partialTokenRecords: 0,
    input: 914, output: 15, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    unknownCacheRecords: 1, cacheQualityComplete: false, cacheHitRate: null, complete: false,
  })
  assert.deepEqual(page.costs, {
    status: "estimated-not-billed", basis: "input-output-cache-per-million", complete: false,
    // Another project's unpriced records are included: the report is cross-project since 5eae69f.
    pricedRecords: 2, pricedTokens: 24, unpricedRecords: 2, unpricedTokens: 905, unknownTokenRecords: 1,
    unpricedTokenPercentage: 97.41657696447793,
    cacheUnpricedRecords: 0, hostReported: { currency: "USD", amount: null, records: 0, missingRecords: 4 },
    unpricedModels: [
      { providerID: "provider-b", modelID: "model-b", reason: "no-price", records: 1, tokens: 905, unknownTokenRecords: 0 },
      { providerID: null, modelID: null, reason: "unknown-model", records: 1, tokens: 0, unknownTokenRecords: 1 },
    ],
    currencies: [{
      currency: "USD", estimatedAmount: 0.000022, pricedRecords: 2, pricedTokens: 24, source: "config",
      estimatedCacheReadSavings: 0, cacheSavingsRecords: 0,
      rates: [{ providerID: "provider-a", modelID: "model-a", inputPerMillion: 0.5, outputPerMillion: 1.5, currency: "USD", source: "test fixture", asOf: 800 }],
    }],
  })
  assert.equal(page.freshness.latestObservedAt, 975)
  assert.equal(page.freshness.complete, false)
  assert.equal(page.errors.total, 2)
  assert.equal(page.errors.complete, false)
  assert.equal(page.errors.byClassification["rate-limit"].count, 1)
  const filtered = await buildQuartermasterReport(deps, { limit: 2, offset: 0 }, false, {
    names: new Map(), merge: new Map(), exclude: new Set(["project-b"]), known: new Set(), fallback: null,
  })
  assert.equal(filtered.errors.total, 1)
  assert.equal(page.pluginAttribution.attribution, "self-reported-unverified")
  assert.equal(page.pluginAttribution.verified, false)
  assert.equal(page.pluginAttribution.unknownRecords, 2)
  assert.equal(page.pluginAttribution.ambiguousRecords, 1)
  const counted = {
    partialRecords: 0, input: 14, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    unknownCacheRecords: 0, hostCostUSD: null, hostCostMissing: 2, cacheHitRate: 0,
  }
  assert.deepEqual(page.pluginAttribution.dimensions.items, [{
    pluginID: "plugin-a", pluginName: "Plugin A", attribution: "self-reported-unverified",
    records: 2, observedTokens: 24, unknownTokenRecords: 0, ...counted, apiCosts: null,
  }])
  assert.deepEqual(page.agentAttribution.dimensions.items, [{
    agentID: "reviewer", evidence: "exact-assistant-message", records: 2,
    observedTokens: 24, unknownTokenRecords: 0, ...counted, apiCosts: null,
    sessions: 2, prompts: 0, trackedTokens: 0, lastObservedAt: 925,
    models: [{ providerID: "provider-a", modelID: "model-a", records: 2, observedTokens: 24 }],
  }])
  assert.equal(page.agentAttribution.unknownRecords, 2)
  assert.equal(page.planAttribution.status, "model-match-unique")
  assert.equal(page.planAttribution.evidence, "exact-model-reference")
  assert.equal(page.planAttribution.complete, false)
  assert.equal(page.planAttribution.totalRecords, 4)
  assert.equal(page.planAttribution.unknownRecords, 2)
  assert.equal(page.planAttribution.ambiguousRecords, 0)
  assert.deepEqual(page.planAttribution.dimensions.items, [{
    plan: "p", evidence: "exact-model-reference", records: 2, observedTokens: 24, unknownTokenRecords: 0, ...counted,
  }])
  assert.equal(page.dimensions.nextOffset, 2)
  assert.equal(page.budgets[0].remainingTokens, null)
  assert.equal(page.budgets[0].complete, false)
  assert.equal(page.budgets[1].observedTokens, 0)
  assert.equal(page.budgets[1].unknownRecords, 3)
  assert.deepEqual(page.budgets.slice(2).map(({ observedTokens, limitReached }) => [observedTokens, limitReached]), [[0, false], [0, false]])
  assert.equal(page.refresh, "reread")
  const next = await buildQuartermasterReport(deps, { limit: 2, offset: page.dimensions.nextOffset! }, false)
  assert.equal(next.dimensions.offset, 2)
  assert.equal(next.totals.records, 4)
  assert.equal(next.refresh, "not-requested")
  // Cross-project since 5eae69f: other projects' rows are grouped and listed by project ID.
  assert.equal(JSON.stringify(page).includes("project-b"), true)
  assert.equal(JSON.stringify(page).includes("error-unknown"), false)
  assert.equal(JSON.stringify(page).includes("session-a"), false)
  assert.equal(JSON.stringify(page).includes("message-a"), false)
  // Cross-project: the selected project does not narrow the report.
  const projectB = await buildQuartermasterReport({ ...deps, projectID: "project-b" }, { limit: 2, offset: 0 }, false)
  assert.deepEqual(projectB.totals, next.totals)
})

test("report budgets count unresolved-project rows as unknown and exclude other projects", async () => {
  const storage = new MemoryStorage()
  const ledger = new TokenLedger(storage, { now: () => 3_000 })
  await ledger.ingest(token("current", "project-a", "provider-a", "model-a", 10, 900))
  await ledger.ingest({ ...token("unresolved", "project-a", "provider-a", "model-a", 100, 950), hostProjectID: null })
  await ledger.ingest(token("other", "project-b", "provider-a", "model-a", 1_000, 960))
  const config = parseConfig({
    budgets: [
      { id: "project", dimension: "project", limitTokens: 1_000, windowMs: 10_000 },
      { id: "provider", dimension: "provider", target: "provider-a", limitTokens: 1_000, windowMs: 10_000 },
      { id: "model", dimension: "model", target: "provider-a/model-a", limitTokens: 1_000, windowMs: 10_000 },
    ],
  })
  const page = await buildQuartermasterReport({
    projectID: "project-a", tokenLedger: ledger,
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    budgets: config.budgets, tokenRates: config.tokenRates, now: () => 3_000,
  }, { limit: 10, offset: 0 }, false)
  assert.deepEqual(
    page.budgets.map(({ id, observedTokens, unknownRecords }) => [id, observedTokens, unknownRecords]),
    [["project", 15, 1], ["provider", 15, 1], ["model", 15, 1]],
  )
})

const turn = (sessionID: string, inboxID: string, deliveredAt: number, agentID: string | null, parentSessionID: string | null = null, projectID = "project-a"): TurnRecord =>
  ({ sessionID, inboxID, deliveredAt, agentID, parentSessionID, projectID })

test("sessions and agentAttribution count delivered turns; trackedTokens follow the latest preceding in-range turn", async () => {
  type Row = (id: string, sessionID: string, parent: string | null, at: number, agent?: string) => TokenTelemetryRecord
  const row: Row = (id, sessionID, parent, at, agent = "build") => ({
    hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
    hostSessionID: sessionID, hostMessageID: `message-${id}`, hostProjectID: "project-a",
    parentSessionID: parent, hostAgentID: agent, providerID: "provider-a", modelID: "model-a", variant: null,
    completedAt: at, counts: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported", partial: false,
  })
  // Root: one step before its first turn (100 < 150) and one after. Child (reused): two turns, one step after.
  const records = [
    row("r-old", "session-root", null, 100),
    row("r-new", "session-root", null, 200),
    row("c-new", "session-child", "session-root", 200),
  ]
  const turns = [
    turn("session-root", "i1", 150, "build"), turn("session-root", "i2", 160, "build"), turn("session-root", "i3", 170, "build"),
    turn("session-child", "c1", 150, "build", "session-root"), turn("session-child", "c2", 160, "build", "session-root"),
  ]
  const win = (sessionID: string, prompts?: number, promptsSince?: number) => ({
    projectID: "project-a", sessionID, observedAt: 250, user: 1, assistant: 1, tool: 1, other: 1,
    ...(prompts === undefined ? {} : { prompts }),
    ...(promptsSince === undefined ? {} : { promptsSince }),
  })
  const build = (turnRows: TurnRecord[] | undefined, windows: ReturnType<typeof win>[] = []) => buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: { list: async () => records, listRollups: async () => [] },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    windowLedger: { list: async () => windows },
    ...(turnRows ? { turnLedger: { list: async () => turnRows } } : {}),
    budgets: [], tokenRates: [], now: () => 300,
  }, { limit: 10, offset: 0 }, false)
  // Legacy window prompts and promptsSince never feed the delivered-turn figures.
  const page = await build(turns, [win("session-root", 99, 150), win("session-child", 99, 150)])
  const session = page.sessions.items[0]
  const build1 = page.agentAttribution.dimensions.items.find((item) => item.agentID === "build")
  assert.equal(session.observedTokens, 45)
  assert.equal(session.prompts, 3)
  assert.equal(session.trackedTokens, 15)
  assert.equal(build1?.observedTokens, 45)
  assert.equal(build1?.trackedTokens, 30)
  assert.equal(build1?.prompts, 5)
  const legacy = await build(undefined, [win("session-root", 3, 150), win("session-child", 2, 150)])
  assert.equal(legacy.sessions.items[0].prompts, 0)
  assert.equal(legacy.sessions.items[0].observedTokens, 45)
  assert.equal(legacy.sessions.items[0].trackedTokens, 0)
  const legacyAgent = legacy.agentAttribution.dimensions.items.find((item) => item.agentID === "build")
  assert.equal(legacyAgent?.prompts, 0)
  assert.equal(legacyAgent?.trackedTokens, 0)
})

test("a turn-only child counts on its parent's session row; a null-agent turn counts there but is never guessed", async () => {
  const row = (id: string, sessionID: string, at: number, agent: string): TokenTelemetryRecord => ({
    hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
    hostSessionID: sessionID, hostMessageID: `message-${id}`, hostProjectID: "project-a",
    parentSessionID: null, hostAgentID: agent, providerID: "provider-a", modelID: "model-a", variant: null,
    completedAt: at, counts: { input: 10, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported", partial: false,
  })
  // The root has usage; the child was reused for two prompts and produced no step in range.
  const records = [row("root-step", "root", 200, "build")]
  const turns = [
    turn("root", "r", 150, "build"),
    turn("child", "c1", 160, "explorer", "root"),
    turn("child", "c2", 170, null, "root"), // in-flight prompt, no agent name on the session
  ]
  const page = await buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: { list: async () => records, listRollups: async () => [] },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    turnLedger: { list: async () => turns },
    budgets: [], tokenRates: [], now: () => 300,
  }, { limit: 10, offset: 0 }, false)
  assert.equal(page.sessions.items.length, 1, "the child adds no usage row; it joins the root's")
  const session = page.sessions.items[0]
  assert.equal(session.prompts, 1, "dispatch prompts are not user turns on the root")
  assert.equal(session.sessions, 2, "the turn-only child is a member of the root")
  assert.equal(session.observedTokens, 10, "top-level totals are unchanged")
  assert.equal(session.trackedTokens, 10, "the root step follows its own turn")
  const agents = new Map(page.agentAttribution.dimensions.items.map((item) => [item.agentID, item]))
  assert.equal(agents.get("build")?.prompts, 1)
  assert.equal(agents.get("build")?.trackedTokens, 10)
  // Agent rows stay usage-driven: the child spent no tokens, so it has no row to
  // carry its turns, and its null-agent turn is never guessed onto another agent.
  assert.equal(agents.has("explorer"), false)
  assert.equal(agents.size, 1)
  assert.equal(page.totals.observedTokens, 10)
})

test("an archived lifetime slice resolves a null-agent delivered turn", async () => {
  const archived = {
    projectID: "project-a", hostSessionID: "session-old", parentSessionID: null,
    agentID: "build", providerID: "provider-a", modelID: "model-a", variant: null,
    records: 1, observedTokens: 10, unknownTokenRecords: 0, partialRecords: 0,
    input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    unknownCacheRecords: 0, hostCostUSD: 0, hostCostMissing: 1,
  }
  const build = (turns: TurnRecord[]) => buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: {
      list: async () => [],
      listRollups: async () => [],
      listLifetime: async () => [archived],
    },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    turnLedger: { list: async () => turns },
    budgets: [],
    tokenRates: [],
    now: () => 300,
  }, { limit: 10, offset: 0 }, false)
  const unnamed = turn("session-old", "i1", 150, null)
  const page = await build([unnamed])
  assert.equal(page.agentAttribution.dimensions.items[0]?.prompts, 1)
  const conflict = await build([turn("session-old", "i0", 100, "reviewer"), unnamed])
  const agent = conflict.agentAttribution.dimensions.items[0]
  assert.equal(agent?.agentID, "build")
  assert.equal(agent?.observedTokens, 10)
  assert.equal(agent?.prompts, 0, "a different named delivery vetoes inference from the archive")
})

test("delivered turns honor range, excluded projects, multi-agent null turns and out-of-range cohort boundaries", async () => {
  const row = (id: string, sessionID: string, at: number, agent: string | null, projectID = "project-a"): TokenTelemetryRecord => ({
    hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
    hostSessionID: sessionID, hostMessageID: `message-${id}`, hostProjectID: projectID,
    parentSessionID: null, hostAgentID: agent, providerID: "provider-a", modelID: "model-a", variant: null,
    completedAt: at, counts: { input: 10, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported", partial: false,
  })
  const records = [
    row("pre", "s1", 50, "build"), // before the first turn
    row("early", "s1", 120, "build"), // in range, but the latest turn (100) is before the range
    row("mid", "s1", 250, "build"), // follows the in-range turn at 200
    row("other", "s1", 300, "build"), // latest turn (280) belongs to another agent
    row("late", "s1", 450, "build"), // out of range
    row("m1", "multi", 250, "build"), row("m2", "multi", 260, "plan"), // null-agent turn, two agents
    row("solo", "single", 250, "plan"), // null-agent turn, one agent
    row("drop", "excluded", 250, "build", "project-x"),
  ]
  const turns = [
    turn("s1", "a", 100, "build"), turn("s1", "b", 200, "build"), turn("s1", "d", 280, "plan"), turn("s1", "c", 400, "build"),
    turn("multi", "m", 200, null), turn("single", "n", 200, null),
    turn("excluded", "x", 200, "build", null, "project-x"),
  ]
  const page = await buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: { list: async () => records, listRollups: async () => [] },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    turnLedger: { list: async () => turns },
    budgets: [], tokenRates: [], now: () => 600,
  }, { since: 110, until: 350, limit: 10, offset: 0 }, false, {
    names: new Map(), merge: new Map(), exclude: new Set(["project-x"]), known: new Set(), fallback: null,
  })
  const agents = new Map(page.agentAttribution.dimensions.items.map((item) => [item.agentID, item]))
  // build: turn b only (a is before the range, c after; the null multi-agent turn and excluded project are out).
  assert.equal(agents.get("build")?.prompts, 1)
  assert.equal(agents.get("build")?.observedTokens, 40) // early, mid, other, m1
  // Only mid is tracked: early follows an out-of-range turn, other follows another agent's turn, m1 follows an ambiguous one.
  assert.equal(agents.get("build")?.trackedTokens, 10)
  // plan: its own turn d plus the single-agent null turn n, which resolves to plan.
  assert.equal(agents.get("plan")?.prompts, 2)
  assert.equal(agents.get("plan")?.observedTokens, 20)
  assert.equal(agents.get("plan")?.trackedTokens, 10) // solo only; m2 follows the ambiguous multi-agent turn
  assert.equal(agents.has("excluded"), false)
})

test("agent model rows expose trackedTokens in the agent's tracked cohort, omitted when unmeasured", async () => {
  const row = (id: string, sessionID: string, modelID: string, at: number, input: number | null, agent = "build"): TokenTelemetryRecord => ({
    hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
    hostSessionID: sessionID, hostMessageID: `message-${id}`, hostProjectID: "project-a",
    parentSessionID: null, hostAgentID: agent, providerID: "provider-a", modelID, variant: null,
    completedAt: at, counts: input === null ? null : { input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: input === null ? "missing" : "reported", partial: false,
  })
  const records = [
    row("a-old", "s1", "model-a", 100, 7), // before the first turn: observed, not tracked
    row("a-new", "s1", "model-a", 200, 10),
    row("b-new", "s1", "model-b", 210, 30),
    row("b-zero", "s1", "model-b", 220, 0), // measured zero in cohort
    row("c-old", "s1", "model-c", 100, 5), // model only seen before tracking
    row("d-unknown", "s1", "model-d", 230, null), // unknown tokens in cohort
    row("e-legacy", "s2", "model-e", 200, 9), // session with no delivered turn (legacy)
    row("z-out", "s1", "model-a", 900, 1000), // outside the requested range
  ]
  const turns = [turn("s1", "t1", 150, "build"), turn("s1", "t2", 160, "build"), turn("s1", "t3", 170, "build"), turn("s1", "t4", 180, "build")]
  const build = (rows: TokenTelemetryRecord[]) => buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: { list: async () => rows.filter((r) => r.completedAt <= 500), listRollups: async () => [] },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    turnLedger: { list: async () => turns },
    budgets: [], tokenRates: [], now: () => 300,
  }, { until: 500, limit: 10, offset: 0 }, false)
  const page = await build(records)
  const agent = page.agentAttribution.dimensions.items.find((item) => item.agentID === "build")!
  assert.equal(agent.prompts, 4)
  assert.equal(agent.observedTokens, 7 + 10 + 30 + 0 + 5 + 9)
  assert.equal(agent.trackedTokens, 40)
  const byModel = new Map(agent.models.map((m) => [m.modelID, m]))
  assert.equal(byModel.get("model-a")?.observedTokens, 17)
  assert.equal(byModel.get("model-a")?.trackedTokens, 10) // out-of-range 1000 and pre-turn 7 ignored
  assert.equal(byModel.get("model-b")?.trackedTokens, 30)
  assert.equal(byModel.get("model-c")?.trackedTokens, undefined) // missing, not zero
  assert.equal("trackedTokens" in byModel.get("model-c")!, false)
  assert.equal("trackedTokens" in byModel.get("model-d")!, false) // unknown tokens, not measured
  assert.equal("trackedTokens" in byModel.get("model-e")!, false) // session with no delivered turn
  // Models share the agent's one denominator and sum to the agent's trackedTokens.
  const sum = agent.models.reduce((total, m) => total + (m.trackedTokens ?? 0), 0)
  assert.equal(sum, agent.trackedTokens)
  assert.equal(page.totals.observedTokens, agent.observedTokens)
  // A model whose only tracked record is a measured zero reports 0, not omitted.
  const zeroOnly = await build([row("only-zero", "s1", "model-z", 220, 0)])
  assert.equal(zeroOnly.agentAttribution.dimensions.items[0].models[0].trackedTokens, 0)
})


test("sessions roll child sessions into their root and report context occupancy", async () => {
  const row = (
    hostEventID: string, hostSessionID: string, parentSessionID: string | null,
    completedAt: number, input: number, output: number,
  ): TokenTelemetryRecord => ({
    hostContractVersion: "2.0.18", hostEventID, sourceEvent: "session.step.ended",
    hostSessionID, hostMessageID: `message-${hostEventID}`, hostProjectID: "project-a",
    parentSessionID, hostAgentID: null, providerID: "provider-a", modelID: "model-a", variant: null,
    completedAt, counts: { input, output, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported", partial: false,
  })
  const records = [
    { ...row("root-step", "session-root", null, 100, 80, 20), hostAgentID: "build",
      counts: { input: 80, output: 20, cacheRead: 10, cacheWrite: 30, reasoning: 0 } },
    { ...row("child-step", "session-child", "session-root", 200, 50, 10), hostAgentID: "explorer" },
  ]
  const build = (since?: number) => buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: { list: async () => records, listRollups: async () => [] },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    budgets: [],
    tokenRates: [],
    catalog: async () => ({ prices: new Map(), contextLimits: new Map([["provider-a/model-a", 1_000]]) }),
    now: () => 300,
  }, { since, limit: 10, offset: 0 }, false)

  const page = await build()
  assert.equal(page.sessions.total, 1)
  const [session] = page.sessions.items
  assert.equal(session.sessionKey.length, 12)
  assert.equal(session.sessions, 2)
  assert.equal(session.messages, 2)
  assert.equal(session.records, 2)
  assert.equal(session.observedTokens, 200)
  assert.equal(session.lastInputTokens, 120)
  assert.equal(session.contextLimit, 1_000)
  assert.equal(session.contextPercent, 12)
  assert.equal(session.childTokenShare, 60 / 200)
  assert.equal(session.childHostCostShare, null)
  assert.equal(session.cacheHitRate, 10 / 170)
  assert.equal(session.agentID, "build")
  assert.deepEqual(session.agentIDs, ["build", "explorer"])
  assert.equal(session.cacheQualityComplete, true)
  const serialized = JSON.stringify(page)
  assert.equal(serialized.includes("session-root"), false)
  assert.equal(serialized.includes("message-root-step"), false)
  const [childOnly] = (await build(150)).sessions.items
  assert.equal(childOnly.sessionKey, session.sessionKey, "range changes totals, not ancestry")
  assert.equal(childOnly.observedTokens, 60)
  assert.equal(childOnly.contextPercent, null)
})

test("sessions rank by observed tokens first, then host cost, and report cache quality and child share", async () => {
  const step = (
    hostEventID: string, hostSessionID: string, parentSessionID: string | null,
    completedAt: number, input: number, output: number, cacheRead: number, cacheWrite: number,
    hostCostUSD?: number, partial = false,
  ): TokenTelemetryRecord => ({
    hostContractVersion: "2.0.18", hostEventID, sourceEvent: "session.step.ended",
    hostSessionID, hostMessageID: `message-${hostEventID}`, hostProjectID: "project-a",
    parentSessionID, hostAgentID: null, providerID: "provider-a", modelID: "model-a", variant: null,
    completedAt, counts: { input, output, reasoning: 0, cacheRead, cacheWrite },
    usageStatus: "reported", partial, ...(hostCostUSD === undefined ? {} : { hostCostUSD }),
  })
  const page = await buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: { list: async () => [
      step("cheap", "cheap-root", null, 50, 1000, 0, 0, 0, 0.1),
      step("before", "pricey", null, 100, 10, 0, 0, 10, 2),
      step("same-time", "pricey", null, 150, 0, 0, 0, 7, 0),
      step("rebuild", "pricey", null, 200, 0, 10, 30, 40, 0.5),
      step("later", "pricey", null, 250, 0, 0, 0, 5, 0),
      step("child", "child-of-pricey", "pricey", 300, 20, 0, 60, 0, 1.5),
      step("gap", "gap-root", null, 400, 5000, 0, 0, 0),
      step("fuzzy", "fuzzy-root", null, 80, 4, 1, 3, 1, 0.01, true),
      // Three roots tied at 7 tokens: the tie breaks on a fully priced host cost (higher first), and an unpriced root sorts last.
      step("tie-low", "tie-low-root", null, 60, 7, 0, 0, 0, 1),
      step("tie-high", "tie-high-root", null, 61, 7, 0, 0, 0, 3),
      step("tie-none", "tie-none-root", null, 62, 7, 0, 0, 0),
    ], listRollups: async () => [] },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    compactionLedger: { list: async () => [{
      hostEventID: "compact-1", projectID: "project-a", sessionKey: sessionKey("pricey"),
      sourceEvent: "session.compaction.ended", reason: "auto", providerID: null, modelID: null,
      variant: null, completedAt: 150, counts: null, usageStatus: "missing", partial: false,
    }] },
    budgets: [],
    tokenRates: [],
    now: () => 500,
  }, { limit: 10, offset: 0 }, false)

  // Observed tokens rank first (src/telemetry/report.ts compareSessionsByHostCost): gap 5000, cheap 1000,
  // pricey 192 (input + output + reasoning + cache read + cache write, child included), fuzzy 9, then the 7-token ties ordered by host cost with the unpriced root last.
  assert.deepEqual(page.sessions.items.map((item) => item.sessionKey), [
    sessionKey("gap-root"), sessionKey("cheap-root"), sessionKey("pricey"), sessionKey("fuzzy-root"),
    sessionKey("tie-high-root"), sessionKey("tie-low-root"), sessionKey("tie-none-root"),
  ])
  const pricey = page.sessions.items[2]
  assert.equal(pricey.hostCostUSD, 4)
  assert.equal(pricey.hostCostMissing, 0)
  assert.equal(pricey.observedTokens, 192)
  assert.equal(pricey.cacheHitRate, 90 / 182)
  assert.equal(pricey.cacheWriteAfterCompaction, 40)
  assert.equal(pricey.cacheWriteOther, 22)
  assert.equal(pricey.cacheQualityComplete, true)
  assert.equal(pricey.childTokenShare, 80 / 192, "child step carries 20 input + 60 cache read of the 192 total")
  assert.equal(pricey.childHostCostShare, 1.5 / 4)
  assert.equal(page.sessions.items[1].hostCostUSD, 0.1)
  assert.equal(page.sessions.items[1].cacheHitRate, 0)
  assert.equal(page.sessions.items[3].cacheHitRate, null)
  assert.equal(page.sessions.items[3].cacheQualityComplete, false)
  assert.equal(page.sessions.items[0].hostCostUSD, null)
  assert.equal(page.sessions.items[0].hostCostMissing, 1)
  assert.equal(page.sessions.items[0].childHostCostShare, null)
  assert.equal(page.sessions.items[4].hostCostUSD, 3)
  assert.equal(page.sessions.items[5].hostCostUSD, 1)
  assert.equal(page.sessions.items[6].hostCostUSD, null)
  const serialized = JSON.stringify(page)
  assert.equal(serialized.includes("pricey"), false)
  assert.equal(serialized.includes("child-of-pricey"), false)
})

test("direct plugin usage stays out of host totals and hides the usage id", async () => {
  const page = await buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: { list: async () => [], listRollups: async () => [] },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    directUsageLedger: { list: async () => [{
      projectID: "project-a", pluginID: "opr", pluginName: "OPR", usageID: "jev-call-secret",
      providerID: "jev", modelID: "review", variant: null, reportedAt: 150, partial: true,
      counts: { input: 1200, output: 80, reasoning: 0, cacheRead: 400, cacheWrite: 0 },
    }] },
    budgets: [],
    tokenRates: [],
    now: () => 300,
  }, { limit: 10, offset: 0 }, false)

  assert.equal(page.totals.observedTokens, 0)
  assert.equal(page.directUsage.records, 1)
  assert.equal(page.directUsage.observedTokens, 1680)
  assert.equal(page.directUsage.dimensions.items[0]?.observedTokens, 1680)
  assert.equal(page.directUsage.partialRecords, 1)
  assert.equal(page.directUsage.verified, false)
  assert.equal(page.directUsage.dimensions.items[0]?.pluginID, "opr")
  assert.deepEqual(page.directUsage.archived, {
    records: 0, observedTokens: 0, unknownTokenRecords: 0, partialRecords: 0,
  })
  assert.equal(JSON.stringify(page).includes("jev-call-secret"), false)
})

test("pruned direct usage stays in its total across all projects and out of host totals, cost, and budgets", async () => {
  const storage = new MemoryStorage()
  const start = 2_000_000_000_000
  let now = start
  const directUsageLedger = new DirectUsageLedger(storage, () => now, 1_000)
  await directUsageLedger.record({
    projectID: "project-a", pluginID: "old-plugin", pluginName: "Old", usageID: "old-secret",
    providerID: "opencode", modelID: "old-model", counts: { input: 100, output: 20 },
  })
  await directUsageLedger.record({
    projectID: "project-b", pluginID: "other", pluginName: "Other", usageID: "other-secret",
    providerID: "opencode", modelID: "other-model", counts: { input: 999, output: 1 },
  })
  now = start + 86_400_000
  await directUsageLedger.record({
    projectID: "project-a", pluginID: "opr", pluginName: "OPR", usageID: "new-secret",
    providerID: "opencode", modelID: "jev",
    counts: { input: 5, output: 5, reasoning: 1, cacheRead: 2, cacheWrite: 3 },
  })
  const config = parseConfig({
    budgets: [{ id: "project-cap", dimension: "project", limitTokens: 10, windowMs: 10_000 }],
    tokenRates: [{ providerID: "opencode", modelID: "jev", inputPerMillion: 1, outputPerMillion: 1, currency: "USD", source: "test fixture", asOf: 800 }],
  })
  const deps = {
    projectID: "project-a",
    tokenLedger: new TokenLedger(storage, { now: () => now }),
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    directUsageLedger,
    budgets: config.budgets,
    tokenRates: config.tokenRates,
    now: () => now,
  }
  const page = await buildQuartermasterReport(deps, { limit: 10, offset: 0 }, false)

  assert.equal(page.totals.records, 0)
  assert.equal(page.totals.observedTokens, 0)
  assert.equal(page.archived.records, 0)
  assert.equal(page.costs.pricedRecords, 0)
  assert.equal(page.costs.pricedTokens, 0)
  assert.equal(page.budgets[0].observedTokens, 0)
  assert.equal(page.budgets[0].limitReached, false)
  assert.equal(page.directUsage.records, 3)
  assert.equal(page.directUsage.observedTokens, 1136)
  assert.equal(page.directUsage.input, 1104)
  assert.equal(page.directUsage.output, 26)
  assert.equal(page.directUsage.reasoning, 1)
  assert.equal(page.directUsage.cacheRead, 2)
  assert.equal(page.directUsage.cacheWrite, 3)
  assert.equal(page.directUsage.partialRecords, 2)
  assert.deepEqual(page.directUsage.archived, {
    records: 2, observedTokens: 1120, unknownTokenRecords: 0, partialRecords: 2,
  })
  assert.equal(page.directUsage.dimensions.items.length, 3)
  assert.equal(page.directUsage.dimensions.items[0]?.pluginID, "other")
  assert.equal(page.directUsage.dimensions.items[0]?.modelID, "other-model")
  assert.equal(page.directUsage.dimensions.items[0]?.records, 1)
  assert.equal(page.directUsage.dimensions.items[0]?.observedTokens, 1000)
  assert.equal(page.directUsage.dimensions.items[0]?.cacheHitRate, null)
  assert.equal(page.directUsage.dimensions.items[1]?.pluginID, "old-plugin")
  assert.equal(page.directUsage.dimensions.items[1]?.modelID, "old-model")
  assert.equal(page.directUsage.dimensions.items[1]?.records, 1)
  assert.equal(page.directUsage.dimensions.items[1]?.observedTokens, 120)
  assert.equal(page.directUsage.dimensions.items[1]?.cacheHitRate, null)
  assert.equal(page.directUsage.dimensions.items[2]?.pluginID, "opr")
  assert.equal(page.directUsage.dimensions.items[2]?.records, 1)
  assert.equal(page.directUsage.dimensions.items[2]?.observedTokens, 16)
  assert.equal(page.directUsage.dimensions.items[2]?.cacheHitRate, 2 / 10)
  const serialized = JSON.stringify(page)
  assert.equal(serialized.includes("old-secret"), false)
  assert.equal(serialized.includes("new-secret"), false)
  assert.equal(serialized.includes("old-plugin"), true)
  assert.equal(serialized.includes("other-secret"), false)
  assert.equal(serialized.includes("other-model"), true)
})

test("compaction stays beside its model and out of host totals", async () => {
  const page = await buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: { list: async () => [{
      ...token("step", "project-a", "provider-a", "model-a", 10, 100),
      counts: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 5 },
    }], listRollups: async () => [] },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    compactionLedger: { list: async () => [{
      hostEventID: "cmp-1",
      projectID: "project-a",
      sessionKey: null,
      sourceEvent: "session.compaction.ended" as const,
      reason: "auto" as const,
      providerID: "provider-b",
      modelID: "summarizer",
      variant: null,
      completedAt: 200,
      counts: { input: 800, output: 40, reasoning: 0, cacheRead: 200, cacheWrite: 100 },
      usageStatus: "reported" as const,
      partial: false,
    }, {
      hostEventID: "cmp-2", projectID: "project-a", sessionKey: sessionKey("session-step"),
      sourceEvent: "session.compaction.failed", reason: "auto", providerID: null, modelID: null,
      variant: null, completedAt: 90, counts: null, usageStatus: "missing", partial: false,
    }] },
    budgets: [],
    tokenRates: [],
    catalog: async () => ({ prices: new Map(), contextLimits: new Map([["provider-b/summarizer", 2_000]]) }),
    now: () => 300,
  }, { limit: 10, offset: 0 }, false)

  assert.equal(page.totals.observedTokens, 20)
  assert.equal(page.sessions.items[0]?.cacheWriteAfterCompaction, 0)
  assert.equal(page.sessions.items[0]?.cacheWriteOther, 5)
  assert.equal(page.compaction.includedInTotals, false)
  assert.equal(page.compaction.records, 1)
  assert.equal(page.compaction.observedTokens, 1140)
  assert.equal(page.compaction.failedRecords, 1)
  const [item] = page.compaction.dimensions.items
  assert.equal(item?.modelID, "summarizer")
  assert.equal(item?.lastInputTokens, 1_100)
  assert.equal(item?.contextLimit, 2_000)
  assert.equal(item?.contextPercent, 55)
  assert.equal(page.dimensions.items.some((row) => row.value === "provider-b"), false)
  assert.equal(JSON.stringify(page.costs).includes("1040"), false)
})

function breakdownToken(overrides: Partial<TokenTelemetryRecord> & Pick<TokenTelemetryRecord, "hostEventID">): TokenTelemetryRecord {
  const id = overrides.hostEventID
  const counts = overrides.counts === undefined
    ? { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
    : overrides.counts
  return {
    hostContractVersion: "2.0.18",
    hostEventID: id,
    sourceEvent: overrides.sourceEvent ?? "session.step.ended",
    hostSessionID: overrides.hostSessionID ?? `session-${id}`,
    hostMessageID: overrides.hostMessageID ?? `message-${id}`,
    hostProjectID: overrides.hostProjectID ?? "project-a",
    parentSessionID: overrides.parentSessionID ?? null,
    hostAgentID: overrides.hostAgentID ?? "agent-1",
    providerID: overrides.providerID ?? "provider-a",
    modelID: overrides.modelID ?? "model-a",
    variant: overrides.variant ?? null,
    completedAt: overrides.completedAt ?? 900,
    counts,
    usageStatus: overrides.usageStatus ?? (counts === null ? "missing" : "reported"),
    partial: overrides.partial ?? false,
  }
}

test("report breakdown aggregates flat usage rows for dashboard grouping", async () => {
  const storage = new MemoryStorage()
  const tokenLedger = new TokenLedger(storage, { now: () => 1_000 })
  const errorLedger = new ProviderErrorLedger(storage, () => 1_000)
  const attributionLedger = new PluginAttributionLedger(storage, () => 1_000)
  const deps = {
    projectID: "project-a",
    tokenLedger,
    errorLedger,
    attributionLedger,
    budgets: undefined,
    tokenRates: undefined,
    now: () => 1_000,
  }

  // (a) same agent + model aggregates
  await tokenLedger.ingest(breakdownToken({ hostEventID: "agg-1", hostAgentID: "agent-1", counts: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }))
  await tokenLedger.ingest(breakdownToken({ hostEventID: "agg-2", hostAgentID: "agent-1", counts: { input: 4, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }))

  // (b) second model for same agent
  await tokenLedger.ingest(breakdownToken({ hostEventID: "model-b", hostAgentID: "agent-1", modelID: "model-b", counts: { input: 3, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }))

  // (c) plugin-attributed vs unattributed
  await tokenLedger.ingest(breakdownToken({
    hostEventID: "plugin-row",
    hostSessionID: "session-plugin",
    hostAgentID: "agent-2",
    counts: { input: 7, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  }))
  await tokenLedger.ingest(breakdownToken({
    hostEventID: "no-plugin",
    hostSessionID: "session-none",
    hostAgentID: "agent-2",
    counts: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  }))
  await attributionLedger.claim("project-a", "plugin-x", "Plugin X", ["session-plugin"])

  // (d) missing usage
  await tokenLedger.ingest(breakdownToken({
    hostEventID: "missing",
    hostAgentID: "agent-3",
    counts: null,
    usageStatus: "missing",
  }))

  // (e) cache and reasoning sub-counts
  await tokenLedger.ingest(breakdownToken({
    hostEventID: "cache",
    hostAgentID: "agent-4",
    counts: { input: 2, output: 2, reasoning: 9, cacheRead: 100, cacheWrite: 50 },
  }))

  const report = await buildQuartermasterReport(deps, { limit: 100, offset: 0 }, false)
  assert.equal(report.breakdown.attribution, "self-reported-unverified")
  assert.equal(report.breakdown.complete, false)

  const agg = report.breakdown.items.find((row) => row.agentID === "agent-1" && row.modelID === "model-a")
  assert.ok(agg)
  assert.equal(agg.records, 2)
  assert.equal(agg.observedTokens, 10 + 5 + 4 + 1)
  assert.equal(agg.input, 14)
  assert.equal(agg.output, 6)
  assert.equal(agg.pluginID, null)

  const modelB = report.breakdown.items.filter((row) => row.agentID === "agent-1" && row.modelID === "model-b")
  assert.equal(modelB.length, 1)
  assert.equal(modelB[0].observedTokens, 5)

  const pluginRow = report.breakdown.items.find((row) => row.agentID === "agent-2" && row.pluginID === "plugin-x")
  assert.ok(pluginRow)
  assert.equal(pluginRow.pluginName, "Plugin X")
  assert.equal(pluginRow.observedTokens, 10)

  const bareRow = report.breakdown.items.find((row) => row.agentID === "agent-2" && row.pluginID === null && row.observedTokens === 2)
  assert.ok(bareRow)

  const missingRow = report.breakdown.items.find((row) => row.agentID === "agent-3")
  assert.ok(missingRow)
  assert.equal(missingRow.unknownTokenRecords, 1)
  assert.equal(missingRow.input, 0)
  assert.equal(missingRow.output, 0)
  assert.equal(missingRow.observedTokens, 0)

  const cacheRow = report.breakdown.items.find((row) => row.agentID === "agent-4")
  assert.ok(cacheRow)
  assert.equal(cacheRow.cacheRead, 100)
  assert.equal(cacheRow.cacheWrite, 50)
  assert.equal(cacheRow.reasoning, 9)
  assert.equal(cacheRow.cacheHitRate, 100 / 152)
})

test("pruned host rows keep model, agent, plan, and cache totals", async () => {
  const storage = new MemoryStorage()
  const now = 2_000_000_000_000
  const ledger = new TokenLedger(storage, { now: () => now, retentionMs: 1_000 })
  await ledger.ingest({
    ...token("old", "project-a", "cursor", "grok", 100, now - 5_000),
    hostAgentID: "build",
    variant: "medium",
    counts: { input: 100, output: 20, reasoning: 4, cacheRead: 80, cacheWrite: 20 },
    hostCostUSD: 1.5,
    apiPrice: { recordedAt: now - 5_000, source: "catalog", prices: [{
      tierSize: null, input: 10_000, output: 10_000, cacheRead: 10_000, cacheWrite: 10_000,
    }] },
  })
  await ledger.ingest(token("kept", "project-a", "cursor", "grok", 10, now - 10))
  const config = parseConfig({
    plans: { p: [{ id: "cursor/grok", variant: "medium" }] },
    tokenRates: [{ providerID: "cursor", modelID: "grok", inputPerMillion: 1, outputPerMillion: 1, currency: "USD", source: "test fixture", asOf: 1 }],
  })
  const page = await buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: ledger,
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    budgets: config.budgets,
    tokenRates: config.tokenRates,
    plans: expandPlans(config),
    now: () => now,
  }, { limit: 20, offset: 0 }, false)

  const model = page.dimensions.items.find((item) => item.dimension === "model" && item.value === "cursor/grok")
  assert.ok(model)
  // observedTokens counts all five classes: old 100+20+4+80+20 = 224, kept 15.
  assert.equal(model.observedTokens, 239)
  assert.equal(model.cacheRead, 80)
  assert.equal(model.cacheWrite, 20)
  assert.equal(model.cacheHitRate, 80 / 210)
  assert.equal(model.hostCostUSD, 1.5)
  assert.equal(model.hostCostMissing, 1)
  assert.equal(model.archivedExcludedRecords, 1)
  assert.equal(model.apiCosts?.cacheWrite, 0.2)
  assert.equal(page.apiEquivalent?.archivedUSD, 2.24)
  assert.equal(page.agentAttribution.totalRecords, 2)
  assert.equal(page.agentAttribution.dimensions.items.find((item) => item.agentID === "build")?.observedTokens, 224)
  assert.equal(page.agentAttribution.dimensions.items.find((item) => item.agentID === "build")?.cacheHitRate, 0.4)
  assert.equal(page.planAttribution.totalRecords, 2)
  assert.equal(page.planAttribution.dimensions.items.find((item) => item.plan === "p")?.observedTokens, 224)
  assert.equal(page.sessions.items.reduce((sum, item) => sum + item.observedTokens, 0), 239)
  assert.equal(page.totals.observedTokens, 239)
  assert.equal(page.totals.cacheRead, 80)
  assert.equal(page.totals.cacheHitRate, 80 / 210)
  assert.equal(page.costs.pricedTokens, 15)
  assert.deepEqual(page.costs.hostReported, { currency: "USD", amount: 1.5, records: 1, missingRecords: 1 })
  assert.equal(page.costs.archivedExcludedRecords, 1, "current-rate estimates cannot recover the per-step tier")
  const old = page.sessions.items.find((item) => item.sessionKey === sessionKey("session-old"))!
  assert.equal(old.projectID, "project-a")
  assert.equal(old.agentID, "build")
  assert.equal(old.messages, 0, "a folded slice is not a message")
  assert.equal(old.archivedRecords, 1)
  assert.equal(page.projects.items[0].sessions, 2)
  assert.equal(page.agentAttribution.dimensions.items.find((item) => item.agentID === "build")?.sessions, 1)
  assert.equal(page.pluginAttribution.unknownRecords, 2)
  assert.equal(JSON.stringify(page).includes("session-old"), false)
})

test("a daily count from before slices stays in the headline, and a sliced call stays in its group", async () => {
  const page = await buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: {
      list: async () => [token("kept", "project-a", "cursor", "grok", 10, 100)],
      listRollups: async () => [{
        projectID: "project-a", day: 0, records: 4, observedTokens: 40, unknownTokenRecords: 1, slices: [],
      }],
    },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    directUsageLedger: {
      list: async () => [],
      listRollups: async () => [{
        projectID: "project-a", day: 0, records: 3, observedTokens: 30, unknownTokenRecords: 0,
        partialRecords: 0, input: 20, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, slices: [],
      }, {
        projectID: "project-a", day: 86_400_000, records: 1, observedTokens: 10, unknownTokenRecords: 0,
        partialRecords: 0, input: 4, output: 6, cacheRead: 2, cacheWrite: 3, reasoning: 1,
        slices: [{
          pluginID: "opr", pluginName: "OPR", providerID: "openai", modelID: "gpt-6-luna", variant: "medium",
          records: 1, observedTokens: 10, unknownTokenRecords: 0, partialRecords: 0,
          input: 4, output: 6, cacheRead: 2, cacheWrite: 3, reasoning: 1, unknownCacheRecords: 0,
        }],
      }],
    },
    budgets: [],
    tokenRates: [],
    now: () => 200,
  }, { limit: 20, offset: 0 }, false)

  assert.equal(page.totals.records, 5)
  assert.equal(page.totals.observedTokens, 55)
  assert.equal(page.totals.unknownTokenRecords, 1)
  assert.equal(page.totals.cacheQualityComplete, false)
  assert.equal(page.totals.cacheHitRate, null)
  assert.equal(page.archived.records, 4)
  assert.equal(page.archived.input, 0)
  assert.equal(page.archived.unsplitRecords, 4)
  assert.equal(page.archived.unsplitObservedTokens, 40)
  assert.equal(page.sessions.archivedUnlinkedRecords, 4)
  assert.equal(page.archived.cacheQualityComplete, false)
  assert.equal(page.dimensions.items.find((item) => item.dimension === "model")?.observedTokens, 15)
  assert.equal(page.agentAttribution.totalRecords, 5)
  assert.equal(page.agentAttribution.unknownRecords, 5)
  assert.equal(page.planAttribution.totalRecords, 1)
  assert.equal(page.directUsage.records, 4)
  assert.equal(page.directUsage.observedTokens, 46)
  assert.equal(page.directUsage.dimensions.items.length, 1)
  assert.equal(page.directUsage.dimensions.items[0]?.pluginID, "opr")
  assert.equal(page.directUsage.dimensions.items[0]?.modelID, "gpt-6-luna")
  assert.equal(page.directUsage.dimensions.items[0]?.records, 1)
  assert.equal(page.directUsage.dimensions.items[0]?.cacheHitRate, 2 / 9)
})

test("model rows expose observed completed turnCost with mixed, unpriced, range, and project exclusions", async () => {
  const step = (id: string, providerID: string | null, modelID: string | null, at: number, projectID = "project-a"): TokenTelemetryRecord => ({
    hostContractVersion: "2.0.18", hostEventID: id, sourceEvent: "session.step.ended",
    hostSessionID: "s1", hostMessageID: `m-${id}`, hostProjectID: projectID,
    parentSessionID: null, hostAgentID: "build", providerID, modelID, variant: null,
    completedAt: at, counts: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    usageStatus: "reported", partial: false,
  })
  const completedTurn = (
    inboxID: string,
    completedAt: number,
    completion: NonNullable<TurnRecord["completion"]>,
    projectID: string | null = "project-a",
    parentSessionID: string | null = null,
    sessionID = parentSessionID ? "child-s1" : "s1",
  ): TurnRecord => ({
    sessionID, inboxID, parentSessionID, projectID, agentID: "build", deliveredAt: completedAt - 5, completion,
  })
  const records = [
    step("a1", "openai", "gpt-5", 150),
    step("b1", "anthropic", "claude", 150),
    step("c1", "google", "gemini", 150),
    step("u1", null, null, 150),
    { ...step("child", "openai", "gpt-5", 161), hostSessionID: "child-s1", parentSessionID: "s1" },
  ]
  const turns: TurnRecord[] = [
    // Priced single-model root turns for openai/gpt-5 in range: $0.10 and $0.30 -> avg 0.20, min 0.10, max 0.30.
    completedTurn("t1", 120, { completedAt: 120, models: ["openai/gpt-5"], steps: 2, fullyPriced: true, apiCostUSD: 0.1, hasUnknownModel: false }),
    completedTurn("t2", 180, { completedAt: 180, models: ["openai/gpt-5"], steps: 3, fullyPriced: true, apiCostUSD: 0.3, hasUnknownModel: false }),
    // Child-session turn on the same model -> excluded from turnCost (root turns only).
    completedTurn("t-child", 170, { completedAt: 170, models: ["openai/gpt-5"], steps: 1, fullyPriced: true, apiCostUSD: 50, hasUnknownModel: false }, "project-a", "s1"),
    // A first listener that missed session metadata can leave the parent null.
    completedTurn("t-child-fallback", 172, { completedAt: 172, models: ["openai/gpt-5"], steps: 1, fullyPriced: true, apiCostUSD: 50, hasUnknownModel: false }, "project-a", null, "child-s1"),
    // Unpriced single-model root turn for openai/gpt-5 -> counts in unpricedTurns & turns, excluded from avg/min/max.
    completedTurn("t3", 190, { completedAt: 190, models: ["openai/gpt-5"], steps: 2, fullyPriced: false, apiCostUSD: null, hasUnknownModel: false }),
    // Mixed-model root turn spanning openai/gpt-5 and anthropic/claude -> mixedModelTurns on both, excluded from turns/avg/min/max.
    completedTurn("t4", 195, { completedAt: 195, models: ["anthropic/claude", "openai/gpt-5"], steps: 2, fullyPriced: true, apiCostUSD: 5, hasUnknownModel: false }),
    // Root turn with one named model + one unknown-model step -> excluded from turns, counted in mixedModelTurns.
    completedTurn("t-unk", 196, { completedAt: 196, models: ["openai/gpt-5"], steps: 2, fullyPriced: false, apiCostUSD: null, hasUnknownModel: true }),
    // Out-of-range completed turn (before since=100 and after until=200) -> excluded when ranged.
    completedTurn("t5", 50, { completedAt: 50, models: ["openai/gpt-5"], steps: 1, fullyPriced: true, apiCostUSD: 9, hasUnknownModel: false }),
    completedTurn("t6", 250, { completedAt: 250, models: ["openai/gpt-5"], steps: 1, fullyPriced: true, apiCostUSD: 9, hasUnknownModel: false }),
    // Excluded project turn -> excluded always.
    completedTurn("t7", 150, { completedAt: 150, models: ["openai/gpt-5"], steps: 1, fullyPriced: true, apiCostUSD: 99, hasUnknownModel: false }, "project-x"),
    // Turn for a model with no usage rows -> must not invent an empty 0-record model row.
    completedTurn("t8", 160, { completedAt: 160, models: ["orphan/model"], steps: 1, fullyPriced: true, apiCostUSD: 1, hasUnknownModel: false }),
    // Delivered but uncompleted turn -> ignored.
    { sessionID: "s1", inboxID: "t9", parentSessionID: null, projectID: "project-a", agentID: "build", deliveredAt: 155 },
  ]

  const run = (since?: number, until?: number) => buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: { list: async () => records, listRollups: async () => [] },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    turnLedger: { list: async () => turns },
    budgets: [], tokenRates: [], now: () => 300,
  }, { ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }), limit: 50, offset: 0 }, false, {
    names: new Map(), merge: new Map(), exclude: new Set(["project-x"]), known: new Set(), fallback: null,
  })

  const ranged = await run(100, 200)
  const byModel = new Map(
    ranged.dimensions.items.filter((item) => item.dimension === "model").map((item) => [item.value, item]),
  )
  assert.equal(byModel.has("orphan/model"), false, "never invents empty 0-record model rows")
  assert.equal(byModel.get(null)?.turnCost, undefined, "unattributed model row omits turnCost")
  for (const row of ranged.dimensions.items.filter((item) => item.dimension === "provider")) {
    assert.equal(row.turnCost, undefined, "provider rows omit turnCost")
  }
  const gpt5 = byModel.get("openai/gpt-5")?.turnCost
  assert.ok(gpt5)
  assert.equal(gpt5.basis, "observed-completed-turns-frozen-api-price")
  assert.equal(gpt5.scope, "root-steps-only")
  assert.equal(gpt5.turns, 3)
  assert.equal(gpt5.pricedTurns, 2)
  assert.equal(gpt5.unpricedTurns, 1)
  assert.equal(gpt5.mixedModelTurns, 2)
  assert.ok(Math.abs((gpt5.avgUsd ?? 0) - 0.2) < 1e-12)
  assert.equal(gpt5.minUsd, 0.1)
  assert.equal(gpt5.maxUsd, 0.3)

  assert.deepEqual(byModel.get("anthropic/claude")?.turnCost, {
    basis: "observed-completed-turns-frozen-api-price",
    scope: "root-steps-only",
    turns: 0,
    avgUsd: null,
    minUsd: null,
    maxUsd: null,
    pricedTurns: 0,
    unpricedTurns: 0,
    mixedModelTurns: 1,
  })
  assert.deepEqual(byModel.get("google/gemini")?.turnCost, {
    basis: "observed-completed-turns-frozen-api-price",
    scope: "root-steps-only",
    turns: 0,
    avgUsd: null,
    minUsd: null,
    maxUsd: null,
    pricedTurns: 0,
    unpricedTurns: 0,
    mixedModelTurns: 0,
  })

  // Unfiltered report includes t5 ($9) and t6 ($9), still excludes project-x ($99).
  const allTime = await run()
  const allGpt5 = allTime.dimensions.items.find((item) => item.dimension === "model" && item.value === "openai/gpt-5")?.turnCost
  assert.equal(allGpt5?.pricedTurns, 4)
  assert.equal(allGpt5?.turns, 5)
  assert.equal(allGpt5?.minUsd, 0.1)
  assert.equal(allGpt5?.maxUsd, 9)
  assert.ok(Math.abs((allGpt5?.avgUsd ?? 0) - (0.1 + 0.3 + 9 + 9) / 4) < 1e-12)
})

test("an unscoped compaction read applies the per-project cap to every project", async () => {
  const values = new Map<string, any>()
  const storage = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: any) => { values.set(key, value) },
    remove: async (key: string) => { values.delete(key) },
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...values].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    }),
  }
  const ledger = new CompactionLedger(storage as never, () => 1_000, 10_000, 1)
  for (const [index, projectID] of ["a", "a", "b", "b", null, null].entries()) {
    await ledger.ingest({
      hostEventID: `event-${index}`, projectID, sessionKey: null, sourceEvent: "session.compaction.ended",
      reason: null, providerID: null, modelID: null, variant: null, completedAt: index,
      counts: null, usageStatus: "missing", partial: false,
    })
  }
  assert.equal(values.size, 6, "later writes the same day leave every project over its cap")
  assert.deepEqual((await ledger.list()).map((record) => record.hostEventID), ["event-1", "event-3", "event-5"])
  assert.equal(values.size, 3)
})

test("without a compaction, cache writes count as other and only when in range", async () => {
  const step = (hostEventID: string, hostSessionID: string, completedAt: number, cacheWrite: number): TokenTelemetryRecord => ({
    hostContractVersion: "2.0.18", hostEventID, sourceEvent: "session.step.ended",
    hostSessionID, hostMessageID: `message-${hostEventID}`, hostProjectID: "project-a",
    parentSessionID: null, hostAgentID: null, providerID: "provider-a", modelID: "model-a", variant: null,
    completedAt, counts: { input: 10, output: 1, reasoning: 0, cacheRead: 0, cacheWrite },
    usageStatus: "reported", partial: false,
  })
  const records = [
    step("early", "session-a", 100, 5),
    step("late", "session-a", 300, 40),
    step("outside", "session-b", 100, 70), // Its only write is before the range.
    step("inside", "session-b", 300, 6),
    step("zero", "session-c", 200, 0),
  ]
  const build = (query: { limit: number; offset: number; since?: number }) => buildQuartermasterReport({
    projectID: "project-a",
    tokenLedger: { list: async () => records, listRollups: async () => [] },
    errorLedger: { list: async () => [] },
    attributionLedger: { list: async () => [] },
    // A compaction that names no session cannot split any write.
    compactionLedger: { list: async () => [{
      hostEventID: "compact-null", projectID: "project-a", sessionKey: null, sourceEvent: "session.compaction.ended", reason: "auto",
      providerID: null, modelID: null, variant: null, completedAt: 150, counts: null, usageStatus: "missing", partial: false,
    }] },
    budgets: [], tokenRates: [], now: () => 500,
  }, query, false)
  const split = (page: Awaited<ReturnType<typeof build>>, id: string) => {
    const row = page.sessions.items.find((item) => item.sessionKey === sessionKey(id))!
    return [row.cacheWriteAfterCompaction, row.cacheWriteOther]
  }

  const all = await build({ limit: 10, offset: 0 })
  assert.deepEqual(split(all, "session-a"), [0, 45])
  assert.deepEqual(split(all, "session-b"), [0, 76])
  assert.deepEqual(split(all, "session-c"), [0, 0])

  const ranged = await build({ since: 200, limit: 10, offset: 0 })
  assert.deepEqual(split(ranged, "session-a"), [0, 40])
  assert.deepEqual(split(ranged, "session-b"), [0, 6])
  assert.deepEqual(split(ranged, "session-c"), [0, 0])
})
