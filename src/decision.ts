import { createHash } from "node:crypto"
import type { CategoryDef, ModelRef } from "./config.ts"
import { modelMatchesFamily } from "./quota-estimates.ts"

/** The provider window that decides urgency for one model. */
export interface QuotaClock {
  /** When that window resets, in epoch milliseconds. */
  resetsAt?: number
  /** Used share of that window, 0-100. */
  usedPercent?: number
}

export type QuotaLookup = (model: Pick<ModelRef, "providerID" | "modelID">) => QuotaClock | undefined

/**
 * A category's members in preference order.
 *
 * The window that resets first wins, because quota that resets is quota that
 * expires; using it now is the only way to spend it. Equal resets prefer the
 * window with more used, so a nearly-spent bucket empties before a fresh one.
 * `pick.path` then breaks provider ties, and the file's order breaks the rest.
 *
 * `pick.by: "in-order"` (or no pick at all) returns the file's order untouched,
 * which is what keeps two models on one provider in the sequence you wrote.
 */
export function orderCategory(category: CategoryDef, clock: QuotaLookup): readonly ModelRef[] {
  if (category.pick?.by !== "reset-soonest") return category.models
  const path = new Map((category.pick.path ?? []).map((provider, index) => [provider, index]))
  const far = Number.MAX_SAFE_INTEGER
  return category.models
    .map((model) => ({ model, quota: clock(model) }))
    .sort((left, right) => {
      const leftReset = left.quota?.resetsAt
      const rightReset = right.quota?.resetsAt
      if (leftReset !== rightReset) {
        if (leftReset === undefined) return 1
        if (rightReset === undefined) return -1
        return leftReset - rightReset
      }
      const used = (right.quota?.usedPercent ?? -1) - (left.quota?.usedPercent ?? -1)
      if (used !== 0) return used
      return (path.get(left.model.providerID) ?? far) - (path.get(right.model.providerID) ?? far)
    })
    .map(({ model }) => model)
}

const UNRANKED_PRIORITY = Number.MAX_SAFE_INTEGER

function providerPriorityRanker(providerPriority: readonly string[]): (model: ModelRef) => number {
  if (providerPriority.length === 0) return () => UNRANKED_PRIORITY
  const bareRank = new Map(providerPriority.map((providerID, index) => [providerID, index]))
  return (model) => familyPlace(model, providerPriority) ?? bareRank.get(model.providerID) ?? UNRANKED_PRIORITY
}

/**
 * Models listed in `providerPriority` come first, ranked by list position.
 * The earliest matching `providerID:family` entry overrides a bare `providerID`
 * for that model: it takes the family entry's position, not the bare entry's.
 * Equal ranks and unlisted models keep their relative order. `expandPlan`
 * applies this per category (except weighted/window-protection strategies,
 * which use it as a tie-breaker), so plan slot order never changes.
 */
export function prioritizeProviders(models: readonly ModelRef[], providerPriority: readonly string[]): ModelRef[] {
  if (providerPriority.length === 0) return models.slice()
  const rank = providerPriorityRanker(providerPriority)
  const preferred: Array<{ model: ModelRef; rank: number; index: number }> = []
  const rest: ModelRef[] = []
  models.forEach((model, index) => {
    const place = rank(model)
    if (place === UNRANKED_PRIORITY) rest.push(model)
    else preferred.push({ model, rank: place, index })
  })
  preferred.sort((left, right) => left.rank - right.rank || left.index - right.index)
  return [...preferred.map((entry) => entry.model), ...rest]
}

/** Index of the earliest `providerID:family` entry this model matches, if any. */
function familyPlace(model: ModelRef, providerPriority: readonly string[]): number | undefined {
  const providerID = model.providerID.toLowerCase()
  for (let index = 0; index < providerPriority.length; index++) {
    const entry = providerPriority[index]!
    const colon = entry.indexOf(":")
    if (colon <= 0 || colon === entry.length - 1) continue
    if (entry.slice(0, colon).toLowerCase() !== providerID) continue
    if (modelMatchesFamily(model.modelID, entry.slice(colon + 1))) return index
  }
  return undefined
}

/** How fast a provider's tightest window lets this model spend: percent per minute. */
export type QuotaPace = (model: Pick<ModelRef, "providerID" | "modelID">) => number | undefined

/**
 * A category's members by how much room each provider can sustain.
 *
 * A request is charged to every window at once, so the window with the least
 * room per remaining minute is the one that decides how hard a provider can be
 * used. That figure already answers "how much of the weekly is left for each
 * remaining 5-hour block": a rate is the budget per block divided by the block's
 * length. The provider that can absorb the most per minute goes first; a
 * provider with no fresh clock sorts last; ties fall to `pick.path`, then to the
 * file's order.
 */
export function orderCategoryByPace(category: CategoryDef, pace: QuotaPace): readonly ModelRef[] {
  return orderByPace(category, pace, "pace")
}

/** `window-protection`: the same pace ranking, already scaled by its factor. */
export function orderCategoryByProtectedPace(
  category: CategoryDef,
  pace: QuotaPace,
  providerPriority: readonly string[] = [],
): readonly ModelRef[] {
  return orderByPace(category, pace, "window-protection", providerPriority)
}

function orderByPace(
  category: CategoryDef,
  pace: QuotaPace,
  strategy: "pace" | "window-protection",
  providerPriority: readonly string[] = [],
): readonly ModelRef[] {
  if (category.pick?.by !== strategy) return category.models
  const path = new Map((category.pick.path ?? []).map((provider, index) => [provider, index]))
  const rank = providerPriorityRanker(providerPriority)
  const far = Number.MAX_SAFE_INTEGER
  return category.models
    .map((model) => ({ model, pace: pace(model), priority: rank(model) }))
    .sort((left, right) => {
      if (left.pace !== right.pace) {
        if (left.pace === undefined) return 1
        if (right.pace === undefined) return -1
        return right.pace - left.pace
      }
      // Tie-break order (shared across weighted-pace, weighted-priority, and
      // window-protection): providerPriority rank, then pick.path, then file order.
      if (left.priority !== right.priority) return left.priority - right.priority
      return (path.get(left.model.providerID) ?? far) - (path.get(right.model.providerID) ?? far)
    })
    .map(({ model }) => model)
}

/**
 * One provider's uniform draw from [0,1) for a seed. SHA-256 keeps it stable
 * across processes, so a restarted router repeats the same assignment instead
 * of keeping a scheduler or RNG. Only the provider ID is hashed: a second model
 * on that provider must not add a second chance to win.
 */
export function providerDraw(seed: string, providerID: string): number {
  const digest = createHash("sha256").update(seed).update("\0").update(providerID).digest()
  const draw = digest.readUIntBE(0, 6) / 2 ** 48
  // A zero draw (probability 2^-48) would make the race infinite; nudge it into
  // the open interval at the same scale as the smallest non-zero draw.
  return draw === 0 ? 2 ** -48 : draw
}

/**
 * Rendezvous score: lower wins, and the chance a provider wins is weight / total
 * weight. Weight here is the softened headroom (the square root of the remaining
 * percentage points), boosted while the provider is behind its monthly reserve
 * line, not the raw percentage.
 */
export function weightedProviderScore(seed: string, providerID: string, weight: number | undefined): number {
  const valid = validWeight(weight)
  if (valid === undefined) return Number.POSITIVE_INFINITY
  return -Math.log(providerDraw(seed, providerID)) / valid
}

/**
 * Weighted provider allocation for one request. Providers race once each, with
 * a weight equal to their remaining headroom -- the percentage points left in
 * their tightest window -- softened with a square root, so over many independent
 * seeds the first provider picked appears in proportion to that softened
 * headroom, closer to an even split than raw headroom would give. A provider
 * behind its monthly reserve line (50% spent with a week to go, ramping to 100%
 * at the reset) gets `1 + monthlyDeficit / 25` times that weight. Window length
 * is not part of the weight: a per-minute rate would let a freshly reset 5-hour
 * block outbid a monthly allowance by roughly a hundredfold. True weighted
 * rendezvous, not a sort that would always name the same winner. Unknown, zero,
 * negative and non-finite weights always rank last; ties fall to
 * `providerPriority`, then `pick.path`, then to the file's order (and
 * `providerPriority` also orders siblings within a provider group).
 */
export function orderCategoryByWeightedPace(
  category: CategoryDef,
  weight: (model: Pick<ModelRef, "providerID" | "modelID">) => number | undefined,
  seed: string,
  groupKey: (model: Pick<ModelRef, "providerID" | "modelID">) => string = (model) => model.providerID,
  providerPriority: readonly string[] = [],
): readonly ModelRef[] {
  return orderCategoryByProviderWeight(category, "weighted-pace", (model) => weight(model), seed, groupKey, providerPriority)
}

/** Each step down the list keeps half the weight of the one above it. */
const PRIORITY_STEP = 0.5

/**
 * A model's `weighted-priority` weight before headroom is applied: its `pick.weights`
 * number when the category sets them (an unlisted model keeps 1), otherwise half
 * the weight of the entry above it, so the first model races twice as hard as
 * the second and four times as hard as the third. The step is counted by exact
 * entry: a second variant of a model already listed is its own position, not a
 * copy of the first.
 */
export function priorityWeight(category: CategoryDef, model: Pick<ModelRef, "providerID" | "modelID" | "variant">): number {
  const weights = category.pick?.weights
  const key = `${model.providerID}/${model.modelID}`
  if (weights !== undefined) return Object.hasOwn(weights, key) ? weights[key]! : 1
  const index = category.models.findIndex((entry) =>
    entry.providerID === model.providerID && entry.modelID === model.modelID && entry.variant === model.variant)
  return PRIORITY_STEP ** Math.max(0, index)
}

/**
 * `weighted-priority`: the same weighted race, with the headroom draw weight
 * (softened, and boosted by any monthly deficit) multiplied by the model's place
 * in the category. Usage still moves the pick -- a preferred provider whose
 * headroom is nearly gone loses -- but a later entry needs a clearly larger
 * headroom to overtake the ones written above it. Within a provider group,
 * larger resolved weights (explicit or positional) still order siblings ahead
 * of `providerPriority` tie-breaking.
 */
export function orderCategoryByWeightedPriority(
  category: CategoryDef,
  weight: (model: Pick<ModelRef, "providerID" | "modelID">) => number | undefined,
  seed: string,
  groupKey: (model: Pick<ModelRef, "providerID" | "modelID">) => string = (model) => model.providerID,
  providerPriority: readonly string[] = [],
): readonly ModelRef[] {
  return orderCategoryByProviderWeight(
    category,
    "weighted-priority",
    (model) => {
      const room = weight(model)
      return room === undefined ? undefined : room * priorityWeight(category, model)
    },
    seed,
    groupKey,
    providerPriority,
  )
}

function orderCategoryByProviderWeight(
  category: CategoryDef,
  by: "weighted-pace" | "weighted-priority",
  weight: (model: ModelRef) => number | undefined,
  seed: string,
  groupKey: (model: Pick<ModelRef, "providerID" | "modelID">) => string = (model) => model.providerID,
  providerPriority: readonly string[] = [],
): readonly ModelRef[] {
  if (category.pick?.by !== by) return category.models
  const path = new Map((category.pick.path ?? []).map((provider, index) => [provider, index]))
  const rank = providerPriorityRanker(providerPriority)
  const far = Number.MAX_SAFE_INTEGER
  const groups = new Map<string, { members: Array<{ model: ModelRef; declaredIndex: number }>; index: number }>()
  category.models.forEach((model, declaredIndex) => {
    const key = groupKey(model)
    const group = groups.get(key)
    if (group) group.members.push({ model, declaredIndex })
    else groups.set(key, { members: [{ model, declaredIndex }], index: groups.size })
  })
  return [...groups]
    .flatMap(([key, group]) => {
      const weighted = group.members.map(({ model, declaredIndex }) => ({
        model,
        declaredIndex,
        weight: validWeight(weight(model)),
        priority: rank(model),
      }))
      // One group races once, on its strongest member: a group carrying a
      // preferred model must not be penalised by the one written below it.
      const groupScore = weightedProviderScore(seed, key, strongest(weighted.map((entry) => entry.weight)))
      const pathRank = path.get(key) ?? path.get(group.members[0]!.model.providerID) ?? far
      return weighted.map((entry) => ({
        ...entry,
        groupScore,
        pathRank,
        groupIndex: group.index,
      }))
    })
    .sort((left, right) => {
      if (left.groupScore !== right.groupScore) return left.groupScore < right.groupScore ? -1 : 1
      // In weighted-priority, stronger resolved weights still outrank weaker
      // siblings; on unknown weights (groupScore Infinity), weight is undefined
      // everywhere so ties fall straight to providerPriority.
      if (by === "weighted-priority") {
        const byWeight = (right.weight ?? 0) - (left.weight ?? 0)
        if (byWeight !== 0) return byWeight
      }
      // Tie-break order (shared across weighted-pace, weighted-priority, and
      // window-protection): per-candidate providerPriority rank, then pick.path,
      // then group/declared file order.
      if (left.priority !== right.priority) return left.priority - right.priority
      if (left.pathRank !== right.pathRank) return left.pathRank - right.pathRank
      return left.groupIndex !== right.groupIndex ? left.groupIndex - right.groupIndex : left.declaredIndex - right.declaredIndex
    })
    .map((entry) => entry.model)
}

function validWeight(weight: number | undefined): number | undefined {
  return typeof weight === "number" && Number.isFinite(weight) && weight > 0 ? weight : undefined
}

function strongest(weights: readonly (number | undefined)[]): number | undefined {
  let best: number | undefined
  for (const weight of weights) {
    const valid = validWeight(weight)
    if (valid !== undefined && (best === undefined || valid > best)) best = valid
  }
  return best
}

/** Soonest banked-reset expiry first; a reset with no known expiry (`null`) sorts last. */
export function compareResetExpiry(left: number | null, right: number | null): number {
  return (left ?? Infinity) - (right ?? Infinity) || 0
}

/**
 * Promote already-eligible models that have an unambiguously applicable banked
 * reset to the front of an already-ordered category.
 *
 * Callers must pass an `eligible` check so ineligible candidates are never
 * boosted and the banked-reset preference never feeds strategy group scores.
 * Promoted candidates sort by `compareResetExpiry`; ties and non-promoted candidates
 * preserve `models`'s order.
 */
export function preferExpiringBankedResets(
  models: readonly ModelRef[],
  expiringResetAt: (model: ModelRef) => number | null | undefined,
  eligible: (model: ModelRef) => boolean,
): readonly ModelRef[] {
  const boosted: Array<{ model: ModelRef; expiresAt: number | null; index: number }> = []
  const rest: ModelRef[] = []
  models.forEach((model, index) => {
    if (!eligible(model)) {
      rest.push(model)
      return
    }
    const expiresAt = expiringResetAt(model)
    if (expiresAt === null || Number.isFinite(expiresAt)) {
      boosted.push({ model, expiresAt: expiresAt as number | null, index })
    } else {
      rest.push(model)
    }
  })
  if (boosted.length === 0) return models
  boosted.sort((left, right) => compareResetExpiry(left.expiresAt, right.expiresAt) || left.index - right.index)
  const next = [...boosted.map((entry) => entry.model), ...rest]
  return next.every((model, index) => model === models[index]) ? models : next
}
