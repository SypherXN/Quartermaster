// Catalog pricing for token costs. The host exposes prices only through the
// async model catalog, so the report reads them through a short-lived cache.
import { CLAUDE_FAMILIES, peekModelsDevPrices, readModelsDevPrices, type ModelsDevPrices } from "./models-dev.ts"

export interface CatalogPrice {
  // null means the price applies regardless of context size.
  tierSize: number | null
  input: number
  output: number
  cacheRead: number
  cacheReadKnown?: boolean
  cacheWrite: number
  cacheWriteKnown?: boolean
}

export type PriceTable = ReadonlyMap<string, readonly CatalogPrice[]>

export interface CatalogModelLike {
  providerID?: string
  modelID?: string
  // Catalog route ID. Routing and the local UI key models by this when present;
  // the ordinary cost parser intentionally keeps using `modelID`.
  id?: string
  name?: unknown
  limit?: { context?: unknown }
  cost?: readonly {
    tier?: { type?: string; size?: unknown }
    input: unknown
    output: unknown
    cache?: { read?: unknown; write?: unknown }
  }[]
}

const amount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined

export function pricesFromModels(models: readonly CatalogModelLike[]): Map<string, CatalogPrice[]> {
  const table = new Map<string, CatalogPrice[]>()
  for (const model of models) {
    if (!model.providerID || !model.modelID || !Array.isArray(model.cost)) continue
    const rows: CatalogPrice[] = []
    for (const row of model.cost) {
      const input = amount(row?.input)
      const output = amount(row?.output)
      const cacheRead = amount(row?.cache?.read) ?? 0
      const cacheWrite = amount(row?.cache?.write) ?? 0
      if (input === undefined || output === undefined) continue
      const size = row?.tier?.type === "context" ? amount(row.tier.size) : undefined
      rows.push({
        tierSize: size !== undefined && Number.isSafeInteger(size) ? size : null,
        input,
        output,
        cacheRead,
        cacheReadKnown: amount(row?.cache?.read) !== undefined,
        cacheWrite,
        cacheWriteKnown: amount(row?.cache?.write) !== undefined,
      })
    }
    if (rows.length) table.set(`${model.providerID}/${model.modelID}`, rows)
  }
  return table
}

// An all-zero row is subscription metadata, not a $0 price.
const isPricedRow = (row: CatalogPrice): boolean =>
  row.input > 0 || row.output > 0 || row.cacheRead > 0 || row.cacheWrite > 0

/**
 * The priced row for a prompt of `contextTokens` (input + cache read + cache
 * write, as the host counts it). A tier applies only above its size. All-zero
 * rows are never selected; a configured zero rate does not come through here.
 */
export function selectPrice(rows: readonly CatalogPrice[] | undefined, contextTokens: number): CatalogPrice | undefined {
  if (!rows?.length) return undefined
  let best: CatalogPrice | undefined
  for (const row of rows) {
    if (!isPricedRow(row)) continue
    if (row.tierSize === null) { best ??= row; continue }
    if (row.tierSize >= contextTokens) continue
    if (!best || best.tierSize === null || row.tierSize > best.tierSize) best = row
  }
  return best
}

interface QuotaPriceEquivalent {
  sourceProvider: string
  sourceModel: string
  // Claude aliases are generation-specific; a retargeted alias must not borrow
  // another generation's prices. OpenAI IDs are exact and need no name guard.
  sourceName?: string
  targetProvider: string
  targetModel: string
  targetName?: string
}

const QUOTA_PRICE_EQUIVALENTS: readonly QuotaPriceEquivalent[] = [
  { sourceProvider: "openai", sourceModel: "gpt-6-luna", targetProvider: "opencode", targetModel: "gpt-6-luna" },
  { sourceProvider: "openai", sourceModel: "gpt-6.1-sol", targetProvider: "opencode", targetModel: "gpt-6.1-sol" },
  { sourceProvider: "openai", sourceModel: "gpt-6-astra", targetProvider: "opencode", targetModel: "gpt-6-astra" },
  { sourceProvider: "openai", sourceModel: "gpt-6.2-sol", targetProvider: "opencode", targetModel: "gpt-6.2-sol" },
  { sourceProvider: "openai", sourceModel: "gpt-6.2-astra", targetProvider: "opencode", targetModel: "gpt-6.2-astra" },
  { sourceProvider: "openai", sourceModel: "gpt-6.3-astra", targetProvider: "opencode", targetModel: "gpt-6.3-astra" },
  {
    sourceProvider: "claude-agent", sourceModel: "opus", sourceName: "Opus 5.5",
    targetProvider: "opencode", targetModel: "claude-opus-5-5", targetName: "Claude Opus 5.5",
  },
  {
    sourceProvider: "claude-agent", sourceModel: "sonnet", sourceName: "Sonnet 5.5",
    targetProvider: "opencode", targetModel: "claude-sonnet-5-5", targetName: "Claude Sonnet 5.5",
  },
  {
    sourceProvider: "claude-agent", sourceModel: "haiku", sourceName: "Haiku 5.5",
    targetProvider: "opencode", targetModel: "claude-haiku-5-5", targetName: "Claude Haiku 5.5",
  },
  {
    sourceProvider: "google-agy-acp", sourceModel: "claude-opus-5-5-low", sourceName: "Claude Opus 5.5 (Low)",
    targetProvider: "opencode", targetModel: "claude-opus-5-5", targetName: "Claude Opus 5.5",
  },
  {
    sourceProvider: "google-agy-acp", sourceModel: "claude-opus-5-5-medium", sourceName: "Claude Opus 5.5 (Medium)",
    targetProvider: "opencode", targetModel: "claude-opus-5-5", targetName: "Claude Opus 5.5",
  },
  {
    sourceProvider: "google-agy-acp", sourceModel: "claude-opus-5-5-high", sourceName: "Claude Opus 5.5 (High)",
    targetProvider: "opencode", targetModel: "claude-opus-5-5", targetName: "Claude Opus 5.5",
  },
  {
    sourceProvider: "google-agy-acp", sourceModel: "claude-sonnet-5-5-low", sourceName: "Claude Sonnet 5.5 (Low)",
    targetProvider: "opencode", targetModel: "claude-sonnet-5-5", targetName: "Claude Sonnet 5.5",
  },
  {
    sourceProvider: "google-agy-acp", sourceModel: "claude-sonnet-5-5-medium", sourceName: "Claude Sonnet 5.5 (Medium)",
    targetProvider: "opencode", targetModel: "claude-sonnet-5-5", targetName: "Claude Sonnet 5.5",
  },
  {
    sourceProvider: "google-agy-acp", sourceModel: "claude-sonnet-5-5-high", sourceName: "Claude Sonnet 5.5 (High)",
    targetProvider: "opencode", targetModel: "claude-sonnet-5-5", targetName: "Claude Sonnet 5.5",
  },
  // Gemini API list prices (flat, no long-context tier; official docs, 2026-12-01):
  // neon 3/15/0.15, hydrogen 1.5/7.5/0.075 per 1M tokens, no cache write. Effort
  // suffixes map to the base model. Carbon and Orchestrator are intentionally unpriced.
  // The host catalog carries these list prices as opencode/gemini-4-*, not under a
  // google provider, so that is the alias target.
  { sourceProvider: "google-agy-acp", sourceModel: "gemini-4-neon-medium", targetProvider: "opencode", targetModel: "gemini-4-neon" },
  { sourceProvider: "google-agy-acp", sourceModel: "gemini-4-neon-high", targetProvider: "opencode", targetModel: "gemini-4-neon" },
  { sourceProvider: "google-agy-acp", sourceModel: "gemini-4-neon-xhigh", targetProvider: "opencode", targetModel: "gemini-4-neon" },
  { sourceProvider: "google-agy-acp", sourceModel: "gemini-4-hydrogen-low", targetProvider: "opencode", targetModel: "gemini-4-hydrogen" },
  { sourceProvider: "google-agy-acp", sourceModel: "gemini-4-hydrogen-medium", targetProvider: "opencode", targetModel: "gemini-4-hydrogen" },
  // Helium list price is the same 1.5/7.5/0.075 as hydrogen (Gemini API Standard tier,
  // thinking billed as output). The host catalog has no gemini-helium row yet, so it
  // aliases to the hydrogen price row; retarget once a helium row exists.
  { sourceProvider: "google-agy-acp", sourceModel: "gemini-helium-low", targetProvider: "opencode", targetModel: "gemini-4-hydrogen" },
  { sourceProvider: "google-agy-acp", sourceModel: "gemini-helium-medium", targetProvider: "opencode", targetModel: "gemini-4-hydrogen" },
  { sourceProvider: "google-agy-acp", sourceModel: "gemini-helium-high", targetProvider: "opencode", targetModel: "gemini-4-hydrogen" },
  { sourceProvider: "google-agy-acp", sourceModel: "gemini-helium-xhigh", targetProvider: "opencode", targetModel: "gemini-4-hydrogen" },
]

// Rolling alias ids are the lowercased family name (the same list models-dev parses).
const ROLLING_CLAUDE_FAMILIES: ReadonlyMap<string, string> = new Map(
  CLAUDE_FAMILIES.map((family) => [family.toLowerCase(), family]),
)
const AGY_EFFORT_SUFFIX = /-(?:low|medium|high|xhigh)$/

const hasPositivePrice = (rows: readonly CatalogPrice[] | undefined): rows is readonly CatalogPrice[] =>
  rows !== undefined && rows.some(isPricedRow)

/**
 * API-equivalent prices for quota and usage comparison only. Ordinary cost
 * reporting keeps using `pricesFromModels`; this table copies a known priced
 * equivalent under a subscription key only when that subscription model really
 * exists. Rolling Claude families prefer the newest stable fetched API family;
 * explicit IDs and the static aliases keep their exact-name guards, and the
 * static equivalents are fallback only when family metadata is unavailable.
 *
 * ponytail: nineteen verified equivalents, no fuzzy family/name matching. A catalog
 * rename or retarget simply leaves the subscription model unpriced.
 */
export function quotaPricesFromModels(
  models: readonly CatalogModelLike[],
  apiPrices?: ModelsDevPrices,
): Map<string, CatalogPrice[]> {
  const normalized = models.map((model) => {
    const routeID = typeof model.id === "string" && model.id.length > 0 ? model.id : model.modelID
    return routeID === model.modelID ? model : { ...model, modelID: routeID }
  })
  const direct = pricesFromModels(normalized)
  const byKey = new Map<string, CatalogModelLike>()
  for (const model of normalized) {
    if (model.providerID && model.modelID) byKey.set(`${model.providerID}/${model.modelID}`, model)
  }
  const table = new Map<string, CatalogPrice[]>()
  for (const [key, rows] of direct) table.set(key, [...rows])
  const staticBlocked = new Set<string>()
  // Fetched API prices (models.dev) outrank the static host-catalog alias fallback.
  for (const model of normalized) {
    if (model.providerID !== "openai" && model.providerID !== "claude-agent" && model.providerID !== "google-agy-acp") continue
    if (!model.modelID) continue
    const sourceKey = `${model.providerID}/${model.modelID}`
    if (hasPositivePrice(direct.get(sourceKey))) continue
    let rows: readonly CatalogPrice[] | null | undefined
    if (model.providerID === "openai") {
      rows = apiPrices?.openai.get(model.modelID)
    } else if (model.providerID === "google-agy-acp") {
      const baseID = model.modelID.replace(AGY_EFFORT_SUFFIX, "")
      rows = baseID.startsWith("gemini-")
        ? apiPrices?.google?.get(baseID)
        : baseID.startsWith("claude-")
          ? apiPrices?.anthropic?.get(baseID)
          : undefined
    } else {
      const familyName = ROLLING_CLAUDE_FAMILIES.get(model.modelID)
      const family = familyName === undefined ? undefined : apiPrices?.families?.get(familyName)
      if (familyName !== undefined && family !== undefined) {
        // A known rolling family decides the generation; even an unpriced or
        // ambiguous newest candidate blocks older/static prices.
        staticBlocked.add(sourceKey)
        rows = family.ambiguous ? undefined : family.prices ?? undefined
      } else {
        if (typeof model.name !== "string" || model.name.length === 0) continue
        rows = apiPrices?.anthropicByName.get(model.name.startsWith("Claude ") ? model.name : `Claude ${model.name}`)
      }
    }
    if (rows === undefined || rows === null || !hasPositivePrice(rows)) continue
    table.set(sourceKey, rows.map((row) => ({ ...row })))
  }
  for (const alias of QUOTA_PRICE_EQUIVALENTS) {
    const sourceKey = `${alias.sourceProvider}/${alias.sourceModel}`
    const source = byKey.get(sourceKey)
    if (!source) continue
    if (alias.sourceName !== undefined && source.name !== alias.sourceName) continue
    if (staticBlocked.has(sourceKey) || hasPositivePrice(table.get(sourceKey))) continue
    const targetKey = `${alias.targetProvider}/${alias.targetModel}`
    const target = byKey.get(targetKey)
    if (!target) continue
    if (alias.targetName !== undefined && target.name !== alias.targetName) continue
    const targetRows = direct.get(targetKey)
    if (!hasPositivePrice(targetRows)) continue
    table.set(sourceKey, targetRows.map((row) => ({ ...row })))
  }
  return table
}

// ponytail: one process-wide cache with a TTL; a catalog that changes mid-call
// is at most TTL stale, which only affects an estimate.
const TTL_MS = 60_000
export interface CatalogSnapshot {
  prices: PriceTable
  // Quota and API-equivalent usage comparison; absent on snapshots built by older callers/tests.
  quotaPrices?: PriceTable
  contextLimits: ReadonlyMap<string, number>
  // Retained so a quota/report read can add fetched API prices.
  models?: readonly CatalogModelLike[]
}
const emptySnapshot = (): CatalogSnapshot => ({ prices: new Map(), quotaPrices: new Map(), contextLimits: new Map() })
let cached: { at: number; snapshot: CatalogSnapshot } | undefined
let pending: Promise<CatalogSnapshot> | undefined

export function resetPriceCache(): void {
  cached = undefined
  pending = undefined
}

export function snapshotFromModels(models: readonly CatalogModelLike[]): CatalogSnapshot {
  const contextLimits = new Map<string, number>()
  for (const model of models) {
    const limit = model.limit?.context
    if (!model.providerID || !model.modelID) continue
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) {
      contextLimits.set(`${model.providerID}/${model.modelID}`, limit)
    }
  }
  const prices = pricesFromModels(models)
  return { prices, quotaPrices: quotaPricesFromModels(models), contextLimits, models }
}

export async function readCatalogSnapshot(
  list: () => Promise<{ data?: readonly CatalogModelLike[] } | readonly CatalogModelLike[]>,
  now: () => number = Date.now,
): Promise<CatalogSnapshot> {
  const at = now()
  if (cached && at - cached.at < TTL_MS) return cached.snapshot
  if (pending) return pending
  pending = (async () => {
    try {
      const result = await list()
      const listed = result as readonly CatalogModelLike[] | { data?: readonly CatalogModelLike[] }
      const wrapped = listed as { data?: readonly CatalogModelLike[] }
      const models = Array.isArray(listed) ? listed as readonly CatalogModelLike[] : wrapped.data ?? []
      const snapshot = snapshotFromModels(models)
      cached = { at, snapshot }
      return snapshot
    } catch {
      return cached?.snapshot ?? emptySnapshot()
    } finally {
      pending = undefined
    }
  })()
  return pending
}

export async function readPriceTable(
  list: () => Promise<{ data?: readonly CatalogModelLike[] } | readonly CatalogModelLike[]>,
  now: () => number = Date.now,
): Promise<PriceTable> {
  return (await readCatalogSnapshot(list, now)).prices
}

/** API-equivalent prices for quota and usage comparison; cost reports keep `readPriceTable`. */
export interface QuotaPriceOptions {
  fetch?: typeof fetch
  fetchApiPrices?: boolean
  // false: never wait for the network; use cached prices and refresh in the background.
  wait?: boolean
}

export async function readQuotaPriceTable(
  list: () => Promise<{ data?: readonly CatalogModelLike[] } | readonly CatalogModelLike[]>,
  now: () => number = Date.now,
  options: QuotaPriceOptions = {},
): Promise<PriceTable> {
  const snapshot = await readCatalogSnapshot(list, now)
  if (options.fetchApiPrices === false || options.fetch === undefined || !snapshot.models) {
    return snapshot.quotaPrices ?? new Map()
  }
  let apiPrices: ModelsDevPrices | undefined
  try {
    apiPrices = options.wait === false
      ? peekModelsDevPrices({ fetch: options.fetch, now })
      : await readModelsDevPrices({ fetch: options.fetch, now })
  } catch {
    apiPrices = undefined
  }
  return quotaPricesFromModels(snapshot.models, apiPrices)
}

/**
 * The price table of one concrete Claude model, by its exact id: the fetched
 * Anthropic list price, else the host catalog's own row. No alias or family
 * matching, so an unlisted model is undefined and the caller falls back.
 */
export async function readServedModelPrice(
  list: () => Promise<{ data?: readonly CatalogModelLike[] } | readonly CatalogModelLike[]>,
  modelID: string,
  now: () => number = Date.now,
  options: QuotaPriceOptions = {},
): Promise<readonly CatalogPrice[] | undefined> {
  const snapshot = await readCatalogSnapshot(list, now)
  if (options.fetchApiPrices !== false && options.fetch !== undefined) {
    try {
      const api = options.wait === false
        ? peekModelsDevPrices({ fetch: options.fetch, now })
        : await readModelsDevPrices({ fetch: options.fetch, now })
      const rows = api?.anthropic?.get(modelID)
      if (hasPositivePrice(rows ?? undefined)) return rows!
    } catch {
      // The host catalog below still applies.
    }
  }
  return [`anthropic/${modelID}`, `opencode/${modelID}`]
    .map((key) => snapshot.prices.get(key))
    .find(hasPositivePrice)
}
