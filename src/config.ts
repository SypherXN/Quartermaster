import { prioritizeProviders } from "./decision.ts"

export interface ModelRef {
  providerID: string
  modelID: string
  variant?: string
}

export interface ModuleModelRef extends ModelRef {
  cooldownMs: number
}

export interface ModuleProfile {
  models: ModuleModelRef[]
  cooldownMs: number
}

export type TokenBudgetDimension = "project" | "provider" | "model" | "plugin"

export interface TokenBudgetCalendarWindow {
  unit: "day" | "week" | "month"
  timeZone: string
}

export interface TokenBudgetConfig {
  id: string
  dimension: TokenBudgetDimension
  mode?: "advisory" | "strict"
  target?: string
  limitTokens?: number
  limitUSD?: number
  windowMs?: number
  calendarWindow?: TokenBudgetCalendarWindow
}

export interface TokenRateConfig {
  providerID: string
  modelID: string
  variant?: string
  inputPerMillion: number
  outputPerMillion: number
  currency: string
  source: string
  asOf: number
}

export interface CategoryPick {
  /**
   * How the category orders its members at request time. `in-order`, and absent,
   * keep the file's order: with no reordering by quota, models on the same
   * provider stay in the sequence you wrote. `reset-soonest` drains the window
   * about to expire; `pace` ranks the tightest remaining budget per minute;
   * `weighted-pace` races providers in proportion to their remaining headroom
   * (100 minus the most-used window's percentage), softened with a square root
   * so one provider does not dominate, and boosted while a provider is behind
   * its monthly schedule (50% spent with a week to go), for independent session
   * assignments, with a reproducible context/hour draw; `weighted-priority` is
   * the same draw
   * with each model's place (or its `weights` number) multiplying its weight, so
   * the list states a preference usage can still overturn;
   * `window-protection` is `pace` with providers held back when a fresh forecast
   * exhausts before reset.
   */
  by?: "in-order" | "reset-soonest" | "pace" | "weighted-pace" | "weighted-priority" | "window-protection"
  /** Provider IDs, most preferred first, used to break a tie the clock cannot (after `providerPriority` on tie-break strategies). */
  path?: string[]
  /**
   * `weighted-priority` weights, keyed `providerID/modelID`. A model not listed
   * keeps 1; without any weights each step down the list keeps half of the one
   * above it.
   */
  weights?: Record<string, number>
}

export interface CategoryDef {
  models: ModelRef[]
  pick?: CategoryPick
}

/** A plan entry that stands for a category, replaced by its ordered members. */
export interface PlanCategoryRef {
  category: string
}

export type PlanEntry = ModelRef | PlanCategoryRef
export type GoAllowanceTier = "go" | "go-plus" | "go-teams"

/**
 * Decides a category's member order for one request. The function applies
 * `providerPriority` as a tie-breaker on tie-break strategies (`weighted-pace`,
 * `weighted-priority`, `window-protection`) and leaves hard `providerPriority`
 * reordering to `expandPlan`. An optional `promote` hook runs inside
 * `expandPlan` after sticky hoisting and `providerPriority` so post-strategy
 * promotions (such as expiring banked resets) apply consistently on every
 * strategy without altering sticky/priority ordering when nothing is promoted.
 * An implementation that reorders must return a new array; returning its input
 * unchanged signals "nothing promoted" (the sticky wrapper in `selectAgentModel`
 * relies on that to keep an active sticky model first only when a promotion
 * actually happened).
 */
export type PlanOrder = ((category: CategoryDef, providerPriority?: readonly string[]) => readonly ModelRef[]) & {
  readonly promote?: (models: readonly ModelRef[]) => readonly ModelRef[]
}

export interface QuartermasterConfig {
  plans: Record<string, PlanEntry[]>
  /** Named, unordered sets of interchangeable models; a plan may name one with "@id". */
  categories: Record<string, CategoryDef>
  agents: Record<string, string>
  workTypes: Record<string, string>
  usageSources: Record<string, string>
  modules?: Record<string, ModuleProfile>
  budgets?: TokenBudgetConfig[]
  tokenRates?: TokenRateConfig[]
  quotaExemptModels: string[]
  exclusiveModels: ModelRef[]
  sharedRateLimits: ModelRef[][]
  /** Models the operator opted into probing for rate-limit recovery. */
  probeRateLimits: ModelRef[]
  /** Base probe interval in milliseconds. */
  probeIntervalMs: number
  /** Longest probe backoff in milliseconds. */
  probeMaxBackoffMs: number
  providerCooldownMs: number
  localHealthTimeoutMs: number
  localEndpoints: Record<string, string>
  /**
   * Monthly dollar allowance per "providerID/modelID". Display-only: it feeds the
   * quota efficiency pane and never routing. Absent means no caps were configured.
   */
  planAllowances?: Record<string, number>
  /** Explicit tier for display-only Go catalog allowances; absent means no catalog caps. */
  goAllowanceTier?: GoAllowanceTier
  /** Allow the quota valuation to fetch first-party API prices from models.dev (default true). */
  fetchApiPrices: boolean
  /** Directory exclusions for the local dashboard view only; never deletes history. */
  ignoredProjectDirectories: string[]
  /**
   * Provider IDs, most preferred first. Reorders `in-order`, `reset-soonest`,
   * and `pace` categories; breaks ties ahead of `pick.path` on `weighted-pace`,
   * `weighted-priority`, and `window-protection`. Plan slot and category order
   * are never changed.
   */
  providerPriority: string[]
  /**
   * Opt-in (default false): prefer already-eligible models inside a category
   * while an unambiguously applicable banked reset is expiring and its quota
   * window is behind pace. Never alters eligibility or spends resets.
   */
  preferExpiringBankedResets: boolean
  /**
   * Horizon in milliseconds for `preferExpiringBankedResets` (default 24h).
   * A reset behind pace is preferred from up to 7 days out; one whose pace is
   * unknown only inside this horizon.
   */
  bankedResetExpiryHorizonMs: number
}

const DEFAULTS = {
  providerCooldownMs: 300_000,
  localHealthTimeoutMs: 2_000,
  probeIntervalMs: 300_000,
  probeMaxBackoffMs: 1_800_000,
  bankedResetExpiryHorizonMs: 24 * 60 * 60_000,
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function record(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${path}: expected an object`)
  return value
}

function string(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) {
    throw new Error(`${path}: expected a non-empty string without surrounding whitespace`)
  }
  return value
}

function modelRef(value: unknown, path: string): ModelRef {
  const item = isRecord(value) ? value : { id: value }
  for (const key of Object.keys(item)) {
    if (key !== "id" && key !== "variant") throw new Error(`${path}.${key}: unknown field`)
  }
  const id = string(item.id, `${path}.id`)
  const split = id.indexOf("/")
  if (split <= 0 || split === id.length - 1 || /\s/.test(id)) {
    throw new Error(`${path}.id: expected providerID/modelID`)
  }
  const ref = { providerID: id.slice(0, split), modelID: id.slice(split + 1) }
  return item.variant === undefined ? ref : { ...ref, variant: string(item.variant, `${path}.variant`) }
}

function modelKey(ref: ModelRef) {
  return JSON.stringify([ref.providerID, ref.modelID, ref.variant ?? null])
}

function modelsFrom(value: unknown, path: string): ModelRef[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${path}: expected a non-empty array of models`)
  }
  const seen = new Set<string>()
  return value.map((entry, index) => {
    const ref = modelRef(entry, `${path}[${index}]`)
    const key = modelKey(ref)
    if (seen.has(key)) throw new Error(`${path}[${index}]: duplicate model`)
    seen.add(key)
    return ref
  })
}

function providerPath(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${path}: expected an array of provider IDs`)
  return value.map((entry, index) => string(entry, `${path}[${index}]`))
}

// A category is a named set of interchangeable models. A plan references one
// with "@id" and gets its members in place, so editing the category reaches
// every plan that names it. Categories hold models only, never other categories.
function categoryFrom(value: unknown, path: string): CategoryDef {
  if (Array.isArray(value)) return { models: modelsFrom(value, path) }
  const item = record(value, path)
  for (const key of Object.keys(item)) {
    if (key !== "models" && key !== "pick") throw new Error(`${path}.${key}: unknown field`)
  }
  const models = modelsFrom(item.models, `${path}.models`)
  if (item.pick === undefined) return { models }
  const pick = record(item.pick, `${path}.pick`)
  for (const key of Object.keys(pick)) {
    if (key !== "by" && key !== "path" && key !== "weights") throw new Error(`${path}.pick.${key}: unknown field`)
  }
  // Keep TIE_BREAK_STRATEGIES below in sync when adding strategies that consume providerPriority.
  const pickStrategies = ["in-order", "reset-soonest", "pace", "weighted-pace", "weighted-priority", "window-protection"] as const
  const by = pick.by === undefined ? undefined : pick.by as (typeof pickStrategies)[number]
  if (by !== undefined && !pickStrategies.includes(by)) {
    throw new Error(`${path}.pick.by: expected in-order, reset-soonest, pace, weighted-pace, weighted-priority or window-protection`)
  }
  const path2 = pick.path === undefined ? undefined : providerPath(pick.path, `${path}.pick.path`)
  const weights = pick.weights === undefined ? undefined : priorityWeights(pick.weights, models, `${path}.pick.weights`)
  // A path without a strategy changes nothing, so it is kept inert rather than
  // rejected: the page stores it while the strategy reads "as listed".
  if (by === undefined && path2 === undefined && weights === undefined) return { models }
  return {
    models,
    pick: {
      ...(by === undefined ? {} : { by }),
      ...(path2 === undefined ? {} : { path: path2 }),
      ...(weights === undefined ? {} : { weights }),
    },
  }
}

/** `weighted-priority` weights: a positive finite number per listed model. */
function priorityWeights(value: unknown, models: readonly ModelRef[], path: string): Record<string, number> {
  const entries = Object.entries(record(value, path))
  const known = new Set(models.map((model) => `${model.providerID}/${model.modelID}`))
  const weights: Record<string, number> = {}
  for (const [key, weight] of entries) {
    if (!known.has(key)) throw new Error(`${path}.${key}: not a model in this category`)
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) {
      throw new Error(`${path}.${key}: expected a positive number`)
    }
    weights[key] = weight
  }
  return weights
}

function categoriesFrom(value: unknown): Record<string, CategoryDef> {
  return Object.fromEntries(Object.entries(record(value, "categories")).map(([id, category]) => {
    const path = `categories.${id}`
    string(id, path)
    return [id, categoryFrom(category, path)]
  }))
}

function planEntry(value: unknown, path: string, categories: Record<string, CategoryDef>): PlanEntry {
  const named =
    typeof value === "string" && value.startsWith("@") ? value.slice(1)
    : isRecord(value) && !("id" in value) && typeof value.category === "string" ? value.category
    : undefined
  if (named === undefined) return modelRef(value, path)
  if (isRecord(value)) {
    for (const key of Object.keys(value)) {
      if (key !== "category") throw new Error(`${path}.${key}: unknown field`)
    }
  }
  if (!Object.hasOwn(categories, named)) throw new Error(`${path}: unknown category "${named}"`)
  return { category: named }
}

function plansFrom(value: unknown, categories: Record<string, CategoryDef>): Record<string, PlanEntry[]> {
  return Object.fromEntries(Object.entries(record(value, "plans")).map(([id, candidates]) => {
    const path = `plans.${id}`
    string(id, path)
    if (!Array.isArray(candidates) || candidates.length === 0) {
      throw new Error(`${path}: expected a non-empty array of model candidates`)
    }
    const seen = new Set<string>()
    return [id, candidates.map((value, index) => {
      const entry = planEntry(value, `${path}[${index}]`, categories)
      const key = "category" in entry ? `@${entry.category}` : modelKey(entry)
      if (seen.has(key)) throw new Error(`${path}[${index}]: duplicate model candidate`)
      seen.add(key)
      return entry
    })]
  }))
}

/** Strategies from `pickStrategies` that consume `providerPriority` as a tie-breaker instead of a hard reorder. */
const TIE_BREAK_STRATEGIES = new Set(["weighted-pace", "weighted-priority", "window-protection"])

/**
 * Flatten category references in place. `order` decides a category's member
 * order for this call; the default keeps the order the file lists. A non-empty
 * `providerPriority` reorders each category's members, never the plan slots;
 * weighted and window-protection strategies receive it as a tie-break input.
 */
export function expandPlan(
  plan: readonly PlanEntry[],
  categories: Readonly<Record<string, CategoryDef>>,
  order: PlanOrder = (category) => category.models,
  providerPriority: readonly string[] = [],
): ModelRef[] {
  const seen = new Set<string>()
  const models: ModelRef[] = []
  for (const entry of plan) {
    let members: readonly ModelRef[]
    if ("category" in entry) {
      const category = categories[entry.category]
      const ordered = order(category, providerPriority)
      // Priority applies inside each category, after its pick strategy, so a
      // category never moves relative to its plan slot. Strategies that consume
      // providerPriority as a tie-breaker must not be hard-reordered here. Any
      // optional post-priority promotion (e.g. expiring banked resets) runs last.
      const prioritized = category.pick?.by && TIE_BREAK_STRATEGIES.has(category.pick.by)
        ? ordered
        : prioritizeProviders(ordered, providerPriority)
      members = order.promote ? order.promote(prioritized) : prioritized
    } else {
      members = [entry]
    }
    for (const model of members) {
      const key = modelKey(model)
      if (seen.has(key)) continue
      seen.add(key)
      models.push(model)
    }
  }
  return models
}

/** Static expansion of every plan, in the order the file lists its categories. */
export function expandPlans(
  config: Pick<QuartermasterConfig, "plans" | "categories"> & Partial<Pick<QuartermasterConfig, "providerPriority">>,
  order?: PlanOrder,
): Record<string, ModelRef[]> {
  return Object.fromEntries(Object.entries(config.plans).map(([id, plan]) => [
    id, expandPlan(plan, config.categories, order, config.providerPriority ?? []),
  ]))
}

function stringMap(value: unknown, path: string): Record<string, string> {
  return Object.fromEntries(Object.entries(record(value, path)).map(([key, item]) => [
    string(key, `${path}.${key}`), string(item, `${path}.${key}`),
  ]))
}

function quotaExemptModels(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("quotaExemptModels: expected an array of providerID/modelID strings")
  const seen = new Set<string>()
  return value.map((value, index) => {
    const path = `quotaExemptModels[${index}]`
    const id = string(value, path)
    const split = id.indexOf("/")
    if (split <= 0 || split === id.length - 1 || /\s/.test(id)) {
      throw new Error(`${path}: expected providerID/modelID`)
    }
    const key = JSON.stringify([id.slice(0, split), id.slice(split + 1)])
    if (seen.has(key)) throw new Error(`${path}: duplicate model exemption`)
    seen.add(key)
    return id
  })
}

// Display-only monthly caps. The key is the same "providerID/modelID" the quota
// efficiency rows use; an invalid key or amount names that key so a typo is easy
// to find. There is no duplicate check: a JSON object already keeps the last value.
function planAllowances(value: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [rawKey, raw] of Object.entries(record(value, "planAllowances"))) {
    const path = `planAllowances.${rawKey}`
    const key = string(rawKey, path)
    const split = key.indexOf("/")
    if (split <= 0 || split === key.length - 1 || /\s/.test(key)) {
      throw new Error(`${path}: expected providerID/modelID`)
    }
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
      throw new Error(`${path}: expected a positive dollar amount`)
    }
    out[key] = raw
  }
  return out
}

function qualifiedModel(value: unknown, path: string): ModelRef {
  const id = string(value, path)
  const split = id.indexOf("/")
  if (split <= 0 || split === id.length - 1 || /\s/.test(id)) {
    throw new Error(`${path}: expected providerID/modelID`)
  }
  return { providerID: id.slice(0, split), modelID: id.slice(split + 1) }
}

function sharedRateLimits(value: unknown): ModelRef[][] {
  if (!Array.isArray(value)) throw new Error("sharedRateLimits: expected an array of model groups")
  const membership = new Set<string>()
  return value.map((group, index) => {
    const path = `sharedRateLimits[${index}]`
    if (!Array.isArray(group)) throw new Error(`${path}: expected an array of providerID/modelID strings`)
    if (group.length < 2) throw new Error(`${path}: expected at least two models`)
    const seen = new Set<string>()
    return group.map((item, modelIndex) => {
      const modelPath = `${path}[${modelIndex}]`
      const ref = qualifiedModel(item, modelPath)
      const key = JSON.stringify([ref.providerID, ref.modelID])
      if (seen.has(key)) throw new Error(`${modelPath}: duplicate model in group`)
      if (membership.has(key)) throw new Error(`${modelPath}: model belongs to another shared rate-limit group`)
      seen.add(key)
      membership.add(key)
      return ref
    })
  })
}

function probeModels(value: unknown): ModelRef[] {
  if (!Array.isArray(value)) throw new Error("probeRateLimits: expected an array of providerID/modelID strings")
  const seen = new Set<string>()
  return value.map((item, index) => {
    const path = `probeRateLimits[${index}]`
    const ref = modelRef(item, path)
    const key = JSON.stringify([ref.providerID, ref.modelID, ref.variant ?? null])
    if (seen.has(key)) throw new Error(`${path}: duplicate probe model`)
    seen.add(key)
    return ref
  })
}

function exclusiveModels(value: unknown): ModelRef[] {
  if (!Array.isArray(value)) throw new Error("exclusiveModels: expected an array of providerID/modelID strings")
  const seen = new Set<string>()
  return value.map((item, index) => {
    const path = `exclusiveModels[${index}]`
    const id = string(item, path)
    const split = id.indexOf("/")
    if (split <= 0 || split === id.length - 1 || /\s/.test(id)) throw new Error(`${path}: expected providerID/modelID`)
    const ref = { providerID: id.slice(0, split), modelID: id.slice(split + 1) }
    const key = JSON.stringify([ref.providerID, ref.modelID])
    if (seen.has(key)) throw new Error(`${path}: duplicate exclusive model`)
    seen.add(key)
    return ref
  })
}

function duration(value: unknown, path: string, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${path}: expected a positive safe integer number of milliseconds`)
  }
  return value
}

function flag(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== "boolean") throw new Error(`${path}: expected a boolean`)
  return value
}

function modulesFrom(value: unknown, fallback: number): Record<string, ModuleProfile> {
  return Object.fromEntries(Object.entries(record(value, "modules")).map(([id, value]) => {
    const path = `modules.${id}`
    string(id, path)
    const profile = record(value, path)
    for (const key of Object.keys(profile)) {
      if (key !== "models" && key !== "cooldownMs") throw new Error(`${path}.${key}: unknown field`)
    }
    const cooldownMs = duration(profile.cooldownMs, `${path}.cooldownMs`, fallback)
    if (!Array.isArray(profile.models) || profile.models.length === 0) {
      throw new Error(`${path}: expected a non-empty models array`)
    }
    const seen = new Set<string>()
    const models = profile.models.map((value, index) => {
      const modelPath = `${path}.models[${index}]`
      const item: Record<string, unknown> = isRecord(value) ? value : { id: value }
      const { cooldownMs: override, ...reference } = item
      const ref = modelRef(reference, modelPath)
      const key = JSON.stringify([ref.providerID, ref.modelID])
      if (seen.has(key)) throw new Error(`${modelPath}: duplicate model candidate`)
      seen.add(key)
      return { ...ref, cooldownMs: duration(override, `${modelPath}.cooldownMs`, cooldownMs) }
    })
    return [id, { models, cooldownMs }]
  }))
}

function budgetsFrom(value: unknown): TokenBudgetConfig[] {
  if (!Array.isArray(value)) throw new Error("budgets: expected an array")
  const seen = new Set<string>()
  return value.map((item, index) => {
    const path = `budgets[${index}]`
    const budget = record(item, path)
    for (const key of Object.keys(budget)) {
      if (!["id", "dimension", "mode", "target", "limitTokens", "limitUSD", "windowMs", "calendarWindow"].includes(key)) {
        throw new Error(`${path}.${key}: unknown field`)
      }
    }
    const id = string(budget.id, `${path}.id`)
    if (seen.has(id)) throw new Error(`${path}.id: duplicate budget ID`)
    seen.add(id)
    const dimension = budget.dimension
    if (!["project", "provider", "model", "plugin"].includes(String(dimension))) {
      throw new Error(`${path}.dimension: expected project, provider, model, or plugin`)
    }
    const mode = budget.mode === undefined ? "advisory" : budget.mode
    if (mode !== "advisory" && mode !== "strict") {
      throw new Error(`${path}.mode: expected advisory or strict`)
    }
    const target = budget.target === undefined ? undefined : string(budget.target, `${path}.target`)
    if (dimension === "project" && target !== undefined) {
      throw new Error(`${path}.target: project budgets do not accept a target`)
    }
    if (dimension !== "project" && target === undefined) {
      throw new Error(`${path}.target: required for ${String(dimension)} budgets`)
    }
    if (dimension === "model") {
      const split = target!.indexOf("/")
      if (split <= 0 || split === target!.length - 1 || /\s/.test(target!)) {
        throw new Error(`${path}.target: expected providerID/modelID`)
      }
    }
    const positiveInteger = (key: "limitTokens" | "windowMs") => {
      const number = budget[key]
      if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) {
        throw new Error(`${path}.${key}: expected a positive safe integer`)
      }
      return number
    }
    const limitTokens = budget.limitTokens === undefined
      ? undefined
      : positiveInteger("limitTokens")
    const limitUSD = budget.limitUSD === undefined
      ? undefined
      : (() => {
        const amount = budget.limitUSD
        if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
          throw new Error(`${path}.limitUSD: expected a finite number greater than zero`)
        }
        const scaled = amount * 1_000_000
        if (!Number.isFinite(scaled) || Math.round(scaled) !== scaled) {
          throw new Error(`${path}.limitUSD: expected at most six decimal places`)
        }
        return amount
      })()
    if (limitTokens === undefined && limitUSD === undefined) {
      throw new Error(`${path}: specify at least one of limitTokens or limitUSD`)
    }
    if ((budget.windowMs === undefined) === (budget.calendarWindow === undefined)) {
      throw new Error(`${path}: specify exactly one of windowMs or calendarWindow`)
    }
    let calendarWindow: TokenBudgetCalendarWindow | undefined
    if (budget.calendarWindow !== undefined) {
      const calendar = record(budget.calendarWindow, `${path}.calendarWindow`)
      for (const key of Object.keys(calendar)) {
        if (key !== "unit" && key !== "timeZone") {
          throw new Error(`${path}.calendarWindow.${key}: unknown field`)
        }
      }
      const unit = calendar.unit
      if (unit !== "day" && unit !== "week" && unit !== "month") {
        throw new Error(`${path}.calendarWindow.unit: expected day, week, or month`)
      }
      const timeZone = calendar.timeZone === undefined
        ? "UTC"
        : string(calendar.timeZone, `${path}.calendarWindow.timeZone`)
      try {
        new Intl.DateTimeFormat("en", { timeZone }).format(0)
      } catch {
        throw new Error(`${path}.calendarWindow.timeZone: expected an IANA timezone`)
      }
      calendarWindow = { unit, timeZone }
    }
    return {
      id,
      dimension: dimension as TokenBudgetDimension,
      mode,
      ...(target === undefined ? {} : { target }),
      ...(limitTokens === undefined ? {} : { limitTokens }),
      ...(limitUSD === undefined ? {} : { limitUSD }),
      ...(budget.windowMs === undefined ? {} : { windowMs: positiveInteger("windowMs") }),
      ...(calendarWindow === undefined ? {} : { calendarWindow }),
    }
  })
}

function tokenRatesFrom(value: unknown): TokenRateConfig[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error("tokenRates: expected an array of at most 100 rates")
  const seen = new Set<string>()
  return value.map((item, index) => {
    const path = `tokenRates[${index}]`
    const rate = record(item, path)
    for (const key of Object.keys(rate)) {
      if (![
        "providerID", "modelID", "variant", "inputPerMillion", "outputPerMillion", "currency", "source", "asOf",
      ].includes(key)) throw new Error(`${path}.${key}: unknown field`)
    }
    const providerID = string(rate.providerID, `${path}.providerID`)
    const modelID = string(rate.modelID, `${path}.modelID`)
    const variant = rate.variant === undefined ? undefined : string(rate.variant, `${path}.variant`)
    const key = JSON.stringify([providerID, modelID, variant ?? null])
    if (seen.has(key)) throw new Error(`${path}: duplicate provider/model/variant rate`)
    seen.add(key)
    const price = (field: "inputPerMillion" | "outputPerMillion") => {
      const value = rate[field]
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new Error(`${path}.${field}: expected a finite non-negative rate`)
      }
      return value
    }
    const currency = string(rate.currency, `${path}.currency`)
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`${path}.currency: expected a three-letter uppercase currency code`)
    if (typeof rate.asOf !== "number" || !Number.isSafeInteger(rate.asOf) || rate.asOf < 0) {
      throw new Error(`${path}.asOf: expected a non-negative safe integer timestamp`)
    }
    return {
      providerID, modelID,
      ...(variant === undefined ? {} : { variant }),
      inputPerMillion: price("inputPerMillion"),
      outputPerMillion: price("outputPerMillion"),
      currency,
      source: string(rate.source, `${path}.source`),
      asOf: rate.asOf,
    }
  })
}

function localEndpoints(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(record(value, "localEndpoints")).map(([provider, value]) => {
    const path = `localEndpoints.${provider}`
    let url: URL
    try {
      url = new URL(string(value, path))
    } catch {
      throw new Error(`${path}: expected a loopback HTTP(S) URL`)
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash
    ) throw new Error(`${path}: expected a loopback HTTP(S) URL without credentials or query`)
    return [string(provider, path), url.toString()]
  }))
}

// Path shape, not the gateway OS, determines case sensitivity. No filesystem I/O.
function projectDirectoryKey(value: string): string | undefined {
  if (!value || value !== value.trim() || value.length > 1024 || /[\u0000-\u001f\u007f-\u009f*?]/.test(value)) return undefined
  const slashed = value.replace(/\\/g, "/")
  const drive = /^[a-z]:\//i.test(slashed)
  const unc = slashed.startsWith("//")
  if (!drive && !unc && !slashed.startsWith("/")) return undefined
  // A backslash-rooted Windows path is relative to the current drive.
  if (!drive && !unc && value.startsWith("\\")) return undefined
  const parts = slashed.split("/").filter(Boolean)
  if (parts.some((part) => part === "." || part === "..")) return undefined
  if (parts.length < (drive ? 2 : unc ? 3 : 1)) return undefined
  const key = `${unc ? "//" : drive ? "" : "/"}${parts.join("/")}`
  return drive || unc ? key.toLowerCase() : key
}

function ignoredDirectories(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 200) {
    throw new Error("ignoredProjectDirectories: expected an array of at most 200 absolute directories")
  }
  return value.map((entry, index) => {
    if (typeof entry !== "string" || projectDirectoryKey(entry) === undefined) {
      throw new Error(`ignoredProjectDirectories[${index}]: expected an absolute non-root directory, at most 1024 characters, without controls, globs or dot segments`)
    }
    return entry
  })
}

export function isIgnoredProjectDirectory(directory: string, ignored: readonly string[]): boolean {
  const key = projectDirectoryKey(directory)
  return key !== undefined && ignored.some((entry) => {
    const root = projectDirectoryKey(entry)
    return root !== undefined && (key === root || key.startsWith(`${root}/`))
  })
}

/** Preferred provider IDs: trimmed, first occurrence kept, order preserved. */
function providerPriorityList(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("providerPriority: expected an array of provider IDs")
  const seen = new Set<string>()
  const out: string[] = []
  value.forEach((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`providerPriority[${index}]: expected a non-empty provider ID`)
    }
    const id = entry.trim()
    // Reject whitespace inside an entry (e.g. `provider: gemini`) and any
    // colon form other than a single non-empty `providerID:family` pair.
    if (!/^[^:\s]+(?::[^:\s]+)?$/.test(id)) {
      throw new Error(`providerPriority[${index}]: expected providerID or providerID:family`)
    }
    if (seen.has(id)) return
    seen.add(id)
    out.push(id)
  })
  return out
}

export function parseConfig(input: unknown = {}): QuartermasterConfig {
  const options = record(input, "options")
  const fields = new Set([
    "plans", "categories", "agents", "workTypes", "usageSources", "quotaExemptModels", "exclusiveModels", "sharedRateLimits", "providerCooldownMs",
    "localHealthTimeoutMs", "localEndpoints", "budgets", "tokenRates", "modules", "probeRateLimits", "probeIntervalMs",
    "probeMaxBackoffMs", "fetchApiPrices", "ignoredProjectDirectories", "providerPriority", "planAllowances", "goAllowanceTier",
    "preferExpiringBankedResets", "bankedResetExpiryHorizonMs",
  ])
  for (const key of Object.keys(options)) {
    if (!fields.has(key)) throw new Error(`options.${key}: unknown field`)
  }

  const categories = options.categories === undefined ? {} : categoriesFrom(options.categories)
  const plans = options.plans === undefined ? {} : plansFrom(options.plans, categories)
  const agents = options.agents === undefined ? {} : stringMap(options.agents, "agents")
  const workTypes = options.workTypes === undefined ? {} : stringMap(options.workTypes, "workTypes")
  const usageSources = options.usageSources === undefined ? {} : stringMap(options.usageSources, "usageSources")
  const budgets = options.budgets === undefined ? undefined : budgetsFrom(options.budgets)
  const tokenRates = options.tokenRates === undefined ? undefined : tokenRatesFrom(options.tokenRates)
  const providerCooldownMs = duration(options.providerCooldownMs, "providerCooldownMs", DEFAULTS.providerCooldownMs)
  const modules = options.modules === undefined ? undefined : modulesFrom(options.modules, providerCooldownMs)
  for (const [provider, source] of Object.entries(usageSources)) {
    if (!["go", "codex", "cursor", "claude-agent", "antigravity"].includes(source)) {
      throw new Error(`usageSources.${provider}: expected one of go, codex, cursor, claude-agent, antigravity`)
    }
  }
  const exemptModels = options.quotaExemptModels === undefined ? [] : quotaExemptModels(options.quotaExemptModels)
  const exclusive = options.exclusiveModels === undefined ? [] : exclusiveModels(options.exclusiveModels)
  const sharedLimits = options.sharedRateLimits === undefined ? [] : sharedRateLimits(options.sharedRateLimits)
  const probeLimits = options.probeRateLimits === undefined ? [] : probeModels(options.probeRateLimits)
  const probeIntervalMs = duration(options.probeIntervalMs, "probeIntervalMs", DEFAULTS.probeIntervalMs)
  const probeMaxBackoffMs = duration(options.probeMaxBackoffMs, "probeMaxBackoffMs", DEFAULTS.probeMaxBackoffMs)
  const local = options.localEndpoints === undefined ? {} : localEndpoints(options.localEndpoints)
  const planAllowanceCaps = options.planAllowances === undefined ? undefined : planAllowances(options.planAllowances)
  const goAllowanceTier = options.goAllowanceTier
  if (goAllowanceTier !== undefined && goAllowanceTier !== "go" && goAllowanceTier !== "go-plus" && goAllowanceTier !== "go-teams") {
    throw new Error("goAllowanceTier: expected one of go, go-plus, go-teams")
  }
  const fetchApiPrices = flag(options.fetchApiPrices, "fetchApiPrices", true)
  const preferExpiringBankedResets = flag(options.preferExpiringBankedResets, "preferExpiringBankedResets", false)
  const bankedResetExpiryHorizonMs = duration(options.bankedResetExpiryHorizonMs, "bankedResetExpiryHorizonMs", DEFAULTS.bankedResetExpiryHorizonMs)

  for (const [agent, plan] of Object.entries(agents)) {
    if (!Object.hasOwn(plans, plan)) throw new Error(`agents.${agent}: unknown plan "${plan}"`)
  }
  for (const [workType, plan] of Object.entries(workTypes)) {
    if (!Object.hasOwn(plans, plan)) throw new Error(`workTypes.${workType}: unknown plan "${plan}"`)
  }

  return {
    plans,
    categories,
    agents,
    workTypes,
    usageSources,
    ...(budgets === undefined ? {} : { budgets }),
    ...(tokenRates === undefined ? {} : { tokenRates }),
    ...(modules === undefined ? {} : { modules }),
    quotaExemptModels: exemptModels,
    exclusiveModels: exclusive,
    sharedRateLimits: sharedLimits,
    probeRateLimits: probeLimits,
    probeIntervalMs,
    probeMaxBackoffMs,
    providerCooldownMs,
    localHealthTimeoutMs: duration(options.localHealthTimeoutMs, "localHealthTimeoutMs", DEFAULTS.localHealthTimeoutMs),
    localEndpoints: local,
    // Adoption assigns parsed settings in place; an omitted option must clear a previous value.
    planAllowances: planAllowanceCaps,
    goAllowanceTier,
    fetchApiPrices,
    ignoredProjectDirectories: options.ignoredProjectDirectories === undefined ? [] : ignoredDirectories(options.ignoredProjectDirectories),
    providerPriority: options.providerPriority === undefined ? [] : providerPriorityList(options.providerPriority),
    preferExpiringBankedResets,
    bankedResetExpiryHorizonMs,
  }
}
