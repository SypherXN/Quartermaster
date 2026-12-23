import type { ModelRef, QuartermasterConfig } from "./config.ts"
import type { QuotaClock } from "./decision.ts"
import { QUOTA_BLOCK_PERCENT, claudeWindowModel, freshObservationAt, isMonthlyWindow, modelMatchesFamily, parseWindowName, quotaBlockPercent, windowFamily, type QuotaEstimates } from "./quota-estimates.ts"
import { modelKey, type ModelEligibility } from "./select.ts"
import type { BankedReset, UsageReadResult, UsageSource, UsageSourceID, UsageWindow } from "./usage.ts"

export { QUOTA_BLOCK_PERCENT }

/**
 * No window is scored over a horizon longer than this. A percentage is only
 * comparable within one window, so an uncapped monthly window divides a small
 * remainder by a month and reports a rate no weekly or 5-hour window can match
 * downwards, which pins every race against that provider. Beyond a week the
 * difference no longer changes what a router should do, so the urgency saturates.
 */
const PACE_HORIZON_MINUTES = 7 * 24 * 60

export type ModuleQuota = "unknown" | "available" | "limited"

/**
 * Filter a source's windows to the families matching `modelID`.
 *
 * A source with no families, or with one family and no provider-wide window, is
 * a single bucket and keeps every window. When one prefixed family sits beside a
 * provider-wide (unprefixed) window, the family stays isolated: only a model
 * that matches it sees its windows, and every model keeps the provider-wide ones.
 * Two or more families keep the original filter: a matching model is narrowed to
 * its family, and an unmatched model keeps every window.
 */
function modelWindows(source: UsageSource, modelID: string): readonly UsageWindow[] {
  const families = new Set<string>()
  const windowFamilies = source.windows.map((window) => {
    const family = windowFamily(window.name)
    if (family !== undefined) families.add(family)
    return family
  })
  if (families.size === 0) {
    const own = source.windows.filter((window) => {
      const scoped = claudeWindowModel(window.name)
      return scoped === undefined || modelMatchesFamily(modelID, scoped)
    })
    return own.length === source.windows.length ? source.windows : own
  }

  const matched = new Set<string>()
  for (const family of families) {
    if (modelMatchesFamily(modelID, family)) matched.add(family)
  }

  const providerWide = windowFamilies.includes(undefined)
  if (families.size === 1 && providerWide) {
    return matched.size === 0
      ? source.windows.filter((_, index) => windowFamilies[index] === undefined)
      : source.windows.filter((_, index) => {
        const family = windowFamilies[index]
        return family === undefined || matched.has(family)
      })
  }

  if (families.size < 2) return source.windows
  if (matched.size === 0) return source.windows
  return source.windows.filter((_, index) => {
    const family = windowFamilies[index]
    return family !== undefined && matched.has(family)
  })
}

/**
 * The group a model races and is prioritised in: its provider alone, or
 * `${providerID}:${family}` when the provider's usage source reports two or more
 * window families and the model matches one of them. Single-family sources keep
 * the plain provider ID, so existing behaviour is unchanged.
 */
export function quotaGroupKey(
  usageSources: QuartermasterConfig["usageSources"],
  usage: UsageReadResult | undefined,
): (model: Pick<ModelRef, "providerID" | "modelID">) => string {
  return (model) => {
    if (!Object.hasOwn(usageSources, model.providerID) || usage?.status !== "ok") return model.providerID
    const source = usage.snapshot.sources[usageSources[model.providerID] as UsageSourceID]
    if (!source) return model.providerID
    const families = new Set<string>()
    for (const window of source.windows) {
      const family = windowFamily(window.name)
      if (family !== undefined) families.add(family)
    }
    if (families.size < 2) return model.providerID
    for (const window of source.windows) {
      const family = windowFamily(window.name)
      if (family !== undefined && modelMatchesFamily(model.modelID, family)) {
        return `${model.providerID}:${family}`
      }
    }
    return model.providerID
  }
}

/** A fresh source's aggregate limit applies only if the windows were not narrowed. */
function quotaExhausted(sourceID: UsageSourceID, source: UsageSource, windows: readonly UsageWindow[]): boolean {
  if (source.availability === "limited" && windows.length === source.windows.length) return true
  return windows.some((window) =>
    window.state === "rate-limited" ||
    (typeof window.usedPercent === "number" && window.usedPercent >= quotaBlockPercent(sourceID, window.name)))
}

export function tracksQuota(
  model: Pick<ModelRef, "providerID" | "modelID">,
  usageSources: QuartermasterConfig["usageSources"],
  quotaExemptModels: readonly string[],
): boolean {
  return Object.hasOwn(usageSources, model.providerID) &&
    !quotaExemptModels.includes(`${model.providerID}/${model.modelID}`)
}

export function buildQuotaEligibility(
  registry: readonly ModelRef[],
  usageSources: QuartermasterConfig["usageSources"],
  quotaExemptModels: readonly string[],
  usage: UsageReadResult | undefined,
  now = Date.now(),
): ReadonlyMap<string, ModelEligibility> {
  const exemptions = new Set(quotaExemptModels)
  const result = new Map<string, ModelEligibility>()

  for (const model of registry) {
    const qualifiedID = `${model.providerID}/${model.modelID}`
    if (exemptions.has(qualifiedID)) {
      result.set(modelKey(model), { status: "available" })
      continue
    }

    const sourceID = Object.hasOwn(usageSources, model.providerID)
      ? usageSources[model.providerID] as UsageSourceID
      : undefined
    // Quota rule: only FRESH evidence of a limit blocks a model. Absent, stale or
    // otherwise unusable usage must never block -- it reads as available here. An
    // unreadable window gives no headroom, so it ranks last instead of vanishing.
    // (moduleUsageDecision intentionally stays stricter: plan eligibility and
    // module gating differ.) Source state stays observable through
    // status/diagnoseSession (src/agent-routing.ts). Freshness is evaluated at the
    // routing clock, not the snapshot's frozen `stale` flag, so an observation
    // that ages out stops blocking even while the snapshot still says stale:false.
    const source = sourceID === undefined || usage?.status !== "ok"
      ? undefined
      : usage.snapshot.sources[sourceID]
    const status = source && freshObservationAt(source, now) !== undefined && sourceID !== undefined &&
      quotaExhausted(sourceID, source, modelWindows(source, model.modelID))
      ? "limited" : "available"
    result.set(modelKey(model), { status })
  }

  return result
}

/**
 * Each model's urgency clock: the provider window that resets first, so the
 * decision plans can spend quota before it expires. A window whose reset already
 * passed constrains nothing and is ignored. Stale evidence and untracked
 * providers report nothing and sort last.
 */
export function quotaClocks(
  usageSources: QuartermasterConfig["usageSources"],
  usage: UsageReadResult | undefined,
  now = Date.now(),
): (model: Pick<ModelRef, "providerID" | "modelID">) => QuotaClock | undefined {
  return (model) => {
    if (!Object.hasOwn(usageSources, model.providerID) || usage?.status !== "ok") return undefined
    const source = usage.snapshot.sources[usageSources[model.providerID] as UsageSourceID]
    if (!source || freshObservationAt(source, now) === undefined) return undefined
    let clock: QuotaClock | undefined
    for (const window of modelWindows(source, model.modelID)) {
      // A reset in the past already happened: it constrains nothing and must not
      // read as the most urgent impending reset.
      if (typeof window.resetsAt !== "number" || !(window.resetsAt > now)) continue
      if (
        clock === undefined ||
        window.resetsAt < (clock.resetsAt as number) ||
        (window.resetsAt === clock.resetsAt && (window.usedPercent ?? -1) > (clock.usedPercent ?? -1))
      ) {
        clock = {
          resetsAt: window.resetsAt,
          ...(typeof window.usedPercent === "number" ? { usedPercent: window.usedPercent } : {}),
        }
      }
    }
    return clock
  }
}

/** The tightest sustainable pace among a model's future windows, if any. */
function sourcePace(windows: readonly UsageWindow[], now: number): number | undefined {
  let pace: number | undefined
  for (const window of windows) {
    if (typeof window.resetsAt !== "number" || typeof window.usedPercent !== "number") continue
    const minutes = Math.min((window.resetsAt - now) / 60_000, PACE_HORIZON_MINUTES)
    if (minutes <= 0) continue
    const perMinute = (QUOTA_BLOCK_PERCENT - window.usedPercent) / minutes
    if (pace === undefined || perMinute < pace) pace = perMinute
  }
  return pace
}

/**
 * The same figure for the two evidence strategies, with malformed windows
 * dropped instead of propagating NaN, Infinity or an out-of-range percentage.
 * Only an `ok` window contributes: an unreadable window cannot say how fast the
 * provider may be spent. `quotaPaces` keeps its previous permissive read so old
 * strategies do not move.
 */
function strictPace(windows: readonly UsageWindow[], now: number): number | undefined {
  let pace: number | undefined
  for (const window of windows) {
    if (window.state !== "ok") continue
    const percent = window.usedPercent
    const resetsAt = window.resetsAt
    if (typeof percent !== "number" || !Number.isFinite(percent)) continue
    if (percent < 0 || percent > QUOTA_BLOCK_PERCENT) continue
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) continue
    const minutes = Math.min((resetsAt - now) / 60_000, PACE_HORIZON_MINUTES)
    if (!(minutes > 0) || !Number.isFinite(minutes)) continue
    const perMinute = (QUOTA_BLOCK_PERCENT - percent) / minutes
    if (!Number.isFinite(perMinute) || perMinute < 0) continue
    if (pace === undefined || perMinute < pace) pace = perMinute
  }
  return pace
}

/**
 * The remaining headroom of a provider's tightest window, in percentage points.
 * Window length is deliberately excluded: a per-minute rate lets a freshly reset
 * 5-hour block outbid a monthly allowance by roughly a hundredfold. Malformed
 * windows are dropped instead of propagating NaN or an out-of-range percentage.
 * Only an `ok` window contributes: dropping an unreadable window would read as
 * an empty provider, so a model whose windows are all unreadable has no headroom.
 * A window that reports a percentage but no reset clock (a lane the source does
 * not expose a boundary for) still contributes its remaining percentage: the
 * spend is known, only the runway is not, so it must not sort as if the window
 * were unreadable. A reset already in the past stays skipped, because that
 * percentage is stale.
 */
function strictHeadroom(sourceID: UsageSourceID, windows: readonly UsageWindow[], now: number): number | undefined {
  let headroom: number | undefined
  for (const window of windows) {
    if (window.state !== "ok") continue
    const percent = window.usedPercent
    const resetsAt = window.resetsAt
    if (typeof percent !== "number" || !Number.isFinite(percent)) continue
    if (percent < 0 || percent > QUOTA_BLOCK_PERCENT) continue
    if (typeof resetsAt === "number") {
      // A malformed boundary is unusable evidence, and a past reset means the
      // percentage is stale. Only a missing boundary still contributes.
      if (!Number.isFinite(resetsAt)) continue
      if (!(resetsAt > now)) continue
    }
    const block = quotaBlockPercent(sourceID, window.name)
    const remaining = block < QUOTA_BLOCK_PERCENT && percent >= block
      ? 0
      : QUOTA_BLOCK_PERCENT - percent
    if (!Number.isFinite(remaining) || remaining < 0) continue
    if (headroom === undefined || remaining < headroom) headroom = remaining
  }
  return headroom
}

/**
 * A monthly allowance is about twice a weekly one, so the last week can only
 * consume half of it: the monthly must already be at 50% when a week remains,
 * then ramp to 100% as its reset approaches, or the remainder is wasted.
 */
const MONTHLY_RESERVE_HOURS = 168
const MONTHLY_RESERVE_PERCENT = 50

/** Monthly percentage that should already be spent at this many hours to reset. */
function requiredMonthlyPercent(remainingHours: number): number {
  const ramp = Math.max(0, MONTHLY_RESERVE_HOURS - remainingHours) *
    (MONTHLY_RESERVE_PERCENT / MONTHLY_RESERVE_HOURS)
  return Math.min(QUOTA_BLOCK_PERCENT, Math.max(0, MONTHLY_RESERVE_PERCENT + ramp))
}

/**
 * How many percentage points a provider's monthly window is behind the reserve
 * line, 0 when it is on schedule, `undefined` when it has no usable monthly
 * window. Malformed and already-reset windows are skipped like `strictHeadroom`.
 */
function strictMonthlyDeficit(windows: readonly UsageWindow[], now: number): number | undefined {
  let seen = false
  let deficit = 0
  for (const window of windows) {
    if (typeof window.name !== "string" || !isMonthlyWindow(window.name)) continue
    const percent = window.usedPercent
    const resetsAt = window.resetsAt
    if (typeof percent !== "number" || !Number.isFinite(percent)) continue
    if (percent < 0 || percent > QUOTA_BLOCK_PERCENT) continue
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) continue
    // A reset in the past means the percentage is stale and constrains nothing.
    if (!(resetsAt > now)) continue
    const required = requiredMonthlyPercent((resetsAt - now) / 3_600_000)
    const behind = Math.max(0, required - percent)
    if (!Number.isFinite(behind)) continue
    seen = true
    if (behind > deficit) deficit = behind
  }
  return seen ? deficit : undefined
}

/**
 * How hard each provider can be used right now, in percent of a window per
 * minute: the tightest of its windows, because one request is charged to all of
 * them at once. A rate answers the per-block question too -- how much of the
 * weekly is left for each 5-hour window still to come is the rate times the
 * block's length. Stale evidence, untracked providers and windows with no usable
 * figure report nothing and sort last; a window that has already reset
 * constrains nothing.
 */
export function quotaPaces(
  usageSources: QuartermasterConfig["usageSources"],
  usage: UsageReadResult | undefined,
  now = Date.now(),
): (model: Pick<ModelRef, "providerID" | "modelID">) => number | undefined {
  return (model) => {
    if (!Object.hasOwn(usageSources, model.providerID) || usage?.status !== "ok") return undefined
    const source = usage.snapshot.sources[usageSources[model.providerID] as UsageSourceID]
    if (!source || freshObservationAt(source, now) === undefined) return undefined
    return sourcePace(modelWindows(source, model.modelID), now)
  }
}

/**
 * Headroom with the evidence rules the two weighted strategies share: the source
 * must be authenticated, error-free and observed within the last five minutes.
 * Older snapshots report nothing, exactly like an untracked provider.
 */
export function quotaFreshHeadroom(
  usageSources: QuartermasterConfig["usageSources"],
  usage: UsageReadResult | undefined,
  now = Date.now(),
): (model: Pick<ModelRef, "providerID" | "modelID">) => number | undefined {
  return (model) => {
    if (!Object.hasOwn(usageSources, model.providerID) || usage?.status !== "ok") return undefined
    const sourceID = usageSources[model.providerID] as UsageSourceID
    const source = usage.snapshot.sources[sourceID]
    if (!source || freshObservationAt(source, now) === undefined) return undefined
    return strictHeadroom(sourceID, modelWindows(source, model.modelID), now)
  }
}

/**
 * The monthly reserve deficit with the same evidence rules as
 * `quotaFreshHeadroom`: authenticated, error-free and observed within five
 * minutes. `0` means the provider is on schedule or has no usable monthly
 * window, so it gets no boost; `undefined` means there is no usable evidence at
 * all.
 */
export function quotaMonthlyDeficit(
  usageSources: QuartermasterConfig["usageSources"],
  usage: UsageReadResult | undefined,
  now = Date.now(),
): (model: Pick<ModelRef, "providerID" | "modelID">) => number | undefined {
  return (model) => {
    if (!Object.hasOwn(usageSources, model.providerID) || usage?.status !== "ok") return undefined
    const source = usage.snapshot.sources[usageSources[model.providerID] as UsageSourceID]
    if (!source || freshObservationAt(source, now) === undefined) return undefined
    return strictMonthlyDeficit(modelWindows(source, model.modelID), now) ?? 0
  }
}

/**
 * The protection factor for one window: how much of its sustainable pace is
 * actually usable before the forecast cutoff. `undefined` means the window
 * cannot contribute evidence (no history, flat/no trend, stale data, a guessed
 * or past reset, malformed figures), which leaves the factor neutral at 1.
 */
function windowProtection(
  sourceID: UsageSourceID,
  window: UsageSource["windows"][number],
  estimates: QuotaEstimates,
  now: number,
): number | undefined {
  // A reset the source guessed cannot bound a ratio; leave ordinary pace alone.
  if (window.resetEstimated === true) return undefined
  const percent = window.usedPercent
  const resetsAt = window.resetsAt
  if (typeof percent !== "number" || !Number.isFinite(percent)) return undefined
  if (percent < 0 || percent > QUOTA_BLOCK_PERCENT) return undefined
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= now) return undefined
  const estimate = estimates.estimate(sourceID, window, now)
  if (!estimate || estimate.status !== "estimated") return undefined
  // QuotaEstimates normally enforces these, but a protection factor must not
  // depend on that: a two-point, 15-minute trend is the floor for evidence.
  if (estimate.sampleCount < 2 || estimate.spanMs < 900_000) return undefined
  const rate = estimate.ratePerMinute
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return undefined
  const minutesToReset = (resetsAt - now) / 60_000
  if (!Number.isFinite(minutesToReset) || minutesToReset <= 0) return undefined
  // Derive the cutoff from the current percentage, not a cached cutoffAt, so a
  // percentage that moved since the forecast cannot skew the ratio.
  const minutesToCutoff = (QUOTA_BLOCK_PERCENT - percent) / rate
  const ratio = minutesToCutoff / minutesToReset
  return Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : undefined
}

/**
 * Pace scaled by window protection: each provider's tightest sustainable rate
 * times the smallest ratio across its usable forecasts (exhaustion before reset
 * holds it back; exhaustion after reset never does). Evidence is per provider,
 * so every model on that provider shares it.
 */
export function quotaProtectedPaces(
  usageSources: QuartermasterConfig["usageSources"],
  usage: UsageReadResult | undefined,
  estimates: QuotaEstimates,
  now = Date.now(),
): (model: Pick<ModelRef, "providerID" | "modelID">) => number | undefined {
  return (model) => {
    if (!Object.hasOwn(usageSources, model.providerID) || usage?.status !== "ok") return undefined
    const sourceID = usageSources[model.providerID] as UsageSourceID
    const source = usage.snapshot.sources[sourceID]
    if (!source || freshObservationAt(source, now) === undefined) return undefined
    const windows = modelWindows(source, model.modelID)
    const pace = strictPace(windows, now)
    if (pace === undefined) return undefined
    let factor = 1
    for (const window of windows) {
      const protection = windowProtection(sourceID, window, estimates, now)
      if (protection !== undefined && protection < factor) factor = protection
    }
    const protectedPace = pace * factor
    return Number.isFinite(protectedPace) && protectedPace >= 0 ? protectedPace : undefined
  }
}

export type ModuleUsageSkip = "limited" | "usage-unavailable"
/** Tracked module quota. Unmapped and exempt models stay unknown. Resets never grant availability. */
export function moduleUsageDecision(
  model: Pick<ModelRef, "providerID" | "modelID">,
  usageSources: QuartermasterConfig["usageSources"],
  quotaExemptModels: readonly string[],
  usage: UsageReadResult | undefined,
): { quota: ModuleQuota; skip?: ModuleUsageSkip } {
  if (!tracksQuota(model, usageSources, quotaExemptModels)) return { quota: "unknown" }
  if (usage?.status !== "ok") return { quota: "unknown", skip: "usage-unavailable" }
  const sourceID = usageSources[model.providerID] as UsageSourceID
  const source = usage.snapshot.sources[sourceID]
  if (!source || source.stale) return { quota: "unknown", skip: "usage-unavailable" }
  const windows = modelWindows(source, model.modelID)
  // Only disregard an unknown aggregate when an unreadable sibling explains it.
  if (source.availability === "unknown" &&
    !source.windows.some((window) => window.state === "unknown" && !windows.includes(window))) {
    return { quota: "unknown", skip: "usage-unavailable" }
  }
  if (quotaExhausted(sourceID, source, windows)) return { quota: "limited", skip: "limited" }
  if (windows.length === 0 || !windows.every((window) => window.state === "ok")) {
    return { quota: "unknown", skip: "usage-unavailable" }
  }
  return { quota: "available" }
}

/**
 * Own model family for multi-family usage sources when scoping `kind: "general"`
 * banked resets. A source with two or more window families only applies a general
 * reset to models matching its own family; an unknown multi-family source fails
 * closed (no general boost).
 */
const SOURCE_OWN_FAMILY: Partial<Record<UsageSourceID, string>> = {
  antigravity: "gemini",
}

/**
 * Sources whose banked resets are declared weekly (per user, not verified in
 * this repo), so `kind: "weekly"` is accepted for them. Both report a single
 * window family today (`codex`: primary_5h/secondary_7d, `claude-agent`:
 * 5h/7d), so `generalResetApplies` passes; a snapshot showing two or more
 * families on them still fails closed like any other source.
 */
const WEEKLY_RESET_SOURCES: ReadonlySet<UsageSourceID> = new Set<UsageSourceID>(["codex", "claude-agent"])

function generalResetApplies(sourceID: UsageSourceID, source: UsageSource, modelID: string): boolean {
  const ownFamily = Object.hasOwn(SOURCE_OWN_FAMILY, sourceID) ? SOURCE_OWN_FAMILY[sourceID] : undefined
  if (ownFamily !== undefined) return modelMatchesFamily(modelID, ownFamily)
  const families = new Set<string>()
  for (const window of source.windows) {
    const family = windowFamily(window.name)
    if (family !== undefined) families.add(family)
  }
  return families.size < 2
}

const CLAUDE_OVERAGE_WINDOWS: ReadonlySet<string> = new Set(["7d_overage_included", "seven_day_overage_included"])

/**
 * Quota windows that a banked reset of `entry`'s kind/model would have refreshed
 * on `sourceID`, reusing the same family and `WEEKLY_RESET_SOURCES` scoping as
 * `applicableExpiringResetAt`. Returns `[]` when ambiguous or unsupported.
 *
 * - `session`: `5h` cadence window(s)
 * - `weekly`: `weekly`/`7d` window(s), only for `WEEKLY_RESET_SOURCES`
 * - `general`: `weekly`/`7d` window(s)
 * - `model`: window(s) matching `entry.model`'s family (fails closed when the
 *   source has multiple families and none matches `entry.model`); on
 *   `claude-agent` without families, the overage-included window
 */
export function bankedResetWindows<T extends Pick<UsageWindow, "name">>(
  entry: Pick<BankedReset, "kind" | "model">,
  sourceID: UsageSourceID,
  windows: readonly T[],
): readonly T[] {
  if (windows.length === 0) return []
  const families = new Set<string>()
  const windowFamilies = windows.map((window) => {
    const family = windowFamily(window.name)
    if (family !== undefined) families.add(family)
    return family
  })
  const ownFamily = Object.hasOwn(SOURCE_OWN_FAMILY, sourceID) ? SOURCE_OWN_FAMILY[sourceID] : undefined

  if (entry.kind === "model") {
    const rawModel = typeof entry.model === "string" ? entry.model.trim() : ""
    if (!rawModel) return []
    const slash = rawModel.indexOf("/")
    const modelID = slash >= 0 ? rawModel.slice(slash + 1) : rawModel
    if (!modelID) return []
    if (families.size === 0) {
      // opencode-usage emits a Claude model reset only for `seven_day_overage_included`,
      // and its passive path names that window by the raw rate-limit type.
      return sourceID === "claude-agent"
        ? windows.filter((window) => CLAUDE_OVERAGE_WINDOWS.has(window.name))
        : []
    }
    const matched = new Set<string>()
    for (const family of families) {
      if (modelMatchesFamily(modelID, family)) matched.add(family)
    }
    if (matched.size === 0) return []
    return windows.filter((_, index) => {
      const family = windowFamilies[index]
      return family !== undefined && matched.has(family)
    })
  }

  if (entry.kind === "weekly" && !WEEKLY_RESET_SOURCES.has(sourceID)) return []
  if (entry.kind === "general" && sourceID === "claude-agent") return []
  if (entry.kind !== "session" && entry.kind !== "weekly" && entry.kind !== "general") return []

  const matchesCadence = (name: string) => {
    const cadence = parseWindowName(name)?.cadence
    return entry.kind === "session" ? cadence === "5h" : cadence === "weekly" || cadence === "7d"
  }

  if (ownFamily !== undefined) {
    return windows.filter((window, index) => windowFamilies[index] === ownFamily && matchesCadence(window.name))
  }
  if (families.size >= 2) return []
  return windows.filter((window) => matchesCadence(window.name))
}

/** Last reported expiry of each held banked reset, per source and then per kind and model. */
export type KnownResetExpiries = Map<UsageSourceID, ReadonlyMap<string, number>>

const resetKey = (entry: BankedReset) => `${entry.kind}:${entry.model ?? ""}`

/**
 * Carry expiry dates across usage readings, so a provider that drops a date for
 * a while does not reorder routing. A reset is forgotten once its source stops
 * listing it or its date passes; a stale or unknown inventory changes nothing.
 */
export function rememberResetExpiries(
  known: KnownResetExpiries,
  usageSources: QuartermasterConfig["usageSources"],
  usage: UsageReadResult | undefined,
  now = Date.now(),
): void {
  if (usage?.status !== "ok") return
  for (const sourceID of Object.values(usageSources) as UsageSourceID[]) {
    const source = usage.snapshot.sources[sourceID]
    if (!source?.bankedResets || freshObservationAt(source, now) === undefined) continue
    const next = new Map<string, number>()
    for (const entry of source.bankedResets) {
      const key = resetKey(entry)
      // An undated entry may have lost its date, so the remembered one stays in the running.
      const expiresAt = entry.expiresAt ?? known.get(sourceID)?.get(key)
      if (expiresAt !== undefined && expiresAt > now) next.set(key, Math.min(expiresAt, next.get(key) ?? Infinity))
    }
    known.set(sourceID, next)
  }
}

/**
 * The reset's expiry (`null` when none is known) if one banked reset is held,
 * unexpired and unambiguously applies to `model`; otherwise `undefined`.
 *
 * Only `model` (with a non-empty `model` matching `modelID` or
 * `providerID/modelID`) and `general` (scoped to the provider's own family on
 * multi-family sources, source-wide on single-/no-family sources, fail-closed
 * on unknown multi-family sources) qualify. `weekly` qualifies with the same
 * scope as `general`, but only on the `codex` and `claude-agent` sources, where
 * it is declared weekly per user (not verified in this repo). That scope still
 * fails closed when the source reports two or more window families and has no
 * known own family. `weekly` on any other source is skipped because its
 * kind-to-window mapping is unverified. `session` refers to the 5-hour window
 * only and never affects routing.
 */
function applicableExpiringResetAt(
  entry: BankedReset,
  sourceID: UsageSourceID,
  source: UsageSource,
  model: Pick<ModelRef, "providerID" | "modelID">,
  now: number,
  known?: KnownResetExpiries,
): number | null | undefined {
  if (typeof entry.count !== "number" || !Number.isSafeInteger(entry.count) || entry.count < 1) return undefined
  const remembered = known?.get(sourceID)?.get(resetKey(entry))
  const expiresAt = entry.expiresAt ?? (remembered !== undefined && remembered > now ? remembered : null)
  if (expiresAt !== null && !(Number.isFinite(expiresAt) && expiresAt > now)) return undefined
  if (entry.kind === "model") {
    const target = typeof entry.model === "string" ? entry.model.trim() : ""
    if (!target) return undefined
    return target === model.modelID || target === `${model.providerID}/${model.modelID}` ? expiresAt : undefined
  }
  if (entry.kind === "general") {
    return generalResetApplies(sourceID, source, model.modelID) ? expiresAt : undefined
  }
  if (entry.kind === "weekly") {
    if (!WEEKLY_RESET_SOURCES.has(sourceID)) return undefined
    return generalResetApplies(sourceID, source, model.modelID) ? expiresAt : undefined
  }
  return undefined
}

/**
 * Whether a banked reset steers routing toward a model: the soonest expiry
 * (epoch ms) among its applicable resets, `null` when none of them states one, or
 * `undefined` when it holds none. Neither quota pace nor the distance to expiry
 * matters, so that a reset gets used as early as possible; the preference ends
 * when eligibility does (a full window) or the reset is gone.
 *
 * Uses the same freshness rule as `quotaFreshHeadroom`: authenticated,
 * error-free, non-stale source observed within five minutes. Quota-exempt
 * models, absent `bankedResets` (unknown), and `[]` (none banked) all report
 * `undefined`.
 */
export function quotaExpiringBankedReset(
  usageSources: QuartermasterConfig["usageSources"],
  quotaExemptModels: readonly string[],
  usage: UsageReadResult | undefined,
  now = Date.now(),
  known?: KnownResetExpiries,
): (model: Pick<ModelRef, "providerID" | "modelID">) => number | null | undefined {
  const exemptions = new Set(quotaExemptModels)
  return (model) => {
    if (!Object.hasOwn(usageSources, model.providerID) || usage?.status !== "ok") return undefined
    if (exemptions.has(`${model.providerID}/${model.modelID}`)) return undefined
    const sourceID = usageSources[model.providerID] as UsageSourceID
    const source = usage.snapshot.sources[sourceID]
    if (!source || freshObservationAt(source, now) === undefined) return undefined
    if (!Array.isArray(source.bankedResets) || source.bankedResets.length === 0) return undefined
    let soonest: number | null | undefined
    for (const entry of source.bankedResets) {
      const expiresAt = applicableExpiringResetAt(entry, sourceID, source, model, now, known)
      if (expiresAt === undefined) continue
      if (soonest === undefined || soonest === null || (expiresAt !== null && expiresAt < soonest)) soonest = expiresAt
    }
    return soonest
  }
}
