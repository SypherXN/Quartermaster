import type { TokenBudgetConfig } from "../config.ts"
import { evaluateTokenBudgets, type TokenBudgetPricing, type TokenBudgetReading } from "./budgets.ts"
import type { TokenTelemetryRecord } from "./types.ts"

export type TokenBudgetReason =
  | ({ code: "budget-limit-reached" } & TokenBudgetReading)
  | ({ code: "budget-usage-unknown" } & TokenBudgetReading)
  | ({ code: "budget-cost-reached" } & TokenBudgetReading)
  | ({ code: "budget-cost-unknown" } & TokenBudgetReading)
  | ({ code: "cannot-guarantee-hard-cap" } & TokenBudgetReading)

export class TokenBudgetGate {
  private records: readonly TokenTelemetryRecord[]
  private readonly budgets: readonly TokenBudgetConfig[] | undefined
  private readonly projectID: string
  private pricing?: TokenBudgetPricing
  private warningKey: string

  constructor(
    budgets: readonly TokenBudgetConfig[] | undefined,
    projectID: string,
    records: readonly TokenTelemetryRecord[] = [],
    pricing?: TokenBudgetPricing,
  ) {
    this.budgets = budgets
    this.projectID = projectID
    this.records = records
    this.pricing = pricing
    this.warningKey = this.currentWarningKey()
  }

  update(records: readonly TokenTelemetryRecord[]): boolean {
    this.records = records
    const next = this.currentWarningKey()
    if (next === this.warningKey) return false
    this.warningKey = next
    return true
  }

  private currentWarningKey(): string {
    // Advisories do not alter model selection. Reload on a warning transition,
    // not for moving clocks, accumulating counts or changing subtotals.
    return JSON.stringify(this.reasons(Date.now()).map(({ id, code }) => [id, code]))
  }

  async refresh(
    records: readonly TokenTelemetryRecord[],
    pricing?: TokenBudgetPricing,
  ): Promise<boolean> {
    if (pricing !== undefined) this.pricing = pricing
    return this.update(records)
  }

  reasons(now: number): TokenBudgetReason[] {
    const reasons: TokenBudgetReason[] = []
    for (const reading of evaluateTokenBudgets(
      this.budgets,
      this.records,
      now,
      this.projectID,
      this.pricing,
    )) {
      const config = this.budgets?.find(({ id }) => id === reading.id)
      if (config?.mode === "strict") {
        reasons.push({ code: "cannot-guarantee-hard-cap", ...reading })
        continue
      }
      if (reading.limitTokens !== null && reading.observedTokens >= reading.limitTokens) {
        reasons.push({ code: "budget-limit-reached", ...reading })
      }
      if (reading.limitUSD !== null && reading.usedUSD !== null && reading.usedUSD >= reading.limitUSD) {
        reasons.push({ code: "budget-cost-reached", ...reading })
      }
      if (reading.costUnknown) reasons.push({ code: "budget-cost-unknown", ...reading })
      if (reading.unknownRecords > 0) reasons.push({ code: "budget-usage-unknown", ...reading })
    }
    return reasons
  }
}
