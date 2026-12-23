import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import type { Agent } from "@opencode/plugin"
import type { AgentEditor } from "@opencode/plugin/promise/agent"
import type { Context } from "@opencode/plugin/promise/plugin"
import { expandPlan, expandPlans, type ModelRef, type PlanOrder, type QuartermasterConfig } from "./config.ts"
import {
  orderCategory, orderCategoryByPace, orderCategoryByProtectedPace, orderCategoryByWeightedPace,
  orderCategoryByWeightedPriority, compareResetExpiry, preferExpiringBankedResets,
} from "./decision.ts"
import {
  buildQuotaEligibility, quotaClocks, quotaExpiringBankedReset, quotaFreshHeadroom, quotaGroupKey, quotaMonthlyDeficit, quotaPaces, quotaProtectedPaces,
  rememberResetExpiries, type KnownResetExpiries,
} from "./eligibility.ts"
import { classifyAssistantQuotaText, classifyRetryFailure, FailureCooldowns, type FailureReport, type SuccessReport } from "./failures.ts"
import { applyLocalHealth, LocalHealth } from "./local-health.ts"
import { laterDeadline, MAX_STATED_TEXT_RESET_MS, parseRateLimitHeaders, RateLimitObservations, statedResetFromError, statedResetFromText } from "./rate-limit.ts"
import { bucketMembers, RateLimitProbes, type ProbeOutcome } from "./rate-limit-probe.ts"
import { bindExclusive, ExclusiveLeases } from "./exclusive.ts"
import { explainSelection, type SelectionExplanation } from "./explain.ts"
import { AgentPins } from "./pins.ts"
import { RequestEvidenceHistory } from "./request-evidence.ts"
import { adoptProjectQuartermasterOptions, readNativeConfiguration, type ConfigurationReader } from "./project-options.ts"
import { isCandidateEligible, modelKey, resolvePlan, selectAgentModel, selectModel, selectNamedPlan, STICKY_IDLE_MS, type ModelEligibility, type SelectionResult } from "./select.ts"
import { readUsageStatus, retainUsage, type UsageReadResult, type UsageSourceID } from "./usage.ts"
import { QuotaEstimates, freshObservationAt } from "./quota-estimates.ts"
import { QuotaHistory, type QuotaHistoryQuery, type QuotaMeasuredBetween } from "./quota-history.ts"
import { estimateQuotaModelRates } from "./quota-model-rates.ts"
import { peekGoAllowances } from "./go-allowance-catalog.ts"
import { measureSpend, QuotaValueTracker, type QuotaValuePlan } from "./quota-values.ts"
import { readQuotaPriceTable, type PriceTable } from "./telemetry/prices.ts"
import { BankedResetLedger } from "./telemetry/banked-resets.ts"
import { exclusive } from "./telemetry/lock.ts"
import type { TokenBudgetGate, TokenBudgetReason } from "./telemetry/budget-gate.ts"
import { rawLedgerRevision, TokenLedger } from "./telemetry/ledger.ts"
import type { TokenTelemetryRecord } from "./telemetry/types.ts"

const COOLDOWN_STORAGE_KEY = "availability/cooldowns-v1"
const AVAILABILITY_REFRESH_MS = 60_000
// One poll interval: matches the page's dashboard poll, and keeps the project
// configuration read off the per-request routing path.
const PROVENANCE_READ_TTL_MS = 30_000
const AGENT_RELOAD_DEBOUNCE_MS = 25
// Error types safe to repeat in probe diagnostics; any other value is dropped.
const PROBE_ERROR_TYPES = [
  "provider.quota", "provider.auth", "permission.rejected", "provider.free-limit", "provider.rate-limit",
  "provider.invalid-request", "provider.no-route", "provider.invalid-output", "provider.content-filter",
  "provider.unsupported-operation", "provider.unknown", "provider.timeout", "provider.internal",
  "provider.transport", "unknown",
]
const PLUGIN_VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version
// ponytail: sqrt softens the split toward equal (70 vs 30 headroom -> 60/40). Raise
// the exponent toward 1 if headroom should dominate again.
const WEIGHTED_HEADROOM_EXPONENT = 0.5
// ponytail: a 25-point monthly deficit doubles the weight. Raise it if a provider
// behind its monthly schedule should be pushed harder, lower it to be gentler.
const MONTHLY_DEFICIT_FULL_BOOST = 25

type AgentModel = NonNullable<Agent.Info["model"]>
type MutableAgentEditor = Pick<AgentEditor, "get" | "update">

function modelRef(model: { providerID: string; id: string; variant?: string }): ModelRef {
  return {
    providerID: model.providerID,
    modelID: model.id,
    ...(model.variant === undefined ? {} : { variant: model.variant }),
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Weighted-strategy weight: softened headroom, boosted while the provider is
 * behind the monthly reserve line (`quotaMonthlyDeficit`). A missing deficit
 * lookup adds nothing, so a provider with no monthly window keeps its share.
 */
function weightedHeadroom(
  headroom: (model: Pick<ModelRef, "providerID" | "modelID">) => number | undefined,
  deficit: (model: Pick<ModelRef, "providerID" | "modelID">) => number | undefined,
): (model: Pick<ModelRef, "providerID" | "modelID">) => number | undefined {
  return (model) => {
    const room = headroom(model)
    if (room === undefined) return undefined
    const behind = deficit(model) ?? 0
    return room ** WEIGHTED_HEADROOM_EXPONENT * (1 + behind / MONTHLY_DEFICIT_FULL_BOOST)
  }
}

interface SessionModel {
  providerID: string
  id: string
  variant?: string
}

function sessionView(value: unknown): { agent?: string; model?: SessionModel; projectID?: string; directory?: string } {
  const record = value && typeof value === "object" && "data" in value && typeof (value as { data?: unknown }).data === "object"
    ? (value as { data: unknown }).data
    : value
  if (!record || typeof record !== "object") return {}
  const info = record as { agent?: unknown; model?: unknown; projectID?: unknown; directory?: unknown; location?: unknown }
  const agent = typeof info.agent === "string" && info.agent ? info.agent : undefined
  const raw = info.model && typeof info.model === "object" ? info.model as { providerID?: unknown; id?: unknown; variant?: string } : undefined
  const model = raw && typeof raw.providerID === "string" && typeof raw.id === "string"
    ? { providerID: raw.providerID, id: raw.id, ...(typeof raw.variant === "string" ? { variant: raw.variant } : {}) }
    : undefined
  const location = info.location && typeof info.location === "object" ? info.location as { directory?: unknown } : undefined
  const directory = typeof location?.directory === "string" && location.directory
    ? location.directory
    : typeof info.directory === "string" && info.directory ? info.directory : undefined
  return {
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(typeof info.projectID === "string" ? { projectID: info.projectID } : {}),
    ...(directory ? { directory } : {}),
  }
}

function sameDirectory(left: string, right: string) {
  const a = resolve(left), b = resolve(right)
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}

// The host can re-key a project while sessions created under the old ID stay valid.
// The directory is the evidence the project ID stands for, so either one confirms scope.
function sameProject(view: { projectID?: string; directory?: string }, location: { projectID?: string; directory?: string } | undefined) {
  if (!location?.projectID) return true
  if (view.projectID === location.projectID) return true
  return view.directory !== undefined && location.directory !== undefined && sameDirectory(view.directory, location.directory)
}

function diagnosticRead<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([read, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Diagnostic read timed out")), 2_000)
  })]).finally(() => clearTimeout(timer))
}

function sameSessionModel(model: ModelRef, current?: SessionModel) {
  return current?.providerID === model.providerID && current.id === model.modelID && (current.variant ?? "default") === (model.variant ?? "default")
}

function sameModelRef(left: ModelRef, right: ModelRef) {
  return modelKey(left) === modelKey(right) && (left.variant ?? "default") === (right.variant ?? "default")
}

export function applyAgentRouting(
  editor: MutableAgentEditor,
  config: QuartermasterConfig,
  registry: readonly ModelRef[],
  eligibility: ReadonlyMap<string, ModelEligibility>,
  now: number,
  pins: ReadonlyMap<string, ModelRef> = new Map(),
  budgetReasons: readonly TokenBudgetReason[] = [],
  onBudgetWarning?: (agentID: string, selection: ReturnType<typeof selectAgentModel>, reasons: readonly TokenBudgetReason[]) => void,
  orderFor?: (agentID: string) => PlanOrder,
): void {
  for (const agentID of Object.keys(config.agents)) {
    if (!editor.get(agentID)) continue

    const selection = selectAgentModel(
      config,
      agentID,
      registry,
      eligibility,
      now,
      pins.get(agentID),
      undefined,
      orderFor?.(agentID),
    )
    if (budgetReasons.length > 0) onBudgetWarning?.(agentID, selection, budgetReasons)
    if (selection.status !== "selected") continue

    editor.update(agentID, (agent) => {
      agent.model = {
        providerID: selection.model.providerID as AgentModel["providerID"],
        id: selection.model.modelID as AgentModel["id"],
        ...(selection.model.variant === undefined
          ? {}
          : { variant: selection.model.variant as NonNullable<AgentModel["variant"]> }),
      }
    })
  }
}

export async function registerAgentRouting(
  ctx: Pick<Context, "agent" | "model" | "rpc" | "storage"> & Partial<Pick<Context, "session" | "event" | "command" | "app" | "generate">> & {
    location?: { directory?: string; project?: { id?: string } }
  },
  config: QuartermasterConfig,
  usage?: UsageReadResult,
  budgetGate?: TokenBudgetGate,
  readConfiguration: ConfigurationReader = readNativeConfiguration,
  quotaValues?: QuotaValueTracker,
  priceFetch?: typeof fetch,
  /** Test seam: shorten the provenance share without changing the production 30 s. */
  options?: { configurationTtlMs?: number },
) {
  if (
    config.exclusiveModels.length === 0 &&
    config.probeRateLimits.length === 0 &&
    Object.keys(config.plans).length === 0 &&
    Object.keys(config.agents).length === 0 &&
    Object.keys(config.workTypes).length === 0 &&
    Object.keys(config.usageSources).length === 0 &&
    !(ctx.command && ctx.session)
  ) return undefined

  // Forecasts adjust ranking only for window-protection; they never change
  // eligibility or cooldowns.
  const estimates = await QuotaEstimates.load(ctx.storage)
  // Read-only ledger view: one scan per close, and one per status read that
  // misses the open measurement cache.
  // It never ingests, prunes or folds, so it cannot disturb the collector.
  const measuredLedger = new TokenLedger(ctx.storage)
  let quotaPrices: PriceTable | undefined
  const measuredBetween: QuotaMeasuredBetween = async (sourceID, since, through, scanned, windowName) => {
    // A batched read hands over one wider scan; each window keeps its own start.
    const records = scanned === undefined
      ? await measuredLedger.recordsBetween(since, through)
      : scanned.filter((record) => record.completedAt > since && record.completedAt <= through)
    if (records.length === 0) {
      // ponytail: an empty range cannot distinguish an idle span from raw rows
      // removed by retention or a destructive tidy-up, so report a lower bound.
      // Add a ledger tombstone/removal counter if a $0 window must read complete.
      return { usd: 0, pricedRecords: 0, unpricedRecords: 0, partialRecords: 0, cacheIncomplete: false, complete: false, since, through }
    }
    const prices = quotaPrices ?? await readQuotaPriceTable(
      () => ctx.model.list(), Date.now,
      { fetchApiPrices: config.fetchApiPrices, wait: false, ...(priceFetch === undefined ? {} : { fetch: priceFetch }) },
    )
    return { ...measureSpend(records, sourceID, config, prices, windowName), since, through }
  }
  const history = new QuotaHistory(ctx.storage, undefined, measuredBetween,
    (from, through, settling) => measuredLedger.recordsBetween(from, through, { fresh: settling === true }),
    // Adopting project options rewrites `config` in place, so its pricing
    // settings are part of what a cached measurement was computed from.
    { measurementKey: () => JSON.stringify([rawLedgerRevision(), config.usageSources, config.quotaExemptModels, config.tokenRates]) })
  const bankedResetHistory = new BankedResetLedger(ctx.storage)
  // In memory per instance, and only a new usage reading moves it.
  const resetExpiries: KnownResetExpiries = new Map()
  const recordUsage = async (result: UsageReadResult | undefined) => {
    const now = Date.now()
    // Before the first await: routing must not see this reading without its dates.
    rememberResetExpiries(resetExpiries, config.usageSources, result, now)
    try {
      if (result && estimates.observe(result, now)) await estimates.save(ctx.storage)
    } catch {
      console.warn("[quartermaster] quota estimate history unavailable")
    }
    // The archive is separate: losing it must not disturb estimates or routing.
    // Resolve usageSources per read so a reloaded mapping is not stale.
    try {
      const sources = new Set(Object.values(config.usageSources) as UsageSourceID[])
      let plan: QuotaValuePlan | undefined
      if (quotaValues && result) {
        try {
          const prices = await readQuotaPriceTable(
            () => ctx.model.list(), Date.now,
            { fetchApiPrices: config.fetchApiPrices, wait: false, ...(priceFetch === undefined ? {} : { fetch: priceFetch }) },
          )
          quotaPrices = prices
          plan = await quotaValues.prepare(result, now, prices)
        } catch {
          plan = undefined
        }
      }
      await history.record(result, estimates, now, sources, plan)
    } catch {
      console.warn("[quartermaster] quota observation archive unavailable")
    }
    // Banked-reset history is derived from the same snapshot and fails soft:
    // losing it must never disturb estimates, quota history, or routing.
    try {
      const sourceIDs = new Set(Object.values(config.usageSources) as UsageSourceID[])
      await bankedResetHistory.record(result, sourceIDs)
    } catch {
      console.warn("[quartermaster] banked reset history unavailable")
    }
  }
  await recordUsage(usage)

  let registry = (await ctx.model.list()).data.filter((model) => model.enabled).map(modelRef)
  let localHealth = new LocalHealth(config.localEndpoints, config.localHealthTimeoutMs)
  let localHealthOptions = JSON.stringify([config.localEndpoints, config.localHealthTimeoutMs])
  let health = await localHealth.checkAll(registry.map((model) => model.providerID))
  let availabilityCheckedAt = Date.now()
  const instanceID = randomUUID()
  let eligibility = applyLocalHealth(registry,
    buildQuotaEligibility(registry, config.usageSources, config.quotaExemptModels, usage), health)
  const failures = new FailureCooldowns(config.providerCooldownMs, config.sharedRateLimits)
  const rateLimits = new RateLimitObservations()
  failures.restore(await ctx.storage.get(COOLDOWN_STORAGE_KEY), Date.now())
  eligibility = failures.apply(eligibility, registry, Date.now())
  let injectedEligibility: ReadonlyMap<string, ModelEligibility> | undefined
  // Rebuild quota eligibility on every read at the caller's clock: the snapshot's
  // frozen `stale` flag ages out, so a cached map could keep blocking or allowing
  // models after its observation left the freshness window. An injected map still
  // wins. The same `now` must reach the clock, failures and category order so a
  // reload, retry or diagnostic cannot mix two different observations.
  const baseSnapshot = (now = Date.now()) => injectedEligibility ?? applyLocalHealth(
    registry,
    buildQuotaEligibility(registry, config.usageSources, config.quotaExemptModels, usage, now),
    health,
  )
  const pins = await AgentPins.load(config, registry, ctx.storage, ctx.location?.project?.id)
  const leases = new ExclusiveLeases()
  // Read `usage` at call time: refresh() replaces it when quota is re-read, and a
  // decision plan should follow the fresh clock rather than the startup one.
  // The seed is the routing context plus the current one-hour bucket, so the same
  // session/agent/plan repeats an identical weighted draw while independent
  // sessions split by headroom; it is derived on every call, never stored.
  const planOrderFor = (
    context: { sessionID?: string; agentID?: string; planID?: string },
    now = Date.now(),
    currentEligibility?: ReadonlyMap<string, ModelEligibility>,
    busy?: (model: ModelRef) => boolean,
  ): PlanOrder => {
    const bucket = Math.floor(now / STICKY_IDLE_MS)
    const seed = [context.sessionID ?? "", context.agentID ?? "", context.planID ?? "", String(bucket)].join("|")
    // Fail-closed: only apply the opt-in banked-reset preference when
    // enabled and evaluated against the caller's exact eligibility snapshot.
    const registered = config.preferExpiringBankedResets && currentEligibility !== undefined
      ? new Set(registry.map(modelKey))
      : undefined
    const expiringResetAt = registered !== undefined
      ? quotaExpiringBankedReset(config.usageSources, config.quotaExemptModels, usage, now, resetExpiries)
      : undefined
    const eligible = registered !== undefined && currentEligibility !== undefined
      ? (model: ModelRef) => isCandidateEligible(model, registered, currentEligibility, now, busy)
      : undefined
    const order: PlanOrder = (category, providerPriority = config.providerPriority) => {
      // Weight = sqrt(headroom) × (1 + monthlyDeficit / 25): the softened split
      // plus a push toward a provider behind its monthly reserve line.
      const weight = weightedHeadroom(
        quotaFreshHeadroom(config.usageSources, usage, now),
        quotaMonthlyDeficit(config.usageSources, usage, now),
      )
      // Distinct quota families on one provider (antigravity's gemini_* and
      // claude_gpt_*) race independently instead of splitting one provider draw.
      const groupKey = quotaGroupKey(config.usageSources, usage)
      switch (category.pick?.by) {
        case "weighted-pace":
          return orderCategoryByWeightedPace(category, weight, seed, groupKey, providerPriority)
        case "weighted-priority":
          return orderCategoryByWeightedPriority(category, weight, seed, groupKey, providerPriority)
        case "window-protection":
          return orderCategoryByProtectedPace(category, quotaProtectedPaces(config.usageSources, usage, estimates, now), providerPriority)
        case "pace":
          return orderCategoryByPace(category, quotaPaces(config.usageSources, usage, now))
        default:
          return orderCategory(category, quotaClocks(config.usageSources, usage, now))
      }
    }
    return expiringResetAt && eligible
      ? Object.assign(order, {
        promote: (models: readonly ModelRef[]) => preferExpiringBankedResets(models, expiringResetAt, eligible),
      })
      : order
  }
  const busyFor = (sessionID?: string) => (model: ModelRef) =>
    sessionID === undefined ? leases.taken(model) : leases.blocks(sessionID, model)
  const selectedFor = (agentID: string, sessionID?: string) => {
    const now = Date.now()
    const currentEligibility = failures.apply(baseSnapshot(now), registry, now)
    const busy = busyFor(sessionID)
    return selectAgentModel(
      config,
      agentID,
      registry,
      currentEligibility,
      now,
      pins.get(agentID),
      busy,
      planOrderFor({ sessionID, agentID, planID: config.agents[agentID] }, now, currentEligibility, busy),
    )
  }
  const registration = Object.keys(config.agents).length > 0
      ? await ctx.agent.transform((editor) => {
        const now = Date.now()
        const currentEligibility = failures.apply(baseSnapshot(now), registry, now)
        applyAgentRouting(
          editor,
          config,
          registry,
          currentEligibility,
          now,
          pins.snapshot(),
          budgetGate?.reasons(now),
          (agentID, selection, reasons) => console.warn("[quartermaster] token budget advisory", JSON.stringify({ agentID, selection, reasons })),
          (agentID) => planOrderFor({ agentID, planID: config.agents[agentID] }, now, currentEligibility),
        )
      })
    : undefined
  if (registration) {
    try {
      await ctx.agent.reload()
    } catch (error) {
      await registration.dispose()
      throw error
    }
  }

  let reloadPromise: Promise<void> | undefined
  let refreshPromise: Promise<boolean> | undefined

  const fingerprint = (map: ReadonlyMap<string, ModelEligibility>) =>
    JSON.stringify([...map].sort(([a], [b]) => a.localeCompare(b)))

  const boostedFingerprint = (map: ReadonlyMap<string, ModelEligibility>, now: number) => {
    if (!config.preferExpiringBankedResets) return ""
    const registered = new Set(registry.map(modelKey))
    const expiringResetAt = quotaExpiringBankedReset(config.usageSources, config.quotaExemptModels, usage, now, resetExpiries)
    const entries: Array<[string, number | null]> = []
    const seen = new Set<string>()
    for (const planID of Object.values(config.agents)) {
      const plan = Object.hasOwn(config.plans, planID) ? config.plans[planID] : undefined
      if (!plan) continue
      for (const item of plan) {
        if (!("category" in item) || !Object.hasOwn(config.categories, item.category)) continue
        for (const model of config.categories[item.category].models) {
          const key = modelKey(model)
          if (seen.has(key)) continue
          seen.add(key)
          if (!isCandidateEligible(model, registered, map, now)) continue
          const expiresAt = expiringResetAt(model)
          if (expiresAt !== undefined) entries.push([key, expiresAt])
        }
      }
    }
    // Which models are promoted and in what order, not the expiry values: a
    // provider moving a date must not reload unless it reorders.
    const ranks = [...new Set(entries.map(([, expiresAt]) => expiresAt))].sort(compareResetExpiry)
    return entries.length === 0 ? "" : JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b))
      .map(([key, expiresAt]) => [key, ranks.indexOf(expiresAt)]))
  }
  let boostedState = boostedFingerprint(eligibility, Date.now())

  const applyCurrent = async () => {
    const now = Date.now()
    const before = fingerprint(eligibility)
    const beforeBoosted = boostedState
    eligibility = failures.apply(baseSnapshot(now), registry, now)
    boostedState = boostedFingerprint(eligibility, now)
    const changed = retryReload() || before !== fingerprint(eligibility) || beforeBoosted !== boostedState
    if (changed) await requestReload()
    return changed
  }

  // Plugin instances share the storage key, so a save replays only this
  // instance's changes onto what is stored. Writing its own copy back would drop
  // the others' cooldowns and revive ones they cleared.
  const unsaved: Array<(cooldowns: FailureCooldowns) => boolean> = []
  const changeCooldowns = async (change: (cooldowns: FailureCooldowns) => boolean): Promise<boolean> => {
    if (!change(failures)) return false
    unsaved.push(change)
    await exclusive(COOLDOWN_STORAGE_KEY, async () => {
      const changes = [...unsaved]
      if (changes.length === 0) return
      const stored = new FailureCooldowns(config.providerCooldownMs, config.sharedRateLimits)
      stored.restore(await ctx.storage.get(COOLDOWN_STORAGE_KEY), Date.now())
      for (const apply of changes) apply(stored)
      await ctx.storage.set(COOLDOWN_STORAGE_KEY,
        JSON.parse(JSON.stringify({ cooldowns: stored.snapshot(Date.now(), true) })))
      // Only after a successful write: a failed one is retried by the next change.
      unsaved.splice(0, changes.length)
    })
    return true
  }

  let reloadRequested = 0
  let reloadCompleted = 0
  // Retry a rejection on the next refresh, not while an existing pass is active.
  const retryReload = () => !reloadPromise && reloadRequested !== reloadCompleted
  const requestReload = () => {
    if (!registration) return Promise.resolve()
    reloadRequested += 1
    if (reloadPromise) return reloadPromise
    reloadPromise = (async () => {
      try {
        while (reloadCompleted < reloadRequested) {
          await new Promise<void>((resolve) => setTimeout(resolve, AGENT_RELOAD_DEBOUNCE_MS))
          // Coalesce requests before the host call, but not transitions during it.
          const target = reloadRequested
          await ctx.agent.reload()
          reloadCompleted = target
        }
      } finally {
        reloadPromise = undefined
      }
    })()
    return reloadPromise
  }

  const refresh = (nextEligibility?: ReadonlyMap<string, ModelEligibility>, refreshAvailability = true): Promise<boolean> => {
    if (refreshPromise) return refreshPromise
    refreshPromise = (async () => {
      const before = fingerprint(eligibility)
      const beforeBoosted = boostedState
      const nextRegistry = (await ctx.model.list()).data.filter((model) => model.enabled).map(modelRef)
      const registryChanged = registry.length !== nextRegistry.length || registry.some((model) =>
        !nextRegistry.some((candidate) => sameModelRef(model, candidate)),
      )
      registry = nextRegistry
      await pins.setRegistry(registry)
      if (nextEligibility !== undefined) {
        injectedEligibility = nextEligibility
      } else {
        if (refreshAvailability || registryChanged) {
          injectedEligibility = undefined
          if (Object.keys(config.usageSources).length > 0) usage = retainUsage(usage, await readUsageStatus(ctx))
          await recordUsage(usage)
          health = await localHealth.checkAll(registry.map((model) => model.providerID))
        }
      }
      const now = Date.now()
      eligibility = failures.apply(baseSnapshot(now), registry, now)
      boostedState = boostedFingerprint(eligibility, now)
      availabilityCheckedAt = now
      const changed = retryReload() || registryChanged || before !== fingerprint(eligibility) || beforeBoosted !== boostedState
      if (changed) await requestReload()
      return changed
    })().finally(() => {
      refreshPromise = undefined
    })
    return refreshPromise
  }

  const running = new Set<string>()
  const probes = new RateLimitProbes()
  let probeInFlight = false

  // A probe is a separate one-shot generation through the host: it never replays a user turn.
  const probeModel = async (model: ModelRef): Promise<{ outcome: ProbeOutcome; detail?: string }> => {
    const generate = ctx.generate
    if (!generate?.text) return { outcome: "error" }
    probeInFlight = true
    try {
      await generate.text({
        prompt: "Reply with OK.",
        model: {
          id: model.modelID,
          providerID: model.providerID,
          ...(model.variant === undefined ? {} : { variant: model.variant }),
        },
      })
      return { outcome: "success" }
    } catch (error) {
      const failure = classifyRetryFailure(
        error as { type?: unknown; status?: unknown; message?: unknown; response?: unknown },
        model.providerID,
        model.modelID,
      )
      const classification = failure.report?.classification
      const raw = error as { status?: unknown; type?: unknown; message?: unknown }
      // Diagnostics carry only the status (or a known host error type) and our own category:
      // provider error text can name accounts or echo credentials.
      const code = typeof raw.status === "number" && Number.isInteger(raw.status) && raw.status >= 100 && raw.status <= 599
        ? raw.status
        : PROBE_ERROR_TYPES.find((type) => type === raw.type)
      const detail = (category: string) => [code, category].filter((part) => part !== undefined).join(" ")
      // A bare generation is not a chat turn: a free tier can answer it with a quota-shaped
      // 429 that says the caller is not an OpenCode session, while real turns keep working.
      // That is not evidence of an exhausted bucket, so it must not keep one cooled.
      if (typeof raw.message === "string" && /free usage limit|free models work in opencode/i.test(raw.message.slice(0, 160).replace(/\s+/g, " "))) {
        return { outcome: "inconclusive", detail: detail("free-tier-refusal") }
      }
      return {
        outcome: classification === "temporary-rate-limit" || classification === "quota-exhausted" ? "still-limited" : "error",
        detail: detail(classification ?? "unclassified"),
      }
    } finally {
      probeInFlight = false
    }
  }

  const runProbes = async () => {
    try {
      if (config.probeRateLimits.length === 0) return
      if (!ctx.generate?.text) return
      // One probe at a time: overlapping cycles would spend request slots of the same bucket.
      if (probeInFlight) return
      // Never add provider load while a real request is running.
      if (running.size > 0) return
      const now = Date.now()
      const cooldowns = new Map<string, number>()
      for (const entry of failures.knownLimitedModels()) {
        // A provider-stated reset can belong to a longer window than this bucket (a daily cap) or
        // simply be wrong; it must not keep the bucket out of the probe schedule. Bound the floor
        // by one backoff so a cooling bucket is re-tested instead of sitting the whole deadline out.
        const floor = Math.min(entry.until, (entry.occurredAt ?? entry.until) + config.probeMaxBackoffMs)
        cooldowns.set(modelKey({ providerID: entry.providerID, modelID: entry.modelID }), floor)
      }
      const deadlines = new Map<string, number>()
      for (const model of config.probeRateLimits) {
        for (const member of bucketMembers(model, config.sharedRateLimits)) {
          const deadline = rateLimits.deadline(member, now)
          if (deadline !== undefined) deadlines.set(modelKey(member), deadline)
        }
      }
      const targets = probes.select({
        now,
        models: config.probeRateLimits,
        groups: config.sharedRateLimits,
        cooldowns,
        deadlines,
        intervalMs: config.probeIntervalMs,
        maxBackoffMs: config.probeMaxBackoffMs,
        busy: running.size > 0,
      })
      for (const target of targets) {
        if (running.size > 0) return
        const requestedAt = Date.now()
        const result = await probeModel(target)
        probes.record(target, result.outcome, Date.now(), config.sharedRateLimits, result.detail)
        if (result.outcome === "success") {
          // The bucket recovered: drop the cooldown of the model and of its shared group.
          // An inconclusive probe changes nothing: a bare generation is not a chat turn, so its
          // refusal proves neither that the bucket recovered nor that it is still cooling.
          if (await changeCooldowns((cooldowns) => cooldowns.clear(target.providerID, target.modelID, requestedAt))) {
            await applyCurrent()
          }
        }
        // A probe that is still limited is a measurement, not a user request: it never
        // extends a cooldown and never re-cools the shared group. Only a failed request
        // may create or extend a cooldown, so a bucket that is momentarily busy is not
        // punished twice for the same incident.
      }
    } catch {
      console.warn("[quartermaster] rate-limit probe failed")
    }
  }

  const interval = setInterval(() => {
    void refresh()
      .then(() => runProbes())
      .catch(() => console.warn("[quartermaster] availability refresh failed"))
  }, AVAILABILITY_REFRESH_MS)
  interval.unref?.()
  const requestHistory = new RequestEvidenceHistory()
  const compactionRecovery = new Map<string, { agent: string; model: ModelRef }>()
  const failureObservations = new Map<string, { kind: string; attribution: string; occurredAt: number | null; observedAt: number; model?: ModelRef; deadline?: number; outcome: string }>()
  const latestRequestKinds = new Map<string, string>()
  let promptHook: { dispose: () => Promise<void> } | undefined
  let runningHook: { dispose: () => Promise<void> } | undefined
  let retryHook: { dispose: () => Promise<void> } | undefined
  let httpResponseHook: { dispose: () => Promise<void> } | undefined
  const requestKinds = new Map<string, { kind: string; agent: string; model: ModelRef; observedAt: number }>()
  const stepModels = new Map<string, { model: ModelRef; agent?: string }>()
  const quotaTextTurns = new Map<string, Map<string, ModelRef>>()
  const attemptedModels = new Map<string, Set<string>>()
  const lastPrimaryModels = new Map<string, { agent: string; model: ModelRef }>()
  // In-memory only: category stickiness is a routing preference, not durable state.
  const stickyModels = new Map<string, { agent: string; model: ModelRef; lastActiveAt: number }>()
  const stickyFor = (sessionID: string, agentID: string, current?: SessionModel) => {
    const sticky = stickyModels.get(sessionID)
    return sticky && sticky.agent === agentID && current !== undefined && sameSessionModel(sticky.model, current)
      ? { model: sticky.model, lastActiveAt: sticky.lastActiveAt }
      : undefined
  }
  const ownershipScope = encodeURIComponent(ctx.location?.project?.id ?? ctx.location?.directory ?? "runtime")
  const ownershipKey = (sessionID: string) => `routing/ownership-v1/${ownershipScope}/${encodeURIComponent(sessionID)}`
  const clearOwnership = async (sessionID: string) => {
    try {
      await ctx.storage.remove(ownershipKey(sessionID))
    } catch {
      console.warn("[quartermaster] session ownership cleanup failed")
    }
  }
  const commandRegistration = ctx.command && ctx.session
    ? await ctx.command.transform((editor) => {
      editor.add({
        name: "qm-auto",
        description: "Let Quartermaster route this session's bound agent",
        execute: async ({ sessionID }) => {
          const view = sessionView(await ctx.session!.get({ sessionID } as never))
          if (!view.agent || !Object.hasOwn(config.agents, view.agent) || !config.plans[config.agents[view.agent] ?? ""]) {
            throw new Error("Quartermaster automatic routing requires a bound agent with a configured plan")
          }
          await ctx.storage.set(ownershipKey(sessionID), { mode: "automatic", agent: view.agent })
          stickyModels.delete(sessionID)
        },
      })
      editor.add({
        name: "qm-manual",
        description: "Keep this session under the host's model selection",
        execute: async ({ sessionID }) => {
          const view = sessionView(await ctx.session!.get({ sessionID } as never))
          await ctx.storage.set(ownershipKey(sessionID), { mode: "manual", ...(view.agent ? { agent: view.agent } : {}) })
          stickyModels.delete(sessionID)
          leases.releaseReservation(sessionID)
        },
      })
      editor.add({
        name: "qm-status",
        description: "Queue read-only Quartermaster diagnostics for a later turn; diagnoseSession RPC returns immediately",
        execute: async ({ sessionID }) => {
          const report = await diagnoseSession(sessionID)
          await ctx.session!.synthetic({
            sessionID,
            text: JSON.stringify(report, null, 2),
            description: "Quartermaster routing diagnostics (not provider-send proof)",
            delivery: "queue",
            resume: false,
          })
        },
      })
    })
    : undefined
  const exclusiveKeys = new Set(config.exclusiveModels.map((model) => modelKey(model)))

  // Provenance is a loopback round trip: Service.discover() plus one verified
  // configuration read under a 2 s budget. The adopted result is shared until the
  // effective settings file changes (mtime + size, one stat per call, so a write
  // from this process or the gateway is seen at once) or the TTL lapses (which
  // still bounds changes the stat key cannot see, e.g. which file wins).
  const configurationTtlMs = options?.configurationTtlMs ?? PROVENANCE_READ_TTL_MS
  type Adopted = {
    directory: string; at: number; pending: Promise<unknown>
    path?: string | undefined; key?: string | undefined
  }
  let adoptedProject: Adopted | undefined
  let adoptionOutcome: { error?: unknown } | undefined
  let lastSettingsPath: string | undefined
  let statUnusable = false
  // undefined = the stat is unusable here (share falls back to the TTL alone).
  const settingsKey = async (path: string | undefined): Promise<string | undefined> => {
    if (statUnusable) return undefined
    if (path === undefined) return "no-path"
    try {
      const info = await stat(path)
      return `${info.mtimeMs}:${info.size}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "missing"
      statUnusable = true
      console.warn(`[quartermaster] settings file stat unavailable; project options share falls back to a ${configurationTtlMs} ms window`)
      return undefined
    }
  }
  const adoptProjectOptions = async (directory: string): Promise<unknown> => {
    const current = adoptedProject
    if (current?.directory === directory && Date.now() - current.at < configurationTtlMs) {
      const key = await settingsKey(current.path)
      // `current.key` is still undefined while the first read is in flight.
      if (key === undefined || current.key === undefined || key === current.key) return current.pending
    }
    // Stat before the read: a write that lands during it differs from `after`
    // below and keeps the result out of the share instead of hiding the write.
    const before = lastSettingsPath === undefined ? undefined : await settingsKey(lastSettingsPath)
    const entry: Adopted = { directory, at: Date.now(), pending: Promise.resolve() }
    entry.pending = adoptProjectQuartermasterOptions(config, directory, readConfiguration).then(async (loaded) => {
      entry.path = lastSettingsPath = loaded.path
      entry.key = await settingsKey(loaded.path)
      if (before !== undefined && before !== entry.key) entry.at = -Infinity
      adoptionOutcome = {}
      return loaded
    }, (error) => {
      adoptionOutcome = { error }
      // A failed read is not shared: the next request retries it.
      if (adoptedProject === entry) adoptedProject = undefined
      throw error
    })
    adoptedProject = entry
    return entry.pending
  }

  const ensureProjectOptions = async () => {
    if (ctx.location?.directory) {
      await adoptProjectOptions(ctx.location.directory).catch(() => undefined)
      const nextHealthOptions = JSON.stringify([config.localEndpoints, config.localHealthTimeoutMs])
      if (nextHealthOptions !== localHealthOptions) {
        localHealthOptions = nextHealthOptions
        localHealth = new LocalHealth(config.localEndpoints, config.localHealthTimeoutMs)
      }
      failures.setDuration(config.providerCooldownMs)
      failures.setGroups(config.sharedRateLimits)
    }
    await pins.revalidate()
  }

  const choose = (agentID: string, sessionID: string, current?: SessionModel) => {
    const now = Date.now()
    const currentEligibility = failures.apply(baseSnapshot(now), registry, now)
    const busy = busyFor(sessionID)
    return selectAgentModel(
      config,
      agentID,
      registry,
      currentEligibility,
      now,
      pins.get(agentID),
      busy,
      planOrderFor({ sessionID, agentID, planID: config.agents[agentID] }, now, currentEligibility, busy),
      stickyFor(sessionID, agentID, current),
    )
  }

  const diagnoseSession = async (sessionID: string) => {
    let view: ReturnType<typeof sessionView> = {}
    let sessionRead: "ok" | "unavailable" = "ok"
    let ownership: { mode?: unknown; agent?: unknown } | undefined
    let ownershipRead: "ok" | "unavailable" = "ok"
    try {
      view = sessionView(await diagnosticRead(ctx.session!.get({ sessionID } as never, { signal: AbortSignal.timeout(2_000) })))
    } catch {
      sessionRead = "unavailable"
    }
    try {
      ownership = await diagnosticRead(ctx.storage.get(ownershipKey(sessionID))) as typeof ownership
    } catch {
      ownershipRead = "unavailable"
    }
    const projectID = ctx.location?.project?.id
    const scope = projectID && view.projectID
      ? (view.projectID === projectID ? "confirmed-project"
        : view.directory !== undefined && ctx.location?.directory !== undefined && sameDirectory(view.directory, ctx.location.directory) ? "confirmed-directory"
        : "mismatch")
      : "unknown"
    if (scope === "mismatch") view = {}
    const now = Date.now()
    const agentID = view.agent
    const bound = agentID !== undefined && Object.hasOwn(config.agents, agentID)
    const planID = bound ? config.agents[agentID] : undefined
    // One order for both the reported plan and the recommendation: same session,
    // agent, plan, eligibility and hour must produce the same evidence.
    const currentEligibility = failures.apply(baseSnapshot(now), registry, now)
    const peekBusy = (model: ModelRef) => leases.peekBlocks(sessionID, model)
    const order = planOrderFor({ sessionID, agentID, planID }, now, currentEligibility, peekBusy)
    const entries = planID !== undefined && Object.hasOwn(config.plans, planID) ? config.plans[planID] : undefined
    const plan = entries === undefined ? undefined : expandPlan(entries, config.categories, order, config.providerPriority)
    const mode = !agentID ? "unknown" : !bound ? "unbound" : ownershipRead !== "ok" ? "unknown"
      : ownership?.agent === agentID && ownership.mode === "manual" ? "manual" : "automatic"
    // Read the sticky record without refreshing it; diagnostics are not activity, and
    // selectAgentModel applies the idle cutoff.
    const sticky = mode === "automatic" && agentID ? stickyFor(sessionID, agentID, view.model) : undefined
    // Snapshot-only: refresh/select/status can adopt options, persist pins or reload agents.
    const recommendation = explainSelection(plan === undefined
      ? { status: "no-plan", reason: { code: "no-plan" }, skipped: [] }
      : selectAgentModel(
        config, agentID ?? "", registry, currentEligibility, now,
        agentID ? pins.get(agentID) : undefined,
        peekBusy,
        order,
        sticky,
      ))
    const observed = lastPrimaryModels.get(sessionID)
    const failureObservation = failureObservations.get(sessionID)
    const quotaConfigured = Object.keys(config.usageSources).length > 0
    const currentUsage = usage
    return {
      apiVersion: 1,
      plugin: { id: "quartermaster", version: PLUGIN_VERSION },
      runtime: {
        processID: process.pid,
        pluginInstanceID: instanceID,
        host: ctx.app ? { name: ctx.app.name, version: ctx.app.version, channel: ctx.app.channel } : "unknown",
        verifiedAdmissionHost: "OpenCode 2.0.25 and 2.0.26 (isolated fixtures; not an OpenChamber support claim)",
        identityScope: "local handling process and plugin instance; session ID alone is not runtime identity",
      },
      location: { projectID: ctx.location?.project?.id ?? "unknown", directory: ctx.location?.directory ?? "unknown" },
      session: {
        id: sessionID, read: sessionRead, scope, agent: agentID ?? "unknown", mode, ownershipRead,
        model: view.model ? modelRef(view.model) : "unknown",
        binding: !agentID ? "unknown" : !bound ? "unbound" : !plan ? "missing-plan" : "configured",
        plan: planID === undefined ? null : { id: planID, candidates: plan ?? [] },
        activePrimary: scope === "mismatch" ? "unknown" : running.has(sessionID),
      },
      availability: {
        basis: "cached router snapshot; no refresh, polling or option adoption",
        snapshotReadAt: availabilityCheckedAt,
        snapshotAgeMs: Math.max(0, now - availabilityCheckedAt),
        periodicRefreshMs: AVAILABILITY_REFRESH_MS,
        localHealthCacheMs: 5_000,
        localHealth: Object.fromEntries(Object.keys(config.localEndpoints).map((provider) => [provider, health.get(provider) ?? "unknown"])),
        quota: !quotaConfigured ? "unconfigured" : currentUsage?.status ?? "unavailable",
        quotaUpdatedAt: quotaConfigured && currentUsage?.status === "ok" ? currentUsage.snapshot.updatedAt : null,
        sources: !quotaConfigured || currentUsage?.status !== "ok" ? {} : Object.fromEntries(Object.entries(config.usageSources).map(([provider, sourceID]) => {
          const source = currentUsage.snapshot.sources[sourceID as UsageSourceID]
          if (!source) return [provider, { sourceID, checkedAt: null, stale: true, availability: "unknown" }]
          return [provider, { sourceID, checkedAt: source.checkedAt, stale: source.stale || source.checkedAt === null || now < source.checkedAt || now - source.checkedAt > 300_000, availability: source.availability }]
        })),
      },
      recommendation: { ...recommendation, applies: mode === "automatic", note: "Snapshot recommendation only; manual/unbound choices are not changed. Admission rechecks availability." },
      failureCooldowns: scope === "mismatch" ? [] : failures.snapshot(now, true),
      providerRateLimits: scope === "mismatch" ? [] : rateLimits.snapshot(now),
      rateLimitProbes: scope === "mismatch" ? [] : probes.snapshot(),
      lastFailureObservation: scope === "mismatch" || !failureObservation || now - failureObservation.observedAt > 900_000 ? null : failureObservation,
      failureObservationTimeBasis: "durable event created timestamp; no request attribution restored across restart",
      primaryRequestEvidence: {
        lastObserved: scope === "mismatch" ? "unknown" : observed ?? "unknown",
        basis: "model.request hook observed in this plugin instance; not proof of an HTTP send or successful inference",
      },
    }
  }

  // Names why each candidate was rejected, so a blocked prompt can be diagnosed from the log.
  const describeSkipped = (selection: SelectionResult) => selection.status === "no-eligible" && selection.skipped.length > 0
    ? selection.skipped.map(({ model, reason }) => `${model.providerID}/${model.modelID}: ${reason.code}`).join(", ")
    : selection.status === "no-plan" ? selection.reason.code : "no candidates in the plan"

  const assignPrompt = async (sessionID: string) => {
    if (running.has(sessionID) || !ctx.session?.get || !ctx.session.switchModel) return
    let view: ReturnType<typeof sessionView>
    try {
      view = sessionView(await ctx.session.get({ sessionID } as never))
    } catch {
      // An unreadable session cannot be shown to use a configured agent.
      return
    }
    const agentID = view.agent
    if (!agentID || !Object.hasOwn(config.agents, agentID)) {
      if (agentID) await clearOwnership(sessionID)
      stickyModels.delete(sessionID)
      leases.releaseReservation(sessionID)
      return
    }
    await ensureProjectOptions()
    await refresh()
    let ownership: { mode?: unknown; agent?: unknown } | undefined
    try {
      ownership = await ctx.storage.get(ownershipKey(sessionID)) as typeof ownership
    } catch {
      leases.releaseReservation(sessionID)
      throw new Error("Quartermaster could not read session ownership before provider admission")
    }
    if (ownership?.agent !== agentID) {
      await clearOwnership(sessionID)
      if (ownership?.agent !== undefined) stickyModels.delete(sessionID)
    }
    if (ownership?.agent === agentID && ownership.mode === "manual") {
      stickyModels.delete(sessionID)
      leases.releaseReservation(sessionID)
      return
    }
    // An external switch away from the router's model ends its provenance.
    const sticky = stickyModels.get(sessionID)
    if (sticky && (sticky.agent !== agentID || !view.model || !sameSessionModel(sticky.model, view.model))) {
      stickyModels.delete(sessionID)
    }
    // Bound agents are automatic by default; /qm-manual is the per-session opt-out.
    let selection = choose(agentID, sessionID, view.model)
    if (selection.status !== "selected") {
      // Never strand a chat. A cooldown or an old reading is a guess, so try that candidate; a measured
      // exhausted quota is not, so otherwise leave the host's model and let the provider answer.
      const why = describeSkipped(selection)
      const fallback = selection.skipped.find(({ reason }) => ["cooldown", "stale", "unknown"].includes(reason.code))?.model
      if (!fallback) {
        leases.releaseReservation(sessionID)
        // A busy exclusive model frees itself; running a second request on it would not be safe.
        if (selection.skipped.some(({ reason }) => reason.code === "exclusive-busy")) {
          throw new Error(`Quartermaster could not select an eligible model before provider admission (${why})`)
        }
        stickyModels.delete(sessionID)
        console.warn(`[quartermaster] no eligible model; keeping the host's model (${why})`)
        return
      }
      console.warn(`[quartermaster] no eligible model; trying ${fallback.providerID}/${fallback.modelID} (${why})`)
      selection = { status: "selected", model: fallback, reason: { code: "highest-priority-eligible" }, skipped: selection.skipped }
    }
    if (exclusiveKeys.has(modelKey(selection.model))) {
      leases.releaseReservation(sessionID)
      if (leases.reserve(selection.model, sessionID, agentID) === "busy") {
        selection = choose(agentID, sessionID, view.model)
        if (selection.status !== "selected" || exclusiveKeys.has(modelKey(selection.model))) {
          throw new Error("Quartermaster could not reserve an eligible model before provider admission")
        }
      }
    } else leases.releaseReservation(sessionID)
    if (selection.status !== "selected" || sameSessionModel(selection.model, view.model)) {
      // Admission is enough provenance when the strategy already picked the host model.
      // Do not refresh an existing record here; actual dispatch owns that clock.
      if (selection.status === "selected" && !stickyModels.has(sessionID)) {
        stickyModels.set(sessionID, { agent: agentID, model: selection.model, lastActiveAt: Date.now() })
      }
      return
    }
    try {
      await ctx.session.switchModel({
        sessionID,
        model: {
          providerID: selection.model.providerID,
          id: selection.model.modelID,
          ...(selection.model.variant === undefined ? {} : { variant: selection.model.variant }),
        },
      } as never)
      const selectedView = sessionView(await ctx.session.get({ sessionID } as never))
      if (!sameSessionModel(selection.model, selectedView.model)) {
        throw new Error("Quartermaster model switch was not reflected before provider admission")
      }
      stickyModels.set(sessionID, { agent: agentID, model: selection.model, lastActiveAt: Date.now() })
    } catch {
      console.warn("[quartermaster] session model selection failed")
      if (exclusiveKeys.has(modelKey(selection.model))) leases.releaseReservation(sessionID)
      throw new Error("Quartermaster could not confirm its model switch before provider admission")
    }
  }

  if (ctx.session && Object.keys(config.agents).length > 0) {
    runningHook = await ctx.session.hook("model.request", async (input) => {
      // A recovery probe is a session-free generation: the host fires no session hook for it,
      // so it never reaches this handler and needs no guard here.
      const model = modelRef(input.model)
      latestRequestKinds.set(input.sessionID, input.kind)
      if (input.kind === "primary" && Object.hasOwn(config.agents, input.agent) && ctx.session?.get) {
        try {
          const ownership = await ctx.storage.get(ownershipKey(input.sessionID)) as { mode?: unknown; agent?: unknown } | undefined
          if (!(ownership?.agent === input.agent && ownership.mode === "manual")) {
            const view = sessionView(await ctx.session.get({ sessionID: input.sessionID } as never))
            const location = ctx.location ? { projectID: ctx.location.project?.id, directory: ctx.location.directory } : undefined
            if (view.agent !== input.agent || !sameProject(view, location)) {
              throw new Error("Quartermaster could not confirm request ownership before provider dispatch")
            }
            await ensureProjectOptions()
            await refresh()
            if (Object.hasOwn(config.agents, input.agent)) {
              const plan = expandPlan(config.plans[config.agents[input.agent] ?? ""] ?? [], config.categories)
              // ponytail: validate the captured model only; native dequeue selection needs a host hook.
              const now = Date.now()
              const valid = selectModel(plan?.filter((candidate) => modelKey(candidate) === modelKey(model)),
                registry, failures.apply(baseSnapshot(now), registry, now), now, busyFor(input.sessionID))
              if (valid.status !== "selected") {
                const why = plan.some((candidate) => modelKey(candidate) === modelKey(model))
                  ? describeSkipped(valid)
                  : `${model.providerID}/${model.modelID}: not in this agent's plan`
                // Only a busy exclusive model blocks. Otherwise the provider answers, and the retry hook fails over.
                if (valid.status === "no-eligible" && valid.skipped.some(({ reason }) => reason.code === "exclusive-busy")) {
                  throw new Error(`Quartermaster blocked a busy exclusive model before provider dispatch; send again when the session is idle (${why})`)
                }
                console.warn(`[quartermaster] dispatching an ineligible model (${why})`)
              }
            }
            const sticky = stickyModels.get(input.sessionID)
            if (sticky) {
              if (sticky.agent === input.agent && sameModelRef(sticky.model, model)) {
                stickyModels.set(input.sessionID, { ...sticky, lastActiveAt: Date.now() })
              } else {
                stickyModels.delete(input.sessionID)
              }
            }
          }
        } catch (error) {
          leases.releaseReservation(input.sessionID)
          throw error
        }
      }
      // Only a primary request can fail over; an auxiliary request must not displace the correlation
      // the retry hook depends on.
      if (input.kind === "primary") {
        requestKinds.set(input.sessionID, { kind: input.kind, agent: input.agent, model, observedAt: Date.now() })
        lastPrimaryModels.set(input.sessionID, { agent: input.agent, model })
        running.add(input.sessionID)
        const attempted = attemptedModels.get(input.sessionID) ?? new Set<string>()
        attempted.add(modelKey(model))
        attemptedModels.set(input.sessionID, attempted)
      }
      if (input.kind === "primary" || input.kind === "compaction") {
        const observedAt = Date.now()
        let managed = false
        try {
          const view = sessionView(await ctx.session!.get({ sessionID: input.sessionID } as never))
          const ownership = await ctx.storage.get(ownershipKey(input.sessionID)) as { mode?: unknown; agent?: unknown } | undefined
          managed = Object.hasOwn(config.agents, input.agent) && view.agent === input.agent &&
            sameProject(view, { projectID: ctx.location?.project?.id, directory: ctx.location?.directory }) &&
            !(ownership?.agent === input.agent && ownership.mode === "manual")
        } catch { /* Missing ownership evidence must not authorize automatic recovery. */ }
        requestHistory.record({ sessionID: input.sessionID, kind: input.kind, agent: input.agent, model, observedAt, managed }, observedAt)
      }
    })
    retryHook = await ctx.session.hook("retry", async (event) => {
      // A session-free probe triggers no session retry event, so it never reaches this handler.
      const request = requestKinds.get(event.sessionID)
      if (
        latestRequestKinds.get(event.sessionID) !== "primary" ||
        request?.kind !== "primary" ||
        request.agent !== event.agent || modelKey(request.model) !== modelKey(modelRef(event.model)) ||
        !ctx.session?.get || !ctx.session.switchModel
      ) return

      await ensureProjectOptions()
      let view: ReturnType<typeof sessionView>
      try {
        view = sessionView(await ctx.session.get({ sessionID: event.sessionID } as never))
      } catch {
        return
      }
      const agentID = view.agent
      const current = view.model
      if (!agentID || agentID !== event.agent || !Object.hasOwn(config.agents, agentID)) return
      const ownership = await ctx.storage.get(ownershipKey(event.sessionID)) as { mode?: unknown; agent?: unknown } | undefined
      if (ownership?.agent === agentID && ownership.mode === "manual") return
      // Membership only before refresh: the fallback order is chosen from the
      // refreshed snapshot below, so a reset-soonest window that expires during
      // refresh cannot pin an already-reset model to the front. Selection must
      // still see the same context seed as admission, so ordering happens after
      // refresh with the clock used for eligibility.
      const planID = config.agents[agentID] ?? ""
      const planEntries = config.plans[planID] ?? []
      const members = expandPlan(planEntries, config.categories)
      if (!current || !members.some((candidate) => candidate.providerID === current.providerID && candidate.modelID === current.id)) return
      if (!sameSessionModel(modelRef(event.model), current)) return

      const failure = classifyRetryFailure(event.error, event.model.providerID, event.model.id)
      const failedAt = Date.now()
      const stated = statedResetFromError(event.error, failedAt)
      const providerDeadline = laterDeadline(rateLimits.deadline(modelRef(event.model), failedAt), stated)
      if (stated !== undefined) rateLimits.recordStatedReset(modelRef(event.model), stated, failedAt)
      const report = failure.report
      if (report && await changeCooldowns((cooldowns) => cooldowns.reportFailure(report, failedAt, providerDeadline))) {
        await applyCurrent()
      }

      if (event.decision.retry !== true) return
      if (!failure.fallback) {
        // A retried failure Quartermaster cannot classify leaves the session on the model the host gave up on.
        if (!failure.report) {
          const error = event.error as { type?: unknown; status?: unknown }
          console.warn(
            `[quartermaster] unclassified retried failure on ${modelKey(modelRef(event.model))} type=${typeof error.type === "string" ? error.type : "none"} status=${typeof error.status === "number" ? error.status : "none"}`,
          )
        }
        return
      }

      await refresh()
      if (!Object.hasOwn(config.agents, agentID)) return
      const livePlanID = config.agents[agentID] ?? ""
      const livePlanEntries = config.plans[livePlanID] ?? []
      if (!expandPlan(livePlanEntries, config.categories).some((candidate) => candidate.providerID === current.providerID && candidate.modelID === current.id)) return

      const attempted = attemptedModels.get(event.sessionID) ?? new Set([modelKey(modelRef(event.model))])
      const retryPin = pins.get(agentID)
      // One clock per selection: the category order and the eligibility/failure
      // state must describe the same refreshed snapshot.
      const retryBusy = busyFor(event.sessionID)
      const retryCandidates = (now: number, currentEligibility: ReadonlyMap<string, ModelEligibility>) => {
        if (!Object.hasOwn(config.agents, agentID)) return []
        const currentPlanID = config.agents[agentID] ?? ""
        const currentPlanEntries = config.plans[currentPlanID] ?? []
        if (!expandPlan(currentPlanEntries, config.categories).some((candidate) => candidate.providerID === current.providerID && candidate.modelID === current.id)) return []
        const ordered = expandPlan(currentPlanEntries, config.categories,
          planOrderFor({ sessionID: event.sessionID, agentID, planID: currentPlanID }, now, currentEligibility, retryBusy), config.providerPriority)
        const retryPlan = ordered.filter((candidate) => !attempted.has(modelKey(candidate)))
        return retryPin && !attempted.has(modelKey(retryPin))
          ? [retryPin, ...retryPlan.filter((candidate) => modelKey(candidate) !== modelKey(retryPin))]
          : retryPlan
      }
      const now = Date.now()
      const currentEligibility = failures.apply(baseSnapshot(now), registry, now)
      let selection = selectModel(
        retryCandidates(now, currentEligibility),
        registry,
        currentEligibility,
        now,
        retryBusy,
      )
      if (selection.status === "no-eligible" && selection.skipped.length > 0 && selection.skipped.every(({ reason }) => reason.code === "not-in-registry")) {
        await refresh()
        const later = Date.now()
        const laterEligibility = failures.apply(baseSnapshot(later), registry, later)
        selection = selectModel(retryCandidates(later, laterEligibility), registry, laterEligibility, later, retryBusy)
      }
      if (selection.status !== "selected" || sameSessionModel(selection.model, current)) return
      const targetIsExclusive = exclusiveKeys.has(modelKey(selection.model))
      if (targetIsExclusive && leases.reserve(selection.model, event.sessionID, agentID) === "busy") return
      try {
        await ctx.session.switchModel({
          sessionID: event.sessionID,
          model: {
            providerID: selection.model.providerID,
            id: selection.model.modelID,
            ...(selection.model.variant === undefined ? {} : { variant: selection.model.variant }),
          },
        } as never)
        attempted.add(modelKey(selection.model))
        attemptedModels.set(event.sessionID, attempted)
        stickyModels.set(event.sessionID, { agent: agentID, model: selection.model, lastActiveAt: Date.now() })
        if (exclusiveKeys.has(modelKey(modelRef(current)))) leases.releaseModelReservation(modelRef(current), event.sessionID)
      } catch {
        console.warn("[quartermaster] retry model selection failed")
        attempted.add(modelKey(selection.model))
        attemptedModels.set(event.sessionID, attempted)
        if (targetIsExclusive) leases.releaseModelReservation(selection.model, event.sessionID)
      }
    })
    promptHook = await ctx.session.hook("prompt", async (input) => {
      await assignPrompt(input.sessionID)
    })
    // The provider states its own rate-limit window on the responses it already sends.
    // Reading it here costs no request and no tokens.
    try {
      httpResponseHook = await ctx.session.hook("http.response", async (event) => {
        const signal = parseRateLimitHeaders(event.response.headers, Date.now())
        if (!signal) return
        rateLimits.record(modelRef(event.model), signal, Date.now(), event.response.status)
      })
    } catch {
      console.warn("[quartermaster] provider rate-limit observation is unavailable on this host")
    }
  }

  // Validate automatic ownership/availability before acquiring an exclusive request lease.
  const exclusiveGate = await bindExclusive(ctx, leases, config.exclusiveModels, async () => {}, async (step, event) => {
    const record = event as { type?: unknown; created?: unknown; data?: unknown }
    const data = isRecord(record.data) ? record.data : undefined
    if (record.type === "session.step.started") {
      const sessionID = data?.sessionID
      const messageID = data?.assistantMessageID
      const rawModel = data?.model
      if (typeof sessionID === "string" && typeof messageID === "string" && isRecord(rawModel) &&
        rawModel.providerID === "google-agy-acp" && typeof rawModel.id === "string") {
        stepModels.set(`${sessionID}\u0000${messageID}`, {
          model: {
            providerID: rawModel.providerID,
            modelID: rawModel.id,
            ...(typeof rawModel.variant === "string" ? { variant: rawModel.variant } : {}),
          },
          ...(typeof data?.agent === "string" ? { agent: data.agent } : {}),
        })
        if (stepModels.size > 256) stepModels.delete(stepModels.keys().next().value!)
      }
      return
    }
    if (record.type === "session.text.ended") {
      const sessionID = data?.sessionID
      const messageID = data?.assistantMessageID
      const text = data?.text
      if (typeof sessionID === "string" && sessionID.length > 0 && typeof text === "string") {
        const stepModel = typeof messageID === "string" ? stepModels.get(`${sessionID}\u0000${messageID}`) : undefined
        const model = stepModel?.model ?? requestKinds.get(sessionID)?.model
        const report = model ? classifyAssistantQuotaText(model.providerID, model.modelID, text) : undefined
        if (report && model) {
          const turn = quotaTextTurns.get(sessionID) ?? new Map<string, ModelRef>()
          turn.set(modelKey(model), model)
          quotaTextTurns.set(sessionID, turn)
          try {
            const now = Date.now()
            const created = record.created
            const occurredAt = typeof created === "number" && Number.isFinite(created) && created >= 0 && created <= now
              ? created : now
            const deadline = statedResetFromText(text, occurredAt)
            const cappedDeadline = deadline === undefined
              ? undefined : Math.min(deadline, now + MAX_STATED_TEXT_RESET_MS)
            if (cappedDeadline !== undefined) rateLimits.recordStatedReset(model, cappedDeadline, now)
            if (await changeCooldowns((cooldowns) => cooldowns.reportFailure(report, occurredAt, cappedDeadline))) {
              await applyCurrent()
            }
          } catch {
            console.warn("[quartermaster] quota-text cooldown observation failed")
          }
        }
      }
      return
    }
    const terminal = event as { type?: unknown; created?: unknown; data?: { error?: unknown } }
    if (terminal.type === "session.execution.failed" || terminal.type === "session.compaction.failed") {
      try {
        const now = Date.now()
        const occurredAt = terminal.created
        const kind = terminal.type === "session.compaction.failed" ? "compaction" : "primary"
        const request = typeof occurredAt === "number" ? requestHistory.match(step.sessionID, kind, occurredAt, now) : undefined
        for (const [id, observation] of failureObservations) if (observation.observedAt < now - 900_000) failureObservations.delete(id)
        if (failureObservations.size >= 512) failureObservations.delete(failureObservations.keys().next().value!)
        failureObservations.set(step.sessionID, {
          kind, attribution: request?.managed ? "model-confirmed" : "unavailable-or-unmanaged",
          occurredAt: typeof occurredAt === "number" && Number.isFinite(occurredAt) ? occurredAt : null,
          observedAt: now, ...(request?.managed ? { model: request.model } : {}), outcome: "not-applied",
        })
        if (request?.managed && typeof occurredAt === "number" &&
          typeof terminal.data?.error === "object" && terminal.data.error !== null) {
          const failure = classifyRetryFailure(terminal.data.error, request.model.providerID, request.model.modelID)
          // A provider-stated reset extends the cooldown; the configured window stays the floor.
          const stated = statedResetFromError(terminal.data.error, occurredAt)
          if (stated !== undefined) rateLimits.recordStatedReset(request.model, stated, now)
          const providerDeadline = laterDeadline(rateLimits.deadline(request.model, now), stated)
          const deadline = Math.max(occurredAt + config.providerCooldownMs, providerDeadline ?? 0)
          const fresh = requestHistory.claimFailure(step.sessionID, kind, occurredAt, now)
          failureObservations.set(step.sessionID, {
            kind, attribution: "model-confirmed", occurredAt, observedAt: now, model: request.model,
            ...(failure.report ? { deadline } : {}),
            outcome: !fresh ? "duplicate" : !failure.report ? "not-a-cooldown-failure" : deadline <= now ? "expired" : "next-automatic-assignment-only",
          })
          // Use the durable event time: observing an old failure must not renew its cooldown.
          const report = failure.report
          if (fresh && deadline > now && report &&
            await changeCooldowns((cooldowns) => cooldowns.reportFailure(report, occurredAt, providerDeadline))) {
            await applyCurrent()
            if (kind === "compaction") compactionRecovery.set(step.sessionID, { agent: request.agent, model: request.model })
          }
        } else {
          console.warn(`[quartermaster] ${kind} failure not attributed: missing, ambiguous, expired or unmanaged request evidence`)
        }
      } catch {
        console.warn("[quartermaster] terminal failure observation failed")
      }
    }
    const quotaText = quotaTextTurns.get(step.sessionID)
    // A finished turn is the strongest evidence a bucket recovered: it carries the agent loop,
    // tools and session the provider gates on, which a bare probe does not. It proves that only
    // as of its last request: another session can hit the limit after that was sent.
    if (terminal.type === "session.execution.succeeded") {
      const last = requestKinds.get(step.sessionID)
      if (last && quotaText?.has(modelKey(last.model)) !== true &&
        await changeCooldowns((cooldowns) => cooldowns.clear(last.model.providerID, last.model.modelID, last.observedAt))) {
        await applyCurrent()
      }
    }
    if (typeof terminal.created === "number") {
      if (step.kind === "finish") requestHistory.end(step.sessionID, "primary", terminal.created, Date.now())
      if (terminal.type === "session.compaction.failed" || terminal.type === "session.compaction.ended") {
        requestHistory.end(step.sessionID, "compaction", terminal.created, Date.now())
      }
    }
    // A finished turn refreshes the idle clock so a long successful turn does not expire
    // on completion. A failed turn is not evidence of good use; let its hour run out.
    if (step.kind === "finish" && terminal.type !== "session.execution.failed") {
      const last = lastPrimaryModels.get(step.sessionID)
      const sticky = stickyModels.get(step.sessionID)
      if (last && sticky && sticky.agent === last.agent && sameModelRef(sticky.model, last.model)) {
        stickyModels.set(step.sessionID, { ...sticky, lastActiveAt: Date.now() })
      }
    }
    if (step.kind === "finish" || step.kind === "delete") {
      running.delete(step.sessionID)
      requestKinds.delete(step.sessionID)
      attemptedModels.delete(step.sessionID)
      latestRequestKinds.delete(step.sessionID)
      quotaTextTurns.delete(step.sessionID)
      const prefix = `${step.sessionID}\u0000`
      for (const key of stepModels.keys()) if (key.startsWith(prefix)) stepModels.delete(key)
    }
    if (step.kind === "delete") {
      compactionRecovery.delete(step.sessionID)
      failureObservations.delete(step.sessionID)
      requestHistory.delete(step.sessionID)
      lastPrimaryModels.delete(step.sessionID)
      stickyModels.delete(step.sessionID)
      await clearOwnership(step.sessionID)
    }
    const recovery = compactionRecovery.get(step.sessionID)
    if (recovery && !running.has(step.sessionID) && ctx.session?.get) {
      compactionRecovery.delete(step.sessionID)
      try {
        const view = sessionView(await ctx.session.get({ sessionID: step.sessionID } as never))
        // A dedicated compaction model or a later user switch must not change the primary model.
        if (view.agent === recovery.agent && sameSessionModel(recovery.model, view.model)) {
          if (step.kind === "finish") leases.finish(step.sessionID)
          await assignPrompt(step.sessionID)
        }
      } catch {
        console.warn("[quartermaster] compaction fallback assignment unavailable; no work replayed")
      }
    }
    if (quotaText && step.kind === "finish" && !running.has(step.sessionID) && ctx.session?.get) {
      try {
        const view = sessionView(await ctx.session.get({ sessionID: step.sessionID } as never))
        const current = view.model
        if (current && view.agent && Object.hasOwn(config.agents, view.agent) &&
          [...quotaText.values()].some((model) => sameSessionModel(model, current))) {
          leases.finish(step.sessionID)
          await assignPrompt(step.sessionID)
        }
      } catch {
        console.warn("[quartermaster] quota-text fallback assignment unavailable")
      }
    }
  })

  const select = async (agentID: string, workType?: string, sessionID?: string) => {
    await ensureProjectOptions()
    await refresh()
    const now = Date.now()
    const currentRegistry = registry
    const currentEligibility = failures.apply(baseSnapshot(now), currentRegistry, now)
    const busy = busyFor(sessionID)
    // Name the plan the binding resolves to before ordering, so the seed stays
    // agent/plan identity rather than a per-call surprise.
    const planID = workType !== undefined && Object.hasOwn(config.workTypes, workType)
      ? config.workTypes[workType]
      : config.agents[agentID]
    const resolution = resolvePlan(config, agentID, {
      workType,
      order: planOrderFor({ sessionID, agentID, planID }, now, currentEligibility, busy),
    })
    if (resolution.status === "explicit-model") {
      return { status: "explicit-model", model: resolution.model, reasonCode: resolution.reason.code }
    }
    if (resolution.status === "no-plan") {
      const explanation = explainSelection({ status: "no-plan", reason: { code: "no-plan" }, skipped: [] })
      return {
        ...explanation,
        reasonCode: resolution.reason.code,
        reason: resolution.reason.code === "unknown-work-type" ? "Unknown work type and no agent plan is configured." : "No model plan is configured for this agent.",
      }
    }
    const pin = pins.get(agentID)
    const candidates = pin ? [pin, ...resolution.plan.filter((candidate) => modelKey(candidate) !== modelKey(pin))] : resolution.plan
    let selection = selectModel(candidates, currentRegistry, currentEligibility, now, busy)
    if (selection.status === "selected" && pin && modelKey(selection.model) === modelKey(pin)) selection = { ...selection, reason: { code: "manual-pin" } }
    return { ...explainSelection(selection), plan: { id: resolution.planID, source: resolution.source, reasonCode: resolution.reason.code } }
  }

  const selectPlan = async (planID: string): Promise<SelectionExplanation & { plan?: { id: string; source: "named-plan"; reasonCode: "named-plan" } }> => {
    // The caller applies the model. Refresh first so a process that started before
    // this model was enabled, or before quota recovered, does not keep rejecting it
    // from that startup snapshot. Cooldowns and exclusive holds still apply.
    await ensureProjectOptions()
    await refresh()
    const now = Date.now()
    const currentEligibility = failures.apply(baseSnapshot(now), registry, now)
    const busy = (model: ModelRef) => leases.taken(model)
    const selection = selectNamedPlan(
      config,
      planID,
      registry,
      currentEligibility,
      now,
      busy,
      planOrderFor({ planID }, now, currentEligibility, busy),
    )
    if (selection.status === "no-plan") {
      return {
        ...explainSelection(selection),
        reasonCode: "unknown-plan",
        reason: "No model plan is configured with this name.",
      }
    }
    return {
      ...explainSelection(selection),
      plan: { id: planID, source: "named-plan" as const, reasonCode: "named-plan" },
    }
  }

  const plans = () => ({ plans: expandPlans(config), agents: config.agents, workTypes: config.workTypes })
  // Category models `preferExpiringBankedResets` would promote for a new session,
  // soonest expiry first. Cached snapshots only, and no lease is touched.
  const boostedModels = () => {
    if (!config.preferExpiringBankedResets) return []
    const now = Date.now()
    const registered = new Set(registry.map(modelKey))
    const currentEligibility = failures.apply(baseSnapshot(now), registry, now)
    const expiringResetAt = quotaExpiringBankedReset(config.usageSources, config.quotaExemptModels, usage, now, resetExpiries)
    // No session ID is empty, so every live exclusive hold counts as busy.
    const busy = (model: ModelRef) => leases.peekBlocks("", model)
    const members = new Map(Object.values(config.categories)
      .flatMap((category) => category.models).map((model) => [modelKey(model), model]))
    return [...members.values()]
      .flatMap((model) => {
        const expiresAt = isCandidateEligible(model, registered, currentEligibility, now, busy)
          ? expiringResetAt(model) : undefined
        return expiresAt === undefined ? [] : [{ providerID: model.providerID, modelID: model.modelID, expiresAt }]
      })
      .sort((left, right) => compareResetExpiry(left.expiresAt, right.expiresAt))
  }
  const status = async () => {
    await ensureProjectOptions()
    // The horizon only drives the dashboard's expiry notices; routing priority ignores it.
    const boosted = boostedModels()
    const currentPlans = { ...plans(), bankedResetExpiryHorizonMs: config.bankedResetExpiryHorizonMs,
      ...(boosted.length > 0 ? { boostedModels: boosted } : {}) }
    const currentUsage = usage
    if (!currentUsage) return { apiVersion: 1, ...currentPlans, status: Object.keys(config.usageSources).length > 0 ? "unavailable" : "unconfigured", ...(Object.keys(config.usageSources).length > 0 ? { reason: "not-read" } : {}), sources: {} }
    if (currentUsage.status === "unavailable") return { apiVersion: 1, ...currentPlans, status: "unavailable", reason: currentUsage.reason, sources: {} }
    const usageSources = Object.entries(config.usageSources)
    // One batch across all sources, so a cache miss costs a single raw-ledger
    // scan instead of one per source.
    const batches = await history.checkpointBatches(usageSources.map(([, sourceID]) => {
      const source = currentUsage.snapshot.sources[sourceID as UsageSourceID]
      return !source || source.checkedAt === null
        ? { sourceID, windowNames: [], at: 0 }
        : { sourceID, windowNames: source.windows.map((window) => window.name), at: source.checkedAt }
    }))
    return {
      apiVersion: 1,
      ...currentPlans,
      status: "ok",
      updatedAt: currentUsage.snapshot.updatedAt,
      sources: Object.fromEntries(await Promise.all(usageSources.map(async ([providerID, sourceID], index) => {
        const source = currentUsage.snapshot.sources[sourceID as UsageSourceID]
        if (!source) return [providerID, { sourceID, authenticated: false, checkedAt: null, stale: true, availability: "unknown", nextAvailableAt: null, windows: [] }]
        const stale = freshObservationAt(source, Date.now()) === undefined
        const checkpoints = batches[index]!
        const windows = source.windows.map((window) => {
          const { name, usedPercent, state, resetsAt, resetEstimated } = window
          const estimate = typeof usedPercent === "number"
            ? stale ? estimates.stale() : estimates.estimate(sourceID as UsageSourceID, window)
            : undefined
          const checkpoint = checkpoints.get(name)
          const frozenValue = stale ? undefined : checkpoint?.apiValue
          // A held or ignored reading records nothing, so its value keeps the older
          // clock. Say so: the dashboard rejects an unexplained clock mismatch.
          const heldFrom = frozenValue && source.checkedAt !== null && frozenValue.observedAt < source.checkedAt
            ? frozenValue.observedAt : undefined
          return { name, usedPercent, state, resetsAt, ...(resetEstimated === undefined ? {} : { resetEstimated }), ...(estimate ? { estimate } : {}),
            ...(checkpoint ? { instanceAnchorAt: checkpoint.instanceAnchorAt } : {}),
            ...(frozenValue ? { apiValue: frozenValue } : {}),
            ...(heldFrom === undefined ? {} : { apiValueHeldFrom: heldFrom }) }
        })
        const resetHistory = await bankedResetHistory.history(sourceID)
        return [providerID, { sourceID, authenticated: source.authenticated, checkedAt: source.checkedAt, stale: source.stale, availability: source.availability, nextAvailableAt: source.nextAvailableAt,
          ...(source.bankedResets === undefined ? {} : { bankedResets: source.bankedResets }),
          ...(resetHistory === undefined ? {} : { bankedResetHistory: resetHistory }),
          windows }]
      }))),
    }
  }

  return {
    async reportFailure(report: FailureReport) {
      const now = Date.now()
      if (!await changeCooldowns((cooldowns) => cooldowns.reportFailure(report, now))) return false
      return applyCurrent()
    },
    async reportSuccess(report: SuccessReport) {
      const now = Date.now()
      if (!await changeCooldowns((cooldowns) => cooldowns.reportSuccess(report, now))) return false
      return applyCurrent()
    },
    async pin(agentID: string, model: unknown): Promise<ModelRef> {
      const pinned = await pins.pin(agentID, model)
      await requestReload()
      return pinned
    },
    async unpin(agentID: string): Promise<boolean> {
      const changed = await pins.unpin(agentID)
      if (changed) await requestReload()
      return changed
    },
    async explain(agentID: string, sessionID?: string): Promise<SelectionExplanation> {
      await ensureProjectOptions()
      await refresh()
      return explainSelection(selectedFor(agentID, sessionID))
    },
    select,
    selectPlan,
    status,
    quotaHistory(query: QuotaHistoryQuery) {
      return history.query(query)
    },
    /**
     * On-demand quota efficiency by model for one series. Reads the archived
     * points once and the raw ledger once, then runs the pure estimator with
     * any cached Go allowances. Never awaits the catalog or runs on a dashboard refresh.
     */
    async quotaModelRates(sourceID: string, windowName: string) {
      const points = await history.pointsFor(sourceID, windowName)
      if (points === undefined) return { status: "unavailable" as const, reason: "storage-unavailable" }
      let records: readonly TokenTelemetryRecord[] = []
      // One read for the whole span; the estimator buckets it per interval.
      if (points.length > 1) {
        try {
          records = await measuredLedger.recordsBetween(points[0].observedAt, points[points.length - 1].observedAt)
        } catch {
          return { status: "unavailable" as const, reason: "ledger-unavailable" }
        }
      }
      if (ctx.location?.directory) await adoptProjectOptions(ctx.location.directory).catch(() => undefined)
      return {
        status: "ok" as const,
        analysis: estimateQuotaModelRates({
          sourceID, windowName, points, records,
          usageSources: config.usageSources, quotaExemptModels: config.quotaExemptModels,
          planAllowances: config.planAllowances,
          goCatalogAllowances: peekGoAllowances(sourceID, config.goAllowanceTier),
        }),
      }
    },
    diagnoseSession,
    /** Drop the shared adoption so the next read re-adopts the saved settings at once. */
    invalidateProjectOptions() {
      adoptedProject = undefined
    },
    /** Outcome of the latest adoption: `{}` on success, `{ error }` on failure, undefined before any. */
    projectOptionsOutcome() {
      return adoptionOutcome
    },
    refresh(nextEligibility?: ReadonlyMap<string, ModelEligibility>) {
      return refresh(nextEligibility)
    },
    async refreshBudgets() {
      await requestReload()
    },
    async dispose() {
      requestHistory.clear()
      compactionRecovery.clear()
      failureObservations.clear()
      latestRequestKinds.clear()
      rateLimits.clear()
      probes.clear()
      clearInterval(interval)
      requestKinds.clear()
      attemptedModels.clear()
      lastPrimaryModels.clear()
      stickyModels.clear()
      stepModels.clear()
      quotaTextTurns.clear()
      await runningHook?.dispose()
      await retryHook?.dispose()
      await promptHook?.dispose()
      await httpResponseHook?.dispose()
      await commandRegistration?.dispose()
      await exclusiveGate.dispose()
      if (refreshPromise) await refreshPromise.catch(() => {})
      if (reloadPromise) await reloadPromise
      await registration?.dispose()
    },
  }
}
