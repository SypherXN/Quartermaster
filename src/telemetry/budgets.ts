import type { TokenBudgetCalendarWindow, TokenBudgetConfig, TokenRateConfig } from "../config.ts"
import { estimateTokenCosts } from "./costs.ts"
import type { PriceTable } from "./prices.ts"
import type { TokenTelemetryRecord } from "./types.ts"

export interface TokenBudgetPricing {
  rates?: readonly TokenRateConfig[]
  prices?: PriceTable
}

export interface TokenBudgetReading {
  id: string
  dimension: TokenBudgetConfig["dimension"]
  target?: string
  limitTokens: number | null
  limitUSD: number | null
  windowStart: number
  windowEnd: number
  windowMs?: number
  calendarWindow?: TokenBudgetCalendarWindow
  observedTokens: number
  unknownRecords: number
  usedUSD: number | null
  remainingUSD: number | null
  costComplete: boolean
  costUnknown: boolean
  /** The live event stream has no replay or completeness watermark. */
  complete: false
  /** Deliberately absent: observed usage is only a lower bound. */
  remainingTokens: null
  /** True when observed token usage or known USD usage proves a limit was reached. */
  limitReached: boolean
}

function matches(
  budget: TokenBudgetConfig,
  record: TokenTelemetryRecord,
): boolean | undefined {
  switch (budget.dimension) {
    case "project":
      return true
    case "provider":
      if (!record.providerID) return undefined
      return record.providerID === budget.target
    case "model":
      if (!record.providerID) return undefined
      if (!budget.target?.startsWith(`${record.providerID}/`)) return false
      if (!record.modelID) return undefined
      return `${record.providerID}/${record.modelID}` === budget.target
    case "plugin":
      return undefined
  }
}

function calendarKey(
  timestamp: number,
  window: TokenBudgetCalendarWindow,
  formatter: Intl.DateTimeFormat,
): string {
  const parts = Object.fromEntries(
    formatter.formatToParts(timestamp).map(({ type, value }) => [type, value]),
  )
  const year = Number(parts.year)
  const month = Number(parts.month)
  const day = Number(parts.day)
  if (window.unit === "month") return `${year}-${month}`
  if (window.unit === "day") return `${year}-${month}-${day}`
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  const monday = day - ((weekday + 6) % 7)
  return String(Date.UTC(year, month - 1, monday))
}

function calendarWindowStart(now: number, window: TokenBudgetCalendarWindow): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: window.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
  const current = calendarKey(now, window, formatter)
  let span = window.unit === "day" ? 2 : window.unit === "week" ? 9 : 40
  let before = now - span * 86_400_000
  while (calendarKey(before, window, formatter) === current) {
    span *= 2
    before = now - span * 86_400_000
    if (!Number.isFinite(before)) throw new RangeError("calendar window is out of range")
  }

  let after = now
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2)
    if (calendarKey(middle, window, formatter) === current) after = middle
    else before = middle
  }
  return after
}

function usedUSDFromCosts(
  limitUSD: number | undefined,
  costs: ReturnType<typeof estimateTokenCosts>,
  possibleRecords: number,
): { usedUSD: number | null; costUnknown: boolean; costComplete: boolean } {
  // Possible matches (unattributed rows) are never priced into the subtotal, but
  // they might belong to this budget, so they make the coverage incomplete.
  const costComplete = costs.pricedRecords > 0 && costs.unpricedRecords === 0 &&
    costs.cacheUnpricedRecords === 0 && possibleRecords === 0
  if (limitUSD === undefined) {
    return { usedUSD: null, costUnknown: false, costComplete }
  }

  const pricedNonUsd = costs.currencies.some(
    ({ currency, pricedRecords }) => currency !== "USD" && pricedRecords > 0,
  )
  if (pricedNonUsd) {
    return { usedUSD: null, costUnknown: true, costComplete }
  }

  const usd = costs.currencies.find(({ currency }) => currency === "USD")
  if (!usd) {
    return { usedUSD: null, costUnknown: true, costComplete }
  }

  // Missing record or cache pricing makes this subtotal a lower bound.
  return { usedUSD: usd.estimatedAmount, costUnknown: !costComplete, costComplete }
}

/** Evaluate each budget independently over its rolling or calendar window. */
export function evaluateTokenBudgets(
  budgets: readonly TokenBudgetConfig[] | undefined,
  records: readonly TokenTelemetryRecord[],
  now: number,
  projectID?: string,
  pricing?: TokenBudgetPricing,
): TokenBudgetReading[] {
  if (budgets === undefined || budgets.length === 0) return []
  if (!Number.isFinite(now)) throw new TypeError("now must be finite")

  return budgets.map((budget) => {
    const windowStart = budget.calendarWindow
      ? calendarWindowStart(now, budget.calendarWindow)
      : now - budget.windowMs!
    let observedTokens = 0
    let unknownRecords = 0
    // Only definite matches are priced; unattributed rows cannot raise spend.
    const windowRecords: TokenTelemetryRecord[] = []
    let possibleRecords = 0

    for (const record of records) {
      if (record.completedAt < windowStart || record.completedAt > now) continue
      if (projectID !== undefined && record.hostProjectID !== null && record.hostProjectID !== projectID) continue
      const dimensionMatch = matches(budget, record)
      if (dimensionMatch === false) continue
      // An unresolved project is a possible match, never spend for this project.
      const definite = dimensionMatch === true && record.hostProjectID === projectID
      if (definite) windowRecords.push(record)
      else possibleRecords += 1
      if (!definite || record.counts === null) {
        unknownRecords += 1
        continue
      }

      // Budgets count input + output only; report.ts observedTokens adds reasoning and cache. Do not unify.
      const { input, output } = record.counts
      const total = input + output
      if (
        !Number.isSafeInteger(input) || input < 0 ||
        !Number.isSafeInteger(output) || output < 0 ||
        !Number.isSafeInteger(total) || !Number.isSafeInteger(observedTokens + total)
      ) {
        unknownRecords += 1
        continue
      }
      observedTokens += total
    }

    const costs = estimateTokenCosts(windowRecords, pricing?.rates, pricing?.prices)
    const { usedUSD, costUnknown, costComplete } = usedUSDFromCosts(budget.limitUSD, costs, possibleRecords)
    const limitTokens = budget.limitTokens ?? null
    const limitUSD = budget.limitUSD ?? null
    const tokenLimitReached = limitTokens !== null && observedTokens >= limitTokens
    const usdLimitReached = limitUSD !== null && usedUSD !== null && usedUSD >= limitUSD
    const remainingUSD = limitUSD !== null && usedUSD !== null && costComplete
      ? Math.max(0, limitUSD - usedUSD)
      : null

    return {
      id: budget.id,
      dimension: budget.dimension,
      ...(budget.target === undefined ? {} : { target: budget.target }),
      limitTokens,
      limitUSD,
      windowStart,
      windowEnd: now,
      ...(budget.windowMs === undefined ? {} : { windowMs: budget.windowMs }),
      ...(budget.calendarWindow === undefined ? {} : { calendarWindow: budget.calendarWindow }),
      observedTokens,
      unknownRecords,
      usedUSD,
      remainingUSD,
      costComplete,
      costUnknown,
      complete: false,
      remainingTokens: null,
      limitReached: tokenLimitReached || usdLimitReached,
    }
  })
}
