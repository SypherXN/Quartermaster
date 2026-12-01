import type { GoAllowanceTier } from "./config.ts"

const URL = "https://opencode.ai/inference/go/v1/models"
const TIMEOUT_MS = 5_000
const MAX_BYTES = 256 * 1024
const TTL_MS = 6 * 60 * 60_000
const RETRY_MS = 10 * 60_000

type Catalog = Record<GoAllowanceTier, Map<string, number>>
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0

function parseCatalog(data: unknown): Catalog | undefined {
  const rows = record(data)?.data
  if (!Array.isArray(rows)) return undefined
  const catalog: Catalog = { go: new Map(), "go-plus": new Map(), "go-teams": new Map() }
  for (const row of rows) {
    const item = record(row)
    const id = item?.id
    if (typeof id !== "string" || !id || /[\s\p{Cc}]/u.test(id)) continue
    const usage = record(record(item?.go)?.monthly_usage)
    // Free models have monthly_usage: null. Paid rows must supply all three tiers.
    if (!usage || !positive(usage.go) || !positive(usage["go-plus"]) || !positive(usage["go-teams"])) continue
    if (catalog.go.has(id)) return undefined
    catalog.go.set(id, usage.go)
    catalog["go-plus"].set(id, usage["go-plus"])
    catalog["go-teams"].set(id, usage["go-teams"])
  }
  return catalog.go.size ? catalog : undefined
}

async function fetchCatalog(fetchImpl: typeof fetch): Promise<Catalog | undefined> {
  const response = await fetchImpl(URL, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_BYTES) {
    void response.body?.cancel().catch(() => {})
    return undefined
  }
  const reader = response.body.getReader()
  try {
    const chunks: Uint8Array[] = []
    let bytes = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BYTES) return undefined
      chunks.push(value)
    }
    return parseCatalog(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))))
  } finally {
    void reader.cancel().catch(() => {})
  }
}

/** Demand-only, in-memory stale-while-revalidate. A failed refresh leaves the last good catalog intact. */
export function createGoAllowanceLookup(options: { fetch?: typeof fetch; now?: () => number } = {}) {
  const now = options.now ?? (() => performance.now())
  let catalog: Catalog | undefined
  let refreshing = false
  let nextRefreshAt = 0
  const refresh = async () => {
    let updated: Catalog | undefined
    try {
      updated = await fetchCatalog(options.fetch ?? globalThis.fetch)
    } catch {
      // The allowance is optional; network and parse failures use the same backoff.
    } finally {
      if (updated) catalog = updated
      nextRefreshAt = now() + (updated ? TTL_MS : RETRY_MS)
      refreshing = false
    }
  }
  return (sourceID: string, tier: GoAllowanceTier | undefined): ReadonlyMap<string, number> | undefined => {
    if (sourceID !== "go" || tier === undefined) return undefined
    if (!refreshing && now() >= nextRefreshAt) {
      refreshing = true
      void refresh()
    }
    return catalog?.[tier]
  }
}

export const peekGoAllowances = createGoAllowanceLookup()
