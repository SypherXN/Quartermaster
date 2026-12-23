# Token telemetry contract

This defines Quartermaster's metadata ledger, live event collectors, and
project-scoped V2 reporting method. It is not a claim of complete provider
billing or complete event capture.

## Verified host contract

The manifest and lockfile pin `@opencode/plugin` and `@opencode/client` to
**2.5.1** (`@opencode/schema` resolves to the same). This is the locked schema,
not a runtime host version gate; reverify upgrades. Each token record's
`hostContractVersion` is the fixed label `2.0.18`, the OpenCode tag
[`v2.0.18`](https://github.com/anomalyco/opencode/tree/v2.0.18) whose sources
are referenced here:

- [`session-event.ts`](https://github.com/anomalyco/opencode/blob/v2.0.18/packages/schema/src/session-event.ts)
  defines step, retry, and compaction events.
- [`event.ts`](https://github.com/anomalyco/opencode/blob/v2.0.18/packages/schema/src/event.ts)
  defines the V2 envelope (ID, creation time, type, optional durable sequence,
  location, and data).
- [`session-message.ts`](https://github.com/anomalyco/opencode/blob/v2.0.18/packages/schema/src/session-message.ts)
  and [`session.ts`](https://github.com/anomalyco/opencode/blob/v2.0.18/packages/schema/src/session.ts)
  define assistant-message and session metadata.
- [`event.ts` server handler](https://github.com/anomalyco/opencode/blob/v2.0.18/packages/server/src/handlers/event.ts)
  exposes the event subscription as SSE; the endpoint contract is defined by
  [`groups/event.ts`](https://github.com/anomalyco/opencode/blob/v2.0.18/packages/protocol/src/groups/event.ts).

The plugin API is `Context.event.subscribe(): AsyncIterable<V2Event>`. In this
schema, `created` is the event timestamp in milliseconds. `session.step.ended`
contains `assistantMessageID`, `sessionID`, and all five token counts: input,
output, reasoning, cache read, and cache write. `session.step.failed` may have
the same token object, but it is optional. Explicit zero is reported usage;
absent or incomplete counts are **missing**, never zero-filled.

## Projection rules

`src/telemetry/types.ts` projects only terminal step events into a whitelisted
record. Stable identity is the host event ID; repeated delivery within one
batch yields one record. Different step IDs remain separate even when they
share a message ID. The ledger below keeps one row per host event ID across
plugin restarts, within its retention limits.

- Count a complete step token object once. Failed steps without counts remain
  `counts: null` and `usageStatus: "missing"`.
- Ignore streamed events, retry markers, message updates, and session
  aggregates for token accounting. A retry marker is not a provider response.
  `session.step.started` supplies the step model and dispatch timestamp, but
  never becomes a usage row.
- Keep `session.compaction.ended` and `session.compaction.failed` out of step
  records. Their own token object is stored in a separate compaction ledger and
  grouped by the model on that event. Those tokens are not added to observed
  session totals, cost, or budgets. Only successful compactions enter call
  totals and the cache-rebuild join; the report counts failures separately.
- Assistant message token snapshots are not the accounting unit: OpenCode
  overwrites the snapshot on each provider step, while one logical message may
  contain multiple steps. Never sum snapshots or deduplicate by message ID.
- Step-ended carries no model reference, but `session.step.started` names the
  model for that same step. `src/telemetry/step-model.ts` keeps the start events
  per assistant message and pairs them in order with the terminal events, so a
  step's provider/model/variant come from its own start event. A retry marker
  clears the abandoned start when the host retries without a terminal. If the start
  was missed, the exact assistant message's own model is a fallback for usage
  only, not timing. A session's last model and configured plans are not
  substituted. The exact assistant message is identified by matching
  `assistantMessageID` to `SessionMessageInfo.id`; it can also supply the agent
  ID. Its content is never kept in the token ledger.
- Provider is a first-class token reporting dimension, not a fallback inferred
  from the model name. Each token record carries `providerID`; it is `null`
  whenever the exact provider for that step cannot be established.
- Events carry session ID, not project or parent IDs. Resolve `projectID` and
  optional `parentID` from `Session.Info`. Its location contains a directory
  and optional workspace ID; the record omits the absolute path. Event location
  is optional and does not replace session metadata.
- The record never copies prompts, content, errors, permissions, provider
  state, snapshots, file lists, credentials, or arbitrary event fields. Only the
  host's own `Money.USD` step cost is kept, as `hostCostUSD`; a missing or
  negative figure is stored as `null`, never zero.
  `opencode-usage.json` quota percentages are not token counts.

`hostContractVersion`, `sourceEvent`, and `hostEventID` identify the contract
and provenance. `usageStatus` distinguishes valid zeros from missing data.

## Local ledger

`src/telemetry/collector.ts` subscribes to the live host event stream and
reconnects after error or EOF with bounded backoff until disposal. A reconnect
starts fresh: no timing or turn correlations bridge the gap. The collector
resolves project and parent IDs from session metadata; when unavailable, an
instance's fallback project or assistant agent cannot replace attribution a
previous delivery already resolved. A child gets its agent from its session
record, not from the invoking agent's assistant message.
Failed storage writes are retried once using the same host event ID. A later
delivery or revised record upserts the row rather than adding token counts.

`src/telemetry/ledger.ts` stores one whitelisted record per host event ID in
the plugin-scoped host KV. The KV is shared across this plugin's project
contexts; each row retains its own project ID, including `null` for unknown,
so a project query filters rather than relabels rows. Rows expire after 90
days, with no row cap, so a 24-hour, 7-day or 30-day report is exact. A row that
passes 90 days is folded into its all-time combination row before deletion.
Pruning is partitioned by project so expired rows in one project never touch
another project's rows.

`src/telemetry/window.ts` keeps one character snapshot per host session, in its
own `quartermaster:window:v1:` keyspace with the same 90-day, 10,000-per-project
limits. It stores only four integer character counts and the observation time:
no text, parts, or file bytes cross into the ledger. A snapshot replaces the
previous one for that session.

The host KV upserts each key atomically, but exposes no multi-key transaction,
compare-and-swap, or cross-instance lock. Distinct host event IDs therefore
write independent rows, and pruning is not a cross-key atomic snapshot. Plugin
instances in the same process serialize `ingest()` per host event ID, and their
retention passes (fold, prune and compaction) take one process-wide maintenance
lock, so two of them cannot fold the same rows at once. Separate processes are
not coordinated at all: fold, prune and compaction there remain unguarded, and
concurrent updates are last-write-wins without a guaranteed revision ordering.
The ledger is internal plugin storage; project reports are exposed only through
the plugin's V2 RPC.

## Served model behind a claude-agent alias

`claude-agent/sonnet` (and `opus`, `haiku`, …) is resolved by Claude Code, and
step events name only the alias. The host's provider does report the concrete
model on every response, as the AI SDK `response-metadata.modelId`, but drops it
before any plugin event. Quartermaster wraps the language model through the
`aisdk` `language` hook and reads that one field; the stream is passed through
unchanged, no extra request is made and no content is read. This depends on two
host request headers, `x-opencode-session-id` and
`x-opencode-claude-agent-kind` (only `primary` calls are observed).

A step stores `servedModel` only when exactly one model was observed for its
session and alias between the step's dispatch and its terminal event. Otherwise
the field is absent, meaning unknown. It is never derived from the catalog,
and historical rows are never backfilled. Live replay enrichment is different:
a second delivery of the same step and model (another plugin instance may have
written first without seeing the step start) fills a missing value and upgrades
an `alias-fallback` or missing price only to a usable `served-model` price. It
never changes a stored value, and a delivery that missed the step start cannot
overwrite the model a start-derived one recorded. Compaction calls
are not observed. A model object the host cached before the plugin loaded is not
wrapped until the OpenCode service restarts.

The frozen `apiPrice` of a claude-agent step records its `basis`:
`served-model` (the served id's own exact price: fetched Anthropic list price,
else the `anthropic/` or `opencode/` catalog row) or `alias-fallback` (the
selected id's price, used when the served id is unknown or unpriced). Token
budgets, configured token rates and quota value estimates still price by the
selected id.

`servedModel` is part of a lifetime row's identity when present, so the split
survives raw-record retention. Downgrading is lossy: an older Quartermaster
build hides lifetime rows that carry `servedModel` (their keys no longer match),
and rejects a pending fold or compaction journal that contains one. The report adds `servedModels` once claude-agent
usage exists: `items` (one per alias and served model, `null` = unknown, with
token counts, `apiCostUSD`, first/last seen and `aliasFallbackRecords`) and
`days` (UTC day buckets from retained raw records only). Archived rows count in
`items` only for an unfiltered report, without first/last seen times.

### Assumed versions for unrecorded usage (provisional)

So that usage with no recorded version is not all unknown,
`report.modelVersions` (including per-version `turnCost`) and
`report.servedModels` (`items` and `days`) report a `sonnet`, `opus` or `haiku`
claude-agent alias with no recorded version under an assumed version. This is a
guess. `fable`, explicit model ids and other providers are never assumed.

- Records and turns completed before 1797954508753, the first recorded version,
  are assumed to be the previous version: `claude-sonnet-5-5`,
  `claude-opus-5-5`, `claude-haiku-5-5`.
- Later ones are assumed to be the version most recently recorded for that alias
  at or before their completion time, taken from all retained raw records
  whatever the report's range or project filter. With no recorded version at or
  before them they stay unknown. Once the records that dated them leave the raw
  window, they can become unknown again.

Archived lifetime rows and legacy daily rollup slices have no record time and
are treated as old. A lifetime row merges its records' counts, so a later
unknown-version record that ages out of the raw window (90 days) is assumed to
be the previous version, even if it was shown as a newer one while retained.

Each affected row carries `assumedVersionRecords`: how many of its `records` are
assumed (0 when all were recorded). Nothing stored is rewritten and pricing,
alias-level `dimensions`, budgets, quota and routing are unaffected, so removing
the rule restores "unknown".

### By-model split (`report.modelVersions`)

`dimensions` keeps its alias-level `provider/model` rows unchanged for every
existing consumer (providers detail, projects, agents, plans, budgets, quota
estimates, the offline snapshot). The additive top-level `modelVersions` block
(`{ total, items }`, unpaginated) carries the same model rows split by the
concrete model that answered, for the By model table. Each item extends the
model `UsageDimension` shape (`dimension: "model"`, `value` is still
`provider/model`, null for unattributed steps) with:

- `providerID`, `modelID`: the selected ids; `modelID` is the alias for
  claude-agent (`sonnet`, `opus`, `haiku`, `fable`).
- `servedModel`: the concrete model for these steps: the recorded one, or the
  assumed one on an assumed row (see above), or `null`.
- `servedModelTracked`: true for claude-agent alias rows, and for every row of
  any other `value` (such as a claude-agent explicit id) that has at least one
  row with a recorded version. On a tracked row `servedModel: null` means the
  version is unknown, not that the row is the model's total. On an untracked row
  the row is the plain model and `servedModel` is not applicable. Rows are sorted
  by observed tokens, then `value`, then `servedModel`.

Every metric is computed per split row from that row's own records and turns:
counts, observed tokens, cache hit rate, host cost, `costs` (configured/catalog
rates), `apiCosts` (frozen per-step prices), `performance` histograms, and
`turnCost`. The split rows of one alias add up to its `dimensions` row for every
additive metric (counts, tokens, host cost, costs, apiCosts coverage). A row
with no priced step keeps its `apiCosts` coverage with `pricedRecords: 0`
instead of hiding its unpriced steps, so the unpriced counts add up too.
Unknown version is its own row; records whose observation failed stay there,
except those reported as an assumed version (see above). Models with no recorded version other than
the claude-agent aliases have `servedModelTracked: false`, so they are not
"unknown".

`turnCost` per version uses the turn ledger's `completion.versions` (written
when at least one step of the turn had a recorded served model, as distinct
`{ model, servedModel }` pairs). A turn counts as mixed when it used several
versions or had a step with no recorded version alongside a recorded one. It is
then `mixedModelTurns` on each of those rows (including the unknown-version
row), exactly like a mixed-model turn, so
version `turns` need not add up to the alias-level `turnCost` (which still
groups by alias only). Turn records written before this field, and turns with no
observed served model, fall back to the unknown-version row. The assumed-version rule applies first (by the turn's completion time), so an assumed and a recorded instance of one version are not mixed. `performance`
samples follow the step's timing model; a timed model that differs from the
accounting model (a replay revision) counts on the unknown-version row, matching
how lifetime rows are folded. Timing is never assumed: those samples carry no
`assumedVersionRecords` marker, and a timing-only row (no records) is never
assumed either. Archived lifetime rows keep their `servedModel`;
legacy daily rollup slices have none and land on the unknown row, unless the
assumed-version rule above applies. A `since`/
`until` report uses only retained rows; lifetime rows appear only when
unfiltered. The offline report cache does not include `modelVersions`.

## Observed model performance

Timing uses only live step evidence in the locked 2.5.1 schema. The dispatch
boundary is `session.step.started.data.started`; latency ends at the envelope
`created` of the first observed nonempty `session.text.delta`. This is observed
time to first visible text (TTFT), not provider-internal first token latency.
Reasoning, empty text, and the replayable full-text event do not count. The
collector retains no delta text. Whole host-reported output tokens divided by
the positive time from dispatch to the provider response-body boundary
(`session.step.streamed`) yield **effective output tok/s**. Tool settlement
after that boundary is excluded, but request startup, queueing, and any
reasoning before or during the body are included, so it is not provider decode
speed. A step with no valid `streamed` boundary (missing, repeated with a
different time, out of order, or at the dispatch instant) contributes no rate;
the full-step wall time is never substituted. A zero-output step's 0 rate is
retained in the stored histogram but excluded from the reported median and sample
count, because it measures no generation and providers that report a turn's
usage on only some steps would otherwise force the median to 0. The rate and
TTFT samples can be missing independently.

Samples require a unique observed start/terminal pair for the same session and
assistant message, ordered epoch-millisecond timestamps, and a terminal finish
of `stop`, `length`, or `tool-calls`. Overlaps, incompatible clocks, and known
failed/retried/interrupted steps do not contribute; an out-of-order or missing
text observation does not erase otherwise valid output rate. In-memory timing
correlation is bounded at 2,000 unresolved and 2,000 settled session/message
pairs. An interrupted or failed execution drops its open steps. A retry marker
drops the open step and skips the next start on that message. When more than
2,000 steps are unresolved, the least recently touched one is evicted and its
message is remembered as lost: a later start there is not timed, because the
evicted step's terminal could still arrive. Eviction costs only those samples,
never the subscription or token collection. A terminal stamped earlier than the
current start or the last settled terminal is treated as stale: it neither pairs
with nor clears the current start. There is no backfill or additional
inference. Timing and its live model identity freeze on the first durable write
that carries them: a same-model replay can fill in missing timing, and no replay
changes stored timing even if usage attribution changes.

Remaining ambiguity: the schema gives no step ID on text, streamed, or terminal
events, so pairing relies on session/message identity and timestamp order. A
leftover terminal from an abandoned step that is stamped after a later start on
the same message cannot be told apart from that start's terminal, and text from
an abandoned step stamped after the new start can count as its text. These
cases are rare and are skipped when detected, not corrected.

Named host model rows (`report.dimensions.items`, `dimension: "model"`) add
`performance` with `medianOutputTokensPerSecond`,
`outputTokensPerSecondSamples`, `medianObservedTtftMs`, `p95ObservedTtftMs`, and
`observedTtftSamples`. Metrics with no samples are `null`, with a sample count
of `0`. This follows the existing provider/model grouping across variants and
included projects. Direct calls, compactions, and historical rows without live
timing produce no samples. If a replay moves all usage for a timed model to
another model, the original model can have samples but no usage records.

The version-1 sparse histogram stores per-step samples in the terminal row and
merges bucket counts into the existing lifetime fold journal and tombstone
flow. All-time reports merge retained and folded counts before selecting
approximate nearest-rank quantiles; time-filtered reports only use retained
rows. Each histogram has up to 177 bins: exact below 16 units (milliseconds
or hundredths of a token/second), eight buckets per doubling thereafter,
and a separate measured-zero bucket. Estimates are bucket lower edges.
Values above 16,777,216 ms or 167,772.16 tok/s (after converting to hundredths)
have no sample. Positive rates that round below one hundredth use the first
positive bucket.

## Observed turn cost

`src/telemetry/turns.ts` and `src/telemetry/collector.ts` observe clean,
single-delivery completed user turns from the live host event stream and attach
an optional `completion` object (`completedAt`, sorted distinct `models[]`,
`steps`, `fullyPriced`, `apiCostUSD`, `hasUnknownModel`) once to the matching
`TurnRecord` on `session.execution.succeeded`. This is an observed-sample
metric, never estimated from step counts or high-water prompt counts. When
reading persisted `TurnRecord`s, a malformed `completion` is dropped while
preserving the underlying delivered turn.

Qualification is fail-closed per session execution (bounded to 2,000 active and
pending sessions in memory):

- Requires an observed `session.execution.started`, exactly one matched `"user"`
  `session.inbox.delivered` (accepting either `execution.started -> delivered`
  or `delivered -> execution.started` ordering, ignoring idempotent redelivery
  of the same `inboxID`), at least one persisted terminal step, zero
  outstanding `session.step.started` starts, and `session.execution.succeeded`.
- Taints an active or pending execution (producing no completion on
  `session.execution.succeeded`) on any second or mid-turn delivery (including
  `steer` deliveries), unmatched or non-user deliveries (`synthetic`,
  `compaction`, `move`, or unseen/evicted enqueues), missing
  `assistantMessageID` on `session.step.started`, failed token-ledger writes,
  or tombstoned/missing post-ingest `TokenLedger.get` reads (`markStepLost`).
- Drops execution state without producing a completion on
  `session.execution.failed`, `session.execution.interrupted`,
  `session.deleted`, LRU eviction past the 2,000-session in-memory cap,
  mid-flight subscribes (steps without an observed `session.execution.started`),
  or plugin restarts. Each distinct `session.step.started` (deduplicated by
  event ID) increments a per-`assistantMessageID` outstanding-start counter,
  and each distinct persisted terminal step (`recordStep`, deduplicated by
  `hostEventID`) decrements it; any remaining non-zero count at
  `session.execution.succeeded` rejects the turn.
- Tool loops and retried steps within the same session execution sum every
  persisted terminal step (`session.step.ended` and `session.step.failed`),
  deduplicated by `hostEventID`, using each step's frozen `apiPrice` snapshot
  via `frozenApiCost` (`input`, `output` plus `reasoning` at the output rate,
  `cacheRead`, and `cacheWrite`; host `session.compaction.ended` events live in
  the separate compaction ledger rather than as token step records). Child sessions (`parentSessionID !== null`)
  run under distinct `sessionID`s and are tracked independently on their own
  `TurnRecord`s; their steps never roll into a parent turn's cost.
- A turn is `fullyPriced: true` only when every step has an attributed
  `providerID/modelID` and a complete frozen API price with no unpriced,
  partial, missing-usage, or unpriced-cache records. Otherwise `fullyPriced` is
  `false` and `apiCostUSD` is `null`.

Named host model rows (`report.dimensions.items`, `dimension: "model"`) expose
`turnCost` aggregated over **root turns only** (`parentSessionID === null`),
filtered by non-excluded projects and `inRange(completion.completedAt, query)`
(inclusive window on `completion.completedAt`, not `deliveredAt`). Child-session
turns are excluded from `turnCost`, and a root turn's cost excludes any
spawned subagent/child-session cost:

- `basis`: `"observed-completed-turns-frozen-api-price"`
- `scope`: `"root-steps-only"`; this is not the cost of the turn's session tree.
- `turns`: confirmed single-model completed root turns attributed to this model
  (`pricedTurns + unpricedTurns`)
- `avgUsd`, `minUsd`, `maxUsd`: mean, min, and max frozen API-equivalent USD
  across `pricedTurns` (`null` when `pricedTurns === 0`)
- `pricedTurns`: single-model completed root turns whose steps were all fully
  priced
- `unpricedTurns`: single-model completed root turns excluded from
  `avgUsd`/`minUsd`/`maxUsd` because at least one step was unpriced, partial,
  missing usage, or had unpriced cache tokens
- `mixedModelTurns`: completed root turns spanning more than one model (or
  combining this model with an unattributed-model step, `hasUnknownModel: true`)
  that included this model; counted on each participating named model and
  excluded from `turns` and `avgUsd`/`minUsd`/`maxUsd`

Provider rows and unattributed (`value: null`) model rows omit `turnCost`.
Turns are retained in `TurnLedger` for 90 days and up to 10,000 per project and
are never folded into lifetime rollups, so both all-time and windowed
`turnCost` samples are bounded by that retention window and cap.

## Provider error observations

`src/telemetry/errors.ts` observes OpenCode's V2 [`session.retry` hook](https://opencode.ai/v2/docs/build/plugins/effect)
(the locked `@opencode/plugin` session-hook contract). The hook exposes the exact
attempt's session, provider/model, attempt number, error status/type/message,
and retry decision. Quartermaster does not modify that decision. It stores
`Date.now()` as `observedAt` because the hook supplies no event timestamp. It
stores provider/model, attempt, HTTP status, a classification derived from that status alone,
session project ID only when exact `Session.Info` lookup succeeds, source, and
a locally generated ID. It does not store the error type/message, session ID,
prompt, response body, credentials, or permission data. Failed lookups and
legacy rows remain unattributed (`projectID: null`) and are excluded from
project reports.

HTTP 429 is classified as `rate-limit`; other 4xx statuses as `request-error`,
5xx as `provider-error`, and an absent or invalid status, or any status below 400, as `unknown`. Classification reads only that HTTP status, so an error that routing itself treats as a rate limit from its type or message text, with no status present, is stored here as `unknown` with a null status. This is a
best-effort history of failures observed by the retry hook, not a complete
record of all server/provider errors or a substitute for quota status. The hook
has no host event/request ID or durable replay. When multiple listeners in a
process receive the same hook object, they share one row; a later listener can
fill a missing project. The local UUID distinguishes separate observations but
cannot deduplicate a host replay. A failed KV
write is logged without error content and is not retried. The separate error
ledger keeps up to 10,000 rows for 90 days and supports bounded time/provider/
model filtering; it does not change routing cooldown behavior.

## Banked reset history

`src/telemetry/banked-resets.ts` derives a bounded, content-free history of
banked quota resets from the same `opencode-usage` snapshots that feed routing.
For each source it remembers the last seen inventory and appends at most 500
events retained for 180 days in the `quartermaster:banked-reset:v1:` keyspace
(one record per source, no prompt, session, or response content). A source's
first defined `bankedResets` observation is a baseline only and emits no events;
`undefined` never changes state and `[]` means checked with none banked.
A reset is identified by `(kind, model)`; its expiry is metadata, so a changed,
added or dropped expiry date alone is not an event (entries sharing an identity
add their counts and keep the soonest known expiry, plus the count per date).
Earned/used pairs that
differ only in whether an expiry was known, stored for one observation, are
dropped on read. Observations are ordered by the source's `checkedAt`: repeated
or older clocks are ignored. A new identity or count increase is `earned`. A
loss is `expired` for as many resets as had a date at or before the observation
(within a 5-minute clock tolerance) and are no longer listed under it, meaning
only that they were first seen gone after expiry, not that expiry was proven.
Any remaining loss, before expiry or undated, is `used` (used or removed;
Quartermaster cannot tell spent from revoked and never spends resets). Only clean
reads count: a source that is unauthenticated or reports an `error` never
changes state (staleness is not gated), and a `checkedAt` more than 5 minutes
in the future is ignored. Each accepted observation rewrites the source record
with the latest clean window snapshot and observation clock, but `lastCheckedAt`
stays the time of the last inventory (including expiry) or event change, not the
last check. A damaged
stored inventory keeps its events and re-baselines on the next read. Because
`parseBankedResets` drops malformed entries and keeps at most 20, an entry
dropped or truncated upstream can look like a disappearance (`used`). The additive
`bankedResetHistory` field on each dashboard/status source carries
`lastCheckedAt`, `events`, and `totals` (reset counts, not event rows), and is
absent for sources never observed with a defined inventory. On `used` events, two optional fields record the pre-drop fullness of the quota
window(s) the reset would have refreshed (reusing `bankedResetWindows` in
`src/eligibility.ts`: `session` -> `5h`, `weekly` -> `weekly`/`7d` on
`codex`/`claude-agent`, `general` -> `weekly`/`7d` with the same family
scoping, `model` -> that model's family windows, or `7d_overage_included` /
`seven_day_overage_included` on `claude-agent`): `windowValues` is an array of
`{ name, usedPercent, dropped: true }` entries (never collapsed and never
multiplied by `count`), and `windowValuesAt` is the `checkedAt` of the prior
clean, non-stale observation that supplied them. Figures are only recorded when
the window actually fell before its known future `resetsAt` — either directly
on the removal observation (within 15 minutes of the prior reading), or from a
persisted pre-drop reading captured when a window fell by at least 10 points to
`<= 5%` before `resetsAt` while resets were banked and their identities and
counts were unchanged (an expiry-only change does not interrupt tracking, and a
later earned reset keeps a reading already captured;
kept up to 6.5 hours to cover `opencode-usage`'s 6-hour Claude inventory TTL,
expired on rollover, and consumed once on removal; a second qualifying drop
before removal marks that window ambiguous and omits its figure). Timing is the
only link between the drop and the removal, so a figure can still be wrong
(for example, after an account switch or a provider correction). Both fields
are omitted on `earned` and `expired` events, on existing stored events (no
migration), when no drop is corroborated, when the prior reading is
missing/stale/errored or has a null or unparseable `resetsAt`, when the target
window is ambiguous or unidentifiable (including `claude-agent` `general`
resets, whose scope the provider does not state), or when two separate `used` events in one observation claim the same
window. The ledger stores the latest clean window snapshot and pending drops in
the source record, rewritten on every new observation (so a repeated snapshot is
ignored by its observation clock, and `lastCheckedAt` stays the last change
time). Each source's read-diff-write runs under a process-wide per-source lock
shared with the token ledger, so several plugin instances observing one source
cannot double-count a drop, mark it ambiguous, or overwrite another instance's
event. `used` still means only "removed before
expiry"; `dropped: true` corroborates a drop that looked like a reset but does
not prove a spend. Storage failures are swallowed per source and never break
routing or quota observation.

## Reporting RPC

The `report` method and `requestReport` helper use Quartermaster API version 1
on OpenCode V2; this is not the legacy OpenCode V1 API. They return a bounded
project report. The project is always the plugin's active host project context;
the caller cannot supply ownership. Requesting a different `projectID` returns
`unsupported` (`cross-project-authorization-unavailable`). The V2 plugin RPC
context exposes no caller identity that Quartermaster could use to authorize
cross-project access, so no such access is claimed.

The report includes project totals and provider/model/agent breakdown pages (up to
100 items per page, offset capped at 10,000), optional inclusive `since` and
`until` millisecond timestamps, configured budget-window readings, and
timestamped retry-error summaries grouped by classification. Unknown provider
or model is an explicit `null` dimension. Agent attribution uses the exact
assistant message matched by `assistantMessageID` for roots, and session
metadata for known children. A delivered turn with no agent name resolves only
when its session's retained steps, including archived lifetime slices that keep
the session id, name exactly one agent; otherwise it is left out rather than
guessed. Evidence is marked incomplete. Plan attribution matches each
record's exact provider/model/variant against the configured plans: a record
listed by exactly one plan is attributed to it (`model-match-unique`), a record
no plan lists is unknown, and one listed by several plans is ambiguous. A step
records no plan identity, so this reflects which plans list that model now;
agent names, work-type choices, pins and later config cannot prove the
historical choice. Error rows without verified
session-to-project attribution are omitted and `unattributedExcluded` is true;
error counts are retained observations, not a complete history.
Budget windows read the current project's retained rows directly from storage
on a gate refresh or a new report build. Rows with an unresolved project count
as unknown where their other evidence does not rule them out. The report's
since/until and project exclusions do not change budgets. Observed usage is a
lower bound, `complete` is false, and remaining tokens are unknown.

`generatedAt` describes read time; `latestObservedAt` describes the latest
matching token event. Live events have no cursor/replay, so freshness does not
prove completeness. `refresh: true` bypasses the in-process report memo and
rebuilds from the durable local ledgers, keeping their in-memory raw rows (see
below); it does not poll providers, trigger ingestion, or recover missed
events. Reports do not expose session/message IDs, prompt contents, or raw
errors. Session rows carry a short hash of the root session id, so repeated
observations group together without publishing the identifier.

A report RPC caller may send `compact: true` to leave `pluginAttribution`,
`planAttribution` and `breakdown` out; they are then not computed. The default
response is unchanged. The local dashboard sends it. The host drops a field that an older plugin does not
declare, so that plugin returns the full report; if a host passes the field
through and the plugin rejects `compact` by name, the dashboard repeats the
request without it on the same host.

Configured `tokenRates` add a partial `costs` estimate. Rates match the exact
provider/model/variant tuple and include input/output price per million tokens,
currency, source and `asOf` timestamp. A record with no configured rate is
priced from the model catalog instead: USD per million tokens, the highest
context tier whose size is below the record's prompt (input plus cache-read plus
cache-write tokens, as the host selects it) or else the base price, covering
input, output, cache read and cache write. The host records reasoning tokens
apart from `output` and bills both at the output rate, so `output + reasoning`
is charged at that rate (a configured rate too); the output component of a cost
includes it. Token totals in `costs` and token budgets still count input plus
output. A catalog row with every rate zero is subscription metadata, not a free
price: the record is unpriced (or takes the API-equivalent fallback below). A
configured rate of zero is a real price. Each currency summary records whether
it used `config`, `catalog` or both. Records with neither price stay unpriced.
These amounts are computed when the report is read, from the stored counts and
rates, so retained steps follow the current rules. Older lifetime totals,
completed turn costs and saved quota values keep the figure computed when they
were written; only an open quota window's measured spend is re-summed from the
ledger.
A priced record counts once in `cacheUnpricedRecords` if it used cache reads
or writes whose rate is missing from the selected price. Configured rates
supply neither cache rate. The estimate keeps the known charges; in a priced row
or a configured rate, an explicit zero rate is a known charge of zero. Results are
grouped by currency without conversion, marked `estimated-not-billed` and
`complete: false`, and include priced/unpriced record and token coverage plus
unknown-count records. A separate `hostReported` block carries the host's own
`Money.USD` step total: `currency: "USD"`, `amount` (null when no step reported
one), and the reported and missing step counts. Unfiltered host totals include
stored archived costs and count unsplit legacy rows as missing. Current-rate
catalog/config estimates (`costs.currencies` and model `costs`) still use
retained steps: `archivedExcludedRecords`, when present, counts excluded
archived steps. Folded counts cannot reconstruct the tier used by each step;
their recorded API-equivalent cost components, where available, remain in
`apiCosts`/`apiEquivalent`, never mixed with the current-rate estimate or host
cost. The amounts are not directly comparable if they cover different steps.
Subscription models (for example `claude-agent/*` or `openai/*`) carry no direct
catalog price. When the report has API-equivalent (quota) prices, `costs` prices
such records from them but never inside `currencies`, `pricedRecords` or
`pricedTokens`: they go to a separate `costs.apiEquivalentFallback` block
(`basis: "api-equivalent-not-plan-cost"`, `currency`, `pricedRecords`,
`pricedTokens`, `estimatedAmount`, and `models[]` with `providerID`, `modelID`,
`source: "api-equivalent"`, `reason: "subscription"`, `records`, `tokens`,
`estimatedAmount`). The block is absent when no fallback prices were available.
`unpricedTokenPercentage` treats fallback tokens as covered. `costs.unpricedModels[]`
lists what remains unpriced (`providerID`, `modelID`, `reason` of `no-price` or
`unknown-model`, `records`, `tokens`, `unknownTokenRecords`). Budgets never use
the fallback.
Missing model evidence, price or counts stays unpriced;
records that would overflow the safe-integer priced subtotal also stay unpriced.
Unpriced token totals exclude records that would overflow their safe-integer
subtotal and count those records in `unknownTokenRecords`. Coverage totals are
therefore lower bounds, not rounded representations of oversized totals;
these estimates are not invoices and do not change budgets, selection or
provider polling. Rates are current user-configured values, so the report's
`asOf` metadata does not reconstruct historical provider pricing.

### Totals, retention and archived usage

Reports read every retained host row. Explicit
ledger `limit` requests still return the newest requested rows. Host and direct
ledger scans use 1,000-row cursor pages and yield to the event loop between
pages; headline accumulation also yields every 1,000 steps. Session joins and
sorting still retain O(n) rows in memory: this is cooperative paging, not a
constant-memory streaming report. Existing output pagination and the 500-row
combination breakdown ceiling are unchanged.

### In-memory raw rows

Scanning and parsing the host ledger is most of a report's cost, so the parsed
raw rows are kept in memory. A copy belongs to one storage handle, which in the
host means one plugin instance: everything in the instance shares it. It is
never shared between handles, because nothing stored can tell two stores apart
once one has been copied from the other. An ingest, replay or removal by any
instance in the process marks the row's key, and the next read fetches just the
marked keys again. A fetched row is whatever storage holds then, so writers that
finish out of order cannot bring a deleted row back or undo a newer replay.
Cached records are frozen at every depth.

Other processes over the same storage are noticed through change markers. Each
process writes `quartermaster:telemetry:change:v1:writer:<day>:<id>` after a row
write. A read compares the other processes' markers and rescans when one moved.
A writer that leaves no marker (an older plugin build still running, a process
that died between its row and its marker, or a failed marker write) is picked up
within five minutes; a report with `refresh: true` rebuilds its figures but
keeps the rows, so it does not pick one up sooner. A closing quota window does
not rely on that: it sums rows read from storage, because the figure is kept.
Marker upkeep never fails an ingest, and the daily prune removes only markers
from over a week ago, which no writer touches again. The keys are additive: no
stored row changes, and older builds ignore them.

A copy costs memory in proportion to the rows (roughly 130 MB per 117,000). At
most two are held, each dropped after ten minutes without a read. The first read
after that, or after startup, scans the store once, shared by every caller
waiting for it. A copy with a read in progress is never dropped. The cache is
never required: if reading the markers or a marked key fails, if more than 2,000
keys are marked, or if both slots are busy with other handles, the read is a
plain scan, as it was without a cache. When the host reloads or disposes a
plugin instance (it awaits the cleanup the plugin returns), that instance
releases its own handle's rows; a copy with a read still running goes when the
read ends, and another instance's copy is never touched. Direct-usage rows,
lifetime rows and the other ledgers are still read from storage each time.

A due retention pass shares the scan: when a `list` or `snapshot` has a prune
due (or a fresh read does), the pass runs on the same raw scan that fills the
copy, and only the rows that survive it are published. A failed pass or scan
publishes nothing and the error propagates; a plain-scan fallback replays the due
pass. Ingest's own prune stays separate from the copy. A fill also reads the
small folded-history keyspaces for the fingerprint below, and a fill whose own
pass folds rows reads them once more; warm reads add no scan.

An all-time `snapshot` pairs raw rows with folded history by content: the copy
stores a fingerprint of the validated lifetime and rollup rows taken before its
scan, and `snapshot` compares the history it reads against it. If history moved
since (a fold that updated an existing lifetime row counts, and so does one from
an older build that writes no marker), the copy is dropped and the read retried
a few times, then fails rather than returning raw and archived totals that
double count. Process-local writes are serialized by the maintenance lock;
independent processes are not, so a fold overlapping a scan from another process
is detected and retried, not made atomic. A pending fold or compaction journal
is inspected on either side of each sample: this process replays only a journal
it wrote itself, never a foreign one (an older build's or another process's),
and a snapshot retries briefly while a journal is pending, then fails rather
than replay another writer's fold or return mixed totals. If that writer
crashed, snapshots remain unavailable until a later write recovers the journal.

Configured budget checks (the startup read and the per-record refresh) call a
fresh `list` for the active project plus unresolved-project rows
(`includeUnknownProject`): they read the raw rows from storage on every refresh
and bypass the copy, so a writer that leaves no change marker is still counted.
That costs one raw scan per budget refresh while budgets are configured, as
before the in-memory rows; with no budgets there is no extra scan.

### Offline aggregate snapshot (opt-in)

Set `QUARTERMASTER_REPORT_CACHE` to an absolute JSON filename in the host's
environment to save a snapshot after a successful unfiltered report at offset
zero. Nothing is written by default. The last successful snapshot is replaced
atomically; a failed write warns without failing the report. Ranged reports and
later pages do not replace it. Use a local, gitignored path outside shared or
synced directories. The file represents the most recently reported project
(identified by `projectID`), not every project combined.

After `npm run build`, read it without starting OpenCode or polling providers:

```text
npm run report:cached -- <cache-file>
```

Schema version 1 includes generation time, range, aggregate token/cost counts,
agent and direct-plugin summaries, and next-page offsets. Dimension items are
the saved report page, not a promise of exhaustive dimensions. The snapshot
always says `partial`, `complete: false`, and `source: cached-event-ledger`;
check its timestamp before using it. No prompts, raw events, session/message
IDs, config rate cards, authentication or provider responses are exported.
Missing/invalid files produce a nonzero CLI exit; no live fallback is attempted.

### Additional cost coverage

`costs.unpricedTokenPercentage` is 100 times unpriced known input+output tokens
divided by all known priced+unpriced input+output tokens (null for no known
tokens). Unknown-count records remain separately reported, not counted as zero.
Each currency reports `estimatedCacheReadSavings`: cache-read tokens times the
difference between the selected catalog input and cache-read per-million rates.
It is a counterfactual read discount, not billed savings; it neither changes
token accounting nor subtracts from cost/budgets. `cacheSavingsRecords` reports
coverage. Partial rows, config-only rates, and absent catalog cache-read prices
do not establish savings. Zero records means no estimate, not proven zero
savings. A higher cache price can yield a negative discount. Existing cost
formulas and direct-usage exclusion are unchanged.

### Token total semantics

`observedTokens` is `input + output + reasoning + cacheRead + cacheWrite`, the
same all-classes total OpenChamber shows. Totals also report each class beside
it. Token budgets are the exception: they count `input + output` only, so a
configured budget does not drain faster than it was set against (see
`TOKEN_BUDGETS.md`). Archived (pruned) days and lifetime rows store input +
output; the report adds their stored reasoning and cache counts, so rows written
before those fields were tracked undercount.
`partialTokenRecords` counts records whose reasoning or cache fields were absent
and were defaulted to zero. `range` echoes the applied `since`/`until` and states
that budgets are evaluated over all history, not the report range.

Raw records are retained for 90 days with no row cap, so every step in that
window is still there for an exact `since`/`until` filter. When a record passes
90 days it is added to one lifetime row per project, agent, provider, model and
variant, then deleted. That row keeps the record, observed-token and
unknown-token counts, the input, output, reasoning and cache split, partial and
unknown-cache counts, and the host USD sum plus the count of steps with no host
cost. Fold tombstones that guard against replay double-counting are kept for 90
days (capped at 50,000; unreadable markers are restamped and kept, not
deleted). A retired session's lifetime row keeps its session IDs for 90 days
after its last fold, then compacts into the aggregate `hostSessionID: null` row
for the same project, agent, provider, model and variant. `cacheHitRate` is `cacheRead / (input + cacheRead + cacheWrite)`, the share of prompt
tokens read from cache (the host stores `input` without cached tokens). It is
null when any included step left cache unknown, or when there are no prompt
tokens.

Host-step and direct-call pruning runs on the first read or write after startup,
then at most once every 24 hours per ledger instance. A token-ledger `list`,
`snapshot` or fresh read shares that pass with the scan it already makes; an
ingest's prune keeps its own scan. There is no background
timer; an idle ledger catches up on its next activity. A failed prune is retried
on the next activity. Rows awaiting the next sweep still count in reports, so
all-time totals do not temporarily drop; raw detail can remain for up to an
extra day during active use. Report timestamp filters still apply normally.

Provider-error, compaction, window and attribution reads apply their age and
row limits on every read, using the same store scan that returns the rows. Their
writes prune at most once every 24 hours per ledger instance (per project where
the limit is per project), so rows past a limit can stay on disk until the next
read or daily sweep but are never reported. Turn rows prune on reads only.

History is all-time only. A `since`/`until` report reads retained rows and
leaves lifetime rows out, so a 24-hour, 7-day or 30-day view is exactly that
range. An unfiltered report adds lifetime rows to the headline, provider and
model dimensions (and the `modelVersions` split), agent totals, plan matches,
the breakdown, and its `archived` block, which is what makes the all-time cache hit rate cover the full history.
Daily rollups written before lifetime rows existed are still read and counted
the same way on an unfiltered report; nothing writes new ones, so a record
lands in a lifetime row or a legacy daily count, never both.

Plugin identity is not on the step, so a pruned row stays an unknown plugin.
`archived.unsplitRecords` and `archived.unsplitObservedTokens` quantify older
usage whose category/model split is gone. The reported portion of such usage
is kept in the headline and project totals and under the unattributed agent;
its cache hit rate is unknown. Individual sessions join the all-time view
while their IDs survive. `archivedUnlinkedRecords` on the sessions block and
affected project/agent rows counts archived steps that no longer have a
session ID. Counts of known sessions do not estimate how many are missing.
Records pruned before any rollup existed are not recovered.

`sessions` lists one row per root session with its child sessions rolled in: the
session and message counts, records, observed tokens and the same
input/output/cache/reasoning split, and `lastObservedAt` for the tree. Ancestry
uses retained history, not just the current range; only in-range usage
contributes to ranged totals. Context, model and `lastContextObservedAt` come
from the root's last in-range step. Its prompt size (`lastInputTokens` =
input + cache read + cache write) is compared with the catalog context limit.
`contextPercent` is null when either value is unknown. `agentIDs` lists all
agents with usage, even if a different `agentID` dominates the tree. Session
`prompts` excludes child dispatches; `trackedTokens` uses the corresponding
root-only tracked cohort. Agent turn counts still include subagent deliveries.
`messages` counts retained IDs only, and `archivedRecords` flags folded steps
whose message count and observation time cannot be recovered. `hostCostUSD` sums
reported step costs for the tree and `hostCostMissing` counts its steps with no
host cost; both stay separate from the catalog estimate and budgets. A step
with no figure increments `hostCostMissing` and is not stored as zero. When
that count is above zero the row is unknown for display and for ordering.
`hostCostUSD` stays null when no step reported a figure. `cacheHitRate` is
`cacheRead / (input + cacheRead + cacheWrite)` for that root. It is null when
the root has no prompt tokens or any step left a cache count unknown.
`cacheWriteAfterCompaction` is the cache-write
tokens on the first write after a host compaction in that same session;
`cacheWriteOther` is every other classifiable cache write. The join uses the compaction
row's session hash, and a write at the same timestamp is not after the
successful compaction. `cacheWriteUnclassified` covers writes not classifiable
from retained evidence. No other miss cause is named. `childTokenShare` and
`childHostCostShare` are the child sessions' share of that root. Either is null
when its denominator is unknown or zero, and a missing host cost is not treated
as zero. `window` is the latest character snapshot of that root's context, taken
from `Context.session.context()` at a terminal step, split into `user`,
`assistant`, `tool`, and `other`. It is a character length, not a token count,
and is never added to `observedTokens`. A root with no snapshot keeps
`window: null`. Rows sort by observed tokens, then fully reported host USD on
ties. The row key is a short hash of the root session id. The dashboard pages
through the host session list to decorate returned rows with titles, bounded
by time and page count; a session the host no longer lists may remain untitled.

`compaction` groups successful summarizer calls by the provider, model and
variant on `session.compaction.ended`. `failedRecords` counts failed attempts
separately. `includedInTotals` is false. `lastInputTokens` is that call's input
plus cache read and write, and `contextLimit` is the catalog window of the model that ran the
summary, not the chat model's window. `contextPercent` is null when either
value is unknown. The block is filtered by the report range, kept for 90 days
and 10,000 rows per project, and is never folded into an all-time total.

### Opt-in plugin attribution

Cooperating plugins may opt in through the API-version-1 `reportPluginUsage` RPC
and submit a stable self-reported `pluginID`, display `pluginName`, and 1–100
host `sessionIDs` (include child sessions when applicable):

```ts
await ctx.rpc(QUARTERMASTER_RPC).reportPluginUsage({
  pluginID: "com.example.review",
  pluginName: "Review plugin",
  sessionIDs: [parentSessionID, childSessionID],
})
```

Quartermaster binds each claim to the active project context; the caller cannot
choose a project. The RPC has no caller identity, so claims are
**self-reported and unverified**, not
proof that the named plugin owned the sessions. Only an exact session-ID match
to a token record whose host-observed project matches the active project can
appear in a plugin dimension. Missing, unmatched, unknown-project, cross-project
and ambiguous claims remain unknown. Multiple distinct plugin identities
claiming the same session make its records ambiguous. Reports aggregate labels
and counts without returning session IDs.

Claims are opt-in and retained for at most 90 days / 10,000 claims per project;
repeating the same project/plugin/session claim is idempotent. Plugin labels
never change evidence-based provider/model fields, budget readings, eligibility,
routing, active sessions, or authorization. Do not use them to justify
cross-project access or a hard budget cap. The host event stream is incomplete,
so a claim may outlive or fail to match the token observations Quartermaster
received; unobserved usage stays unknown. Attribution report fields explicitly
use `self-reported-unverified`, `verified: false`, and `complete: false`.

### Direct calls a plugin reports itself

A call that never becomes a host step, such as OPR asking Jev directly, is absent
from the session ledger. The same plugin can submit that call's own counts with
`reportDirectUsage`. The project is the active project; the caller cannot choose
another. `usageID` is the caller's idempotency key: the same plugin and usage id
replaces the earlier row and keeps the first reported time. It is stored, not
returned in the report.

```ts
await ctx.rpc(QUARTERMASTER_RPC).reportDirectUsage({
  pluginID: "opr",
  pluginName: "OPR",
  usageID: "review-jev-01",
  providerID: "jev",
  modelID: "review",
  counts: { input: 1200, output: 80, cacheRead: 400 },
})
```

`input` and `output` are required non-negative integers. `reasoning`,
`cacheRead`, and `cacheWrite` are optional; a missing one becomes zero and marks
the row partial. The counts follow the host's split and must not overlap:
`input` excludes cached tokens, and `output` excludes `reasoning` (both are
billed at the output rate, so reasoning counted in both is charged twice). The report's `directUsage` block groups calls by plugin and
model. Raw calls last 90 days with no row cap. A call past that is added to one
lifetime row per project, plugin, provider, model and variant, then deleted.
A process-wide lock serializes writes, retention and snapshots across
instances sharing the journal. Independent processes still need a storage
lease or CAS. A lifetime row keeps the record, input-plus-output and unknown
record counts, partial records, and the five token fields. The report sums
all five classes for `directUsage.observedTokens`, including legacy rollups
with stored cache and reasoning counts. A partial call counts as unknown
cache, so its group's `cacheHitRate` stays null. The usage id is not kept.

Lifetime rows join the `directUsage` total, its plugin and model groups, and
`directUsage.archived` on an unfiltered report only. A `since`/`until` report
reads retained calls, so a short range excludes older history instead of mixing
it in. Legacy daily counts written before lifetime rows existed are still read
on an unfiltered report. The block is self-reported and unverified, kept out of
host totals, session rows, plan attribution, cost, and budgets, so a plugin
cannot add to the observed ledger by claiming a number. A host restart is
required before a running OpenCode process exposes the method.

## Completeness limits

The event subscription is live SSE without a cursor/replay parameter; events
may be missed on disconnect or slow-consumer overflow. Durable sequence
metadata and event-ID dedup reject repeats but cannot recover gaps. The local
ledger is durable for records it receives, but cannot promise a complete
ledger. Auxiliary calls without attributable step events are not claimed, and
session aggregates do not fill gaps. Exports preserve `counts: null` and
`usageStatus: "missing"`; absence is never treated as zero.
