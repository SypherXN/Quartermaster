import { expandPlan, type CategoryDef, type ModelRef, type PlanOrder, type QuartermasterConfig } from "./config.ts"

export type Availability = "available" | "limited" | "unknown"

export interface ModelEligibility {
  status: Availability
  staleAt?: number
  cooldownUntil?: number
  localOffline?: boolean
}

export type SkipReason =
  | "not-in-registry"
  | "status-missing"
  | "local-offline"
  | "unknown"
  | "stale"
  | "limited"
  | "cooldown"
  | "exclusive-busy"

export interface SkippedCandidate {
  model: ModelRef
  reason: { code: SkipReason }
}

export type SelectionResult =
  | {
      status: "selected"
      model: ModelRef
      reason: { code: "highest-priority-eligible" | "manual-pin" | "category-sticky" }
      skipped: SkippedCandidate[]
    }
  | { status: "no-plan"; reason: { code: "no-plan" | "unknown-plan" }; skipped: [] }
  | { status: "no-eligible"; reason: { code: "no-eligible" }; skipped: SkippedCandidate[] }

export type PlanResolution =
  | { status: "explicit-model"; model: ModelRef; reason: { code: "explicit-user-model" } }
  | {
      status: "plan"
      planID: string
      plan: readonly ModelRef[]
      source: "work-type" | "agent"
      reason: { code: "work-type-binding" | "agent-binding" | "unknown-work-type-agent-fallback"; workType?: string }
    }
  | {
      status: "no-plan"
      reason: { code: "unbound-agent" | "unknown-work-type"; workType?: string }
    }

export function resolvePlan(
  config: Pick<QuartermasterConfig, "plans" | "agents" | "workTypes"> & Partial<Pick<QuartermasterConfig, "categories" | "providerPriority">>,
  agentID: string,
  options: { workType?: string; explicitModel?: ModelRef; order?: PlanOrder } = {},
): PlanResolution {
  const plan = (planID: string) => expandPlan(config.plans[planID], config.categories ?? {}, options.order, config.providerPriority ?? [])
  if (options.explicitModel) {
    return { status: "explicit-model", model: options.explicitModel, reason: { code: "explicit-user-model" } }
  }

  if (options.workType !== undefined) {
    const planID = Object.hasOwn(config.workTypes, options.workType) ? config.workTypes[options.workType] : undefined
    if (planID !== undefined) {
      return {
        status: "plan",
        planID,
        plan: plan(planID),
        source: "work-type",
        reason: { code: "work-type-binding" },
      }
    }

    const agentPlanID = Object.hasOwn(config.agents, agentID) ? config.agents[agentID] : undefined
    if (agentPlanID !== undefined) {
      return {
        status: "plan",
        planID: agentPlanID,
        plan: plan(agentPlanID),
        source: "agent",
        reason: { code: "unknown-work-type-agent-fallback", workType: options.workType },
      }
    }

    return { status: "no-plan", reason: { code: "unknown-work-type", workType: options.workType } }
  }

  const planID = Object.hasOwn(config.agents, agentID) ? config.agents[agentID] : undefined
  if (planID === undefined) return { status: "no-plan", reason: { code: "unbound-agent" } }
  return {
    status: "plan",
    planID,
    plan: plan(planID),
    source: "agent",
    reason: { code: "agent-binding" },
  }
}

export function modelKey(model: Pick<ModelRef, "providerID" | "modelID">): string {
  return JSON.stringify([model.providerID, model.modelID])
}

/** How long an automatically routed model stays preferred inside its category. */
export const STICKY_IDLE_MS = 3_600_000

/** Provenance for category-local stickiness: the exact model the router last assigned. */
export interface StickyModel {
  model: ModelRef
  lastActiveAt: number
}

function exactModelKey(model: ModelRef): string {
  return JSON.stringify([model.providerID, model.modelID, model.variant ?? null])
}

export function candidateSkipReason(
  model: ModelRef,
  registered: ReadonlySet<string>,
  eligibility: ReadonlyMap<string, ModelEligibility>,
  now: number,
  busy?: (model: ModelRef) => boolean,
): SkipReason | undefined {
  const key = modelKey(model)
  const status = eligibility.get(key)
  return !registered.has(key)
    ? "not-in-registry"
    : status === undefined
      ? "status-missing"
      : status.localOffline
        ? "local-offline"
      : status.cooldownUntil !== undefined && now < status.cooldownUntil
        ? "cooldown"
        : status.staleAt !== undefined && now >= status.staleAt
        ? "stale"
        : status.status === "available"
          ? busy?.(model) ? "exclusive-busy" : undefined
          : status.status
}

export function isCandidateEligible(
  model: ModelRef,
  registered: ReadonlySet<string>,
  eligibility: ReadonlyMap<string, ModelEligibility>,
  now: number,
  busy?: (model: ModelRef) => boolean,
): boolean {
  return candidateSkipReason(model, registered, eligibility, now, busy) === undefined
}

/**
 * Wrap a post-priority promotion so an active sticky model stays first. A
 * promotion that changes nothing returns its input untouched, preserving the
 * sticky/priority order exactly; once it reorders, the sticky model is hoisted
 * back in front of the promoted models.
 */
function stickyFirstPromote(
  promote: NonNullable<PlanOrder["promote"]>,
  activeKey: string,
): NonNullable<PlanOrder["promote"]> {
  return (models) => {
    const promoted = promote(models)
    if (promoted === models) return promoted
    const index = promoted.findIndex((member) => exactModelKey(member) === activeKey)
    return index <= 0 ? promoted : [promoted[index], ...promoted.slice(0, index), ...promoted.slice(index + 1)]
  }
}

export function selectModel(
  plan: readonly ModelRef[] | undefined,
  registry: readonly ModelRef[],
  eligibility: ReadonlyMap<string, ModelEligibility>,
  now: number,
  busy?: (model: ModelRef) => boolean,
): SelectionResult {
  if (!plan) return { status: "no-plan", reason: { code: "no-plan" }, skipped: [] }

  const registered = new Set(registry.map(modelKey))
  const skipped: SkippedCandidate[] = []

  for (const model of plan) {
    const reason = candidateSkipReason(model, registered, eligibility, now, busy)

    if (reason) {
      skipped.push({ model, reason: { code: reason } })
      continue
    }

    return {
      status: "selected",
      model,
      reason: { code: "highest-priority-eligible" },
      skipped,
    }
  }

  return { status: "no-eligible", reason: { code: "no-eligible" }, skipped }
}

/** Plan order only. Callers supply eligibility; this does not read pins or sessions. */
export function selectNamedPlan(
  config: Pick<QuartermasterConfig, "plans"> & Partial<Pick<QuartermasterConfig, "categories" | "providerPriority">>,
  planID: string,
  registry: readonly ModelRef[],
  eligibility: ReadonlyMap<string, ModelEligibility>,
  now: number,
  busy?: (model: ModelRef) => boolean,
  order?: PlanOrder,
): SelectionResult {
  if (!Object.hasOwn(config.plans, planID)) {
    return { status: "no-plan", reason: { code: "unknown-plan" }, skipped: [] }
  }
  return selectModel(expandPlan(config.plans[planID], config.categories ?? {}, order, config.providerPriority ?? []), registry, eligibility, now, busy)
}

export function selectAgentModel(
  config: Pick<QuartermasterConfig, "plans" | "agents"> & Partial<Pick<QuartermasterConfig, "categories" | "providerPriority">>,
  agentID: string,
  registry: readonly ModelRef[],
  eligibility: ReadonlyMap<string, ModelEligibility>,
  now: number,
  pin?: ModelRef,
  busy?: (model: ModelRef) => boolean,
  order?: PlanOrder,
  sticky?: StickyModel,
): SelectionResult {
  const planID = Object.hasOwn(config.agents, agentID) ? config.agents[agentID] : undefined
  if (planID === undefined) return { status: "no-plan", reason: { code: "no-plan" }, skipped: [] }
  const categories = config.categories ?? {}
  const baseOrder: PlanOrder = order ?? ((category) => category.models)
  const activeSticky = sticky && now - sticky.lastActiveAt < STICKY_IDLE_MS ? sticky.model : undefined
  const activeKey = activeSticky === undefined ? undefined : exactModelKey(activeSticky)
  const stickyOrder: PlanOrder = activeKey === undefined ? baseOrder : Object.assign(
    (category: CategoryDef, providerPriority?: readonly string[]) => {
      const members = baseOrder(category, providerPriority)
      const index = members.findIndex((member) => exactModelKey(member) === activeKey)
      return index <= 0 ? members : [members[index], ...members.slice(0, index), ...members.slice(index + 1)]
    },
    baseOrder.promote ? { promote: stickyFirstPromote(baseOrder.promote, activeKey) } : undefined,
  )
  const plan = expandPlan(config.plans[planID], categories, stickyOrder, config.providerPriority ?? [])

  const candidates = pin
    ? [pin, ...plan.filter((candidate) => modelKey(candidate) !== modelKey(pin))]
    : plan
  const selection = selectModel(candidates, registry, eligibility, now, busy)
  if (selection.status !== "selected") return selection
  if (pin && modelKey(selection.model) === modelKey(pin)) return { ...selection, reason: { code: "manual-pin" } }
  if (activeKey === undefined || exactModelKey(selection.model) !== activeKey) return selection
  const plain = expandPlan(config.plans[planID], categories, baseOrder, config.providerPriority ?? [])
  const plainIndex = plain.findIndex((candidate) => exactModelKey(candidate) === activeKey)
  const stickyIndex = plan.findIndex((candidate) => exactModelKey(candidate) === activeKey)
  return plainIndex >= 0 && stickyIndex >= 0 && stickyIndex < plainIndex
    ? { ...selection, reason: { code: "category-sticky" } }
    : selection
}
