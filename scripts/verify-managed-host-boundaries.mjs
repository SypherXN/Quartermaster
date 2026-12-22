import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { runRoutingProof } from "./managed-routing-case.mjs"

// Every case but turnDelivery uses the existing authenticated stock server and never starts a host.
// turnDelivery starts (and restarts) its OWN isolated `opencode serve` whose data lives in the fixture directory.
const selfHost = process.argv.includes("--case=turnDelivery")
const hostPassword = "isolated-fixture-only"
let host = selfHost ? undefined : process.env.OPENCODE_PERMISSION_REVIEWER_HOST_URL
if (!selfHost) assert.match(host ?? "", /^http:\/\/127\.0\.0\.1:\d+$/)
const exe = process.argv.find((arg) => arg.startsWith("--executable="))?.slice(13) ?? join(homedir(), ".opencode", "bin", process.platform === "win32" ? "opencode.exe" : "opencode")
const pluginArg = process.argv.find((arg) => arg.startsWith("--plugin-root="))
const faultOnly = process.argv.includes("--failed-switch-only")
const ownershipOnly = process.argv.includes("--ownership-only")
const lifecycleOnly = process.argv.includes("--lifecycle-only")
const onlyCase = process.argv.find((arg) => arg.startsWith("--case="))?.slice(7)
assert.ok(!onlyCase || ["source", "queued", "queuedSafety", "failedSwitch", "ownership", "cancellation", "toolChild", "lifecycle", "routingProof", "turnDelivery"].includes(onlyCase), "Unknown verification case")
const routingProof = onlyCase === "routingProof"
assert.ok([faultOnly, ownershipOnly, lifecycleOnly].filter(Boolean).length <= 1, "Choose one verification mode")
const child = spawn(process.execPath, ["scripts/prepare-managed-host-fixture.mjs", ...(faultOnly ? ["--fail-switch"] : []), ...(routingProof ? ["--routing-proof"] : []), ...(onlyCase === "turnDelivery" ? ["--turn-delivery"] : []), ...(pluginArg ? [pluginArg] : [])], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] })
let fixture
const proof = { host, cases: {}, sessions: [], startedAt: new Date().toISOString(), faultInjection: faultOnly ? "Fixture adapter throws once at switchModel; not a native host rejection" : null }
function api(method, path, body, allowFailure = false, directory = fixture.directory) {
  const args = ["api", "--server", host, ...(selfHost ? ["--header", `authorization:Basic ${Buffer.from(`opencode:${hostPassword}`).toString("base64")}`] : []), method, path + (path.includes("?") ? "&" : "?") + new URLSearchParams({ "location[directory]": directory })]
  if (body !== undefined) args.push("--data", JSON.stringify(body))
  const r = spawnSync(exe, args, { encoding: "utf8", timeout: 60_000, windowsHide: true })
  if (allowFailure) return { status: r.status, stdout: r.stdout, stderr: r.stderr }
  assert.equal(r.status, 0, `${method} ${path}: ${r.stderr || r.stdout || String(r.error ?? "CLI call did not exit successfully")}`)
  return r.stdout.trim() ? JSON.parse(r.stdout) : null
}
const control = (path) => fetch(fixture.baseURL + path, { method: "POST", headers: { connection: "close" }, signal: AbortSignal.timeout(5_000) })
const trace = () => fetch(fixture.traceURL, { headers: { connection: "close" }, signal: AbortSignal.timeout(5_000) }).then((r) => r.json())
const diagnose = (sessionID) => api("post", "/api/rpc/quartermaster/diagnoseSession", { input: { sessionID } }).output
async function until(read, check, label, attempts = 50, gapMs = 200) {
  for (let i = 0; i < attempts; i++) { const value = await read(); if (check(value)) return value; await delay(gapMs) }
  throw Error(`Timed out: ${label}`)
}
function session(agent) {
  const created = api("post", "/api/session", { title: `Quartermaster managed boundary: ${agent}`, location: { directory: fixture.directory } })
  const id = (created.data ?? created).id
  proof.sessions.push(id)
  api("post", `/api/session/${id}/agent`, { agent })
  api("post", `/api/session/${id}/model`, { model: { providerID: fixture.providers.initial, id: "composer" } })
  assert.equal(diagnose(id).session.scope, "confirmed-project", "creation must specify the actual location in its body")
  return id
}
const prompt = (id, text) => api("post", `/api/session/${id}/prompt`, { text, delivery: "queue", resume: true })
const idle = (id) => until(async () => {
  try { return api("get", `/api/session/${id}`).data }
  catch (error) {
    if (!String(error).includes("Could not reach server")) throw error
    await delay(250) // One retry of a read only; never repeat a rejected mutation.
    return api("get", `/api/session/${id}`).data
  }
}, (s) => s.time.idle !== undefined && s.outcome === "succeeded", "session completion")
// Isolated host for turnDelivery: all state (plugin storage, host db) is under <fixture>/host-home, so a restart retains it.
let hostChild
async function startHost() {
  const home = join(fixture.directory, "host-home")
  const env = Object.fromEntries(Object.entries({
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    TEMP: home, TMP: home, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache"),
    QUARTERMASTER_LOCAL_UI: "0", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_CONFIG_DIR: join(home, ".config", "opencode"), OPENCODE_CONFIG: join(fixture.directory, "opencode.json"), OPENCODE_SERVER_PASSWORD: hostPassword,
  }).filter(([, value]) => value !== undefined))
  await mkdir(home, { recursive: true })
  if (!fixture.hostPort) {
    const probe = createServer()
    await new Promise((done) => probe.listen(0, "127.0.0.1", done))
    fixture.hostPort = probe.address().port
    await new Promise((done) => probe.close(done))
  }
  host = `http://127.0.0.1:${fixture.hostPort}`
  const started = spawn(exe, ["serve", "--hostname", "127.0.0.1", "--port", String(fixture.hostPort)], { cwd: fixture.directory, env, windowsHide: true, stdio: "ignore" })
  hostChild = started
  let spawnError
  started.on("error", (error) => { spawnError = error })
  for (let i = 0; i < 150; i++) {
    if (spawnError) throw Error(`Isolated host failed to start: ${spawnError}`)
    if (started.exitCode !== null || started.signalCode !== null) throw Error(`Isolated host exited early (code ${started.exitCode}, signal ${started.signalCode})`)
    if (api("get", "/api/agent", undefined, true).status === 0) return
    await delay(200)
  }
  throw Error("Isolated host did not become ready")
}
async function stopHost() {
  const target = hostChild
  if (!target?.pid || target.exitCode !== null || target.signalCode !== null) return
  const closed = new Promise((done) => target.once("close", done))
  if (process.platform === "win32") spawnSync("taskkill.exe", ["/PID", String(target.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
  else target.kill("SIGTERM")
  await Promise.race([closed, delay(10_000)])
  assert.ok(target.exitCode !== null || target.signalCode !== null, "isolated host did not stop within 10s")
}
async function record(name, run) {
  if (onlyCase && onlyCase !== name) return
  try { proof.cases[name] = { passed: true, evidence: await run() } }
  catch (error) {
    const failed = proof.cases[name] = { passed: false, error: String(error), cause: String(error.cause ?? ""), stack: error.stack }
    try { failed.diagnostic = diagnose(proof.sessions.at(-1)); failed.options = api("post", "/api/rpc/quartermaster/status", { input: {} }).output }
    catch (readError) { failed.diagnosticError = String(readError) }
    console.error(`${name}: ${error}`)
  }
  await writeFile(join(fixture.directory, "boundary-proof.json"), JSON.stringify(proof, null, 2))
}
try {
  fixture = await new Promise((resolve, reject) => {
    let output = ""
    const timer = setTimeout(() => reject(Error("Fixture startup timed out")), 5_000)
    child.once("error", reject)
    child.stdout.on("data", (chunk) => { output += chunk; const end = output.indexOf("\n}"); if (end !== -1) { clearTimeout(timer); resolve(JSON.parse(output.slice(0, end + 2))) } })
  })
  proof.fixture = fixture
  if (selfHost) { await startHost(); proof.host = host }
  if (pluginArg) assert.equal(fixture.pluginRoot, resolve(pluginArg.slice(14)))
  proof.info = api("get", "/api/info")
  // The reviewer plugin is not loaded in the turnDelivery fixture, so its RPC does not exist there.
  if (onlyCase !== "turnDelivery") proof.reviewer = api("post", "/api/rpc/opencode-permission-reviewer/status", { input: {} }).output
  if (onlyCase === "source") await record("source", async () => {
    const id = session("qm-managed-test"), report = diagnose(id)
    assert.equal(report.runtime.processID, proof.info.pid)
    const plugin = api("get", "/api/plugin").data.find((entry) => entry.id === "quartermaster")
    assert.equal(plugin?.state.status, "active", "The handling plugin must be active")
    const target = plugin.source.path ?? plugin.source.target
    assert.equal(typeof target, "string", "Installed source identity must be available")
    const normalize = (path) => {
      const value = resolve(path.startsWith("file:") ? fileURLToPath(path) : path)
      return process.platform === "win32" ? value.toLowerCase() : value
    }
    assert.ok([fixture.pluginRoot, join(fixture.pluginRoot, "index.js")].map(normalize).includes(normalize(target)), "The active source must be the installed artifact, not the checkout")
    return { id, plugin, report }
  })
  if (!faultOnly && !ownershipOnly && !lifecycleOnly) await record("queued", async () => {
    const id = session("qm-managed-queued")
    await control("/hold")
    try {
      prompt(id, "qm-managed-held")
      await until(trace, (t) => t.waiting === 1, "held primary")
      const before = diagnose(id)
      assert.equal(before.session.activePrimary, true)
      prompt(id, "qm-managed-queued")
      const during = diagnose(id), inbox = api("get", `/api/session/${id}/inbox`), held = await trace()
      assert.equal(during.session.model.modelID, "selected")
      assert.equal(held.requests.filter((r) => !r.auxiliary).length, 1)
      await control("/offline")
      await delay(5_100) // Expire the documented local-health cache before dequeue.
      await control("/release")
      const after = await until(trace, (t) => t.requests.some((r) => r.marker === "qm-managed-queued"), "dequeued provider send")
      proof.queuedObservation = { id, before, during, inbox, held, after }
      assert.deepEqual(after.requests.filter((r) => r.marker === "qm-managed-queued" && !r.auxiliary).map((r) => r.model), ["composer"], "dequeued turn must select using execution-boundary health")
      await idle(id)
      return proof.queuedObservation
    } finally { await control("/release"); await control("/online") }
  })
  if (!faultOnly && !ownershipOnly && !lifecycleOnly) await record("queuedSafety", async () => {
    const id = session("qm-managed-queued")
    await control("/hold")
    try {
      prompt(id, "qm-managed-safety-held")
      await until(trace, (t) => t.waiting === 1, "held safety primary")
      prompt(id, "qm-managed-safety-queued")
      const inbox = api("get", `/api/session/${id}/inbox`), held = await trace()
      assert.equal(held.requests.filter((r) => !r.auxiliary).length, 1)
      await control("/offline")
      await delay(5_100)
      await control("/release")
      // Stock host can append a later successful idle marker; retain the actual failed marker.
      const rejected = await until(() => api("get", `/api/session/${id}/message?limit=10&order=desc`).data,
        (messages) => messages.some((m) => m.type === "idle" && m.outcome === "failed"), "queued safety rejection")
      const after = await trace(), report = diagnose(id)
      proof.queuedSafetyObservation = { id, inbox, held, rejected, after, report }
      assert.equal(after.requests.filter((r) => !r.auxiliary).length, 1, "stale queued model must never reach either provider")
      assert.equal(report.availability.localHealth[fixture.providers.selected], "offline")
      // Other sessions' manual and unbound choices remain untouched even while selected is offline.
      for (const [agent, marker, model] of [
        ["qm-managed-test", "qm-managed-safety-manual", "composer"],
        ["qm-managed-test", "qm-managed-safety-manual-offline", "selected"],
        ["qm-managed-unbound", "qm-managed-safety-unbound", "composer"],
      ]) {
        const other = session(agent)
        if (agent === "qm-managed-test") api("post", `/api/session/${other}/command`, { name: "qm-manual", text: "" })
        if (model === "selected") api("post", `/api/session/${other}/model`, {
          model: { providerID: fixture.providers.selected, id: "selected", variant: "deliberate" },
        })
        prompt(other, marker)
        await idle(other)
        assert.deepEqual((await trace()).requests.filter((r) => r.marker === marker && !r.auxiliary).map((r) => [r.model, r.variant]),
          [[model, model === "selected" ? "deliberate" : null]])
      }
      await control("/online")
      await delay(5_100)
      const recoveryID = session("qm-managed-test")
      prompt(recoveryID, "qm-managed-safety-recovery")
      await idle(recoveryID)
      const recovered = await trace()
      assert.deepEqual(recovered.requests.filter((r) => r.marker === "qm-managed-safety-recovery" && !r.auxiliary).map((r) => r.model), ["selected"])
      return { ...proof.queuedSafetyObservation, recoveryID, recovered, limit: "Pre-send rejection, not transparent queued reselection" }
    } finally { await control("/release"); await control("/online") }
  })
  if (faultOnly) await record("failedSwitch", async () => {
    const id = session("qm-managed-broken"), before = await trace()
    const rejected = api("post", `/api/session/${id}/prompt`, { text: "qm-managed-broken", delivery: "queue", resume: true }, true)
    const report = diagnose(id), after = await trace()
    proof.switchObservation = { id, rejected, report, before, after }
    assert.notEqual(rejected.status, 0, "injected switch failure must fail admission")
    assert.match(rejected.stderr + rejected.stdout, /HTTP 500/, "stock CLI exposes only status for this hook error")
    assert.equal(after.switchFaults, 1, "fixture adapter must record the injected failure")
    assert.equal(after.requests.length, before.requests.length, "failed switch must send neither selected nor composer")
    const recoveryID = session("qm-managed-test")
    prompt(recoveryID, "qm-managed-recovery")
    const recovered = await until(trace, (t) => t.requests.some((r) => r.marker === "qm-managed-recovery"), "released reservation")
    assert.deepEqual(recovered.requests.filter((r) => r.marker === "qm-managed-recovery" && !r.auxiliary).map((r) => r.model), ["selected"])
    await idle(recoveryID)
    return { ...proof.switchObservation, recoveryID, recovered }
  })
  if (ownershipOnly) await record("ownership", async () => {
    const id = session("qm-managed-test"), observations = []
    const model = (providerID, modelID, variant) => api("post", `/api/session/${id}/model`, {
      model: { providerID, id: modelID, ...(variant ? { variant } : {}) },
    })
    const command = (name) => api("post", `/api/session/${id}/command`, { name, text: "" })
    const send = async (marker, expectedModel, variant = null, mode = "automatic") => {
      prompt(id, marker)
      const requests = await until(trace, (t) => t.requests.some((r) => r.marker === marker), marker)
      const primary = requests.requests.filter((r) => r.marker === marker && !r.auxiliary)
      assert.deepEqual(primary.map((r) => [r.model, r.variant]), [[expectedModel, variant]])
      await idle(id)
      const report = diagnose(id)
      assert.equal(report.session.mode, mode)
      observations.push({ marker, primary, report })
    }
    model(fixture.providers.initial, "composer", "deliberate")
    await send("qm-managed-ownership-auto", "selected")
    command("qm-manual")
    model(fixture.providers.selected, "selected", "deliberate")
    await send("qm-managed-ownership-same", "selected", "deliberate", "manual")
    model(fixture.providers.initial, "composer", "deliberate")
    await send("qm-managed-ownership-outside", "composer", "deliberate", "manual")
    // Stored opt-out also applies to later idle prompts without repeating the command.
    await send("qm-managed-ownership-later", "composer", "deliberate", "manual")
    command("qm-auto")
    await send("qm-managed-ownership-resume", "selected")
    command("qm-manual")
    api("post", `/api/session/${id}/agent`, { agent: "qm-managed-unbound" })
    model(fixture.providers.initial, "composer", "deliberate")
    await send("qm-managed-ownership-unbound", "composer", "deliberate", "unbound")
    api("post", `/api/session/${id}/agent`, { agent: "qm-managed-test" })
    await send("qm-managed-ownership-agent-return", "selected")
    command("qm-manual")
    const other = session("qm-managed-test")
    assert.equal(diagnose(other).session.mode, "automatic")
    assert.equal(diagnose(id).session.mode, "manual")
    const foreignDirectory = await mkdtemp(join(dirname(fixture.directory), "qm-foreign-"))
    await copyFile(join(fixture.directory, "opencode.json"), join(foreignDirectory, "opencode.json"))
    const created = api("post", "/api/session", { title: "Quartermaster foreign-scope fixture", location: { directory: foreignDirectory } }, false, foreignDirectory)
    const foreignSession = (created.data ?? created).id
    proof.sessions.push(foreignSession)
    const mismatch = diagnose(foreignSession)
    assert.ok(["mismatch", "unknown"].includes(mismatch.session.scope), "a foreign session must not be reported as owned")
    assert.equal(mismatch.session.agent, "unknown")
    assert.equal(mismatch.session.model, "unknown")
    return { id, observations, independentSession: other, mismatch }
  })
  if (ownershipOnly) await record("cancellation", async () => {
    const id = session("qm-managed-test")
    await control("/hold")
    try {
      prompt(id, "qm-managed-cancel-held")
      await until(trace, (t) => t.waiting === 1, "cancellation held primary")
      const busy = session("qm-managed-queued")
      prompt(busy, "qm-managed-busy-fallback")
      await until(trace, (t) => t.requests.some((r) => r.marker === "qm-managed-busy-fallback"), "busy fallback")
      const before = await trace()
      assert.deepEqual(before.requests.filter((r) => r.marker === "qm-managed-busy-fallback" && !r.auxiliary).map((r) => r.model), ["composer"])
      const interrupted = api("post", `/api/session/${id}/interrupt?resume=false`)
      assert.equal(interrupted.interrupted, true)
      await control("/release")
      await idle(busy)
      const report = await until(() => diagnose(id), (d) => d.session.activePrimary === false, "interruption cleanup")
      const recovery = session("qm-managed-test")
      prompt(recovery, "qm-managed-cancel-recovery")
      const after = await until(trace, (t) => t.requests.some((r) => r.marker === "qm-managed-cancel-recovery"), "exclusive recovery after cancellation")
      assert.deepEqual(after.requests.filter((r) => r.marker === "qm-managed-cancel-recovery" && !r.auxiliary).map((r) => r.model), ["selected"])
      await idle(recovery)
      return { id, busy, recovery, interrupted, before, report, after }
    } finally { await control("/release") }
  })
  if (lifecycleOnly) await record("lifecycle", async () => {
    const id = session("qm-managed-test")
    api("post", `/api/session/${id}/command`, { name: "qm-manual", text: "" })
    api("post", `/api/session/${id}/model`, { model: { providerID: fixture.providers.initial, id: "composer", variant: "deliberate" } })
    prompt(id, "qm-managed-before-reload")
    await idle(id)
    const before = diagnose(id)
    assert.equal(before.session.mode, "manual")
    assert.equal(before.primaryRequestEvidence.lastObserved.model.modelID, "composer")
    const configPath = join(fixture.directory, "opencode.json"), original = await readFile(configPath, "utf8")
    const backup = configPath + ".lifecycle.bak"
    await copyFile(configPath, backup)
    assert.equal(await readFile(backup, "utf8"), original)
    // Native scoped eviction boots fresh services on next use; no global reload.
    api("delete", "/api/debug/location")
    const reloaded = diagnose(id)
    assert.notEqual(reloaded.runtime.pluginInstanceID, before.runtime.pluginInstanceID)
    assert.equal(reloaded.runtime.processID, before.runtime.processID)
    assert.equal(reloaded.session.mode, "manual")
    prompt(id, "qm-managed-after-reload")
    await idle(id)
    const seen = await trace()
    assert.deepEqual(seen.requests.filter((r) => /qm-managed-(before|after)-reload/.test(r.marker ?? "") && !r.auxiliary).map((r) => [r.model, r.variant]), [["composer", "deliberate"], ["composer", "deliberate"]])
    api("delete", `/api/session/${id}`)
    const deleted = await until(() => diagnose(id), (d) => d.primaryRequestEvidence.lastObserved === "unknown", "deletion event cleanup")
    assert.equal(deleted.session.agent, "unknown")
    assert.equal(deleted.session.model, "unknown")
    const freshID = session("qm-managed-test")
    assert.equal(diagnose(freshID).session.mode, "automatic")
    prompt(freshID, "qm-managed-after-delete")
    await idle(freshID)
    const recovered = await trace()
    assert.deepEqual(recovered.requests.filter((r) => r.marker === "qm-managed-after-delete" && !r.auxiliary).map((r) => r.model), ["selected"])
    assert.equal(await readFile(configPath, "utf8"), original, "scoped reload must not change config")
    // Same model IDs deliberately shared between two disposable projects.
    // Leases and ownership must belong to their handling plugin instance.
    const otherDirectory = await mkdtemp(join(dirname(fixture.directory), "qm-isolation-"))
    await writeFile(join(otherDirectory, "opencode.json"), original)
    const otherApi = (method, path, body) => api(method, path, body, false, otherDirectory)
    const otherID = otherApi("post", "/api/session", { title: "QM project isolation", location: { directory: otherDirectory } }).data.id
    proof.sessions.push(otherID)
    otherApi("post", `/api/session/${otherID}/agent`, { agent: "qm-managed-test" })
    otherApi("post", `/api/session/${otherID}/model`, { model: { providerID: fixture.providers.initial, id: "composer" } })
    const other = otherApi("post", "/api/rpc/quartermaster/diagnoseSession", { input: { sessionID: otherID } }).output
    const own = diagnose(freshID)
    assert.notEqual(other.location.projectID, own.location.projectID)
    assert.notEqual(other.runtime.pluginInstanceID, own.runtime.pluginInstanceID)
    assert.equal(other.runtime.processID, own.runtime.processID)
    assert.equal(other.session.mode, "automatic")
    await control("/hold")
    try {
      prompt(freshID, "qm-managed-isolation-held")
      await until(trace, (t) => t.waiting === 1, "isolation held primary")
      otherApi("post", `/api/session/${otherID}/prompt`, { text: "qm-managed-isolation-other", delivery: "queue", resume: true })
      const shared = await until(trace, (t) => t.requests.some((r) => r.marker === "qm-managed-isolation-other"), "other project admission")
      assert.deepEqual(shared.requests.filter((r) => r.marker === "qm-managed-isolation-other" && !r.auxiliary).map((r) => r.model), ["selected"])
      assert.equal(shared.waiting, 2)
      proof.lifecycleObservation = { id, backup, before, reloaded, deleted, freshID, recovered, otherDirectory, otherID, other, own, shared }
      await control("/release")
      await idle(freshID)
      await until(() => otherApi("get", `/api/session/${otherID}`).data, (s) => s.time.idle && s.outcome === "succeeded", "other project idle")
      return { id, backup, before, reloaded, deleted, freshID, recovered, otherDirectory, otherID, other, own, shared }
    } finally { await control("/release") }
  })
  if (!faultOnly && !lifecycleOnly) await record("toolChild", async () => {
    const id = session("qm-managed-spawner")
    prompt(id, "qm-managed-spawn")
    const requests = await until(trace, (t) => t.requests.some((r) => r.marker === "qm-managed-child"), "tool-created child primary")
    const children = api("get", `/api/session?parentID=${id}&directory=${encodeURIComponent(fixture.directory)}`).data
    const childSession = children.find((s) => s.parentID === id && s.agent === "qm-managed-child")
    assert.ok(childSession, "native tool must create a real child, not a fork or directly created session")
    const report = diagnose(childSession.id)
    assert.equal(report.session.mode, "automatic")
    assert.equal(report.session.model.modelID, "selected")
    assert.deepEqual(requests.requests.filter((r) => r.marker === "qm-managed-child" && !r.auxiliary).map((r) => r.model), ["selected"])
    await idle(id)
    const later = []
    if (ownershipOnly) {
      await idle(childSession.id)
      const childModel = () => api("post", `/api/session/${childSession.id}/model`, {
        model: { providerID: fixture.providers.initial, id: "composer", variant: "deliberate" },
      })
      for (const [suffix, mode, expectedModel, variant] of [
        ["idle", "automatic", "selected", null],
        ["manual", "manual", "composer", "deliberate"],
        ["resume", "automatic", "selected", null],
      ]) {
        if (suffix !== "idle") api("post", `/api/session/${childSession.id}/command`, { name: suffix === "manual" ? "qm-manual" : "qm-auto", text: "" })
        childModel()
        const marker = `qm-managed-child-${suffix}`
        prompt(childSession.id, marker)
        const seen = await until(trace, (t) => t.requests.some((r) => r.marker === marker), marker)
        const primary = seen.requests.filter((r) => r.marker === marker && !r.auxiliary)
        assert.deepEqual(primary.map((r) => [r.model, r.variant]), [[expectedModel, variant]])
        await idle(childSession.id)
        const diagnostic = diagnose(childSession.id)
        assert.equal(diagnostic.session.mode, mode)
        later.push({ marker, primary, report: diagnostic })
      }
    }
    return { id, child: childSession, report, requests, later }
  })
  // Spike: one root prompt; the built-in subagent tool is invoked twice for one reused child (two child prompts = two turns).
  if (onlyCase === "turnDelivery") await record("turnDelivery", async () => {
    // The isolated host starts with empty storage; baseline anyway and assert deltas so the check stays valid if that changes.
    const created = api("post", "/api/session", { title: "Quartermaster turn delivery spike", location: { directory: fixture.directory } })
    const id = (created.data ?? created).id
    proof.sessions.push(id)
    // No agent selection: the root session runs on the host's implicit default agent; the mock provider
    // drives delegation from the prompt marker, not from an agent's system prompt.
    api("post", `/api/session/${id}/model`, { model: { providerID: fixture.providers.initial, id: "composer" } })
    // Baseline after the location is registered (creating its first session does
    // that) but before any prompt.
    // A cold location answers 400 until its plugin instance finishes starting, so
    // this read-only call retries briefly instead of treating that as a failure.
    const baselineReport = async () => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const result = api("post", "/api/rpc/quartermaster/report", { input: { refresh: true } }, true)
        if (result.status === 0) return JSON.parse(result.stdout).output
        await delay(200)
      }
      throw Error("Quartermaster report RPC did not become ready")
    }
    const agentRows = (report) => new Map(report.agentAttribution.dimensions.items.map((item) => [item.agentID, item]))
    const baseline = agentRows(await baselineReport())
    prompt(id, "qm-managed-delegate")
    await idle(id)
    await delay(1_000) // Let trailing events reach the probe.
    const lines = (await readFile(fixture.probeFile, "utf8")).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
    const children = api("get", `/api/session?parentID=${id}&directory=${encodeURIComponent(fixture.directory)}`).data
    const seen = await trace()
    const delegations = seen.requests.filter((r) => r.delegation).map((r) => r.delegation)
    const childSessions = children.filter((s) => s.parentID === id)
    const childDetail = childSessions.map((s) => api("get", `/api/session/${s.id}`).data)
    const hooks = lines.filter((l) => l.source === "prompt-hook")
    const childID = childSessions[0]?.id
    const rootHooks = hooks.filter((l) => l.sessionID === id), childHooks = hooks.filter((l) => l.sessionID === childID)
    const childSteps = lines.filter((l) => l.source === "context-hook" && l.sessionID === childID)
    proof.turnDeliveryObservation = { id, childSessions, childDetail, delegations, hooks, childSteps, events: lines.filter((l) => l.source === "event"), childRequests: seen.requests.filter((r) => /^qm-managed-child-/.test(r.marker ?? "")) }
    assert.equal(childSessions.length, 1, "second delegation must reuse the first child session; delegation evidence: " + JSON.stringify(delegations))
    assert.equal(childSessions[0].agent, "qm-managed-child")
    assert.equal(rootHooks.length, 1, "exactly one root prompt delivery")
    assert.equal(childHooks.length, 2, "two child prompts = two deliveries")
    assert.equal(new Set(childHooks.map((h) => h.messageID)).size, 2, "delivery message IDs must be unique")
    // Host inbox events cover every item type; the prompt hook sees only the user prompts.
    const inbox = (type, sessionID) => lines.filter((l) => l.source === "event" && l.type === type && l.data?.sessionID === sessionID)
    const enqueued = inbox("session.inbox.enqueued", childID), delivered = inbox("session.inbox.delivered", childID)
    const rootEnqueued = inbox("session.inbox.enqueued", id), rootDelivered = inbox("session.inbox.delivered", id)
    const stepsStarted = lines.filter((l) => l.source === "event" && l.type === "session.step.started" && l.data?.sessionID === childID)
    const executions = lines.filter((l) => l.source === "event" && l.type === "session.execution.started" && l.data?.sessionID === childID)
    assert.deepEqual(enqueued.map((e) => e.data.item.type), ["user", "user"], "both child prompts enqueue as user items")
    assert.deepEqual(delivered.map((e) => e.data.inboxID), enqueued.map((e) => e.data.inboxID), "each delivery maps to exactly one enqueue, in order; none for tool iteration")
    assert.deepEqual(childHooks.map((h) => h.messageID), enqueued.map((e) => e.data.inboxID), "prompt hook messageID equals inboxID")
    assert.ok(stepsStarted.length >= 2, "child ran a tool iteration, so more steps than a single call")
    assert.ok(rootEnqueued.some((e) => e.data.item.type === "synthetic") && rootDelivered.length === rootEnqueued.length, "background-result notices are synthetic inbox items delivered to the root")
    const createdChild = lines.find((l) => l.type === "session.created" && l.data?.sessionID === childID)
    proof.turnDeliveryObservation.summary = {
      childID, parentID: childDetail[0].parentID, agent: childDetail[0].agent, projectID: createdChild?.data?.projectID,
      childPromptHooks: childHooks.map((h) => ({ messageID: h.messageID, delivery: h.delivery, at: h.at })),
      childEnqueuedTypes: enqueued.map((e) => e.data.item.type), childDeliveredAtCreated: delivered.map((e) => e.created),
      childStepStartedCreated: stepsStarted.map((e) => e.created), childExecutionsStarted: executions.length, childContextHooks: childSteps.length,
      rootEnqueuedTypes: rootEnqueued.map((e) => e.data.item.type), rootPromptHooks: rootHooks.length,
    }
    // The real Quartermaster report RPC must agree with the host events: turns, not executions.
    const report = await baselineReport()
    const agents = agentRows(report)
    const rootAgent = api("get", `/api/session/${id}`).data.agent
    assert.ok(typeof rootAgent === "string" && rootAgent && rootAgent !== "qm-managed-child", "root session must resolve an implicit default agent")
    assert.ok(!rootAgent.startsWith("qm-managed-"), "root agent must be the host's implicit default, not a fixture-defined agent")
    const delta = (agentID, field) => (agents.get(agentID)?.[field] ?? 0) - (baseline.get(agentID)?.[field] ?? 0)
    proof.turnDeliveryObservation.report = {
      status: report.status,
      baseline: [...baseline.values()].map(({ agentID, prompts, trackedTokens }) => ({ agentID, prompts, trackedTokens })),
      agents: [...agents.values()].map(({ agentID, prompts, trackedTokens, observedTokens, sessions }) => ({ agentID, prompts, trackedTokens, observedTokens, sessions })),
      delta: { rootPrompts: delta(rootAgent, "prompts"), childPrompts: delta("qm-managed-child", "prompts"), childTrackedTokens: delta("qm-managed-child", "trackedTokens") },
      rootAgent,
    }
    assert.equal(proof.turnDeliveryObservation.report.delta.rootPrompts, 1, "implicit default root agent: one delivered user turn")
    assert.equal(proof.turnDeliveryObservation.report.delta.childPrompts, 2, "reused child: two delivered turns in one execution")
    assert.ok(proof.turnDeliveryObservation.report.delta.childTrackedTokens > 0, "child steps after its turns must be tracked")
    // Restart phase: stop the isolated host and start it against the same fixture data (host-home), then compare.
    const field = (rows, agentID, name) => rows.get(agentID)?.[name] ?? 0
    const retained = { root: { prompts: field(agents, rootAgent, "prompts"), trackedTokens: field(agents, rootAgent, "trackedTokens") },
      child: { prompts: field(agents, "qm-managed-child", "prompts"), trackedTokens: field(agents, "qm-managed-child", "trackedTokens") } }
    // Non-vacuous: the retained check below must compare real, non-zero values.
    assert.ok(retained.root.prompts >= 1, "root turn must be captured before restart")
    assert.equal(retained.child.prompts, 2, "both child turns must be captured before restart")
    assert.ok(retained.child.trackedTokens > 0, "child tokens must be captured before restart")
    await stopHost()
    await startHost()
    // `refresh: true` only bypasses the in-process report memo (rpc.ts) and labels the report "reread";
    // buildQuartermasterReport always reads Quartermaster's persisted ledgers, never host history.
    const restartedRows = agentRows(await baselineReport())
    const afterRestart = { root: { prompts: field(restartedRows, rootAgent, "prompts"), trackedTokens: field(restartedRows, rootAgent, "trackedTokens") },
      child: { prompts: field(restartedRows, "qm-managed-child", "prompts"), trackedTokens: field(restartedRows, "qm-managed-child", "trackedTokens") } }
    assert.deepEqual(afterRestart, retained, "forward-captured turns and tokens must be retained across host restart")
    // A NEW turn after restart on the implicit default agent increments only that agent.
    const freshCreated = api("post", "/api/session", { title: "Quartermaster turn delivery after restart", location: { directory: fixture.directory } })
    const freshID = (freshCreated.data ?? freshCreated).id
    proof.sessions.push(freshID)
    api("post", `/api/session/${freshID}/model`, { model: { providerID: fixture.providers.initial, id: "composer" } })
    prompt(freshID, "qm-managed-after-restart")
    await idle(freshID)
    assert.equal(api("get", `/api/session/${freshID}`).data.agent, rootAgent, "post-restart session must use the same implicit default agent")
    await until(async () => agentRows(await baselineReport()), (rows) => field(rows, rootAgent, "prompts") > retained.root.prompts, "new turn counted after restart", 50, 200)
    await delay(1_000) // Let any late (wrong) extra count land before the final read.
    const grown = agentRows(await baselineReport())
    proof.turnDeliveryObservation.restart = { retained, afterRestart, afterNewTurn: { root: { prompts: field(grown, rootAgent, "prompts"), trackedTokens: field(grown, rootAgent, "trackedTokens") },
      child: { prompts: field(grown, "qm-managed-child", "prompts"), trackedTokens: field(grown, "qm-managed-child", "trackedTokens") } } }
    assert.equal(field(grown, rootAgent, "prompts"), retained.root.prompts + 1, "exactly one new root turn after restart")
    assert.equal(field(grown, "qm-managed-child", "prompts"), retained.child.prompts, "child turns must not change from a plain post-restart turn")
    assert.equal(field(grown, "qm-managed-child", "trackedTokens"), retained.child.trackedTokens, "child tokens must not change from a plain post-restart turn")
    return proof.turnDeliveryObservation
  })
  if (routingProof) await record("routingProof", () => runRoutingProof({ fixture, proof, api, trace, control, diagnose, session, prompt, idle, until }))
} finally {
  try {
    if (fixture) {
      await control("/release")
      await control("/online")
      await fetch(fixture.baseURL + "/failure", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "none", remaining: 0 }), signal: AbortSignal.timeout(5_000) })
      proof.finalTrace = await trace()
      await writeFile(join(fixture.directory, "boundary-proof.json"), JSON.stringify(proof, null, 2))
      console.log(JSON.stringify({ directory: fixture.directory, runtime: { version: proof.info?.version, pid: proof.info?.pid }, source: proof.cases.source?.evidence?.plugin, cases: Object.fromEntries(Object.entries(proof.cases).map(([name, result]) => [name, { passed: result.passed, error: result.error, cause: result.cause }])) }, null, 2))
    }
  } finally {
    try { await stopHost() } catch (error) { proof.hostStopError = String(error) }
    if (child.pid && child.exitCode === null) { const exited = new Promise((resolve) => child.once("exit", resolve)); child.kill(); await exited }
    if (fixture) {
      proof.cleanup = true
      proof.passed = !proof.hostStopError && Object.values(proof.cases).every((result) => result.passed) && proof.finalTrace.waiting === 0 && proof.finalTrace.failure.mode === "none"
      await writeFile(join(fixture.directory, "boundary-proof.json"), JSON.stringify(proof, null, 2))
    }
  }
}
assert.ok(!onlyCase || Object.hasOwn(proof.cases, onlyCase), "Requested case is not enabled in this verification mode")
if (Object.values(proof.cases).some((result) => !result.passed)) process.exitCode = 1
