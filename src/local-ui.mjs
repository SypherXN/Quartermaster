import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { Service } from "@opencode/client/service"
import { applyDiscoveredQuartermasterOptions, ProjectConfigurationUnresolved, readProjectQuartermasterOptions } from "./project-options.ts"
import { isIgnoredProjectDirectory } from "./config.ts"
import { QUOTA_HISTORY_MAX_PAGE } from "./quota-history.ts"
import { MIN_PROOF_DELTA_PERCENT, MIN_PROOF_SPAN_MS, quotaValueFloors } from "./quota-values.ts"
import { spawn, spawnSync } from "node:child_process"
import { createServer, request as httpRequest } from "node:http"
import { isIP } from "node:net"
import { tmpdir } from "node:os"
import { basename, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const page = new URL("../web/index.html", import.meta.url)
const loopback = new Set(["127.0.0.1"])
const maxResponseBytes = 2_000_000
// The report publishes sha256(sessionID).slice(0, 12) instead of raw ids; hash
// host ids the same way so a title can be joined without exposing the id.
const sessionKey = (sessionID) => createHash("sha256").update(sessionID).digest("hex").slice(0, 12)

async function attachSessionTitles(items, upstream, upstreamJSON) {
  const missing = new Map(items.map((item) => [item.sessionKey, item]))
  const url = new URL("/api/session", upstream)
  url.searchParams.set("limit", "200")
  const seen = new Set()
  // ponytail: bounded best-effort scan; use a host batch lookup if inventories
  // outgrow it. A slow or broken title lookup must not hold the dashboard.
  const deadline = Date.now() + 2_500
  while (missing.size && seen.size < 32) {
    const timeoutMs = deadline - Date.now()
    if (timeoutMs <= 0) return
    const page = await upstreamJSON(url, { timeoutMs })
    const rows = Array.isArray(page) ? page : Array.isArray(page?.data) ? page.data : []
    for (const row of rows) {
      if (typeof row?.id !== "string" || typeof row.title !== "string" || !row.title.trim()) continue
      const key = sessionKey(row.id)
      const item = missing.get(key)
      if (item) {
        item.sessionTitle = row.title.trim()
        missing.delete(key)
      }
    }
    const cursor = page?.cursor?.next
    if (!rows.length || typeof cursor !== "string" || !cursor || seen.has(cursor)) return
    seen.add(cursor)
    url.searchParams.set("cursor", cursor)
  }
}

// Chat directories are registered as projects of their own, and the permission
// reviewer's sandboxes (qm-managed-*, qm-isolation-*, opencode-reviewer-*) are not
// real usage. Both are recognised by directory, which only the host's project list
// exposes.
const chatBucket = "openchamber-chats"
const slash = (value) => value.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase()
// A host project id is a git-style sha1 of its directory. The one other id the
// host defines is the documented global project (`ProjectID.global` in
// @opencode/schema), which is the literal "global".
const hostProjectID = (id) => id === "global" || /^[0-9a-f]{40}$/.test(id)

async function projectView(upstream, upstreamJSON) {
  const listed = await upstreamJSON(new URL("/api/project", upstream))
  // An unexpected 200 body is "no inventory", never "an empty inventory": the
  // prune route deletes every project its own view leaves out, so folding a bad
  // payload into [] there would delete all real history.
  const listedRows = Array.isArray(listed) ? listed : Array.isArray(listed?.data) ? listed.data : undefined
  const rows = listedRows ?? []
  const tempRoot = slash(tmpdir())
  const entries = []
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || !row.id) continue
    const canonical = typeof row.canonical === "string" ? row.canonical : ""
    const path = slash(canonical)
    if (/(^|\/)permission-reviewer-isolation(\/|$)/i.test(path)) { entries.push({ id: row.id, exclude: true }); continue }
    // A directory under the OS temp root is a disposable sandbox, not a project.
    if (path === tempRoot || path.startsWith(`${tempRoot}/`)) { entries.push({ id: row.id, exclude: true }); continue }
    if (/\/openchamber\/chats\//i.test(path)) { entries.push({ id: row.id, bucket: chatBucket }); continue }
    const name = canonical.split(/[\\/]/).filter(Boolean).pop()
    entries.push(name ? { id: row.id, name } : { id: row.id })
  }
  entries.push({ id: chatBucket, name: "OpenChamber chats" })
  // Every project the host no longer lists keeps its history under an id nothing
  // can name (deleted checkouts, retired chat directories); one row beats thousands.
  entries.push({ id: "unlisted-projects", name: "Unlisted projects", fallback: true })
  return { entries, rows, listed: listedRows !== undefined }
}

// User exclusions affect only report input, never the destructive retention view.
function ignoredProjectView({ entries, rows }, ignored) {
  const excluded = new Set(rows.filter((row) => typeof row?.canonical === "string" &&
    isIgnoredProjectDirectory(row.canonical, ignored)).map((row) => row.id))
  return entries.map((entry) => excluded.has(entry.id) ? { ...entry, exclude: true } : entry)
}

// The ids that survive the view: everything the host registers that is not a
// sandbox, plus the buckets the page shows.
function retainedProjects(entries) {
  return entries.filter((entry) => entry.exclude !== true && entry.fallback !== true).map((entry) => entry.id)
}

// Why a prune must not trust the inventory, or undefined when it may. The
// dashboard renders whatever it gets; only a deletion has to be sure the host
// answered with its whole project list.
function inventoryProblem({ rows, listed }) {
  if (!listed) return "the host's project list was not an array"
  if (!rows.length) return "the host's project list was empty"
  if (rows.some((row) => !row || typeof row.id !== "string" || !row.id)) return "a project entry had no id"
  if (rows.filter((row) => typeof row.canonical === "string" && row.canonical.trim()).length * 2 < rows.length)
    return "fewer than half the entries named a directory"
  if (rows.some((row) => !hostProjectID(row.id))) return "an id was not a host project id"
  return undefined
}

// One stderr line per refusal, naming the reason only: no ids and no paths.
function pruneRefused(res, reason, message, extra = {}) {
  console.error(`[quartermaster] prune-unlisted refused (${reason}): ${message}`)
  return send(res, 409, { error: `Refusing to prune: ${message} Nothing was deleted.`, reason, ...extra })
}

function optionsBody(loaded) {
  return {
    revision: loaded.revision,
    options: loaded.options,
    // A discovered settings path is writable here. The plugin reader still reports inherited files as read-only.
    writable: loaded.writable === true || typeof loaded.path === "string",
  }
}

// A refusal the page can act on: the validators' wording about a config field,
// the lock note, or an already-sanitized OpenCode upstream status message.
// Anything else is an internal failure — a native error names the absolute path
// it touched — and is replaced, so no filesystem layout or engine detail leaves
// this process.
const optionsRefusal = /^(?:Project config |Quartermaster |Effective Quartermaster |Relative plugin source |Expected exactly one |Duplicate "|Invalid configuration provenance|Receiving server configuration provenance|Project options update already in progress|OpenCode \/api\/|OpenCode host connection was refreshed|No OpenCode credential is available:|[A-Za-z][\w.\-[\]/]*: (?:expected|unknown|duplicate|not a model|required for |specify|model belongs|project budgets do not accept))/

const optionsConflict = /^(?:Project config |Quartermaster |Effective Quartermaster |Relative plugin source |Expected exactly one |Duplicate "|Invalid configuration provenance|Receiving server configuration provenance|Configuration provenance |Project options update already in progress)/

function optionsWriteStatus(error) {
  if (error instanceof ProjectConfigurationUnresolved) return 409
  const message = error instanceof Error ? error.message : ""
  return optionsConflict.test(message) || message.endsWith(": unknown field") ? 409 : 400
}

function safeOptionsError(error, fallback) {
  const message = error instanceof Error ? error.message : ""
  return optionsRefusal.test(message) ? message : fallback
}

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" })
  res.end(typeof body === "string" ? body : JSON.stringify(body))
}

const REQUEST_BODY_LIMIT = 100_000
const REQUEST_BODY_DEADLINE_MS = 10_000

// Collects a small request body event by event under one wall-clock deadline.
// Settles exactly once with { status: "ok", body } | "too-large" | "timeout" |
// "aborted"; it never rejects and never destroys the request or its socket. Only
// the request's own "end" is a successful read: a close alone is an abort, even
// when the peer sent everything it promised.
function collectRequestBody(req) {
  return new Promise((settle) => {
    const chunks = []
    let size = 0
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.off("data", onData)
      req.off("end", onEnd)
      req.off("error", onAborted)
      req.off("close", onClose)
      // Late data and a late error must not become an unhandled event.
      if (result.status !== "ok") {
        req.on("error", () => {})
        req.resume()
      }
      settle(result)
    }
    const onData = (chunk) => {
      size += chunk.length
      if (size > REQUEST_BODY_LIMIT) return finish({ status: "too-large" })
      chunks.push(chunk)
    }
    const onEnd = () => finish({ status: "ok", body: Buffer.concat(chunks) })
    const onAborted = () => finish({ status: "aborted" })
    const onClose = () => finish({ status: "aborted" })
    const timer = setTimeout(() => finish({ status: "timeout" }), REQUEST_BODY_DEADLINE_MS)
    req.on("data", onData)
    req.once("end", onEnd)
    req.once("error", onAborted)
    req.once("close", onClose)
  })
}

// Answers a failed body read. A stalled or broken body will never finish, so that
// connection is asked to close after the response. An oversized body is still
// draining: the 413 goes out first and the connection is cut one deadline after the
// response finished, never before it is written (a reset there would lose the 413).
// A body that ends on its own is left alone, and a response that never finishes
// (the client is already gone) arms nothing.
function sendBodyFailure(req, res, result, tooLargeMessage) {
  if (res.writableEnded || res.headersSent || res.destroyed) return
  if (result.status === "too-large") {
    if (!req.complete && !req.destroyed && !req.readableEnded) {
      res.once("finish", () => {
        if (req.complete || req.destroyed || req.readableEnded) return
        const grace = setTimeout(() => {
          if (!req.complete && !req.destroyed) req.destroy()
        }, REQUEST_BODY_DEADLINE_MS)
        grace.unref?.()
        const cancel = () => clearTimeout(grace)
        req.once("end", cancel)
        req.once("close", cancel)
      })
    }
    return send(res, 413, { error: tooLargeMessage })
  }
  res.setHeader("connection", "close")
  if (result.status === "timeout") return send(res, 408, { error: "request body timed out" })
  send(res, 400, { error: "request body aborted" })
}

async function readLimited(response) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error("empty")
  const chunks = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxResponseBytes) {
      await reader.cancel()
      throw new Error("too large")
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString()
}

const ERROR_BODY_BYTES = 2_048

// A failed upstream response, reduced to one short message. Never throws: a body
// that cannot be read or parsed just means there is nothing extra to say. Only a
// parsed message field is ever used, so a raw body is never echoed; a rejected
// credential (401) says its piece from the status line alone, without the body.
async function errorBodyMessage(response, rejected) {
  if (response.status === 401) return ""
  try {
    const reader = response.body?.getReader()
    if (!reader) return ""
    const chunks = []
    let size = 0
    while (size < ERROR_BODY_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.byteLength
    }
    await reader.cancel().catch(() => {})
    const text = Buffer.concat(chunks).subarray(0, ERROR_BODY_BYTES).toString()
    let message = ""
    try {
      const body = JSON.parse(text)
      if (rejected && body?.type === "invalid_input") rejected.field = body.data?.path
      const found = body?.error?.message ?? body?.message ?? body?.error
      if (typeof found === "string") message = found
    } catch {
      // A slice cut mid-document is not JSON; pull the first message string out of it.
      const found = /"message"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text)?.[1]
      if (found) message = found.replace(/\\(["\\/])/g, "$1").replace(/\\[nrt]/g, " ")
    }
    return message ? redactDetail(message) : ""
  } catch {
    return ""
  }
}

// Enough of a failure to diagnose it: no embedded credentials, no absolute
// filesystem paths, no second line, bounded length.
export function redactDetail(message) {
  return String(message)
    .replace(/\bauthorization\s*:\s*(?:bearer\s+)?\S+/gi, "authorization: [redacted]")
    .replace(/\bbearer\s+\S+/gi, "bearer [redacted]")
    .replace(/\/\/[^\s/@]+@/g, "//[redacted]@")
    .replace(/\b[^\s/@:]+:[^\s/@]+@/g, "[redacted]@")
    .replace(/'(?:file:\/\/\/?[^'\r\n]*|[a-z]:[\\/][^'\r\n]*|\\\\[^'\r\n]+|\/(?!\/)[^'\r\n]+)'/gi, "'[redacted]'")
    .replace(/"(?:file:\/\/\/?[^"\r\n]*|[a-z]:[\\/][^"\r\n]*|\\\\[^"\r\n]+|\/(?!\/)[^"\r\n]+)"/gi, "\"[redacted]\"")
    .replace(/\bfile:\/\/[^\s'"`,;)}\]]+/gi, "[redacted]")
    .replace(/(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s'"`,;)}\]]*/g, "[redacted]")
    .replace(/\\\\[^\s'"`,;)}\]]+/g, "[redacted]")
    .replace(/(?<![A-Za-z0-9_./\\\]-])\/(?!\/)[^\s'"`,;)}\]]+/g, "[redacted]")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 200)
}

function checkedOrigin(openCodeURL) {
  const upstream = new URL(openCodeURL)
  if (upstream.hostname === "localhost") upstream.hostname = "127.0.0.1"
  if ((!loopback.has(upstream.hostname) && upstream.hostname !== "[::1]") || !["http:", "https:"].includes(upstream.protocol) || upstream.username || upstream.password || upstream.pathname !== "/" || upstream.search || upstream.hash)
    throw new Error("OpenCode URL must use a loopback HTTP(S) origin without embedded credentials")
  return upstream
}

// The receiving host's credentials vanish when it restarts. Confirm a
// rediscovered endpoint with the same /api/info probe src/index.ts uses at
// spawn, so a stale registration or an unrelated listener is never adopted.
async function endpointAccepts(endpoint) {
  try {
    const origin = checkedOrigin(endpoint.url)
    const response = await fetch(new URL("/api/info", origin), {
      headers: { ...Service.headers(endpoint), accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(1_500),
    })
    if (!response.ok || response.redirected || response.type === "opaqueredirect" || response.type === "opaque") return false
    const info = await response.json()
    return typeof info?.pid === "number"
  } catch {
    return false
  }
}

// A rejected credential is the usual restart symptom; a refused connection is
// the same host gone. A timed-out request is left alone: the host is not absent.
function hostGone(error) {
  const code = error?.cause?.code ?? error?.code
  return error instanceof TypeError || code === "ECONNREFUSED" || code === "ECONNRESET"
}

const estimateStatuses = new Set(["estimated", "insufficient-history", "no-recent-usage", "stale", "cutoff-reached"])
const MIN_ESTIMATE_SPAN_MS = 15 * 60_000
// An advisory forecast crosses the gateway only in its documented shape. A
// malformed estimate is dropped; the quota snapshot it rode in on is kept.
function quotaEstimate(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const { status, cutoffPercent, sampleCount, spanMs, ratePerMinute, cutoffAt } = value
  if (!estimateStatuses.has(status) ||
    !Number.isFinite(cutoffPercent) || cutoffPercent < 0 || cutoffPercent > 100 ||
    !Number.isInteger(sampleCount) || sampleCount < 0 ||
    !Number.isFinite(spanMs) || spanMs < 0) return undefined
  if (ratePerMinute !== undefined && (!Number.isFinite(ratePerMinute) || ratePerMinute <= 0)) return undefined
  if (cutoffAt !== undefined && (!Number.isFinite(cutoffAt) || cutoffAt < 0)) return undefined
  if (status === "estimated" && (sampleCount < 2 || spanMs < MIN_ESTIMATE_SPAN_MS ||
    !Number.isFinite(ratePerMinute) || ratePerMinute <= 0 || !Number.isFinite(cutoffAt))) return undefined
  return {
    status, cutoffPercent, sampleCount, spanMs,
    ...(Number.isFinite(ratePerMinute) && ratePerMinute > 0 ? { ratePerMinute } : {}),
    ...(Number.isFinite(cutoffAt) ? { cutoffAt } : {}),
  }
}

const projectionStatuses = new Set(["estimated", "unavailable"])
// Measured spend is additive and optional. A contradicting triple is dropped so
// the observation it rode in on keeps every existing figure.
function measuredFields(value) {
  const usd = value.measuredUSD
  const since = value.measuredSince
  const complete = value.measuredComplete
  if (usd === undefined && since === undefined && complete === undefined) return undefined
  const nonnegative = (item) => Number.isFinite(item) && item >= 0
  const whole = (item) => Number.isSafeInteger(item) && item >= 0
  if (!nonnegative(usd) || !whole(since) || !whole(value.observedAt) || since > value.observedAt ||
    typeof complete !== "boolean") return undefined
  return { measuredUSD: usd, measuredSince: since, measuredComplete: complete }
}
// API-equivalent values cross the gateway only in the frozen UI shape. A
// malformed value is dropped; the quota window it rode in on is kept.
function quotaApiValue(value, windowName) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const nonnegative = (item) => Number.isFinite(item) && item >= 0
  const whole = (item) => Number.isSafeInteger(item) && item >= 0
  if (value.currency !== "USD" || value.basis !== "api-equivalent-not-billed" || value.complete !== false ||
    !projectionStatuses.has(value.projectionStatus) ||
    !(value.reason === null || (typeof value.reason === "string" && value.reason.length > 0 && value.reason.length <= 160 && value.reason.trim() === value.reason && !/[\u0000-\u001f\u007f]/.test(value.reason))) ||
    !(value.trackingSince === null || whole(value.trackingSince)) ||
    !whole(value.observedAt) || !whole(value.spanMs) ||
    !(value.quotaDeltaPercent === null || nonnegative(value.quotaDeltaPercent)) ||
    !whole(value.records) || !whole(value.pricedRecords) || !whole(value.unpricedRecords) || !whole(value.partialRecords) ||
    value.pricedRecords + value.unpricedRecords !== value.records || value.partialRecords > value.records ||
    (value.observedUSD === null) !== (value.pricedRecords === 0) ||
    !(value.observedUSD === null || nonnegative(value.observedUSD)) ||
    !(value.projectedFullUSD === null || nonnegative(value.projectedFullUSD))) return undefined
  if (value.trackingSince !== null && (value.trackingSince > value.observedAt || value.observedAt - value.trackingSince !== value.spanMs)) return undefined
  if (value.trackingSince === null && value.spanMs !== 0) return undefined
  if (value.quotaDeltaPercent !== null && value.quotaDeltaPercent > 100) return undefined
  const floors = quotaValueFloors(windowName)
  if (value.projectionStatus === "estimated") {
    if (value.projectedFullUSD === null || value.reason !== null || value.observedUSD === null ||
      value.pricedRecords < 1 || value.unpricedRecords !== 0 || value.partialRecords !== 0 ||
      value.spanMs < floors.spanMs || value.quotaDeltaPercent === null || value.quotaDeltaPercent < floors.deltaPercent) return undefined
  } else if (value.projectedFullUSD !== null || value.reason === null) return undefined
  const measured = measuredFields(value)
  return {
    currency: "USD",
    basis: "api-equivalent-not-billed",
    observedUSD: value.observedUSD,
    projectedFullUSD: value.projectedFullUSD,
    projectionStatus: value.projectionStatus,
    reason: value.reason,
    trackingSince: value.trackingSince,
    observedAt: value.observedAt,
    spanMs: value.spanMs,
    quotaDeltaPercent: value.quotaDeltaPercent,
    records: value.records,
    pricedRecords: value.pricedRecords,
    unpricedRecords: value.unpricedRecords,
    partialRecords: value.partialRecords,
    complete: false,
    ...(measured === undefined ? {} : measured),
  }
}

const historyParams = new Set(["kind", "sourceID", "windowName", "from", "to", "limit", "cursor"])
const plainText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
// Cursors are the last row's observation clock, and every page starts strictly
// after it: a repeated read of the same page dedupes instead of duplicating.
const timestampCursor = (value) =>
  typeof value === "string" && /^(?:0|[1-9]\d{0,15})$/.test(value) && Number.isSafeInteger(Number(value))
// Query validation for the history endpoint: exact params only, no repeats.
function quotaHistoryInput(searchParams) {
  const seen = new Set()
  for (const key of searchParams.keys()) {
    if (!historyParams.has(key) || seen.has(key)) return { error: `unexpected or repeated query parameter: ${key}` }
    seen.add(key)
  }
  const sourceID = searchParams.get("sourceID")
  const windowName = searchParams.get("windowName")
  if (!plainText(sourceID, 128)) return { error: "sourceID must be a non-empty string up to 128 characters" }
  if (!plainText(windowName, 128)) return { error: "windowName must be a non-empty string up to 128 characters" }
  const input = { sourceID, windowName }
  if (searchParams.has("kind")) {
    const kind = searchParams.get("kind")
    if (kind !== "points" && kind !== "windows" && kind !== "model-rates") return { error: "kind must be points, windows or model-rates" }
    input.kind = kind
  }
  // The model-rate analysis reads one series whole; paging parameters do not apply.
  if (input.kind === "model-rates" && ["from", "to", "limit", "cursor"].some((key) => searchParams.has(key))) {
    return { error: "model-rates takes only sourceID and windowName" }
  }
  for (const key of ["from", "to"]) {
    if (!searchParams.has(key)) continue
    const raw = searchParams.get(key)
    const value = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN
    if (!Number.isSafeInteger(value)) return { error: `${key} must be an integer epoch in milliseconds` }
    input[key] = value
  }
  if (input.from !== undefined && input.to !== undefined && input.from > input.to) return { error: "from must not exceed to" }
  if (searchParams.has("limit")) {
    const raw = searchParams.get("limit")
    const value = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN
    if (!Number.isSafeInteger(value) || value < 1) return { error: "limit must be a positive integer" }
    input.limit = Math.min(value, QUOTA_HISTORY_MAX_PAGE)
  }
  if (searchParams.has("cursor")) {
    const cursor = searchParams.get("cursor")
    if (!timestampCursor(cursor)) return { error: "cursor must be a canonical timestamp returned by this query" }
    input.cursor = cursor
  }
  return { input }
}

const wholeNumber = (value) => Number.isSafeInteger(value) && value >= 0

// Banked resets are a display-only inventory: undefined stays undefined
// (unsupported/unchecked), invalid entries are dropped, nothing else is copied.
function sanitizeBankedResets(value) {
  if (!Array.isArray(value)) return undefined
  const kinds = ["session", "weekly", "model", "general"]
  const result = []
  for (const entry of value) {
    if (result.length >= 20) break
    if (!entry || typeof entry !== "object" || !kinds.includes(entry.kind)) continue
    if (!Number.isSafeInteger(entry.count) || entry.count < 1) continue
    if (!(entry.expiresAt === null || entry.expiresAt === undefined || Number.isFinite(entry.expiresAt))) continue
    const model = entry.kind === "model" && typeof entry.model === "string" ? entry.model.trim().slice(0, 80) : ""
    result.push({ kind: entry.kind, ...(model ? { model } : {}), count: entry.count,
      expiresAt: entry.expiresAt ?? null, ...(entry.spendable === true ? { spendable: true } : {}) })
  }
  return result
}

function sanitizeBoostedModels(value) {
  if (!Array.isArray(value)) return []
  const id = (text) => typeof text === "string" && text.length > 0 && text.length <= 256
  return value.filter((item) => item && id(item.providerID) && id(item.modelID) &&
    // null is a held reset whose provider states no expiry; it sorts last.
    (item.expiresAt === null || (Number.isSafeInteger(item.expiresAt) && item.expiresAt > Date.now())))
    .map(({ providerID, modelID, expiresAt }) => ({ providerID, modelID, expiresAt }))
    .sort((left, right) => (left.expiresAt ?? Infinity) - (right.expiresAt ?? Infinity) || 0)
}

const MAX_WINDOW_VALUES = 16
const MAX_WINDOW_NAME = 80
function sanitizeBankedWindowValues(value) {
  if (!Array.isArray(value)) return undefined
  const result = []
  for (const item of value) {
    if (result.length >= MAX_WINDOW_VALUES) break
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    if (typeof item.name !== "string" || item.name.length === 0 || item.name.length > MAX_WINDOW_NAME) continue
    if (typeof item.usedPercent !== "number" || !Number.isFinite(item.usedPercent) || item.usedPercent < 0 || item.usedPercent > 100) continue
    const dropped = typeof item.dropped === "boolean" ? item.dropped : undefined
    result.push({ name: item.name, usedPercent: item.usedPercent, ...(dropped === undefined ? {} : { dropped }) })
  }
  return result.length > 0 ? result : undefined
}

// Banked-reset history is derived telemetry: absent stays absent (never
// observed), malformed events are dropped, and totals are recomputed from the
// sanitized events so an upstream figure cannot reach the page unchecked.
export function sanitizeBankedResetHistory(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.events)) return undefined
  if (!(value.lastCheckedAt === null || value.lastCheckedAt === undefined || wholeNumber(value.lastCheckedAt))) return undefined
  const kinds = ["session", "weekly", "model", "general"]
  const types = ["earned", "used", "expired"]
  const totals = { earned: 0, used: 0, expired: 0 }
  const events = []
  const list = value.events.length > 500 ? value.events.slice(-500) : value.events
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    if (!types.includes(entry.type) || !kinds.includes(entry.kind)) continue
    if (!wholeNumber(entry.observedAt) || !wholeNumber(entry.count) || entry.count < 1) continue
    if (!(entry.expiresAt === null || entry.expiresAt === undefined || (Number.isFinite(entry.expiresAt) && entry.expiresAt >= 0))) continue
    if (!Number.isSafeInteger(totals[entry.type] + entry.count)) continue
    const model = entry.kind === "model" && typeof entry.model === "string" ? entry.model.trim().slice(0, 80) : ""
    const windowValues = entry.type === "used" ? sanitizeBankedWindowValues(entry.windowValues) : undefined
    const windowValuesAt = windowValues && wholeNumber(entry.windowValuesAt) && entry.windowValuesAt <= entry.observedAt
      ? entry.windowValuesAt
      : undefined
    totals[entry.type] += entry.count
    events.push({ observedAt: entry.observedAt, type: entry.type, kind: entry.kind,
      ...(model ? { model } : {}), count: entry.count, expiresAt: entry.expiresAt ?? null,
      ...(windowValues === undefined ? {} : { windowValues }),
      ...(windowValuesAt === undefined ? {} : { windowValuesAt }) })
  }
  return { lastCheckedAt: value.lastCheckedAt ?? null, totals, events }
}
const nullableWhole = (value) => value === null || wholeNumber(value)
const nullableNumber = (value) => value === null || (Number.isFinite(value) && value >= 0)
// Outcome: the on-demand quota-efficiency analysis, one series at a time. The
// estimator is pure server code, so the gateway only rebuilds a validated view
// and drops anything malformed rather than letting it reach the page.
function modelRatesTokens(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const tokens = {}
  for (const key of ["input", "output", "reasoning", "cacheRead", "cacheWrite"]) {
    if (!wholeNumber(value[key])) return undefined
    tokens[key] = value[key]
  }
  return tokens
}
function modelRatesCycle(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  if (!wholeNumber(value.cycle) || !Number.isFinite(value.points) || value.points < 0 || !nullableNumber(value.index)) return undefined
  return { cycle: value.cycle, points: value.points, index: value.index }
}
function modelRatesRow(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  if (!plainText(value.model, 200) || !plainText(value.providerID, 128) || !plainText(value.modelID, 160)) return undefined
  if (!Number.isFinite(value.points) || value.points < 0) return undefined
  for (const key of ["intervals", "days", "pricedRecords", "unpricedRecords", "nonCacheTokens"]) {
    if (!wholeNumber(value[key])) return undefined
  }
  for (const key of ["dollars", "pointsPerDollar", "index", "band", "pointsPerMillionNonCacheTokens"]) {
    if (!nullableNumber(value[key])) return undefined
  }
  if (!(value.suppressedReason === null ||
    (plainText(value.suppressedReason, 240) && !/[\u0000-\u001f\u007f]/.test(value.suppressedReason)))) return undefined
  if (typeof value.cyclesVary !== "boolean" || !Array.isArray(value.cycles)) return undefined
  const tokens = modelRatesTokens(value.tokens)
  const cycles = []
  for (const item of value.cycles.slice(0, 512)) {
    const cycle = modelRatesCycle(item)
    if (!cycle) return undefined
    cycles.push(cycle)
  }
  if (!tokens) return undefined
  const allocatedUSD = value.allocatedUSD === undefined || value.allocatedUSD === null
    ? null
    : Number.isFinite(value.allocatedUSD) && value.allocatedUSD > 0
      ? value.allocatedUSD
      : undefined
  const allocatedCapUSD = value.allocatedCapUSD === undefined || value.allocatedCapUSD === null
    ? null
    : Number.isFinite(value.allocatedCapUSD) && value.allocatedCapUSD > 0
      ? value.allocatedCapUSD
      : undefined
  if (allocatedUSD === undefined || allocatedCapUSD === undefined) return undefined
  const allocatedCapSource = value.allocatedCapSource === "config" || value.allocatedCapSource === "catalog"
    ? value.allocatedCapSource
    : null
  return {
    model: value.model, providerID: value.providerID, modelID: value.modelID,
    points: value.points, intervals: value.intervals, days: value.days,
    dollars: value.dollars, pricedRecords: value.pricedRecords, unpricedRecords: value.unpricedRecords,
    pointsPerDollar: value.pointsPerDollar, index: value.index, band: value.band,
    suppressedReason: value.suppressedReason, tokens, nonCacheTokens: value.nonCacheTokens,
    pointsPerMillionNonCacheTokens: value.pointsPerMillionNonCacheTokens,
    cycles, cyclesVary: value.cyclesVary,
    allocatedUSD, allocatedExact: value.allocatedExact === true, allocatedCapUSD, allocatedCapSource,
  }
}
function modelRatesAnalysis(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  if (!plainText(value.sourceID, 128) || !plainText(value.windowName, 128)) return undefined
  for (const key of ["intervals", "attributedIntervals", "unseenIntervals", "cycles",
    "mixedIntervalsExcluded", "vetoedIntervals", "cutIntervals", "guardMs"]) {
    if (!wholeNumber(value[key])) return undefined
  }
  for (const key of ["eligiblePoints", "attributedPoints", "unseenPoints", "pooledPoints", "pooledDollars"]) {
    if (!Number.isFinite(value[key]) || value[key] < 0) return undefined
  }
  if (!Number.isFinite(value.unseenShare) || value.unseenShare < 0 || typeof value.coverageProven !== "boolean") return undefined
  if (!nullableNumber(value.pooledPointsPerDollar)) return undefined
  if (!Array.isArray(value.cycleSummary) || !Array.isArray(value.models)) return undefined
  const cycleSummary = []
  for (const item of value.cycleSummary.slice(0, 512)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined
    if (!wholeNumber(item.cycle) || !Number.isFinite(item.points) || item.points < 0 ||
      !Number.isFinite(item.dollars) || item.dollars < 0 || !nullableNumber(item.pointsPerDollar)) return undefined
    cycleSummary.push({ cycle: item.cycle, points: item.points, dollars: item.dollars, pointsPerDollar: item.pointsPerDollar })
  }
  const models = []
  for (const item of value.models.slice(0, 200)) {
    const row = modelRatesRow(item)
    if (!row) return undefined
    models.push(row)
  }
  return {
    sourceID: value.sourceID, windowName: value.windowName, guardMs: value.guardMs,
    intervals: value.intervals, attributedIntervals: value.attributedIntervals, unseenIntervals: value.unseenIntervals,
    eligiblePoints: value.eligiblePoints, attributedPoints: value.attributedPoints, unseenPoints: value.unseenPoints,
    unseenShare: value.unseenShare, coverageProven: value.coverageProven,
    pooledPoints: value.pooledPoints, pooledDollars: value.pooledDollars,
    pooledPointsPerDollar: value.pooledPointsPerDollar, cycles: value.cycles, cycleSummary,
    mixedIntervalsExcluded: value.mixedIntervalsExcluded, mixedPointsExcluded: Number.isFinite(value.mixedPointsExcluded) ? value.mixedPointsExcluded : 0,
    vetoedIntervals: value.vetoedIntervals, cutIntervals: value.cutIntervals, models,
  }
}
// A closed window's measured total is optional; a malformed one is dropped and the
// row's existing fields still cross the gateway.
function historyMeasured(value, throughBound) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const nonnegative = (item) => Number.isFinite(item) && item >= 0
  if (!nonnegative(value.usd) || !wholeNumber(value.pricedRecords) || !wholeNumber(value.unpricedRecords) ||
    !wholeNumber(value.partialRecords) || typeof value.complete !== "boolean" ||
    !wholeNumber(value.since) || !wholeNumber(value.through)) return undefined
  if (value.since > value.through || value.through > throughBound) return undefined
  if (value.partialRecords > value.pricedRecords + value.unpricedRecords) return undefined
  if (value.pricedRecords === 0 && value.usd !== 0) return undefined
  if (value.complete && (value.unpricedRecords !== 0 || value.partialRecords !== 0)) return undefined
  return {
    usd: value.usd, pricedRecords: value.pricedRecords, unpricedRecords: value.unpricedRecords,
    partialRecords: value.partialRecords, complete: value.complete, since: value.since, through: value.through,
  }
}
function historyWindow(value, counter, input) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1 ||
    value.sourceID !== input.sourceID || value.windowName !== input.windowName ||
    !wholeNumber(value.lastObservedAt) || !wholeNumber(value.nextObservedAt) || value.nextObservedAt <= value.lastObservedAt ||
    !Number.isFinite(value.lastPercent) || value.lastPercent < 0 || value.lastPercent > 100 ||
    !Number.isFinite(value.nextPercent) || value.nextPercent < 0 || value.nextPercent > 100 ||
    !nullableWhole(value.resetsAt) || !nullableWhole(value.nextResetsAt) ||
    typeof value.resetEstimated !== "boolean" || typeof value.deadlineCrossed !== "boolean" ||
    (value.deadlineCrossed ? value.resetsAt === null || value.resetsAt <= value.lastObservedAt || value.resetsAt > value.nextObservedAt
      : value.nextPercent >= value.lastPercent)) return undefined
  const row = {
    version: 1, sourceID: value.sourceID, windowName: value.windowName,
    lastObservedAt: value.lastObservedAt, nextObservedAt: value.nextObservedAt,
    lastPercent: value.lastPercent, nextPercent: value.nextPercent, resetsAt: value.resetsAt,
    resetEstimated: value.resetEstimated, nextResetsAt: value.nextResetsAt, deadlineCrossed: value.deadlineCrossed,
  }
  if (value.instanceAnchorAt !== undefined) {
    if (wholeNumber(value.instanceAnchorAt) && value.instanceAnchorAt <= value.lastObservedAt) row.instanceAnchorAt = value.instanceAnchorAt
    else counter.bad++
  }
  if (value.unobservedMs !== undefined) {
    if (wholeNumber(value.unobservedMs) && value.unobservedMs <= value.nextObservedAt - value.lastObservedAt) row.unobservedMs = value.unobservedMs
    else counter.bad++
  }
  if (value.apiValue !== undefined) {
    const apiValue = quotaApiValue(value.apiValue, input.windowName)
    if (apiValue && apiValue.observedAt === value.lastObservedAt) row.apiValue = apiValue
    else counter.bad++
  }
  if (value.maxed !== undefined) {
    const maxed = value.maxed
    const apiValue = quotaApiValue(maxed?.value, input.windowName)
    if (maxed && !Array.isArray(maxed) && wholeNumber(maxed.capturedAt) && maxed.capturedAt <= value.lastObservedAt &&
      apiValue && apiValue.observedAt <= maxed.capturedAt) row.maxed = { capturedAt: maxed.capturedAt, value: apiValue }
    else counter.bad++
  }
  if (value.finalEstimate !== undefined) {
    const finalEstimate = quotaApiValue(value.finalEstimate, input.windowName)
    if (finalEstimate?.projectionStatus === "estimated" && finalEstimate.projectedFullUSD !== null &&
      finalEstimate.observedAt <= value.lastObservedAt) row.finalEstimate = finalEstimate
    else counter.bad++
  }
  // The pane reads an unavailable outcome's reason from finalEstimate.reason, so
  // expose the validated compatibility value as that frozen outcome. It is never
  // `estimated` here: only a real projection can become a charted amount.
  if (!row.finalEstimate && row.apiValue?.projectionStatus === "unavailable") row.finalEstimate = row.apiValue
  if (!row.finalEstimate) {
    row.finalEstimateReason = plainText(value.finalEstimateReason, 160) && value.finalEstimateReason.trim() === value.finalEstimateReason
      ? value.finalEstimateReason : row.apiValue?.reason ?? "No estimate recorded"
  }
  const measured = historyMeasured(value.measured, value.lastObservedAt)
  if (measured) row.measured = measured
  return row
}
// A frozen closed-segment value. Anything that fails the shared apiValue check is dropped.
function historySnapshot(value, windowName) {
  if (!value || typeof value !== "object" || !["reset", "maxed"].includes(value.event) ||
    !plainText(value.segmentID, 128) || !wholeNumber(value.capturedAt)) return undefined
  const apiValue = quotaApiValue(value.value, windowName)
  return apiValue ? { event: value.event, segmentID: value.segmentID, capturedAt: value.capturedAt, value: apiValue } : undefined
}

// Returns the narrowed point, or undefined when the core fields are malformed.
// `bad` counts apiValue/snapshot payloads that were stripped from a kept point.
function historyPoint(value, counter, windowName) {
  if (!value || typeof value !== "object" || !wholeNumber(value.observedAt) ||
    !Number.isFinite(value.percent) || value.percent < 0 || value.percent > 100 ||
    !(value.resetsAt === null || wholeNumber(value.resetsAt)) || typeof value.cycleBoundary !== "boolean") return undefined
  const point = { observedAt: value.observedAt, percent: value.percent, resetsAt: value.resetsAt, cycleBoundary: value.cycleBoundary }
  if (wholeNumber(value.instanceAnchorAt) && value.instanceAnchorAt <= value.observedAt) point.instanceAnchorAt = value.instanceAnchorAt
  if (value.apiValue !== undefined) {
    const apiValue = quotaApiValue(value.apiValue, windowName)
    if (apiValue) point.apiValue = apiValue
    else counter.bad++
  }
  if (value.apiValueSnapshots !== undefined) {
    if (!Array.isArray(value.apiValueSnapshots) || value.apiValueSnapshots.length > 4) counter.bad++
    else {
      const kept = value.apiValueSnapshots.map((snapshot) => historySnapshot(snapshot, windowName)).filter(Boolean)
      counter.bad += value.apiValueSnapshots.length - kept.length
      if (kept.length) point.apiValueSnapshots = kept
    }
  }
  return point
}

// A saved fallback for an open window. It is deliberately not a QuotaApiValue:
// a partial interval may be shorter or slower than a live projection requires,
// but its counts must still prove pricing, correlation and token coverage.
function historySavedEstimate(value, windowName) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const nonnegative = (item) => Number.isFinite(item) && item >= 0
  const whole = (item) => Number.isSafeInteger(item) && item >= 0
  if (value.basis !== "api-equivalent-not-billed" || !nonnegative(value.projectedFullUSD) ||
    !nonnegative(value.observedUSD) || !(Number.isFinite(value.quotaDeltaPercent) && value.quotaDeltaPercent > 0) ||
    !whole(value.spanMs) || !whole(value.trackingSince) || !whole(value.observedAt) ||
    value.trackingSince > value.observedAt || value.observedAt - value.trackingSince !== value.spanMs ||
    !whole(value.records) || !whole(value.pricedRecords) || !whole(value.unpricedRecords) || !whole(value.partialRecords) ||
    value.pricedRecords + value.unpricedRecords !== value.records || value.partialRecords > value.records ||
    value.pricedRecords < 1 || value.unpricedRecords !== 0 || value.partialRecords !== 0 ||
    typeof value.partial !== "boolean") return undefined
  // Same computation as the backend (observedUSD * 100 / delta); a small relative
  // tolerance covers serialization only. Partial samples must clear the backend's
  // proof floors; a full projection clears its window's live gates.
  const expected = value.observedUSD * 100 / value.quotaDeltaPercent
  if (!(Math.abs(value.projectedFullUSD - expected) <= 1e-9 * Math.max(1, expected))) return undefined
  const floors = value.partial
    ? { spanMs: MIN_PROOF_SPAN_MS, deltaPercent: MIN_PROOF_DELTA_PERCENT }
    : quotaValueFloors(windowName)
  if (value.spanMs < floors.spanMs || value.quotaDeltaPercent < floors.deltaPercent) return undefined
  const measured = measuredFields(value)
  return {
    basis: value.basis, projectedFullUSD: value.projectedFullUSD, observedUSD: value.observedUSD,
    quotaDeltaPercent: value.quotaDeltaPercent, spanMs: value.spanMs, trackingSince: value.trackingSince,
    observedAt: value.observedAt, records: value.records, pricedRecords: value.pricedRecords,
    unpricedRecords: value.unpricedRecords, partialRecords: value.partialRecords, partial: value.partial,
    ...(measured === undefined ? {} : measured),
  }
}

// The open window's measured spend, independent of any projection. A malformed
// triple is dropped; the page and its closed rows are unaffected.
function historySavedMeasurement(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const nonnegative = (item) => Number.isFinite(item) && item >= 0
  const whole = (item) => Number.isSafeInteger(item) && item >= 0
  if (!nonnegative(value.measuredUSD) || !whole(value.measuredSince) || !whole(value.observedAt) ||
    typeof value.measuredComplete !== "boolean" || !whole(value.instanceAnchorAt) ||
    value.measuredSince > value.observedAt || value.instanceAnchorAt > value.observedAt) return undefined
  return {
    measuredUSD: value.measuredUSD,
    measuredSince: value.measuredSince,
    measuredComplete: value.measuredComplete,
    observedAt: value.observedAt,
    instanceAnchorAt: value.instanceAnchorAt,
  }
}

// Only the totals the chart can use; null when the stored row is not in shape.
function historyCumulative(value) {
  if (!value || typeof value !== "object") return null
  const out = {}
  for (const key of ["observations", "cycleBoundaries"]) if (wholeNumber(value[key])) out[key] = value[key]
  for (const key of ["firstObservedAt", "lastObservedAt"]) if (nullableWhole(value[key])) out[key] = value[key]
  const totals = value.apiValue
  if (totals && typeof totals === "object" && totals.basis === "closed-reset-segments-only") {
    const number = (item) => Number.isFinite(item) && item >= 0
    if (wholeNumber(totals.apiValuePoints) && wholeNumber(totals.unpricedApiValuePoints) && wholeNumber(totals.closedResetSegments) &&
      wholeNumber(totals.maxedSnapshots) && number(totals.closedObservedUSD) && typeof totals.closedObservedUSDComplete === "boolean") {
      out.apiValue = {
        basis: totals.basis, apiValuePoints: totals.apiValuePoints, unpricedApiValuePoints: totals.unpricedApiValuePoints,
        closedResetSegments: totals.closedResetSegments, closedObservedUSD: totals.closedObservedUSD,
        closedObservedUSDComplete: totals.closedObservedUSDComplete, maxedSnapshots: totals.maxedSnapshots,
      }
    }
  }
  return out
}

export function createLocalUiServer({ openCodeURL, token, resolveEndpoint, rediscover, verifyEndpoint = endpointAccepts, projectDirectory, port = 4175 }) {
  const upstream = checkedOrigin(openCodeURL ?? "http://127.0.0.1")
  if ((!resolveEndpoint && !token?.trim()) || !projectDirectory?.trim()) throw new Error("OpenCode token and project directory are required")
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid local UI port")
  const directory = resolve(projectDirectory)
  const rediscoverEndpoint = rediscover ?? (() => Service.discover())
  // A pinned endpoint outlives the host it pointed at. Once a replacement is
  // verified it becomes the primary; the next restart repeats the recovery.
  let recoveredEndpoint
  const sameDirectory = (value) => {
    const found = resolve(value)
    return found === directory || found.toLowerCase() === directory.toLowerCase()
  }
  async function upstreamRequest(endpoint, url, { method, body, timeoutMs }) {
    const origin = checkedOrigin(endpoint.url)
    const target = new URL(url.pathname + url.search, origin)
    const response = await fetch(target, {
      method, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: { ...Service.headers(endpoint), accept: "application/json", "x-opencode-directory": directory, ...(body ? { "content-type": "application/json" } : {}) },
    })
    if (!response.ok) {
      // The host's own words are what tell a slow read from a rejected one. Only a
      // bounded slice is read; `target.pathname` carries no credentials or query.
      const rejected = {}
      const said = await errorBodyMessage(response, rejected)
      const error = Object.assign(new Error(`OpenCode ${target.pathname} returned HTTP ${response.status}${response.status === 401 ? (endpoint.auth ? " (host rejected the supplied credentials)" : " (no credentials supplied)") : ""}${said ? `: ${said}` : ""}`), { status: response.status, rejectedField: rejected.field })
      // Lets a caller repeat a rejected request on the host that rejected it.
      // Non-enumerable: it holds a credential and must not show in a dumped error.
      throw Object.defineProperty(error, "endpoint", { value: endpoint })
    }
    return JSON.parse(await readLimited(response))
  }
  async function upstreamJSON(url, { method = "GET", body, timeoutMs = 30_000 } = {}) {
    // Discover for each call: a restarted host can change both port and password.
    const endpoint = recoveredEndpoint ?? (resolveEndpoint ? await resolveEndpoint() : {
      url: upstream.origin, auth: { type: "basic", username: "opencode", password: token },
    })
    if (!endpoint) throw new Error("No OpenCode credential is available: the host supplied none that verified and no OpenCode background service is registered")
    try {
      return await upstreamRequest(endpoint, url, { method, body, timeoutMs })
    } catch (error) {
      if (error?.status !== 401 && !hostGone(error)) throw error
      // One attempt per call, and the original error wins when nothing verifies.
      let candidate
      try { candidate = await rediscoverEndpoint() } catch { candidate = undefined }
      if (!candidate || !(await verifyEndpoint(candidate))) throw error
      recoveredEndpoint = candidate
      console.warn("[quartermaster] local UI reconnected to the OpenCode host after a rejected credential or lost connection")
      // Never replay a write: its response may have been lost after application.
      if (method !== "GET") throw new Error(`OpenCode host connection was refreshed; retry the ${method} request`)
      return upstreamRequest(candidate, url, { method, body, timeoutMs })
    }
  }
  async function projectIDForDirectory() {
    const endpoint = new URL("/api/location", upstream)
    endpoint.searchParams.set("location[directory]", directory)
    const body = await upstreamJSON(endpoint)
    const found = body?.directory ?? body?.project?.directory
    if (typeof body?.project?.id !== "string" || !body.project.id || typeof found !== "string" || !sameDirectory(found))
      throw new Error("project")
    return body.project.id
  }
  // The page reads none of these; the status RPC keeps them for other consumers.
  function dashboardReport(report) {
    const { breakdown: _breakdown, planAttribution: _planAttribution, pluginAttribution: _pluginAttribution, ...rest } = report
    return rest
  }
  // Enough of a failure to diagnose it, never a credential, never a second line.
  function failureDetail(error) {
    return redactDetail(error instanceof Error ? error.message : typeof error === "string" ? error : "")
  }
  function scopedEnvelope(body, projectID) {
    const location = body?.location
    const found = location?.directory ?? location?.project?.directory
    return (!found || (typeof found === "string" && sameDirectory(found))) &&
      (!location?.project?.id || location.project.id === projectID)
  }
  function providerCatalog(providers, models) {
    if (!Array.isArray(providers) || !Array.isArray(models)) throw new Error("catalog")
    const byProvider = new Map()
    for (const model of models) {
      if (!model || typeof model !== "object" || typeof model.id !== "string" || !model.id ||
        typeof model.providerID !== "string" || !model.providerID || typeof model.name !== "string") throw new Error("catalog")
      if (model.variants !== undefined && (!Array.isArray(model.variants) || model.variants.some((variant) => !variant || typeof variant.id !== "string"))) throw new Error("catalog")
      const limit = model.limit
      const capabilities = model.capabilities
      const cost = Array.isArray(model.cost) ? model.cost.flatMap((row) => {
        if (!row || !Number.isFinite(row.input) || row.input < 0 || !Number.isFinite(row.output) || row.output < 0 ||
          !row.cache || !Number.isFinite(row.cache.read) || row.cache.read < 0 ||
          !Number.isFinite(row.cache.write) || row.cache.write < 0) return []
        const projected = { input: row.input, output: row.output, cache: { read: row.cache.read, write: row.cache.write } }
        if (Object.hasOwn(row, "tier")) {
          if (!row.tier || row.tier.type !== "context" || !Number.isSafeInteger(row.tier.size) || row.tier.size < 0) return []
          projected.tier = { type: "context", size: row.tier.size }
        }
        return [projected]
      }) : undefined
      const safeCapabilities = {
        ...(typeof capabilities?.tools === "boolean" ? { tools: capabilities.tools } : {}),
        ...(Array.isArray(capabilities?.input) && capabilities.input.every((value) => typeof value === "string") ? { input: capabilities.input } : {}),
        ...(Array.isArray(capabilities?.output) && capabilities.output.every((value) => typeof value === "string") ? { output: capabilities.output } : {}),
        ...(typeof capabilities?.temperature === "boolean" ? { temperature: capabilities.temperature } : {}),
      }
      const safeModel = {
        id: model.id, name: model.name,
        ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
        ...(typeof model.enabled === "boolean" ? { enabled: model.enabled } : {}),
        variants: (model.variants ?? []).map(({ id }) => id),
        ...(Number.isSafeInteger(limit?.context) && limit.context >= 0 ? { context: limit.context } : {}),
        ...(Number.isSafeInteger(limit?.input) && limit.input >= 0 ? { input: limit.input } : {}),
        ...(Number.isSafeInteger(limit?.output) && limit.output >= 0 ? { output: limit.output } : {}),
        ...(Object.keys(safeCapabilities).length ? { capabilities: safeCapabilities } : {}),
        ...(cost?.length ? { cost } : {}),
      }
      const list = byProvider.get(model.providerID) ?? []
      list.push(safeModel)
      byProvider.set(model.providerID, list)
    }
    return providers.map((provider) => {
      if (!provider || typeof provider !== "object" || typeof provider.id !== "string" || !provider.id || typeof provider.name !== "string") throw new Error("catalog")
      return { id: provider.id, name: provider.name, models: byProvider.get(provider.id) ?? [] }
    })
  }
  async function rpc(method, input, pinned) {
    const endpoint = new URL(`/api/rpc/quartermaster/${method}`, upstream)
    endpoint.searchParams.set("location[directory]", directory)
    // Reports scan the whole ledger; give the RPC calls more room than page reads.
    const request = { method: "POST", body: JSON.stringify({ input }), timeoutMs: 60_000 }
    const body = pinned ? await upstreamRequest(pinned, endpoint, request) : await upstreamJSON(endpoint, request)
    return body?.output
  }
  // `/api/location` guards the project scope on every provenance read; a caller
  // that already resolved the project for this request uses the bare fetch and
  // a write path never reuses a cached answer.
  async function readConfiguration() {
    await projectIDForDirectory()
    return readConfigurationSources()
  }
  async function readConfigurationSources() {
    const endpoint = new URL("/api/config", upstream)
    endpoint.searchParams.set("location[directory]", directory)
    const sources = await upstreamJSON(endpoint)
    if (!Array.isArray(sources)) throw new Error("Configuration provenance is unavailable")
    return sources
  }
  // The projects the ledger itself knows, read through the report RPC with no
  // host view: without a view its project rows keep the raw host ids. A stored
  // row names a project whether or not the host still lists it, which is what a
  // prune is deciding to drop. Undefined when the report cannot say.
  async function knownProjectIDs() {
    const report = await rpc("report", { limit: 1, offset: 0 })
    const items = report?.projects?.items
    if (report?.status !== "ok" || !Array.isArray(items)) return undefined
    return new Set(items.map((item) => item?.projectID).filter((id) => typeof id === "string" && id))
  }
  // A second confirmation for a prune that would drop most of what is stored. It
  // never stands alone: the RPC still gets its own `confirm: "delete-unlisted"`.
  // Resolves { confirmed } for a body that was read in full, and { failure } for one
  // that was oversized, stalled or broken, so the caller refuses before touching the
  // inventory or the ledger. An empty body or invalid JSON still confirms nothing and
  // is not a failure, exactly as before.
  async function dropMostConfirmed(req) {
    const received = await collectRequestBody(req)
    if (received.status !== "ok") return { failure: received }
    if (!received.body.length) return { confirmed: false }
    try {
      return { confirmed: JSON.parse(received.body.toString())?.dropMost === true }
    } catch {
      return { confirmed: false }
    }
  }

  let server
  let lastAvailability
  const sanitizeStatus = (plans) => {
    const sources = plans.availability?.sources ?? plans.sources ?? {}
    if (!sources || typeof sources !== "object" || Array.isArray(sources)) throw new Error("status")
    return Object.entries(sources).map(([providerID, source]) => {
      if (!source || typeof source !== "object" ||
        (source.sourceID !== undefined && !["go", "codex", "cursor", "claude-agent", "antigravity"].includes(source.sourceID)) ||
        (source.authenticated !== undefined && typeof source.authenticated !== "boolean") || typeof source.stale !== "boolean" ||
        !["available", "limited", "unknown"].includes(source.availability) ||
        !(source.checkedAt === undefined || source.checkedAt === null || Number.isFinite(source.checkedAt)) ||
        !(source.nextAvailableAt === undefined || source.nextAvailableAt === null || Number.isFinite(source.nextAvailableAt)) ||
        !(source.windows === undefined || Array.isArray(source.windows))) throw new Error("status")
      const windows = (source.windows ?? []).map((window) => {
        if (!window || typeof window.name !== "string" ||
          !(window.usedPercent === null || Number.isFinite(window.usedPercent)) ||
          !["ok", "rate-limited", "unknown"].includes(window.state) ||
          !(window.resetsAt === undefined || window.resetsAt === null || Number.isFinite(window.resetsAt))) throw new Error("status")
        const estimate = quotaEstimate(window.estimate)
        // The backend gates dollars to a fresh source at the exact observation
        // clock; the gateway repeats the check so a stale value cannot cross it.
        // The one exception is a value the backend marks as held from an earlier
        // reading, where the marker must name that value's own, older clock.
        const value = quotaApiValue(window.apiValue, window.name)
        const held = value !== undefined && window.apiValueHeldFrom === value.observedAt && value.observedAt < source.checkedAt
        const apiValue = !source.stale && source.authenticated !== false && (value?.observedAt === source.checkedAt || held)
          ? value : undefined
        const instanceAnchorAt = wholeNumber(window.instanceAnchorAt) && wholeNumber(source.checkedAt) &&
          window.instanceAnchorAt <= source.checkedAt ? window.instanceAnchorAt : undefined
        return { name: window.name, usedPercent: window.usedPercent, state: window.state,
          resetsAt: window.resetsAt, ...(typeof window.resetEstimated === "boolean" ? { resetEstimated: window.resetEstimated } : {}),
          ...(estimate ? { estimate } : {}), ...(apiValue ? { apiValue } : {}),
          ...(apiValue && held ? { apiValueHeldFrom: value.observedAt } : {}),
          ...(instanceAnchorAt === undefined ? {} : { instanceAnchorAt }) }
      })
      const bankedResets = sanitizeBankedResets(source.bankedResets)
      const bankedResetHistory = sanitizeBankedResetHistory(source.bankedResetHistory)
      return { providerID, ...(source.sourceID ? { sourceID: source.sourceID } : {}),
        ...(typeof source.authenticated === "boolean" ? { authenticated: source.authenticated } : {}),
        checkedAt: source.checkedAt ?? null, stale: source.stale,
        availability: source.availability ?? source.status ?? "unknown",
        ...(source.nextAvailableAt === undefined ? {} : { nextAvailableAt: source.nextAvailableAt }),
        ...(bankedResets === undefined ? {} : { bankedResets }),
        ...(bankedResetHistory === undefined ? {} : { bankedResetHistory }), windows }
    })
  }
  const statusEnvelope = (projectID, plans, status) => {
    const cooldowns = Array.isArray(plans.failureCooldowns)
      ? plans.failureCooldowns.filter((item) => item && typeof item.providerID === "string" && Number.isFinite(item.until))
        .map(({ providerID, modelID, until }) => ({ providerID, ...(typeof modelID === "string" ? { modelID } : {}), until }))
      : undefined
    const availability = { status: plans.availability?.quota ?? plans.status ?? "unknown",
      ...(Number.isFinite(plans.availability?.quotaUpdatedAt) ? { updatedAt: plans.availability.quotaUpdatedAt } :
        Number.isFinite(plans.updatedAt) ? { updatedAt: plans.updatedAt } : {}),
      ...(typeof plans.reason === "string" ? { reason: plans.reason } : {}),
      cached: false,
      sources: Object.fromEntries(status.map(({ providerID, ...source }) => [providerID, source])) }
    // The host reports an empty source list while it refreshes quota; keep the last
    // good snapshot so a poll does not blank the page. Mark it cached: the router
    // requires usage.status === "ok", so these observations must not feed fresh
    // pace, forecasts or weighted shares.
    const olderThanCached = Number.isFinite(availability.updatedAt) && Number.isFinite(lastAvailability?.updatedAt) &&
      availability.updatedAt < lastAvailability.updatedAt
    if (!status.length && lastAvailability?.sources && Object.keys(lastAvailability.sources).length) {
      availability.sources = lastAvailability.sources
      availability.cached = true
      if (lastAvailability.updatedAt !== undefined) availability.updatedAt = lastAvailability.updatedAt
      if (lastAvailability.status !== "unknown") availability.status = lastAvailability.status
    } else if (status.length && !olderThanCached) lastAvailability = availability
    // Never paired with cached quota: an unknown boost is reported as none.
    const boostedModels = availability.cached ? [] : sanitizeBoostedModels(plans.boostedModels)
    return { apiVersion: 1, projectID, generatedAt: new Date().toISOString(),
      ...(boostedModels.length ? { boostedModels } : {}),
      plans: plans.plans, agents: plans.agents, workTypes: plans.workTypes,
      availability,
      ...(Number.isSafeInteger(plans.bankedResetExpiryHorizonMs) && plans.bankedResetExpiryHorizonMs > 0
        ? { bankedResetExpiryHorizonMs: plans.bankedResetExpiryHorizonMs } : {}),
      ...(cooldowns ? { cooldowns } : {}) }
  }
  const handleRequest = async (req, res) => {
    const address = req.socket.remoteAddress === "::ffff:127.0.0.1" ? "127.0.0.1" : req.socket.remoteAddress
    if (address !== "127.0.0.1" || isIP(address) !== 4) return send(res, 403, { error: "local requests only" })
    const listeningPort = server.address()?.port ?? port
    const host = `127.0.0.1:${listeningPort}`
    const site = req.headers["sec-fetch-site"]
    const topLevelPage = req.method === "GET" && req.url === "/" && site === "none"
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`) ||
      (site && site !== "same-origin" && !topLevelPage))
      return send(res, 403, { error: "same-origin requests only" })
    let requestUrl
    try {
      requestUrl = new URL(req.url ?? "/", "http://127.0.0.1")
    } catch {
      return send(res, 400, { error: "bad request" })
    }

    if (req.method === "GET" && req.url === "/api/health") {
      return send(res, 200, { ok: true, service: "quartermaster-local-ui" })
    }
    if (req.method === "GET" && req.url === "/") {
      try {
        const html = await readFile(page)
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
          "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
          "content-security-policy": "default-src 'self'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        })
        res.end(html)
      } catch {
        send(res, 500, { error: "local page unavailable" })
      }
      return
    }
    if (req.method === "GET" && req.url === "/api/options") {
      try {
        const loaded = await readProjectQuartermasterOptions(directory, readConfiguration)
        send(res, 200, optionsBody(loaded))
      } catch (error) {
        send(res, 409, { error: safeOptionsError(error, "Project options could not be read") })
      }
      return
    }
    if (req.method === "POST" && req.url === "/api/options") {
      const received = await collectRequestBody(req)
      if (received.status !== "ok") {
        sendBodyFailure(req, res, received, "options are too large")
        return
      }
      let body
      try {
        body = JSON.parse(received.body.toString())
      } catch {
        return send(res, 400, { error: "Project options could not be updated" })
      }
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.revision !== "number" || !body.options || typeof body.options !== "object" || Array.isArray(body.options))
        return send(res, 400, { error: "expected options and revision" })
      try {
        await applyDiscoveredQuartermasterOptions({ directory, options: body.options, revision: body.revision, readConfiguration })
        const loaded = await readProjectQuartermasterOptions(directory, readConfiguration)
        send(res, 200, optionsBody(loaded))
      } catch (error) {
        send(res, optionsWriteStatus(error), {
          error: safeOptionsError(error, "Project options could not be updated"),
        })
      }
      return
    }
    if (req.method === "GET" && req.url === "/api/providers") {
      try {
        const projectID = await projectIDForDirectory()
        const providerURL = new URL("/api/provider", upstream)
        const modelURL = new URL("/api/model", upstream)
        for (const endpoint of [providerURL, modelURL]) endpoint.searchParams.set("location[directory]", directory)
        const [providerBody, modelBody] = await Promise.all([upstreamJSON(providerURL), upstreamJSON(modelURL)])
        if (!scopedEnvelope(providerBody, projectID) || !scopedEnvelope(modelBody, projectID) ||
          !Array.isArray(providerBody?.data) || !Array.isArray(modelBody?.data)) throw new Error("catalog")
        send(res, 200, { apiVersion: 1, generatedAt: new Date().toISOString(), providers: providerCatalog(providerBody.data, modelBody.data) })
      } catch {
        send(res, 502, { error: "Provider catalog unavailable" })
      }
      return
    }
    // Destructive tidy-up: drop ledger rows for disposable sandboxes and for
    // projects the host no longer lists. The page already hides them; this is the
    // storage half, and it is only run when asked.
    if (req.method === "POST" && req.url === "/api/prune-unlisted") {
      try {
        const confirmation = await dropMostConfirmed(req)
        if (confirmation.failure) return sendBodyFailure(req, res, confirmation.failure, "prune confirmation is too large")
        const dropMost = confirmation.confirmed
        const view = await projectView(upstream, upstreamJSON)
        const problem = inventoryProblem(view)
        if (problem) return pruneRefused(res, "untrusted-inventory", `the project inventory could not be trusted (${problem}).`)
        const projects = retainedProjects(view.entries)
        const known = await knownProjectIDs()
        if (!known) {
          return pruneRefused(res, "unreadable-ledger",
            "the stored project list could not be read, so a stale inventory could not be detected.")
        }
        const keep = new Set(projects)
        const dropped = [...known].filter((id) => !keep.has(id)).length
        // More than half gone is either a real cleanup or an inventory that lost
        // entries somewhere; only a second confirmation may tell them apart.
        if (!dropMost && dropped * 2 > known.size) {
          return pruneRefused(res, "stale-inventory",
            `${dropped} of ${known.size} known projects would be deleted. ` +
            `Send {"confirm":"delete-unlisted","dropMost":true} to accept.`, { known: known.size, dropped })
        }
        const result = await rpc("pruneUnlisted", { confirm: "delete-unlisted", projects })
        return send(res, 200, { ok: true, ...result })
      } catch (error) {
        // Anything here is internal (an upstream RPC or a filesystem failure that
        // names a path): it goes to stderr for diagnosis, never to the page.
        console.error(`[quartermaster] prune-unlisted failed: ${error instanceof Error ? error.message : String(error)}`)
        return send(res, 502, { error: "Prune failed" })
      }
    }
    if (req.method === "GET" && (req.url === "/api/quota-history" || req.url?.startsWith("/api/quota-history?"))) {
      const parsed = quotaHistoryInput(requestUrl.searchParams)
      if (parsed.error) return send(res, 400, { error: parsed.error })
      // One series' whole-archive analysis. Computed only when the page asks for
      // it; the dashboard never requests this view.
      if (parsed.input.kind === "model-rates") {
        try {
          const result = await rpc("quotaHistory", parsed.input)
          if (result?.status === "unavailable") {
            return send(res, 200, { status: "unavailable", reason: typeof result.reason === "string" ? result.reason.slice(0, 160) : "unavailable" })
          }
          const analysis = result?.status === "ok" ? modelRatesAnalysis(result.analysis) : undefined
          if (!analysis) throw new Error("model-rates")
          return send(res, 200, { status: "ok", analysis })
        } catch {
          return send(res, 502, { error: "Quota efficiency unavailable" })
        }
      }
      try {
        const result = await rpc("quotaHistory", parsed.input)
        if (result?.status === "unavailable") {
          return send(res, 200, { status: "unavailable", reason: typeof result.reason === "string" ? result.reason.slice(0, 160) : "unavailable" })
        }
        const windowsQuery = parsed.input.kind === "windows"
        if (result?.status !== "ok" || !Array.isArray(result.points) || (windowsQuery && !Array.isArray(result.windows))) throw new Error("history")
        const counter = { bad: 0 }
        const points = []
        const windows = []
        let dropped = 0
        for (const row of (windowsQuery ? result.windows : result.points).slice(0, QUOTA_HISTORY_MAX_PAGE)) {
          const item = windowsQuery ? historyWindow(row, counter, parsed.input) : historyPoint(row, counter, parsed.input.windowName)
          if (item) (windowsQuery ? windows : points).push(item)
          else dropped++
        }
        const metadata = result.metadata
        // A cursor must move strictly forward, so a refresh of the same page cannot
        // return it again and a malformed upstream value stops pagination instead.
        const nextCursor = timestampCursor(result.nextCursor) &&
          (parsed.input.cursor === undefined || Number(result.nextCursor) > Number(parsed.input.cursor))
          ? result.nextCursor : null
        const savedEstimate = historySavedEstimate(result.savedEstimate, parsed.input.windowName)
        const savedMeasurement = historySavedMeasurement(result.savedMeasurement)
        send(res, 200, {
          status: "ok", points, ...(windowsQuery ? { windows } : {}), dropped: dropped + counter.bad,
          nextCursor,
          ...(savedEstimate ? { savedEstimate } : {}),
          ...(savedMeasurement ? { savedMeasurement } : {}),
          cumulative: windowsQuery ? null : historyCumulative(result.cumulative),
          ...(metadata && wholeNumber(metadata.rawRetentionMs) && wholeNumber(metadata.rawSince) && wholeNumber(metadata.pageSize)
             ? { metadata: { rawRetentionMs: metadata.rawRetentionMs, rawSince: metadata.rawSince, pageSize: metadata.pageSize,
                 ...(metadata.closedRetention === "bounded" ? { closedRetention: "bounded" } : {}),
                 ...(wholeNumber(metadata.closedWindowRetentionMs) ? { closedWindowRetentionMs: metadata.closedWindowRetentionMs } : {}),
                 ...(wholeNumber(metadata.maxClosedWindowsPerSeries) ? { maxClosedWindowsPerSeries: metadata.maxClosedWindowsPerSeries } : {}),
                 ...(metadata.rangeAppliesTo === "windows" || metadata.rangeAppliesTo === "points" ? { rangeAppliesTo: metadata.rangeAppliesTo } : {}) } } : {}),
        })
      } catch {
        send(res, 502, { error: "Quota history unavailable" })
      }
      return
    }
    if (req.method === "GET" && (req.url === "/api/workspace-status" || req.url?.startsWith("/api/workspace-status?"))) {
      try {
        const projectID = await projectIDForDirectory()
        let statusError
        const plans = await rpc("status", {}).catch((error) => { statusError = error; return null })
        if (plans?.apiVersion !== 1 || !plans.plans || !plans.agents || !plans.workTypes)
          return send(res, 502, { error: "Quartermaster status unavailable",
            detail: statusError === undefined ? "status returned no catalogue" : failureDetail(statusError) })
        const status = sanitizeStatus(plans)
        send(res, 200, statusEnvelope(projectID, plans, status))
      } catch (error) {
        send(res, 502, { error: "Quartermaster status unavailable", detail: failureDetail(error) })
      }
      return
    }
    if (req.method === "GET" && (req.url === "/api/dashboard" || req.url?.startsWith("/api/dashboard?"))) {
      const since = Number(requestUrl.searchParams.get("since"))
      const range = Number.isSafeInteger(since) && since > 0 ? { since } : {}
      // An explicit "Refresh workspace" asks for `?refresh=1` and bypasses the report memo.
      const forced = requestUrl.searchParams.get("refresh") === "1" ? { refresh: true } : {}
      try {
        const projectID = await projectIDForDirectory()
        // The plugin cannot see the host's project list, so the view is built here:
        // chat directories fold into one row, the reviewer's isolation sandbox is left out.
        // Everything below waits only on the location read, which also recovers a
        // replaced host before any POST (a POST is never replayed).
        let statusError
        let requestedAt
        const statusRequest = rpc("status", {}).catch((error) => { statusError = error; return null })
        const reportRequest = Promise.all([
          projectView(upstream, upstreamJSON).catch(() => ({ entries: [], rows: [], listed: false })),
          // The request already resolved this project; one location read is enough.
          readProjectQuartermasterOptions(directory, readConfigurationSources).catch(() => null),
        ]).then(([view, loaded]) => {
          const projects = ignoredProjectView(view, loaded?.config.ignoredProjectDirectories ?? [])
          const input = { limit: 100, offset: 0, ...range, ...forced, projects }
          requestedAt = Date.now()
          // Already answered (a bad status): do not start a ledger scan nobody will read.
          if (res.writableEnded) return null
          // The page reads none of the sections `compact` omits. The host strips a
          // field an older plugin does not declare; if it passes the field through
          // instead, that plugin names it in its rejection, so ask the same host again.
          return rpc("report", { ...input, compact: true })
            .catch((error) => {
              if (error?.status !== 400 || error.rejectedField !== "compact" || res.writableEnded) throw error
              return rpc("report", input, error.endpoint)
            })
            .catch(() => null)
        })
        // Awaited only once status is known to be good; a rejection before then is not unhandled.
        reportRequest.catch(() => {})
        const plans = await statusRequest
        if (plans?.apiVersion !== 1 || !plans.plans || !plans.agents || !plans.workTypes)
          // Without this the page can only say "unavailable"; the status RPC's own
          // words are what distinguish a slow read from a rejected one.
          return send(res, 502, { error: "Quartermaster status unavailable",
            detail: statusError === undefined ? "status returned no catalogue" : failureDetail(statusError) })
        const status = sanitizeStatus(plans)
        // Update availability cache before waiting on report so a slow full
        // dashboard response cannot overwrite a newer status snapshot.
        const envelope = statusEnvelope(projectID, plans, status)
        const reportResult = await reportRequest
        const report = reportResult?.apiVersion === 1 && reportResult.status === "ok" &&
          reportResult.totals && reportResult.costs ? reportResult : null
        // Titles live on the host, not in the ledger; attach them so the sessions
        // table can name a row instead of showing only an id prefix.
        if (report?.sessions?.items?.length) {
          try {
            await attachSessionTitles(report.sessions.items, upstream, upstreamJSON)
          } catch { /* decoration only: never blank the page for a title */ }
        }
        send(res, 200, { ...envelope, generatedAt: new Date().toISOString(),
          // The page reads none of the three stripped sections; the report RPC
          // still returns them to other consumers.
          report: report ? dashboardReport(report) : null,
          // Additive. True when the report was built before this request, i.e. the
          // plugin's memo answered; the page then labels telemetry with the report's
          // own time instead of this envelope's.
          ...(report ? { reportReused: typeof report.generatedAt === "number" && report.generatedAt < requestedAt } : {}),
          ...(!report ? { reportError: "Quartermaster report unavailable" } : {}) })
      } catch (error) {
        send(res, 502, { error: "Quartermaster status unavailable", detail: failureDetail(error) })
      }
      return
    }
    if (req.method !== "GET" || req.url !== "/api/report") return send(res, 404, { error: "not found" })

    try {
      const projectID = await projectIDForDirectory()
      const output = await rpc("report", { limit: 50, offset: 0 })
      const plans = await rpc("status", {})
      if (output?.apiVersion !== 1 || output?.status !== "ok" || output?.projectID !== projectID || !output.totals || !output.costs)
        return send(res, 502, { error: "Quartermaster report unavailable" })
      if (plans?.apiVersion !== 1 || !plans.plans || !plans.agents || !plans.workTypes)
        return send(res, 502, { error: "Quartermaster report unavailable" })
      send(res, 200, {
        ...output,
        plans: plans.plans,
        agents: plans.agents,
        workTypes: plans.workTypes,
        availability: { status: plans.status, reason: plans.reason, sources: plans.sources, updatedAt: plans.updatedAt },
      })
    } catch {
      send(res, 502, { error: "Quartermaster report unavailable" })
    }
  }
  server = createServer((req, res) => {
    // Anything a route did not handle itself is a server fault, not a bad request;
    // the body stays generic so no internal detail reaches the page.
    handleRequest(req, res).catch(() => {
      try {
        if (!res.headersSent) send(res, 500, { error: "internal error" })
        else if (!res.writableEnded) res.destroy()
      } catch { /* the connection is already gone */ }
    })
  })
  server.on("error", (error) => {
    if (localUiListenError(error) === "running") {
      server.close()
      return
    }
    console.error("Quartermaster local UI stopped:", error.message)
  })
  return server
}

export function shouldOpenLocalUiBrowser(env = process.env) {
  return env.QUARTERMASTER_LOCAL_UI_OPEN_BROWSER !== "0"
}

export function localUiListenError(error) {
  return error?.code === "EADDRINUSE" ? "running" : "error"
}

function isConnectionRefused(error) {
  const cause = error?.cause
  return error?.code === "ECONNREFUSED" ||
    cause?.code === "ECONNREFUSED" ||
    (Array.isArray(error?.errors) && error.errors.some((item) => item?.code === "ECONNREFUSED")) ||
    (Array.isArray(cause?.errors) && cause.errors.some((item) => item?.code === "ECONNREFUSED"))
}

function probeLocalUiPort(port) {
  return new Promise((resolveProbe) => {
    let settled = false
    const finish = (status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveProbe(status)
    }
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/api/health",
      method: "GET",
      headers: { host: `127.0.0.1:${port}`, accept: "application/json" },
      agent: false,
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        req.destroy()
        return finish("foreign")
      }
      const chunks = []
      let bytes = 0
      res.on("data", (chunk) => {
        bytes += chunk.length
        if (bytes > 4096) {
          res.destroy()
          req.destroy()
          return finish("foreign")
        }
        chunks.push(chunk)
      })
      res.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          finish(body?.ok === true && body?.service === "quartermaster-local-ui" ? "running" : "foreign")
        } catch {
          finish("foreign")
        }
      })
      res.on("close", () => finish("foreign"))
      res.on("error", () => finish("foreign"))
    })
    const timer = setTimeout(() => {
      finish("closed")
      req.destroy()
    }, 500)
    timer.unref?.()
    req.on("error", (error) => {
      finish(isConnectionRefused(error) ? "closed" : "foreign")
    })
    req.end()
  })
}

let localUiStartup
let ownedChild
let owners = 0

export function localUiOwnerCount() {
  return owners
}

function stopOwnedChild(child) {
  if (!child || child.killed || child.exitCode != null || typeof child.kill !== "function") return false
  try {
    child.kill()
  } catch {
    return false
  }
  return true
}

export function releaseLocalUi() {
  if (owners <= 0) return false
  owners -= 1
  if (owners > 0) return false
  const child = ownedChild
  ownedChild = undefined
  return stopOwnedChild(child)
}

process.once("exit", () => { stopOwnedChild(ownedChild) })

export function parentIsAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

export function watchLocalUiParent(parentPid, { isAlive = parentIsAlive, onGone, intervalMs = 1000 } = {}) {
  const pid = Number(parentPid)
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return undefined
  let stopped = false
  const check = () => {
    if (stopped || isAlive(pid)) return
    stopped = true
    clearInterval(timer)
    if (typeof onGone === "function") onGone()
  }
  const timer = setInterval(check, intervalMs)
  if (typeof timer.unref === "function") timer.unref()
  check()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

export function localUiNodeExecutable(execPath = process.execPath, env = process.env, lookup = findNodeExecutable) {
  const base = basename(execPath).toLowerCase()
  if (base === "node" || base === "node.exe") return execPath
  const override = env.QUARTERMASTER_NODE
  if (typeof override === "string" && override.trim()) return override.trim()
  const found = lookup(env)
  if (typeof found !== "string" || found.trim() === "") throw new Error("Node is required to start the local UI")
  return found.trim()
}

function findNodeExecutable(env = process.env) {
  const command = process.platform === "win32" ? "where.exe" : "which"
  const result = spawnSync(command, ["node"], { encoding: "utf8", windowsHide: true, env })
  const found = String(result.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.toLowerCase().includes(`${sep}windowsapps${sep}`))
  if (found && existsSync(found)) return found
  for (const candidate of nodeInstallCandidates(env)) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error("Node is required to start the local UI")
}

function nodeInstallCandidates(env) {
  const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && resolve(env.LOCALAPPDATA, "Programs")].filter((root) => typeof root === "string" && root)
  return roots.map((root) => resolve(root, "nodejs", "node.exe"))
}

const sep = process.platform === "win32" ? "\\" : "/"

export function ensureLocalUi({
  projectDirectory,
  env = process.env,
  spawnImpl = spawn,
  connect = probeLocalUiPort,
  scriptPath = fileURLToPath(import.meta.url),
  sleep = (delay) => new Promise((done) => setTimeout(done, delay)),
  attempts = 10,
  execPath = process.execPath,
  nodeLookup = findNodeExecutable,
  retain,
  hostEndpoint,
} = {}) {
  if (!localUiStartup)
    localUiStartup = startLocalUiProcess({ projectDirectory, env, spawnImpl, connect, scriptPath, sleep, attempts, execPath, nodeLookup, hostEndpoint })
      .finally(() => { localUiStartup = undefined })
  if (typeof retain === "function") {
    localUiStartup.then((status) => {
      if (status === "started" || (status === "running" && ownedChild)) {
        owners += 1
        retain(() => releaseLocalUi())
      }
    }, () => {})
  }
  return localUiStartup
}

async function startLocalUiProcess({ projectDirectory, env, spawnImpl, connect, scriptPath, sleep, attempts, execPath, nodeLookup, hostEndpoint }) {
  if (typeof projectDirectory !== "string" || projectDirectory.trim() === "") return "skipped"
  if (env.QUARTERMASTER_LOCAL_UI === "0") return "disabled"
  const port = Number(env.QUARTERMASTER_LOCAL_UI_PORT ?? 4175)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid local UI port")
  const initial = await connect(port)
  if (initial === true || initial === "running") return "running"
  if (initial === "foreign") throw new Error(`Port 127.0.0.1:${port} is in use by another process (not Quartermaster local UI)`)
  if (ownedChild) {
    const stale = ownedChild
    ownedChild = undefined
    stopOwnedChild(stale)
  }
  const directory = resolve(projectDirectory)
  let failure = ""
  const child = spawnImpl(localUiNodeExecutable(execPath, env, nodeLookup), [scriptPath], {
    cwd: directory,
    detached: false,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...env,
      QUARTERMASTER_PROJECT_DIR: directory,
      QUARTERMASTER_GATEWAY_CHILD: "1",
      QUARTERMASTER_LOCAL_UI_OPEN_BROWSER: "0",
      QUARTERMASTER_LOCAL_UI_PARENT_PID: String(process.pid),
      // Private child environment, never command-line arguments or disk.
      ...(hostEndpoint ? { QUARTERMASTER_HOST_ENDPOINT: JSON.stringify(hostEndpoint) } : {}),
    },
  })
  child.stderr?.setEncoding?.("utf8")
  child.stderr?.on?.("data", (chunk) => { failure += chunk })
  child.unref?.()
  child.stderr?.unref?.()
  ownedChild = child
  try {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const status = await connect(port)
      if (status === true || status === "running") return "started"
      if (status === "foreign") throw new Error(`Port 127.0.0.1:${port} is in use by another process (not Quartermaster local UI)`)
      if (child.exitCode != null) break
      await sleep(100)
    }
    throw new Error(failure.trim() || `local UI did not accept connections on 127.0.0.1:${port}`)
  } catch (error) {
    if (ownedChild === child) ownedChild = undefined
    stopOwnedChild(child)
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.stdout.isTTY && process.env.QUARTERMASTER_GATEWAY_CHILD !== "1") {
    const child = spawn(process.execPath, process.argv.slice(1), {
      cwd: process.cwd(),
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env, QUARTERMASTER_GATEWAY_CHILD: "1" },
    })
    child.unref()
    const port = process.env.QUARTERMASTER_LOCAL_UI_PORT ?? "4175"
    console.log(`Quartermaster local UI: http://127.0.0.1:${port}/#plans`)
    process.exit(0)
  }
  const projectDirectory = process.env.QUARTERMASTER_PROJECT_DIR
  if (!projectDirectory) {
    console.error("Opt-in only: set QUARTERMASTER_PROJECT_DIR.")
    process.exitCode = 1
  } else {
    Promise.resolve().then(async () => {
      const openCodeURL = process.env.OPENCODE_URL
      const token = process.env.OPENCODE_TOKEN
      const hostEndpoint = process.env.QUARTERMASTER_HOST_ENDPOINT
        ? JSON.parse(process.env.QUARTERMASTER_HOST_ENDPOINT) : undefined
      if (!hostEndpoint && Boolean(openCodeURL) !== Boolean(token)) throw new Error("Set both OPENCODE_URL and OPENCODE_TOKEN, or neither")
      const port = Number(process.env.QUARTERMASTER_LOCAL_UI_PORT ?? 4175)
      const server = createLocalUiServer({ openCodeURL, token, resolveEndpoint: hostEndpoint ? async () => hostEndpoint : openCodeURL ? undefined : () => Service.discover(), projectDirectory, port })
      watchLocalUiParent(process.env.QUARTERMASTER_LOCAL_UI_PARENT_PID, {
        onGone: () => {
          server.close(() => process.exit(0))
          setTimeout(() => process.exit(0), 500).unref()
        },
      })
      server.listen(port, "127.0.0.1", () => {
        const origin = `http://127.0.0.1:${server.address().port}`
        console.log(`Quartermaster local UI: ${origin}/`)
        if (shouldOpenLocalUiBrowser())
          spawn("cmd", ["/c", "start", "", `${origin}/#plans`], { stdio: "ignore", windowsHide: true }).unref()
        fetch(`${origin}/api/options`, { headers: { origin, "sec-fetch-site": "same-origin" } }).then(async (response) => {
          const body = await response.json()
          const count = body?.options?.plans && typeof body.options.plans === "object" ? Object.keys(body.options.plans).length : 0
          console.log(`Plans endpoint ${response.status}; writable ${body.writable === true}; plans ${count}${typeof body.error === "string" && body.error ? `; ${body.error}` : ""}`)
        }).catch((error) => console.error(error instanceof Error ? error.message : "plans endpoint failed"))
      })
      for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
        server.close(() => process.exit(0))
        setTimeout(() => process.exit(0), 500).unref()
      })
    }).catch((error) => {
      console.error(error instanceof Error ? error.message : "local UI failed")
      process.exitCode = 1
    })
  }
}
