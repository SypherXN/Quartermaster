# Quartermaster

OpenCode V2 plugin that assigns agent models from named plans and provider availability.

A **plan** is an ordered list of models: Quartermaster uses the first eligible
candidate and returns to higher-priority candidates when they recover. Bind a
plan to an existing agent to enable automatic routing. Unbound agents keep their
host-selected models.

## Install

Requires Node.js 23.6 or newer. The package is `opencode-quartermaster@0.1.0`;
the plugin and RPC ID are `quartermaster`. It is **not published to npm**.
`private: true` blocks publication, but local archives can be built and installed.
Do not install the unrelated npm package named `quartermaster`.

Build and verify an archive from a checkout:

```sh
npm ci
npm run verify-package
```

This prints an archive/hash and clean-install evidence in owned temporary storage without overwriting checkout `dist` or earlier archives. It checks imports/types and installed-copy standalone loopback admission. Public dependencies may be downloaded; inference stays on loopback. Standalone proof alone does not certify OpenChamber. See [clean installation and the release gate](docs/DEPLOYMENT.md).

Copy the archive to the destination machine and install it locally:

```sh
npm install --prefix .quartermaster --ignore-scripts --no-audit --no-fund /path/to/opencode-quartermaster-0.1.0.tgz
```

Add exactly one plugin entry to the destination project's OpenCode config, and put Quartermaster settings in `quartermaster.jsonc` beside that file:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "reviewer": { "mode": "all", "model": "provider-a/quality-model" }
  },
  "plugins": [
    {
      "package": "./.quartermaster/node_modules/opencode-quartermaster"
    }
  ]
}
```

Settings beside that file:

```jsonc
{
  "plans": { "review": ["provider-a/quality-model", "provider-b/backup-model"] },
  "agents": { "reviewer": "review" }
}
```

This registration belongs in a project-root `opencode.json(c)`. Merge it into an
existing config rather than replacing that file. Model IDs are placeholders:
replace them with enabled `providerID/modelID` values from the receiving host's
`opencode models` output. A binding does not create an agent; the example defines
`reviewer` explicitly. A missing `quartermaster.jsonc` means no settings. Do not
also put settings in `plugins[].options`: a non-empty options object is rejected,
while an omitted or empty options object is valid.
[`examples/quartermaster.json`](examples/quartermaster.json) contains settings
alone, not a full OpenCode config. For other config locations, see
[registration scope](docs/DEPLOYMENT.md#registration-scope).

### Documentation guide

- [Deployment](docs/DEPLOYMENT.md): installation and updates.
- [Plugin integration](docs/PLUGIN_INTEGRATION.md): native selection, direct-call modules and options RPCs.
- [Telemetry](docs/TOKEN_TELEMETRY.md) and [budgets](docs/TOKEN_BUDGETS.md):
  observed usage, unknown attribution and advisory limits.
- [Provider strategy](docs/PROVIDER_STRATEGY.md): spending reset windows well,
  the `reset-soonest` ordering and how to lay out categories and plans.
- [Local tools](web/README.md): offline reports and opt-in configuration editing.
- [Test agents](examples/test-agent/README.md): isolated routing checks.

On an OpenChamber build that includes the Quartermaster panel, allow `quartermaster` to read reports and `quartermaster-options` to save. The read grant cannot save. The panel is part of OpenChamber, not this package. See [the bridge](docs/OPENCHAMBER_BRIDGE.md).

Loading the plugin, from a checkout or an installed archive, starts the local page at `http://127.0.0.1:4175/` without opening a browser, and that process stops when the host exits. A listener that is already up is left alone. Set `QUARTERMASTER_LOCAL_UI=0` to skip it. `npm run local-ui` starts it manually and leaves it running until you stop it. See [`web/README.md`](web/README.md).

### Package policy and updates

The archive includes compiled JavaScript, type declarations, public docs, the
local page (`web/index.html`) and the MIT license. It excludes source, tests,
examples, the other `web/` files and local state.
Links to examples/web refer to the repository, not archive contents. To load a
checkout directly, run `npm ci` for dependencies and register the plugin by
path: the host loads the root `index.ts`, which re-exports the TypeScript
source, so no build is needed. `npm run build` produces the `dist` files that
the packaged `index.js` main and the `./rpc` export use.

The plugin/client dependencies are pinned to 2.5.1. This is not the running
OpenCode server version. macOS, Linux-managed OpenChamber and physical mobile
devices are untested.

For updates, retain the previous archive/hash and back up the exact destination config. Install a specific replacement archive, verify its root/RPC imports and receiving-runtime diagnostics, then restart only with authorization if required. Roll back by reinstalling the retained archive and restoring the changed plugin registration and `quartermaster.jsonc` from the backup. After a separately authorized registry release, `opencode-quartermaster@<exact-version>` will be the npm entry; it is not an available install route yet. Publishing, removing the private guard, credentials, registry uploads and release tags require separate approval.

### Stock OpenChamber setup

OpenChamber uses the same native OpenCode server plugin; no panel, bridge, fork or proxy is required for routing. Define the agent in OpenCode and bind that exact agent ID under `agents` in `quartermaster.jsonc`. A plan binding does not create the agent. Check enabled model IDs in the receiving project's registry rather than assuming a provider/model name is available.

Use one Quartermaster registration per config document. The highest-priority registration wins, and its sibling `quartermaster.jsonc` replaces lower-priority settings **as a whole**, not per key; repeat all required plans, bindings and maps. A pathless registration has no sibling file, so its settings are empty. The project-options reader rejects ambiguous duplicates. Preserve unrelated host settings and back up config before an authorized edit. The options-save RPC copies an existing settings file to `quartermaster.jsonc.quartermaster.bak`, then rewrites that file. It leaves the OpenCode config unchanged. Startup-fixed changes may require an authorized receiving-server restart.

Confirm the handling process with `/qm-status` or the immediate diagnostic RPC below, then correlate its PID with host process ownership. A host name of `cli` can also describe an OpenChamber-managed child; neither that label nor matching session IDs proves which server handled the chat. An unbound `build` agent is expected to stay on its host model: select an already defined bound agent rather than adding bindings implicitly. Missing RPC/commands mean checking plugin loading and location scope before diagnosing selection.

Quota integration is optional: verify `opencode-usage.status({})` exposes `go`, `codex` or `cursor`, then deliberately map actual provider IDs through `usageSources` (`opencode-go -> go`, OAuth `openai -> codex`, `cursor -> cursor`, `anthropic -> claude-agent`); absent maps report `unconfigured`, not available quota. A stale configured source gets one forced refresh per read, with its own ten-second budget; a failed or slow poll keeps the cached reading, and a newer observation replaces an older one per source. For NInfer, verify the configured loopback GET endpoint (for example `http://127.0.0.1:8080/v1/models`) in the receiving runtime; a stopped server reports offline. Do not start inference, exhaust quotas, recover credentials or change maps merely to obtain a passing test. Jev Auto and custom reviewer generation are separate paths, not substitutes for native bound-agent admission proof.

## Development

Maintainer checks, not part of install:

```sh
npm ci
npm test
npm run typecheck
```

`npm run build` emits JavaScript and declarations into `dist`; `npm run typecheck` checks without emitting. The root `opencode.json` and `opencode-usage.json` are local state and are not part of the plugin.

## Configuration

All settings belong in `quartermaster.jsonc` next to the OpenCode config that registers the plugin:

- **Plans:** ordered `providerID/modelID` strings or
  `{ "id": "providerID/modelID", "variant": "..." }` objects. Plans must be
  non-empty with unique candidates; bindings must name an existing plan.
- **Categories:** `categories` maps a name to a non-empty, ordered list of
  models, in the same two forms plans accept, or to
  `{ "models": [...], "pick": { "by": "reset-soonest", "path": [...] } }`.
  `pick` also accepts `weights`, a `providerID/modelID` to number map used by
  `weighted-priority`.
  A plan may write `"@name"` (or `{ "category": "name" }`) in place of a model
  and gets the members inline at that position, so editing the category
  reaches every plan that names it. Categories hold models only, never other
  categories, and a reference to an unknown category is a configuration error.
  `pick.by: "reset-soonest"` orders the category at request time by the
  provider window that resets first, then by the window with more quota used,
  then by `pick.path` (provider IDs, most preferred first), then by the file's
  order. Windows are read from `usageSources`; a provider with no fresh window
  sorts last. Without `pick` the file's order is used. `pick.by: "pace"` ranks
  instead by remaining room per minute of the tightest window, highest first;
  it is a ranking, not a traffic split or a guarantee against exhaustion.
  `pick.by: "weighted-pace"` distributes independent session assignments in
  proportion to the square root of remaining headroom — 100 minus the most-used
  window's percentage — counting each provider once. The square root pulls the
  split toward equal, so one provider's lead does not dominate. A source that
  reports two or more window families (such as `antigravity`) draws once per
  family instead. Window length is
  excluded, so a freshly reset 5-hour block does not outbid a monthly allowance.
  A provider behind its monthly allowance — about twice a weekly one, so 50% must
  be spent with a week to go — gets `1 + deficit/25` times the weight.
  Its draw is reproducible per session, agent, plan and hour; calls without a
  session share that context's draw rather than taking a new draw per call.
  `pick.by: "window-protection"`
  reduces pace when fresh observed consumption would exhaust a window before
  its reported reset. `pick.by: "weighted-priority"` is the same draw with the
  model's place in the category multiplying its weight, so the list states a
  preference that usage can still overturn. Set explicit numbers with
  `pick.weights`, keyed `providerID/modelID`; a model left out keeps `1`, and
  without any weights each step down the list keeps half the weight of the one
  above it. Every quota-based strategy uses only authenticated, error-free
  observations no older than five minutes; missing evidence sorts last.
  Automatic
  routing keeps the exact model (and variant) it last assigned or confirmed at
  admission inside its category for up to an hour of idle time; earlier plan
  slots still win, and a recovered earlier category is used before the sticky
  fallback. This is a routing preference, not a provider cache guarantee. See
  [provider strategy](docs/PROVIDER_STRATEGY.md) for how to lay out categories
  and plans around reset windows.
- **Work types:** `workTypes` maps a work-type name to an existing plan. The
  `select` RPC checks the work-type binding before the agent binding; an
  unknown alias falls back to the agent binding.
- **Quota:** `usageSources` maps provider IDs to `go`, `codex`, `cursor`, `claude-agent`, or `antigravity`. Claude Agent windows come from the quota plugin's observed rate-limit metadata; until it observes a Claude call, quota stays unknown. Snapshots without the `claude-agent` or `antigravity` sources remain valid.
  Limits skip all mapped models except explicit `quotaExemptModels` (fully
  qualified IDs, all variants). Only fresh, confirmed `limited` usage skips a
  model; absent, stale, or unusable usage reads as available and stays a
  candidate. Estimated resets alone do not restore eligibility. Unmapped
   providers are unaffected by quota status.
   Automatic routing can use the full quota: numeric usage blocks at 100%
   (Antigravity Gemini windows at 99.5%), or earlier if the provider reports a
   limit.
   The Quota page's Estimates tab forecasts time to 100% usage from fresh percentage
   observations spanning at least 15 minutes, using up to one hour of recent readings.
    Forecasts stay separate from reported resets. Only the opt-in
    `window-protection` strategy uses them to adjust ranking, never eligibility;
   stale readings, changing windows and insufficient history suppress projections.
   A separate archive keeps observed window readings and their cutoff forecasts for
   90 days; older readings roll into cumulative statistics per usage source and window.
   Closed windows and their saved estimates are kept for up to 365 days and 1000 per series.
   This records observations while Quartermaster is running, not continuous provider
   history: missing observations and unknown resets are not reconstructed.
- **Health:** `localEndpoints` opts local providers into credential-free,
  bodyless loopback HTTP(S) GET checks, cached for five seconds. Failure skips
  only that provider; remote providers are not health-probed.
- **Durations:** positive integer milliseconds. `providerCooldownMs` defaults
  to 300000; `localHealthTimeoutMs` to 2000; `probeIntervalMs` to 300000;
  `probeMaxBackoffMs` to 1800000; `bankedResetExpiryHorizonMs` to 86400000
  (24 hours).
- **Banked resets:** `preferExpiringBankedResets` (default `false`)
  opts in to preferring already-eligible models inside a category while their
  provider holds an unambiguously applicable banked reset (`kind: "model"`
  matching `modelID` or `providerID/modelID`, or `kind: "general"` scoped to the
  provider's own model family on multi-family sources — `antigravity`'s own
  family is always `gemini` regardless of which windows the snapshot currently
  reports — source-wide on single-/no-family sources, and fail-closed on unknown
  multi-family sources) with `count > 0` on a fresh usage observation. Quota
  pace and distance to expiry do not matter, so the reset gets used as early as
  possible; `bankedResetExpiryHorizonMs` only affects expiry notices. Soonest
  expiry goes first, and a reset with no known expiry goes after those. See
  [When a reset takes priority](docs/PROVIDER_STRATEGY.md#when-a-reset-takes-priority).
  Promoted models
  rank ahead of the category strategy's normal order on all strategies: on
  `weighted-pace`, `weighted-priority`, and `window-protection` (where
  `providerPriority` is only a tie-break) they rank ahead of the
  weighted/protected order; on `in-order`, `reset-soonest`, `pace`, and default
  categories they rank ahead of `providerPriority`, which still outranks the
  rest. An active one-hour category-sticky model stays first (it yields only
  once the sticky window lapses), and with no model promoted the order matches
  flag-off. `kind: "weekly"` also qualifies, scoped like `general`, but only on
  the `codex` and `claude-agent` sources (declared weekly by the user; not
  verified by this repo). That scope fails closed when either source reports two
  or more window families. `weekly` on any other source is
  ignored because its kind-to-window mapping is unverified. `kind: "session"`
  refers to the 5-hour window only and is ignored by routing on every source; it
  still shows on the dashboard and in history. Eligibility, cooldowns, blocking, group
  scores, pins, and plan slot order are unchanged, and Quartermaster never
  spends a reset. The local page labels promoted models **reset priority**.
- **Banked reset history:** Quota lists when resets were earned, used (or
  removed) or expired, kept for 180 days (up to 500 events per source). A used reset can
  show the [value recorded per window](web/README.md#value-per-banked-reset).
- **Allowances and budgets:** `goAllowanceTier` (`go`, `go-plus` or `go-teams`;
  unset by default) and `planAllowances` (`providerID/modelID` to monthly
  dollars, overriding the catalog) feed only Quota → Efficiency, never routing.
  `tokenRates` sets your own per-million prices and `budgets` defines advisory or
  strict limits; see [token budgets](docs/TOKEN_BUDGETS.md).
- **Preferred providers:** `providerPriority` lists provider IDs, most preferred
  first (default `[]`). Inside `in-order`, `reset-soonest`, and `pace`
  categories it moves listed providers ahead of other models, whereas inside
  `weighted-pace`, `weighted-priority`, and `window-protection` categories it
  acts as a tie-breaker (ahead of `pick.path`) so quota and weight signals still
  govern selection. An entry may be `providerID:family` (such as
  `antigravity:gemini`) to rank one model family. Plan slot order, eligibility,
  and cooldowns are unchanged, and an empty list changes nothing.
- **Shared rate limits:** `sharedRateLimits` lists groups of fully qualified
  model IDs that share one limit bucket. A temporary rate limit or confirmed
  quota error on any member cools the whole group for `providerCooldownMs`.
  OpenCode Zen reports that shared free-tier bucket as quota. Outages and a
  later success stay on their own model or provider. A model can belong to
  only one group.
- **Provider-stated rate limits:** when a provider states when its limit
  resets (`retry-after`, `x-ratelimit-reset*`), that time extends the
  cooldown, and `providerCooldownMs` stays the floor: a stated reset can make
  a cooldown longer, never shorter. The hint is read from responses the host
  already received, so it costs no request and no tokens. Without
  `probeRateLimits` Quartermaster never polls a provider to ask whether it is
  still rate limited, because a probe against an exhausted bucket spends that
  bucket's request quota. The stated state is reported as `providerRateLimits`
  in the session diagnostics.
- **Recovery probes:** `probeRateLimits` lists fully qualified model IDs
  (`providerID/modelID`, optional `variant`) for which Quartermaster may
  actively check whether the limit cleared. The feature is off by default and
  the list is the safeguard: a probe spends one real provider request slot and
  a tiny completion, so enable it only where that is acceptable, such as a
  free tier. `probeIntervalMs` (default 300000) is the base interval; the
  interval doubles per failed probe and is capped at `probeMaxBackoffMs`
  (default 1800000). With the defaults the gaps between probes of a still
  limited bucket are 5, 10, 20 and then 30 minutes, and 30 minutes after
  that: a shared free-tier bucket can stay capped for hours, so the cap is
  deliberately long. The trade-off is honest: a longer cap means the recovery
  of a bucket can go unnoticed for up to the cap, so lower
  `probeMaxBackoffMs` if you want the model back sooner. It is the
  poll cadence, not the skip window: the first probe of a bucket waits for the
  model's own cooldown floor to expire, later probes follow the backoff. A
  probe is only sent when no provider reset time lands within one backoff
  window, when no primary request is running, and at most once per shared
  bucket. A successful probe
  clears the cooldown of that model and of its shared group; a probe that is
  still limited changes nothing, because a probe measures a bucket instead of
  being a user request: only a failed request may create or extend a cooldown,
  so a model is not kept out twice for the same incident. Any other failure
  changes nothing. A probe is a separate one-shot generation through the host:
  it never replays, resends or re-issues a user turn. It is sent by the host,
  because the free tier rejects callers outside OpenCode. The host creates no
  session for it and stores no chat: the call carries no session id and the
  attribution id the host sends in `x-opencode-session` is never registered, so
  there is nothing to remove afterwards. The host fires no session hook for a
  session-free generation, so Quartermaster never sees or routes a probe. A
  probe is one request: against a loopback provider reproducing the OpenCode
  Zen free-tier 429 body, a real 2.0.31 host made exactly one provider request
  and failed fast without retrying. A 429 that carries the limit state instead
  (`retry-after`, `x-ratelimit-remaining-requests: 0`) is retried by the host on
  its own delay, so that shape can spend several request slots of the bucket:
  raise `probeIntervalMs` for it. Repeated probing while a bucket is over the cap
  never extends a penalty window, because a probe does not extend a cooldown;
  the backoff and the opt-in list still protect the bucket's request quota. The
  probe state is reported as `rateLimitProbes` in the
  session diagnostics.
- **Exclusive models:** `exclusiveModels` lists fully qualified model IDs.
  Automatic selection skips busy models. All primary requests using a listed
  model acquire its lease, including manual/unbound requests; auxiliary
  compaction/title/generate requests are not gated. Leases belong to one plugin
  instance, not multiple projects/processes. Automatic reservations span the
  turn; abandoned leases expire after 15 minutes without renewal.

Eligibility refreshes at prompt admission, selection/explanation, and safe retry
selection—not on every dispatch. Quota reads use cached
`opencode-usage.status({})`; when any authenticated snapshot source is stale, Quartermaster
makes one plugin-wide `refresh: true` call with its own
ten-second budget, and keeps whichever observation is newer per source. Apart
from that, provider polling happens only through an enabled recovery probe for a
listed model.

The public `select({ agent, workType? })` RPC uses a known work-type binding
before the agent binding; an unknown alias falls back to the agent binding.
Without either binding it returns `no-plan`. An eligible agent pin is considered
before the chosen plan's candidates. The RPC recommends a model; it does not
accept an explicit model override or switch a session. Quartermaster never
infers work type from prompt text.

Bound agents use Quartermaster automatic routing by default. In OpenCode's stock TUI, use `/qm-manual` before a deliberate model/variant change to leave that session's choices to the host; use `/qm-auto` to resume Quartermaster routing. Stock host hooks do not expose reliable provenance for same-model re-selection, so the default may replace an inherited or pre-first-prompt model/variant choice. The prompt hook awaits any needed model switch before admission and rejects the prompt if no eligible model can be selected or the switch fails.

Pins are validated against the agent's configured plan and enabled model registry when loaded or set. They persist under a project-scoped plugin-storage key and are revalidated after project-option adoption and registry refresh. The legacy shared key is used only when no project identity is available; its values are not imported into project namespaces. A pin changes the next selection, not an active turn. Selection explanations expose stable reason codes and per-candidate skip reasons.

An agent pin is a preference within automatic routing, not a session opt-out.
Use `/qm-manual` when the host should control the session's model instead.

### Hide project directories from local usage reports

In **Settings → Ignored project directories**, enter one absolute
directory per line, then **Apply changes**. The `ignoredProjectDirectories`
option defaults to `[]`. Each entry matches that directory and its descendants,
not similarly named siblings. Windows drive/UNC paths ignore case; POSIX paths
match case. Globs, relative paths and filesystem roots are not accepted.

This is a reversible local-UI report filter, including Sessions. Collection and
stored history continue; removing an entry restores visibility. Budgets,
routing and error counts are unchanged. Direct report RPC callers retain their
existing caller-supplied project view. Only projects currently listed by the
host can be matched; use their canonical directory spelling (no symlink
resolution). User ignores never change the projects retained by the
`pruneUnlisted` RPC.
If settings cannot be read, user exclusions are not applied.

### Direct-call module profiles

The optional `modules` map defines independent profiles for third-party plugins
that call models outside OpenCode's chat hooks. A module is configuration, not
executable code or a provider client. Example `quartermaster.jsonc`:

```json
{
  "modules": {
    "opr-jev": {
      "cooldownMs": 300000,
      "models": [
        { "id": "opencode/jev-1.13-free", "cooldownMs": 900000 },
        "opencode/jev-1.13"
      ]
    }
  }
}
```

Each profile requires a nonempty, ordered `models` list of strings or
`{ id, variant?, cooldownMs? }` objects. Module names must be nonempty without
surrounding whitespace; provider/model candidates must be unique within a
module, even across variants. Model IDs may contain `/`.

Cooldowns are positive safe-integer milliseconds: entry `cooldownMs` overrides
module `cooldownMs`, then `providerCooldownMs` (default 300000). This is time
**out of rotation**, not an HTTP request timeout; the consumer owns its request
deadline. Omitting `modules` or using `{}` leaves native routing unchanged.
Native plan entries still accept only `id` and optional `variant`.

Only the declared models are candidates for that module. They may be absent
from the host chat registry; declaring them does not register native models,
bind agents, verify credentials/health/quota, or authorize paid use. The consumer
must enforce its own trusted configuration and model allowlist.

Profile validation, persisted module cooldowns and ordered recommendations are
implemented. With profiles configured, `quartermaster.status({})`
includes a `modules` map with current selections and cooldown reasons/deadlines.
Recommendations do not call providers. Health stays unknown. Unmapped models,
including Jev, and models listed in `quotaExemptModels` stay cooldown-only with
unknown quota. A Jev-only module does not request usage. Mapped Codex, Cursor,
and Go providers in `usageSources` also need fresh available usage; limited,
stale, missing, or failed usage skips that model. Usage recovery does not clear
a cooldown. After a cooldown expires, the earlier eligible candidate wins again.

Modules-only startup needs no native plans, agent bindings, chat catalog entry or
session hooks. Module queries/reports adopt effective options; edits retain active
deadlines, while removal durably prunes module-only state. Options that cannot be
resolved are not fatal: the last known good options stay in place, and a read that
never answers is bounded so the caller keeps its own timeout. Use `selectModule` and
`reportModuleCooldown`, or the typed `requestModuleSelection` and
`reportModuleCooldown` helpers from `opencode-quartermaster/rpc`.
Configuration alone starts no cooldown.
Existing `select`/failure-feedback RPCs remain native-routing APIs. See the
[module contract and selection semantics](docs/PLUGIN_INTEGRATION.md#direct-call-module-profiles).

The `opr-jev` profile above is an example name for one direct-call consumer. Quartermaster only recommends a configured model and stores a reported cooldown. It does not contain a Jev client. The permission-reviewer plugin owns the provider call and the allow or deny decision. That route stays off unless its trusted global `permission-reviewer.jsonc` sets `moduleRouting.enabled` to true. Project config, prompts, commands and repository evidence cannot enable it or permit a paid model. Installing Quartermaster does not build or activate that plugin. Mocked reviewer tests are not a live Quartermaster process or real Jev serving. The fail-closed sequence is in the [permission-reviewer example](docs/PLUGIN_INTEGRATION.md#permission-reviewer-example).

### Diagnose the handling runtime

Run `/qm-status` in the chat being diagnosed. It queues a JSON diagnostic with `delivery:"queue"` and `resume:false`, without waking execution or changing the model, ownership, pins, leases or configuration. On stock OpenCode 2.0.25 and 2.0.26 it stays in the pending inbox, not the visible history, until a later normal turn delivers it; it can then become model context. Immediate in-chat display without inference is not supported by this command API. For immediate output without queuing anything, call the read-only `quartermaster.diagnoseSession({ sessionID })` RPC through the actual receiving server's authenticated, project-scoped `/api/rpc/quartermaster/diagnoseSession` endpoint with `{ "input": { "sessionID": "ses_..." } }`.

Both paths report the loaded plugin version, host-reported app version, local process ID and per-load plugin-instance ID, project/location, binding/plan, automatic/manual/unbound mode, authoritative session model/variant, cached recommendation and skip reasons. Missing metadata is unknown; matching session IDs across servers is not runtime identity. A known project mismatch hides the other session's agent/model and reports `scope:"mismatch"` unless the session reports the same directory, which the host may re-key and is reported as `scope:"confirmed-directory"`; missing project identity reports `scope:"unknown"`, not confirmed ownership.

Availability is the active router's cached snapshot, not a forced refresh or configuration reread. Snapshot age, refresh interval, health-cache duration and available quota timestamps are shown. Quota `unconfigured` means no source mapping; `local-offline` means a configured health probe failed; `not-in-registry` means a candidate is not enabled. Recommendations do not switch models or guarantee a send. Primary evidence is only a `model.request` hook observation since this instance loaded, not an HTTP-send/success claim; auxiliary requests are excluded. Session and ownership reads are bounded; unknown reads do not expose raw errors or credentials.

If the command is absent, inspect the actual receiving server's project-scoped
`/api/plugin` and `/api/command` through normal host authentication. Check plugin
loading, effective project options and server version; a separate CLI server is
not OpenChamber-runtime proof. Startup-fixed options may need an authorized
restart. Do not recover credentials or bypass authentication. A queued command
response is not proof that a client displayed it immediately.

## Cross-plugin API

Import the versioned RPC contract from the `opencode-quartermaster/rpc` package subpath and call it from another V2 plugin:

```ts
import { QUARTERMASTER_RPC, requestReport, requestSelection } from "opencode-quartermaster/rpc"

const selection = await requestSelection(ctx, { agent: "reviewer", workType: "review" })
// `selected`, `no-plan`, `no-eligible`, or safe `unavailable` fallback
const status = await ctx.rpc(QUARTERMASTER_RPC).status({})
const report = await requestReport(ctx, { since: Date.now() - 86_400_000, limit: 50 })
```

RPC responses carry `apiVersion: 1`; selection returns the model reference and structured selected/skipped reason codes. `requestPlanSelection(ctx, { plan })` evaluates a named plan without an agent binding or a session, after refreshing the enabled model list and cached usage. `requestSelection(ctx, { agent, workType? })` still uses the agent binding, work type, and pin. Both return the provider, model, optional variant, and skip reasons. The caller applies that model itself; Quartermaster does not switch the session or start inference. The API also exposes `explain`, `pin`, `unpin`, `reportFailure`, and `reportSuccess`. Invalid inputs and unavailable routing have typed errors. Status contains sanitized usage windows and reset metadata, never upstream error text or credentials. `select` only recommends a model; it does not switch an active session model. Consumers should handle `unavailable` by keeping their host-selected model.

Direct-call modules use the same subpath. `requestModuleSelection` and `reportModuleCooldown` recommend and remember cooldowns; they do not call a provider or decide allow or deny. See the [module contract](docs/PLUGIN_INTEGRATION.md#direct-call-module-profiles).

`requestReport` reads bounded usage, budget, and observed retry-error summaries for the plugin's active project context. It never accepts caller-supplied ownership; requesting another project returns `unsupported` because this plugin API exposes no caller identity/authorization mechanism. Reports label unknown attribution and incomplete live-event coverage. `refresh` bypasses report reuse but can reuse cached token rows; it does not poll providers or replay events. See [telemetry reporting limits](docs/TOKEN_TELEMETRY.md).

### Quota observation archive

`quotaHistory` reads the archive separately from the lightweight `status` snapshot.
It records each distinct fresh reading for configured quota sources, including
usage percentage, reported reset metadata, observed cycle-boundary hints, and the
forecast generated with that reading. Cached timestamps are not new readings;
later forecasts do not replace older ones. Unknown resets stay unknown, and a
moving rolling-window deadline alone is not counted as a new cycle. An observed
boundary also freezes one closed-window row with the last valid estimate and its
observation clock; that row is never rewritten. Its `lastPercent` is the last
reading before the boundary, which can be hours old; `unobservedMs` on a queried
row is the upper bound of the time that reading does not cover. A failed provider
poll keeps the recent forecast trend; a sign-out drops it.

Raw readings and forecasts remain individually available for 90 days. Older
points fold into a cumulative summary per source and window: observation and
boundary counts, percentage extrema, forecast-status counts, and rate/forecast
lead-time statistics. Those summaries survive indefinitely, but cannot recreate
an old time series or answer a date-filtered query. Maintenance runs on archive
activity, including reads; no provider requests are added. Forecasting still uses
only the separate recent one-hour trend, not the archive.

```ts
const archive = ctx.rpc(QUARTERMASTER_RPC)
const catalog = await archive.quotaHistory({})
// Continue catalog pages with catalogCursor: catalog.nextCatalogCursor when non-null.
const page = await archive.quotaHistory({
  sourceID: "codex", windowName: "primary_5h", limit: 200,
})
// Continue the same series/range with cursor: page.nextCursor when non-null.
const saved = await archive.quotaHistory({
  kind: "windows", sourceID: "codex", windowName: "primary_5h", limit: 20,
})
```

Catalog pages list source/window pairs without raw points; series pages return
points without repeating the catalog. Use the catalog's actual `sourceID` and
`windowName` together when requesting points. `from` and `to` are inclusive epoch-millisecond bounds for raw points
only; cumulative totals are explicitly unfiltered. A point page contains at most
1,000 observations (200 by default), ordered by observation time. This API is
data for future plots, not a chart; collection starts with observed readings and
does not backfill times when Quartermaster was not running.

`kind: "windows"` returns saved closed windows for exactly one source and window,
ordered by `lastObservedAt` with a strictly-after timestamp cursor; here `from`,
`to` and `cursor` all apply to `lastObservedAt`. Such a page has no raw points,
no cumulative row and no catalog, and it never folds or deletes anything. Closed
rows are bounded to 365 days and 1000 per series; they are pruned during
retention maintenance on record and points reads, never on a `kind: "windows"`
read. Metadata reports `closedRetention: "bounded"` with
`closedWindowRetentionMs` and `maxClosedWindowsPerSeries`. The raw diagnostic
points remain on the 90-day fold. Each row carries observed boundary evidence, `nextObservedAt` and
the optional `instanceAnchorAt` (the first durable observation of that cycle,
never a claimed provider start). `finalEstimate` is the full frozen
API-equivalent value; only its `projectedFullUSD` is an amount, and an
unavailable window is a row with no usable amount and a truthful reason
(`finalEstimateReason`, or `finalEstimate.reason`), never zero and never the
observed subtotal or a maxed snapshot.

### Usage API equivalents

Usage shows recorded API equivalents by model, provider, agent, and project,
including whole-range totals rather than sums of the visible table page.
Existing host-reported costs remain separate. New token records freeze their model's available
API price table when first saved, including context tiers and known cache rates.
Later price changes do not reprice those steps; revised token counts reuse the
same frozen rates. Prices are the cached catalog rates available at recording,
not a guarantee of the provider's exact historical billing rate.

Records without a saved price remain historically unknown: today's rates are
never backfilled as their original price. Missing prices, cache rates, and
partial counters remain explicit coverage gaps, not known zero-dollar usage.
This can reduce a previously displayed current-price comparison.

Raw steps are kept for 90 days. As they expire, their recorded API value and
coverage fold into permanent per-model cumulative totals. **All** includes both
retained and older totals and shows each subtotal separately; dated ranges use
only retained steps because cumulative history cannot be date-filtered. Frozen
quota-window values are separate and are not added to Usage totals.

The Plugins tab prices self-reported direct calls separately, with its own total.
New direct calls also freeze prices on first save and preserve their cumulative
value after 90 days; older calls without saved prices remain unknown. These calls
are not added to host provider, agent, or project totals, so they are not counted
twice. Plugin reports remain unverified.

Folding uses a recoverable journal and durable event-ID markers to prevent
interrupted writes or replayed events from double-counting. The markers contain
no event contents. Fold tombstones are retained for 90 days (capped at 50,000),
and retired per-session lifetime rows compact after 90 days into aggregate rows
without a session ID. This assumes one active ledger writer per storage domain.

There is no quota forecast warm-up for recorded Usage values. They are API-price
equivalents, not bills; configured estimates, host-reported amounts, and budget
decisions are unchanged. Older offline reports without recorded-price fields
show them as unavailable.

### API-equivalent quota value

Quota → Estimates shows measured API-equivalent spend per quota window: the
dollars of priced token telemetry actually observed over that window's own span.
A closed window is summed from the ledger between its first durable observation
(`instanceAnchorAt`) and its last observation, so it survives restarts and
re-anchors. An open window adds the current tracking span to dollars carried
across re-anchors; when a restart loses that carry, the pane reports the amount
since the current span's first observation and marks it a lower bound. Records
for providers not mapped to the window's source, and quota-exempt models, are
excluded; pricing uses the same configured-rates-then-catalog rules as live
values. Missing prices, unknown cache rates, or partial records also make the
amount a lower bound, never zero. The full-allowance projection, `known USD × 100 / observed
percentage-point increase`, is still recorded and shown in the expanded body,
labelled as a projection; it is not the headline and is never accumulated.
Observed subtotals and maxed snapshots remain coverage metadata, never chart
values, and are never added together.
Projection requires a span and an increase: 15 minutes and one point for short
windows, five minutes and half a point for `weekly`, `monthly`, `7d` and `30d`
windows, plus priced work and no known pricing, token-count, cache-price, or
attribution gaps. A lower percentage counts as a reset only when it drops by two
points or a known reset deadline passes, so integer rounding and a rolling window
ageing out keep the current span instead of restarting it. Exact
configured USD token rates take precedence over catalog prices for quota
valuation. Quota valuation and Usage's first-write price snapshots share the API
price catalog at
`https://models.dev/api.json`: an OpenAI model matches the `openai` entry with
the same ID. Claude Agent's rolling `opus`, `sonnet`, `haiku`, and `fable` aliases
follow the newest stable version of their family in the API price catalog,
even if the host's display name still names an older version. Explicitly
versioned Claude models keep exact matches. A known newest version with missing
or ambiguous prices stays unpriced rather than borrowing an older version's
rate. Host-catalog counterparts provide a fallback when no fetched family data
is available; a direct positive host price always wins. No dollar rates are
hardcoded, and alias upgrades never change prices already frozen on Usage records.

The plugin makes one plain `GET` to that URL (5-second timeout, 10 MB cap, no
headers, query, or project, usage, or account data), caches the result for 6
hours, keeps the last good copy for up to 7 days if it fails, and retries a
failure no more than every 10 minutes. It never delays startup or routing: the
first valuation uses the fallback until the fetch lands. Saving the price on a
Usage record is the exception, because that price is kept for good: the save
waits for a due fetch (at most 5 seconds) and uses the fallback only if it
fails. Set `"fetchApiPrices": false` to disable the request entirely. Context
tiers and cache rates apply; cache-write durations cannot be distinguished, so these remain
approximate equivalents. These values are not provider bills or published
allowance budgets. Overlapping windows include the same work: do not
sum them.

Tracking begins at the first fresh reading after startup, using newly persisted
token records only; it does not reprice old history. A source/window cycle is
identified by its first durable observation (`instanceAnchorAt`), an observation
time and never a claimed provider start; it changes only when a closure is
observed. Catalog-price changes start a new tracking span rather than rewriting
earlier values. Restarts, observation gaps longer than 15 minutes, invalid
readings, pricing/mapping changes, or overflow of the 10,000-record memory buffer
start a new tracking span. A restarted process re-displays a value saved for the
same fresh observation clock without repricing and without resuming aggregation;
the next newer clock reanchors conservatively with a `restarted` reason. The
token buffer is never backfilled after a restart.

A window closes when a fresh observation shows a percentage drop or crosses the
previously reported reset deadline; the exact end falls between the two
observations and is not invented. Reaching 100% or being rate-limited alone does
not close it. Readers of one account can disagree for minutes, so a drop from a
reset deadline that did not move forward by more than an hour closes only on a
second low reading at least 10 minutes after the first. Only a reading that is
less than 2 points below the last recorded one cancels that wait; a crossed
deadline, or one more than an hour later, closes the window at once. A reading
from a cycle with an earlier deadline is ignored while the newer one is being
read. Stored closes that are recognisably such repeats stay stored but are not
listed. At the close the ledger is summed for the window's measured spend,
and the last valid pre-boundary projection is saved with its original
observation clock. A window without a projection is saved as unavailable with its
reason, never as zero and never with the subtotal or a maxed snapshot. Saving
freezes the dollars: later records, deletions, price changes and alias upgrades
do not reprice a closed window, and work in the uncertain boundary gap stays
unallocated. Closed windows are kept for up to 365 days and 1000 per series, not just 90 days
(pruned during retention maintenance on record and points reads, never on
`kind: "windows"` reads); raw observations still fold after 90 days. `quotaHistory` serves both families
with `kind: "points" | "windows"` (windows need one `sourceID` and `windowName`),
uses ascending `lastObservedAt` timestamp cursors for windows, and marks the
closed history as bounded in its metadata (`closedRetention: "bounded"`,
`closedWindowRetentionMs`, `maxClosedWindowsPerSeries`). Older cumulative USD totals add
only closed reset segments' known subtotals and remain marked incomplete; maxed
snapshots and full-allowance projections are non-additive statistics. Overlapping
windows cover the same work, so never add their estimates. Valuation never
changes routing or requests inference.

## Native routing boundaries

Quartermaster preloads the enabled registry and availability before OpenCode's
synchronous agent transform. It edits only the model field, retaining prompts,
permissions and other settings. Registry/availability changes refresh the agent
catalog for later assignments, not an active response.

OpenCode keeps a session's selected model separate from its agent. At an idle prompt boundary, Quartermaster selects from a bound agent's current plan, awaits `switchModel` if needed, and confirms the authoritative selection before admission. An out-of-plan default or changed model/variant does not imply a manual opt-out. `/qm-manual` preserves host choices at admission and retry selection until `/qm-auto` resumes; the opt-out is scoped to the stored project/session/agent and survives plugin reload. Agent changes and session deletion clear old ownership. Failed ownership reads, no eligible model or an unconfirmed switch reject automatic admission and release reservations.

Quartermaster does not switch an active primary response for queued/steered input or spend inference to choose a route. Automatically owned bound primary requests recheck ownership, plan membership and availability in `model.request`, before acquiring an exclusive request lease or sending. A stale/ineligible captured model is rejected and its reservation released; no model or HTTP request is rewritten. Manual opt-outs, unbound agents and auxiliary requests bypass this safety guard. Health uses the existing five-second cache and usage remains cached, so this is not continuous availability monitoring. Execution-boundary reselection remains unsupported on stock OpenCode 2.0.26: after rejection, send again when idle to select a fallback. The prompt hook runs at enqueue; execution hooks cannot replace the captured model. Configured subagents receive the agent transform, but direct generation/custom reviewer paths are not automatically covered by an agent name. Transforms replay in registration order: later transforms may override Quartermaster. Load it after model transforms it should take precedence over.

Safe, correlated primary failures can select a remaining eligible backup during a host-approved native retry and create a scoped outage/rate-limit cooldown. Quartermaster does not create another retry loop or change the host's retry approval/delay. Auth, confirmed quota, cancellation and generic errors do not create outage cooldowns or select a backup. Other owned outcomes can use the reportFailure/reportSuccess RPCs. Cooldowns persist; recovery affects a later automatic admission, never an idle session or active response. Availability refresh reads cached usage and configured loopback health, not provider APIs.

### Managed-host verification limits

**Queued-input limitation:** stock OpenCode 2.0.26 does not support transparent
reselection when queued input begins execution. It can retain a still-eligible
captured model; an ineligible automatic selection is rejected before sending
and must be resent when idle. Queue safety is not queue reselection.

With explicit authorization and `OPENCODE_PERMISSION_REVIEWER_HOST_URL` pointing at the actual loopback receiving server, run `node scripts/verify-managed-host-boundaries.mjs` for queued/tool-child checks, append `--ownership-only` for ownership/child idle-turn/cancellation checks, or `--failed-switch-only` for injected failure/cleanup. `--case=ownership`, `--case=cancellation` or `--case=toolChild` narrows the ownership run. These use the normal authenticated CLI, create disposable project sessions, write `boundary-proof.json` in the printed project directory, and stop their own fake provider. The default run currently exits nonzero for the known queue failure; it is a regression check, not a passing support claim.

Append `--lifecycle-only` for backed-up scoped reload, deletion and two-project instance-isolation checks. It evicts only its disposable location through stock `/api/debug/location`, not every loaded location. Confirm account mappings yourself: `openai -> codex` applies to a Codex OAuth account, not an arbitrary OpenAI API-key account.

Keep one Quartermaster entry per document; ambiguous duplicates fail closed. Higher-priority registrations replace the whole lower-priority settings file, not individual keys. Global, ancestor, and pathless winners are readable and not writable. A pathless winner has no sibling file, so its settings are empty. Only a winning registration inside the project can be written, and the writer rewrites that `quartermaster.jsonc` without changing the OpenCode config. The project-options reader uses the receiving server's ordered native documents, including ancestor/global layers, when exact-server provenance is available. Inherited and inline winners are read-only; unavailable provenance refuses editing without guessing files or starting another server. See the [options RPC contract](docs/PLUGIN_INTEGRATION.md#configuration-editing-capability) for discovery and JSONC boundaries. Back up config before authorized changes. The stock config watcher can reload other locations after a global edit; a scoped disposable-location eviction is preferable for fixture-only reloads. Auxiliary reviewer config is startup-read and needs an authorized runtime reload.

The queued-input limit comes from [stock v2.0.26](https://github.com/anomalyco/opencode/tree/9b4ec5714d481559990db0a816d5dec19541a814):
`packages/core/src/session/runner/llm.ts` resolves the model before promoting
queued input. Transparent reselection needs a supported host selection hook at
execution, not event races, retry-after-send or HTTP rewriting.

## Dynamic test agent

The deny-all-tools `qm-test` primary agent, `quartermaster-test` subagent and
isolated host config are in [`examples/test-agent`](examples/test-agent/README.md).
Build the checkout first and replace example model IDs with enabled models.
From that directory, `opencode api get /api/agent` inspects catalog assignments
without inference. Running either agent uses inference; catalog labels and
model replies alone do not prove which provider served a request.

`npm test` exercises synthetic assignments (primary → backup → recovered primary), automatic replacement of host defaults/variants, explicit manual opt-out, failed admission and ownership isolation. These fixtures do not modify live host state. After `npm run build`, run `node scripts/verify-admission-host-contract.mjs` for the private loopback admission fixture. It accepts the installed OpenCode 2.0.25, 2.0.26, 2.0.27, or 2.6.7 binary and records that version. It verifies automatic primary and child routing, later idle turns, unbound-to-bound agent changes, manual preservation and resume, unbound pass-through, and no-eligible rejection. This is not actual OpenChamber-managed request evidence or proof of queued execution ordering. Quota-aware refresh is implemented, but no live quota-driven recovery cycle is claimed; do not exhaust real quotas to test it.
