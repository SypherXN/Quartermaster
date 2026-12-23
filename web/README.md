# Opt-in local tools

Loading the plugin, from a repository checkout or an installed archive, starts the
gateway on `127.0.0.1` port `4175` (`QUARTERMASTER_LOCAL_UI_PORT`). Set
`QUARTERMASTER_LOCAL_UI=0` to keep it from starting. A Quartermaster gateway
already on that port is reused; any other listener there is reported as a warning.
The process a plugin load starts stops when that host exits. Startup does not open
a browser and does not start an OpenCode server. It uses the loaded project's
directory and the host's own loopback endpoint or the registered OpenCode service.
`config.html` is in the repository only.

## Local gateway

The dashboard has seven bookmarkable views: **Overview**, **Usage**, **Plans**,
**Routing**, **Providers & models**, **Quota**, and **Settings**. It gets its data
from the local gateway, which stays bound to one configured project; it does not
follow active-project switches.

To start it manually from the repository root, use these environment variables:

| Variable | Value |
| --- | --- |
| `OPENCODE_URL` | Existing loopback server origin, such as `http://127.0.0.1:4096`. Set it together with `OPENCODE_TOKEN`, or set neither to use the registered local OpenCode service. |
| `OPENCODE_TOKEN` | That server's local-service password; keep it out of shared history. |
| `QUARTERMASTER_PROJECT_DIR` | Absolute directory of the intended project; required for a manual start |
| `QUARTERMASTER_LOCAL_UI_PORT` | Optional gateway port; defaults to `4175` |
| `QUARTERMASTER_NODE` | Optional Node executable for a plugin load whose host process is not Node; otherwise Node is looked up |

`npm run local-ui` starts the gateway manually and leaves that process running until you stop it. Unless `QUARTERMASTER_LOCAL_UI_OPEN_BROWSER=0`, a manual start in a terminal opens the Plans view. Opening Providers & models, Plans, or Routing reads the catalog once; **Refresh catalog** reads it again. Catalog entries are metadata, not proof that a provider is connected or
authenticated. A page opened as a file does not fetch. These reads do not run inference or recovery
probes. Status reads may read quota sources; quota timestamps identify freshness,
and rereading does not guarantee new observations. While the page is visible,
Overview, Usage, Routing, and Quota reread every 30 seconds.

**Overview** shows observed tokens, plan and catalog-provider counts, estimated
cost, and banked resets with a suggestion on when to use each. The **Estimated
cost** stat prefers the host's own per-step USD total and says when steps have no
figure; the catalog estimate is the fallback.

**Usage** has Models, Projects, Agents, Providers, and Plugins tabs. The **24h**,
**7 days**, **30 days**, and **All** buttons set the range and keep the choice in
the URL hash. If a reload fails, the previous snapshot stays and the status line
says so. Models shows cost quality, a by-model table (split by concrete Claude
version where known), the models behind each alias, and **Compaction by model**
(the summarizer's own tokens, outside the session total, cost, and budgets;
failed compaction attempts are counted separately). Cache hit rate and cached
share mean cache read divided by input plus cache read plus cache write, and are
unknown when a step left cache unknown. Output cost includes reasoning at the
output rate, though the Output token count does not. Compaction
cached share is unknown unless every call reported complete counters. The model
denominator is the report's total observed tokens. Archived usage that names a
model is in that model's row; the page counts separately the tokens with no
recorded model, the archived tokens saved before usage was split by model, and
any tokens missing from the loaded rows. Current-rate cost components exclude
archived records whose per-step prices were not kept; frozen API-equivalent
amounts stay in their own columns. Estimate minus host shows only when every
step has both a host cost and a complete estimate in the same currency. Avg API / root turn covers completed
single-model root turns from root steps only, excluding spawned subagent spend.
Cache hit reads "unknown" when any step in the row left a cache count unknown.
Providers lists archived tokens that no provider row holds, and says how many
errors came from providers with no token rows. API equivalent on Projects,
Agents and Providers covers host steps including unattributed ones, not plugin
calls. **Tracked tok/turn** on Agents divides the tokens tracked since turn
counting began by Turns; it is not Tokens divided by Turns.
Agents' observed total covers the whole range, includes unattributed usage and
says so; the agent count also covers the range, and the table names how many
agents were loaded when that is fewer, and shows at most 50. Opening a
project or agent row lists up to 25 matching root sessions; agent rows match
any `agentIDs` entry, not only the dominant agent, and older payloads fall back
to `agentID`. Sessions show messages (retained message ids only; archived
records have no message identity), root-only turns and Tok/turn (the Tokens
column includes child sessions), cache hit rate, context occupancy with its own
`lastContextObservedAt` age, child token share, cache writes (after a
compaction, other, and unclassified), and last seen; `archivedUnlinkedRecords`
is named separately from rows beyond the report page.
**Export usage CSV** on Projects saves the project rows shown, without a request.
**Plugin-reported calls** on Plugins are counts a plugin submitted for requests
that never became a host step; they stay separate from session totals.

In Settings, a budget with a USD limit shows used, limit and remaining. If the
cost cannot be fully priced, it says unknown instead of a number. Budget
readings cover the active project and each budget's configured window, not all
history.

The gateway listens on IPv4 loopback and accepts only a loopback upstream. It
keeps credentials server-side, using Basic authentication.
It validates the fixed directory's project ID and rejects mismatched reports.
Its routes are limited to health, dashboard, status, catalog, quota-history and
report reads, project-options load/apply, and `POST /api/prune-unlisted` (deletes
stored usage for projects the host no longer lists), not arbitrary proxy
requests.

**Use only on a trusted machine.** Other local processes or users can access
these reads and writes. Do not forward the port or put credentials in the
browser. Reports and options are sensitive. Reports are read-only, but explicit
**Apply changes** can write the winning settings file through the server-side
writer; it does not switch active session models.

## Live options editing

Opening Plans, Settings, or Providers & models through the local gateway loads the winning settings file.
Opening Providers & models also reads the provider catalog, and the provider list stays visible when the window is narrow.
Choose **Load plans** to read it again. Each plan is an ordered chain. The model id and
the variant are separate fields, and earlier models are tried first. Filter plans by
name or model, and group them with categories kept in this browser. Category
headings start collapsed. Expand a heading to show the plans under it during
the session, and both plans and category headings can be dragged by their `⋮⋮` handle to reorder;
the heading arrows move a category without a mouse. Dropping a plan on another
plan moves it before that plan, and dropping one on a category heading puts it
at the end of that category and assigns it there. Choosing a category in the
filter shows that group. Categories do
not change routing or the saved file. Plans has three tabs: Plans for chains, Agent bindings for agent assignments, and Modules for each module's ordered chain and cooldowns. Modules use the same browser-only category panel as Plans: filter, collapsed headings, and a create row under New category. These categories do not change the saved file. Each agent binding is a text field that opens a dropdown of existing plan names. Typing filters that dropdown. A name that is not listed yet stays marked until that plan exists. Agents can be grouped with categories kept in this browser, separate from plan categories. Those headings start collapsed. Expand a heading to show the agents under it during the session, and both agents and category headings can be dragged by their `⋮⋮` handle to reorder; the heading arrows move a category without a mouse. Dropping an agent on another agent moves it before that agent, and dropping one on a category heading puts it at the end of that category and assigns it there. Choosing a category in the filter shows that group. Agent categories do not change routing or the saved file. Work-type bindings are not edited on this page; a loaded file still keeps them.

**Routing** has Strategies and Categories tabs; category edits join the same draft. Strategies previews each strategy against the newest quota snapshot. Like the router, the preview paces no window over more than seven days, leaves unreadable windows out of fresh pace and headroom, counts a window with no reset time toward headroom, and treats Antigravity Gemini windows as full from 99.5%. Reset soonest and Balanced pace sort only on fresh quota (cached or out-of-date figures are still shown but rank last), and a reset time that has passed is ignored. In weighted category previews, **Quota group share** is the share for all models on the same quota, so those rows repeat one figure; it is not a separate chance for each model. Category previews put preferred providers from Settings where the router does: first on In order, Reset soonest and Balanced pace, and only as a tie-break on the others. Candidate rows scope quota windows by model and family as the router does: a Gemini model reads Antigravity's `gemini_*` windows and a Claude/GPT model reads `claude_gpt_*`, while a model matching no family keeps every window; Claude's `7d_opus`/`7d_sonnet` limits apply only to their named model while sharing the provider's group; provider strategy cards still rank each provider from its whole source. When `preferExpiringBankedResets` is on, the router puts eligible models with a usable banked reset first, however far away its expiry is, so the current window is used up sooner. The soonest expiry leads; resets with no reported expiry come after dated ones. Affected rows are highlighted and labelled **reset priority** with the expiry time, or "no expiry reported", across every strategy card and category preview. On provider-ranking cards the provider row stays in its strategy rank and names the affected model(s); on In order and Categories the affected models move to the front and weighted shares are marked as overridden. This comes from `boostedModels` in the newest `GET /api/workspace-status` or `GET /api/dashboard` response and disappears when the model is no longer listed there (it became ineligible, for example full or rate-limited, or the reset was used), when the reset expires, or when no read has succeeded for five minutes. `bankedResetExpiryHorizonMs` only sets when a reset is flagged as expiring soon. A session's current model or a manual pin can still come first. **Refresh routing** reads the quota status again; it does not read the report.

The separate **Settings** page holds general workspace and routing options, including the cooldown floor. Plans and Settings share one draft; Apply changes or Cancel edits on either page acts on the whole draft. Shared pools and recovery probes stay on Providers & models, below the catalog, and edit that same draft.

The provider list and the Browse provider menu are at the top of that page on every window width. After a catalog loads, the browser opens the first provider and remembers your selection across
catalog refreshes. Choose a provider in the list or the menu, or choose
**All providers** for catalog-wide search. Names, full model IDs, and exact variant
IDs are searchable; counts distinguish matching models from the provider total.
All model rows start collapsed, retaining name/ID, context/output limits, and a
brief pricing glance. Possible variant IDs are always visible on each model card
once its provider is expanded, with no extra model expansion required.
Inside each record, token limits, advertised capabilities, and catalog pricing expand independently; these sections also
start collapsed. Explicit expansion choices survive filtering and catalog rerenders.
Each provider's model list is its own disclosure and starts closed. It keeps the provider
name and match count visible when closed; open/closed state is kept per provider across
search, filters, preference toggles, and refresh. **Show more** focuses the provider
summary when that group is closed.
Pricing retains all entries in their original order, including cache rates and tiers.
Catalog rates are **USD per one million tokens**, with separate input, output,
cache-read, and cache-write prices. Context tiers are labeled by their supplied
token size only; no threshold interval is inferred. Explicit zero is shown as
`$0`; missing rates say **Not provided**, and tiny rates are not rounded to zero.
These are model catalog metadata, not subscription charges or an account bill;
exact variants may have different pricing. Missing capabilities are distinct
from an explicitly reported **No**.
Large results show 30 models at a time; **Show more** reads only the loaded catalog.
**Preferred** saves a multiple-model shortlist in this browser's `localStorage`.
It is not routing priority: it never changes configuration, plan values,
fallback order, or variants. Identity is the exact `provider/model` ID, not a
variant. Preferred models stay inside their provider's own list and sort above
the rest; **Preferred models only** hides every other model. Saved IDs absent
from the current catalog stay stored but are not listed.

Plans' model suggestions list categories, then preferred IDs, then the rest of the
catalog; custom text entry remains available. Saving preferences does not rebuild
plan inputs or discard unsaved edits. Shortlists are local to this browser and
origin (including the gateway port), not shared with OpenCode or other browsers.
Storage errors or malformed data are reported visibly and disable editing rather
than overwrite unknown data or claim a successful save. **Reload browser shortlist**
rereads storage; it does not call the gateway. A conflicting change in another tab
requires a reload before saving. Clearing browser storage removes the shortlist.

The model catalog also supports
a **Thinking variants only** filter. The thinking badge uses OpenCode’s capability
flag when the catalog sends one. Otherwise it reads known effort IDs — `none`,
`minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `thinking` — and Cursor names
that end in those efforts. `Fast` and context sizes (`1M`, `500k`, `200k`) are
not thinking. A model whose variants include an effort above `none` matches the
filter and shows that span, for example **Thinking · low–max**. A model whose
only recognized variant is `none` or **No Thinking** shows **No thinking**. Any
other name stays **Thinking unknown**, and unknown does not mean unsupported.
Exact named variant IDs remain selectable; plans store that exact ID. **Enabled**,
**Disabled**, and **Enabled unknown** badges show only the optional enabled
metadata, not connectivity or present availability. Model and variant fields use native catalog
suggestions when a catalog has been loaded; custom values remain editable.
Loading a catalog updates already-open suggestions without replacing draft edits.
Boards with more than six plans start collapsed except for the first plan; each
card keeps the ordered chain visible and can be opened independently.

## Reading quota

Quota has four tabs. **Usage** lists provider windows (name, percent used, window
state, and provider reset) with banked resets and their history. **Estimates**
shows forecasts and API-equivalent dollar estimates per window, **Efficiency**
compares models' quota use (two windows are analysed at a time, which can take
about a minute; each appears when it is ready), and **Window usage** charts how much of each closed
window was used. Closed-window figures are the last quota reading before close;
when the gateway reports `unobservedMs`, used-at-close, unused-at-close, chart
titles and details say that reading was up to that long before close. It is an
upper bound: to the reported reset when that passed, otherwise to the next
reading. When a drop in usage is waiting to be confirmed, Estimates keeps the
dollars "from an earlier reading" and says how old they are. Spend is projected
to a full window only when it was read together with the percentage shown;
otherwise the row uses a projection made at its own reading, or shows none.
**Saved projection** is an earlier estimate from a short sample, not
measured spend. Usage in the gap is unknown, so used can be too low and unused too
high. Window
labels treat `secondary_7d`, `gemini_weekly`, `claude_gpt_weekly`,
`primary_weekly`, `7d_opus`, `7d_sonnet`, `7d_overage_included` and
`seven_day_overage_included` as weekly durations for ordering, fixed-budget
unused calculations and long-window display, while the raw name remains the
history and expand key. Quota does not show observed token totals, catalog
providers that have no quota source, or Quartermaster cooldowns.
Reset timestamps include both local absolute time and relative time;
they describe the loaded snapshot, not a countdown. Unknown, stale, unsupported,
and missing readings stay explicit. No missing quota percentage or reset is guessed.
If a later dashboard read returns no telemetry, the last report stays on screen
and the status line shows the report error. Project identity, routing plans,
bindings and quota windows remain independently available.

### Value per banked reset

Shown in **Quota** → **Banked reset history**.

A reset is identified by its kind and model; a change of expiry date alone is not
an event. A **used / removed** entry means a reset disappeared before expiry. It may not have been spent. Each window shows the percentage used before a drop that looked like a reset ahead of its scheduled reset (either on the removal poll within 15 minutes, or captured up to 6.5 hours earlier when inventory stayed cached). Timing is the only link, so a figure can be wrong (for example, after an account switch or a provider correction). A drop does not tell us how much quota the reset restored. Read each window separately, even when multiple resets disappeared together. Events without a corroborated drop have no figure.

## Saving plans

**Apply changes** saves the winning `quartermaster.jsonc` when that file is known,
including a user or ancestor file outside the project. Load, Apply, Cancel, and
Download stay disabled while a load or save is in flight. Cancel discards idle,
unsaved edits; it cannot cancel a submitted Apply request. Controls return after
success or failure, and a failed Apply keeps the draft. Apply is disabled unless
the response explicitly reports `writable: true`; missing writable metadata does
not grant access.

A pathless winner has no settings file, so Apply stays off. **Download draft**
saves a JSON copy from the browser for review. That copy does not include
comments from the current file. Opening the page as a local file does not fetch.

Apply does not switch the current session model. The next assignment reads the
saved file. Apply does not restart the host.

### Options safety

OpenCode's ordered configuration documents determine the winning registration.
Settings live in the sibling `quartermaster.jsonc`, not in `plugins[].options`.
Global, ancestor, and project registrations are resolved in OpenCode's order.
A pathless winner has no settings file. The browser cannot choose a path.
Missing provenance or ambiguous declarations stop the save; the writer does not
guess a file.

The plugin's own options writer still refuses a winning file outside the project.
This loopback gateway uses a separate writer for that discovered sibling. A file
inside the project still uses the project writer. Both validate Quartermaster
settings, check the returned revision,
and rewrite the whole `quartermaster.jsonc` as pretty JSON. When that file
already exists, it is copied to `quartermaster.jsonc.quartermaster.bak` first.
The OpenCode config is left unchanged, including unrelated settings and comments.
Comments inside the settings file are not preserved. Stale content, changed
effective sources, duplicate keys, escaping links and invalid settings fail closed.
Saved settings are reread for later routing and selection. Changes to startup services
or hooks may require an authorized restart; Apply itself does not restart a host.

## Offline config draft

`config.html` only checks JSON syntax and exports a draft. It does not validate
Quartermaster options, preserve JSONC comments, resolve configuration precedence
or apply changes. Review and manually merge the draft into the intended `quartermaster.jsonc`, validate it through OpenCode, and keep a backup. Do not paste secrets
into either page.

## Optional OpenChamber integration

The separately implemented OpenChamber editor requires a host build supporting
the `quartermaster-options` capability and an explicit grant. Its `quartermaster`
report grant remains read-only. This local gateway does not provide that
active-project bridge. See the [options RPC contract](../docs/PLUGIN_INTEGRATION.md#configuration-editing-capability)
and [historical bridge evidence](../docs/OPENCHAMBER_BRIDGE.md).

## Checking the layout without a gateway

Open `index.html` directly. It does not fetch anything. In the browser console, `renderCatalog` and `renderDashboard` accept local objects. Use fixture ids such as `fixture`. Then set `location.hash` to `#overview`, `#usage`, `#plans`, `#routing`, `#providers`, `#quota`, or `#settings`.

`renderDashboard` accepts `{apiVersion:1, projectID, generatedAt, plans, agents, workTypes, availability, report, reportError?, cooldowns?}`. `report` can be a valid telemetry report or `null`; status plans and project identity do not depend on it. `availability.sources` is keyed by provider, with `usedPercent`, `resetsAt`, `stale`, and `checkedAt` on source windows/readings. `cooldowns` entries have `providerID`, `modelID`, and `until` in epoch milliseconds. `renderCatalog` accepts `{apiVersion:1, generatedAt, providers:[{id,name,models:[{id,name,enabled?,reasoning?,variants:[string],limit?,cost?}]}]}`. A boolean `reasoning` value wins. Otherwise the thinking badge reads known effort IDs and Cursor effort suffixes; unrecognized names stay unknown. Missing percents, resets, prices, and cooldowns stay unknown.

Opening Quota or Providers through the local gateway fetches that page once. Refresh calls `GET /api/workspace-status` or `GET /api/providers` again. A file page does not fetch, and those routes are not required for the console fixtures.

Routing and Quota open, poll and refresh with `GET /api/workspace-status`, which returns quota, plans and reset-priority models without the telemetry report, so a slow report does not hold them back. Overview and Usage read `GET /api/dashboard`. Until that answers, their figures say they are loading. Returning to them, or opening Settings after Routing or Quota has read status, reads the report again if it is 30 seconds old or predates applied options. If the gateway answers 404 for the status route, the page uses `GET /api/dashboard` everywhere until it is reloaded. **Refresh workspace** is the button that forces a report rebuild.

## Verification limits

Automated tests cover the gateway's loopback API, security checks and browser
DOM behavior. They do not establish a fresh live OpenCode-to-browser smoke test
or painted layout/accessibility verification.
