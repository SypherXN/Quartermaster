import { Rpc } from "@opencode/plugin/rpc"
import type { Context } from "@opencode/plugin/promise/plugin"

export const USAGE_RPC = Rpc.define({
  id: "opencode-usage",
  methods: {
    status: {
      input: {
        type: "object",
        properties: { refresh: { type: "boolean" } },
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: true },
    },
  },
  events: {},
})

export const USAGE_RPC_TIMEOUT_MS = 2_000
const USAGE_STALE_AFTER_MS = 5 * 60_000
const SOURCE_IDS = ["go", "codex", "cursor"] as const

export type UsageSourceID = (typeof SOURCE_IDS)[number] | "claude-agent" | "antigravity"
export type UsageAvailability = "available" | "limited" | "unknown"
export type UsageWindowState = "ok" | "rate-limited" | "unknown"

export interface UsageWindow {
  name: string
  usedPercent: number | null
  state: UsageWindowState
  resetsAt: number | null
  resetDay?: number
  resetEstimated?: boolean
}

export type BankedResetKind = "session" | "weekly" | "model" | "general"

/** Read-only inventory of banked quota resets. Never spent; used by routing only when `preferExpiringBankedResets` is enabled. */
export interface BankedReset {
  kind: BankedResetKind
  model?: string
  count: number
  expiresAt: number | null
  spendable?: true
}

export const BANKED_RESETS_MAX = 20
export const BANKED_RESET_MODEL_MAX = 80
const BANKED_RESET_KINDS: readonly string[] = ["session", "weekly", "model", "general"]

export interface UsageSource {
  authenticated: boolean
  checkedAt: number | null
  stale: boolean
  error: string | null
  windows: UsageWindow[]
  nextAvailableAt: number | null
  availability: UsageAvailability
  /** Omitted = unsupported or not yet checked; [] = checked, none banked. */
  bankedResets?: BankedReset[]
}

export interface UsageSnapshot {
  updatedAt: number
  sources: Record<(typeof SOURCE_IDS)[number], UsageSource> & { "claude-agent"?: UsageSource; antigravity?: UsageSource }
}

export type UsageReadResult =
  | { status: "ok"; snapshot: UsageSnapshot }
  | {
      status: "unavailable"
      reason: "rpc-error" | "timeout" | "schema-mismatch" | "invalid-snapshot"
      path?: string
    }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

function invalid(path: string): never {
  throw new Error(path)
}

function timestamp(value: unknown, path: string, nullable = false): number | null {
  if (nullable && value === null) return null
  if (typeof value !== "string" || !ISO_TIMESTAMP.test(value)) return invalid(path)
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return invalid(path)
  return parsed
}

function requiredTimestamp(value: unknown, path: string): number {
  const parsed = timestamp(value, path)
  if (parsed === null) return invalid(path)
  return parsed
}

function parseWindow(value: unknown, path: string): UsageWindow {
  if (!isRecord(value)) return invalid(path)
  if (
    typeof value.name !== "string" ||
    !(value.usedPercent === null || (typeof value.usedPercent === "number" && value.usedPercent >= 0 && value.usedPercent <= 100)) ||
    !["ok", "rate-limited", "unknown"].includes(String(value.state))
  ) return invalid(path)

  const result: UsageWindow = {
    name: value.name,
    usedPercent: value.usedPercent as number | null,
    state: value.state as UsageWindowState,
    resetsAt: timestamp(value.resetsAt, `${path}.resetsAt`, true),
  }
  if (value.resetDay !== undefined) {
    if (typeof value.resetDay !== "number" || !Number.isInteger(value.resetDay) || value.resetDay < 1 || value.resetDay > 31) {
      return invalid(`${path}.resetDay`)
    }
    result.resetDay = value.resetDay
  }
  if (value.resetEstimated !== undefined) {
    if (typeof value.resetEstimated !== "boolean") return invalid(`${path}.resetEstimated`)
    result.resetEstimated = value.resetEstimated
  }
  return result
}

// Lenient on purpose: a malformed banked-reset entry is dropped, never a reason
// to lose the source's quota windows. A non-empty list whose entries are all
// invalid is unknown (undefined), not "checked, none banked" ([]).
function parseBankedResets(value: unknown): BankedReset[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: BankedReset[] = []
  for (const entry of value) {
    if (result.length >= BANKED_RESETS_MAX) break
    if (!isRecord(entry) || typeof entry.kind !== "string" || !BANKED_RESET_KINDS.includes(entry.kind)) continue
    if (typeof entry.count !== "number" || !Number.isSafeInteger(entry.count) || entry.count < 1) continue
    let expiresAt: number | null = null
    if (entry.expiresAt !== null && entry.expiresAt !== undefined) {
      if (typeof entry.expiresAt !== "string" || !ISO_TIMESTAMP.test(entry.expiresAt)) continue
      expiresAt = Date.parse(entry.expiresAt)
      if (!Number.isFinite(expiresAt)) continue
    }
    const item: BankedReset = { kind: entry.kind as BankedResetKind, count: entry.count, expiresAt }
    if (entry.kind === "model" && typeof entry.model === "string") {
      const model = entry.model.trim().slice(0, BANKED_RESET_MODEL_MAX)
      if (model) item.model = model
    }
    if (entry.spendable === true) item.spendable = true
    result.push(item)
  }
  if (result.length === 0 && value.length > 0) return undefined
  return result
}

function parseSource(value: unknown, path: string, now: number): UsageSource {
  if (
    !isRecord(value) ||
    typeof value.authenticated !== "boolean" ||
    typeof value.stale !== "boolean" ||
    !(value.error === null || typeof value.error === "string") ||
    !Array.isArray(value.windows) ||
    !["available", "limited", "unknown"].includes(String(value.availability))
  ) return invalid(path)

  const checkedAt = timestamp(value.checkedAt, `${path}.checkedAt`, true)
  const nextAvailableAt = timestamp(value.nextAvailableAt, `${path}.nextAvailableAt`, true)
  const windows = value.windows.map((window, index) => parseWindow(window, `${path}.windows[${index}]`))
  const fresh = value.authenticated && checkedAt !== null && now >= checkedAt && now - checkedAt <= USAGE_STALE_AFTER_MS && !value.stale && value.error === null
  const hasLimitedWindow = windows.some((window) => window.state === "rate-limited")
  const allWindowsAvailable = windows.length > 0 && windows.every((window) => window.state === "ok")
  const availability = !fresh
    ? "unknown"
    : value.availability === "limited" && hasLimitedWindow
      ? "limited"
      : value.availability === "available" && allWindowsAvailable
        ? "available"
        : "unknown"

  const bankedResets = parseBankedResets(value.bankedResets)
  return {
    authenticated: value.authenticated,
    checkedAt,
    stale: !fresh,
    error: value.error,
    windows,
    nextAvailableAt,
    availability,
    ...(bankedResets === undefined ? {} : { bankedResets }),
  }
}

export function normalizeUsageSnapshot(value: unknown, now = Date.now()): UsageReadResult {
  if (!isRecord(value)) return { status: "unavailable", reason: "invalid-snapshot" }
  if (value.schemaVersion !== 1) return { status: "unavailable", reason: "schema-mismatch" }

  try {
    const updatedAt = requiredTimestamp(value.updatedAt, "updatedAt")
    const sourceValues = value.sources
    const models = value.models
    if (!isRecord(sourceValues) || !isRecord(models) || !isRecord(models.go)) invalid("snapshot")
    const sources = Object.fromEntries(
      SOURCE_IDS.map((id) => [id, parseSource(sourceValues[id], `sources.${id}`, now)]),
    ) as UsageSnapshot["sources"]
    // Additive sources: old quota-plugin snapshots remain valid.
    for (const id of ["claude-agent", "antigravity"] as const) {
      if (sourceValues[id] !== undefined) sources[id] = parseSource(sourceValues[id], `sources.${id}`, now)
    }
    return { status: "ok", snapshot: { updatedAt, sources } }
  } catch (error) {
    return {
      status: "unavailable",
      reason: "invalid-snapshot",
      ...(error instanceof Error ? { path: error.message } : {}),
    }
  }
}

// A forced refresh asks the usage plugin to poll its providers, which can take
// longer than the cached read, so it gets its own budget.
const USAGE_REFRESH_TIMEOUT_MS = 10_000

async function readOnce(
  ctx: Pick<Context, "rpc">,
  timeoutMs: number,
  refresh: boolean,
): Promise<UsageReadResult> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  try {
    const result = await Promise.race([
      ctx.rpc(USAGE_RPC).status(refresh ? { refresh: true } : {}, { signal: controller.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
          reject(new Error("usage request timed out"))
        }, timeoutMs)
      }),
    ])
    return normalizeUsageSnapshot(result)
  } catch {
    return { status: "unavailable", reason: timedOut ? "timeout" : "rpc-error" }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function replacesSource(previous: UsageSource | undefined, source: UsageSource): boolean {
  const at = source.checkedAt ?? -1
  const before = previous?.checkedAt ?? -1
  return !previous || at > before || (at === before && (!source.stale || previous.stale))
}

// Real sign-outs carry an error such as "credential not found", so the error is not tested.
const isClocklessSignOut = (source: UsageSource) => !source.authenticated && source.checkedAt === null

// Sign-out has no quota observation clock. Order it by the enclosing snapshot
// without turning a failed poll into a sign-out or letting a replay undo one.
function clocklessSignOutReplacement(
  previous: UsageSource, source: UsageSource, before: number, at: number,
): boolean | undefined {
  if (isClocklessSignOut(source)) return at >= Math.max(before, previous.checkedAt ?? -Infinity)
  if (isClocklessSignOut(previous)) return source.checkedAt !== null && source.checkedAt > before
}

/**
 * Reads the usage snapshot, then asks the plugin to poll providers when a
 * configured source came back stale. A slow or failing poll degrades to the
 * cached snapshot and never worse.
 */
async function readPluginUsage(
  ctx: Pick<Context, "rpc">,
  timeoutMs = USAGE_RPC_TIMEOUT_MS,
): Promise<UsageReadResult> {
  const cached = await readOnce(ctx, timeoutMs, false)
  if (cached.status !== "ok") return cached
  const sources = Object.values(cached.snapshot.sources)
  if (!sources.some((source) => source.authenticated && source.stale)) return cached

  const refreshed = await readOnce(ctx, USAGE_REFRESH_TIMEOUT_MS, true)
  if (refreshed.status !== "ok") return cached

  // Keep whichever reading is newer per source: a failed poll leaves the older
  // observation marked stale, and a successful one replaces it. On an equal
  // clock the poll may re-report the same observation as failed, so take it only
  // when it is not the less usable of the two.
  const merged = { ...cached.snapshot.sources }
  for (const [id, source] of Object.entries(refreshed.snapshot.sources)) {
    const previous = merged[id as UsageSourceID]
    const signOut = previous && clocklessSignOutReplacement(previous, source, cached.snapshot.updatedAt, refreshed.snapshot.updatedAt)
    if (signOut ?? replacesSource(previous, source)) {
      merged[id as UsageSourceID] = source
    }
  }
  return {
    status: "ok",
    snapshot: {
      updatedAt: Math.max(cached.snapshot.updatedAt, refreshed.snapshot.updatedAt),
      sources: merged,
    },
  }
}

/**
 * Keep each source's observation clock monotonic without extending its freshness.
 * A failed read is not new evidence; a current sign-out still replaces the source.
 */
export function retainUsage(previous: UsageReadResult | undefined, next: UsageReadResult, now = Date.now()): UsageReadResult {
  if (previous?.status !== "ok") return next
  const aged = Object.fromEntries(Object.entries(previous.snapshot.sources).map(([id, source]) => {
    const fresh = !source.stale && source.checkedAt !== null &&
      now >= source.checkedAt && now - source.checkedAt <= USAGE_STALE_AFTER_MS
    return [id, fresh ? source : { ...source, stale: true, availability: "unknown" as const }]
  })) as UsageSnapshot["sources"]
  if (next.status !== "ok") {
    // A reply that cannot be understood is surfaced, not papered over.
    if (next.reason !== "timeout" && next.reason !== "rpc-error") return next
    return Object.values(aged).some((source) => !source.stale)
      ? { status: "ok", snapshot: { ...previous.snapshot, sources: aged } }
      : next
  }
  const sources = { ...next.snapshot.sources }
  for (const [id, source] of Object.entries(next.snapshot.sources)) {
    const kept = aged[id as UsageSourceID]
    if (!kept || (kept.checkedAt !== null && kept.checkedAt > now)) continue
    const at = source.checkedAt ?? -Infinity
    const before = kept.checkedAt ?? -Infinity
    const replacesObservation = at > before || (at === before && (!source.authenticated || !source.stale || kept.stale))
    const signOut = clocklessSignOutReplacement(kept, source, previous.snapshot.updatedAt, next.snapshot.updatedAt)
    if (!(signOut ?? replacesObservation)) {
      sources[id as UsageSourceID] = kept
    }
  }
  return { status: "ok", snapshot: { updatedAt: Math.max(previous.snapshot.updatedAt, next.snapshot.updatedAt), sources } }
}

/** Plugin-only entry point; callers without config keep the original signature. */
export async function readUsageStatus(
  ctx: Pick<Context, "rpc">,
  timeoutMs = USAGE_RPC_TIMEOUT_MS,
): Promise<UsageReadResult> {
  return readPluginUsage(ctx, timeoutMs)
}
