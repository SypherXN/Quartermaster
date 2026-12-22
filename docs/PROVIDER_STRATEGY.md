# Provider strategy: spending every reset window well

A plan answers "which model". A category answers "which of these interchangeable
models", and `pick` answers "in what order". This document is about the order:
how to spend a set of providers whose limits reset on their own clocks.

## A provider's allowance is several windows at once

Every source reports named windows, and a request is charged to **all** of
them simultaneously. A typical account looks like this:

| provider | rolling | weekly | monthly |
| --- | --- | --- | --- |
| `opencode-go` | 5h | 7d | ~30d |
| `openai` (codex) | `primary_5h` | `secondary_7d` | — |
| `claude-agent` | 5h | 7d | — |

Two consequences drive everything else:

1. **Usable headroom is the smallest window, not the one you are looking at.**
   A provider at 10% of its rolling window and 95% of its weekly window has 5%
   of room. The weekly window is the *binding* constraint.
2. **Refilling a short window does not lower the long one.** When the 5h window
   resets, the weekly number stays where it was. Draining the 5h window is
   therefore free, and draining the weekly window is not.

So a provider at any moment is in one of three regimes.

| regime | signature | what to do |
| --- | --- | --- |
| capped | a window is at 100%, or reports `rate-limited` | unusable until its `resetsAt`; nothing to decide |
| draining | binding window high, `resetsAt` soon | use it first: the room you leave is lost, and the cap lifts shortly |
| fresh | binding window low for the time remaining | use it later; spending now buys nothing and risks nothing |

"Reset soon" alone is not urgency. A bucket that resets in 10 minutes and is 2%
used has nothing worth salvaging; a bucket that resets in 10 minutes and is 95%
used does.

## What `pick.by: "reset-soonest"` does today

Ordering inside a category, ascending:

1. the window whose `resetsAt` is soonest;
2. tie: the window with the higher `usedPercent`;
3. tie: `pick.path` order (provider IDs, most preferred first);
4. tie: the order the file lists them;
5. a provider with no fresh clock sorts after every provider with one.

It is a *drain* order: it spends on the provider whose clock is about to turn,
and among equals prefers the one that has already consumed more.

**Where it is right.** Burst work, free tiers, and any short window you would
otherwise leave unused. It also costs nothing: the clocks are read from the
cached `opencode-usage` snapshot, so ordering never polls a provider.

**Banked resets (opt-in expiry preference; display-only by default).**
`opencode-usage` may publish an optional `bankedResets` list per source
(`kind`, optional `model`, `count`, `expiresAt`, optional `spendable`).
Quartermaster parses it leniently (invalid entries are dropped, at most 20
kept), passes it to the dashboard, and never spends a reset. Absent means
unsupported or not yet checked; `[]` means checked, none banked. A non-empty
list whose entries are all invalid is treated as unknown (absent), not `[]`.

By default (`preferExpiringBankedResets: false`), `bankedResets` is never used
for routing or eligibility. When `preferExpiringBankedResets: true` is opted in:

- Inside each category, already-eligible models that have an unambiguously
  applicable banked reset that is due (see **When a reset is due** below) are
  promoted ahead of the other candidates, ordered by soonest `expiresAt` with
  ties preserving the underlying order.
- Eligibility, cooldowns, blocking, exclusive reservations, manual pins, and
  plan slot order are unchanged. Ineligible models are never promoted, and the
  banked-reset preference never feeds group scores. With the flag on and no
  model actually promoted, ordering is identical to default-off (including
  sticky vs `providerPriority`). An active one-hour category-sticky model always
  stays first: promotion never displaces it, and the promoted model only takes
  the front once the sticky window lapses.
- Only `kind: "model"` (with a non-empty `model` matching `modelID` or
  `providerID/modelID`) and `kind: "general"` qualify. On multi-family usage
  sources, `kind: "general"` is scoped to the provider's own model family
  (`antigravity`'s own family is always `gemini` regardless of which windows the
  snapshot currently reports, so it boosts `gemini` models on `google-agy-acp`,
  not `claude`/`gpt` models riding the same source); single-family and no-family
  sources (`codex`, `claude-agent`, `go`, `cursor`) apply `kind: "general"` to
  all models on that source, while an unknown multi-family source (two or more
  window families and no known own family) fails closed with no general boost.
  `kind: "weekly"` also qualifies, scoped exactly like `general`, but only on the
  `codex` and `claude-agent` sources (declared weekly by the user; not verified
  by this repo). That scope still fails closed if either source reports two or
  more window families with no known own family. `weekly` on any other source is
  skipped because its kind-to-window mapping is unverified. `kind: "session"`
  refers to the 5-hour window only and is ignored on every source; it still shows
  on the dashboard and in history. Entries with `count <= 0`,
  `expiresAt: null`, or past/non-finite `expiresAt`, as well as stale usage
  sources, quota-exempt models, absent `bankedResets`, and `[]`, add no
  preference.
- Promoted models rank ahead of the category strategy's normal order on **all**
  strategies: on `weighted-pace`, `weighted-priority`, and `window-protection`
  (where `providerPriority` is only a tie-break) they rank ahead of the
  weighted/protected order; on `in-order`, `reset-soonest`, `pace`, and
  categories with no explicit `pick` they rank ahead of `providerPriority`,
  which still outranks the rest. The one exception is an active category-sticky
  model, which stays first when a promotion happens: `sticky > promoted
  (soonest expiry first) > rest in strategy/priority order`.

### When a reset is due

Redeeming a reset empties a quota window, so it is worth as much as that window
is full. The preference exists to fill the window before the reset expires, and
runs only while your current pace would not.

- **Pace** is the average over the window's current cycle: `usedPercent` divided
  by the time from the cycle's start (`resetsAt` minus the window length) to the
  observation.
- **Projected fill** is `usedPercent` carried at that pace to whichever comes
  first, the reset's expiry or the window's own `resetsAt`. A later cycle starts
  from zero, so at the same pace none can beat the whole of the current one.
- **Behind**: the projection is below the block cutoff (100%, or 99.5% for
  antigravity `gemini_*`). The model is preferred once expiry is within
  `max(bankedResetExpiryHorizonMs, 7 days)`, including at 0% usage.
- **On track**: no preference, even inside the horizon. A full or rate-limited
  window is on track.
- **Stop line**: a preference already running stops only once the projection
  reaches the cutoff plus 10 points. It is updated when a new usage reading
  arrives, so status and diagnostics never change it. Unreadable readings keep
  it; a new cycle clears it. It is held in memory per routing instance: after a
  restart, a reset between the two lines reads as on track.
- **Pace unknown**: the model is preferred only within
  `bankedResetExpiryHorizonMs` of expiry. This covers a missing `usedPercent` or
  `resetsAt`, an estimated or past `resetsAt`, a cycle less than one seventh over
  (a day of a weekly window), and a reset whose windows cannot be identified
  (for example a `claude-agent` `general` reset).

The windows judged are those the reset refreshes, and only the longest-cycle
ones among them: a 5-hour window refills by itself. If several share that
length, one on track is enough to make the reset worth redeeming.

Example: a weekly window that started 4 days ago is at 30%, and a reset expires
in 2 days while the window resets in 3. The pace is 7.5 points a day, so the
projection is 30 + 2 × 7.5 = 45%: behind. At 70% it would be 70 + 2 × 17.5 =
105%: on track if the preference was off, and still preferred if it was already
running (below 110%).

After a redemption or a provider correction that empties a window without moving
`resetsAt`, the cycle average understates the pace until the next cycle, so the
preference errs towards staying on.

### `boostedModels` in status and `/api/dashboard`

The status RPC and `/api/dashboard` report which category models the promotion
currently applies to, as a top-level list sorted soonest expiry first:

```json
{ "boostedModels": [
  { "providerID": "cursor", "modelID": "composer-2", "expiresAt": 1798000000000 },
  { "providerID": "go", "modelID": "glm-5", "expiresAt": 1798003600000 }
] }
```

- `expiresAt` is epoch milliseconds. An entry matches every variant of that
  `providerID/modelID` in every category.
- The field is absent when the option is off or nothing qualifies, including
  stale or unknown quota data. The gateway also omits it when it serves cached
  availability.
- To reproduce routing for one category, take the order after the pick strategy
  (and `providerPriority`), move the listed members to the front sorted by
  `expiresAt`, keep their existing order on ties, and keep the rest as they were.
  Plan slots are unaffected, and models written directly in a plan are never
  promoted. Position-based `weighted-priority` weights still come from the
  declared order, not the promoted one.
- It describes a session with no history. Category stickiness is per session
  and is not reported: an active sticky model stays ahead of boosted ones. A
  manual pin also stays ahead, and a model held by an exclusive reservation is
  left out even though its holder may still use it.

**Where it is weak**, and worth knowing before you rely on it:

- With nested windows the soonest clock is nearly always the short one, so in
  practice it ranks by *5h reset time* and ignores the weekly and monthly
  windows that will actually stop you. [Pace](#the-rule-that-uses-every-window-pace)
  is the strategy that looks at all of them.
- Its second rule prefers the provider that has used **more** quota. For a
  binding long window that is the wrong direction: it spends the tight account
  before the roomy one.
- It only sees models the eligibility gate left standing. A window at or above
  `QUOTA_BLOCK_PERCENT` (100), or an earlier provider-reported limit, skips its
  models before ordering happens. The last 10% stays usable; ordering cannot
  override a provider's limit.
  Antigravity's `antigravity` source is the one exception: its `gemini_*`
  windows stop being eligible and report zero headroom at
  `ANTIGRAVITY_GEMINI_BLOCK_PERCENT` (99.5), because that provider reports its
  Gemini cap as ordinary assistant text just before the window reaches 100%.
  A completed `google-agy-acp` assistant text starting with "individual quota
  reached" also records a model-scoped temporary-rate-limit cooldown until the
  compact "Resets in ..." duration it states (capped at 30 days), and falls
  back on the next turn. Other sources and windows keep the 100 ceiling.

## The rule that uses every window: pace

`pick.by: "pace"` gives each provider the rate it can sustain until its *own*
binding window resets:

```
pace(P) = min over fresh windows w of  (100 - usedPercent(w)) / minutesUntil(w.reset)
```

Rank providers by `pace` descending. This is water-filling: the provider that
can absorb the most work per minute without hitting any cap goes first, and a
provider with a tight weekly window drops in rank even when its 5h window just
refilled.

**That number answers the per-block question directly.** How much of the weekly
window is left for each 5-hour block still to come is the rate times the block's
length: a weekly at 99% used with two days to go allows `1% / (2 days / 5 hours)`
≈ 0.1% per 5-hour block, however roomy the 5-hour window looks right now. You
never convert by hand — the picker compares rates; the block figure is only for
reading.

A worked example, all percentages illustrative:

| provider | rolling | weekly | monthly | pace (%/min) |
| --- | --- | --- | --- | --- |
| `A` | 96% left, 40m | 99% left, 6d | 95% left, 20d | 0.0033 |
| `B` | 97% left, 6m | 99% left, 2d | — | 0.0344 |
| `C` | 40% left, 90m | 60% left, 3d | — | 0.0139 |

`B` first: its weekly window is the roomiest per minute. `C` is not in trouble
despite the 40% rolling figure, because that window refills in 90 minutes.
`A` is the tightest and goes last even though its rolling window resets in 40
minutes.

Two behaviours to know:

- A window that has already passed its reset constrains nothing and is skipped.
- A provider with no fresh window, or with windows that carry no usage figure,
  has no pace and sorts after every provider that has one.

## In order

`pick.by: "in-order"`, or no `pick` at all, leaves the chain exactly as written.
Nothing is re-ranked by quota, so the first model stays the first try.

**Where it is right.** Models that share one provider bucket — a free tier, a
family with one per-account cap — where reordering by reset or pace would
reshuffle siblings that will be limited together anyway. Also wherever the order
encodes quality rather than availability: flagship first, cheap backstop after.

**Where it is weak.** It ignores quota completely, so it keeps aiming at a
provider whose window is nearly spent until the eligibility gate or a real 429
takes that model out.

## Weighted pace: distribute new assignments

`pick.by: "weighted-pace"` weights each provider by the square root of its
tightest window's remaining headroom, then boosts it while the monthly allowance
is behind schedule:

```text
weight = sqrt(headroom) × (1 + monthlyDeficit / 25)
```

The square root deliberately pulls the split toward equal:
70 versus 30 headroom gives roughly 60/40 rather than 70/30, while the roomier
provider still wins more assignments. Window length is excluded: a per-minute
rate lets a freshly reset 5-hour block outbid a monthly allowance by roughly 100
times. Positive weights determine a proportional draw rather than always
choosing the largest one. With weights 1 and 3, independent session assignments
approach 25% and 75%. These are assignment shares, not token or dollar shares.
Several models or variants on one provider count as one weight and retain their
declared order within that provider.

`monthlyDeficit` is how far a provider's `monthly` window sits below the line it
should already have spent. A monthly allowance is about twice a weekly one, so
the last week can only consume about half of it: the monthly must be at 50% when
a week remains, then ramp to 100% at its reset
(`required = min(100, 50 + max(0, 168 - hoursToReset) × 50/168)`). A provider at
36% with 140 hours to go is 22 points behind, so its weight is multiplied by
`1 + 22/25 ≈ 1.89`: against a rival with 50 headroom, its share of assignments
rises from `sqrt(64) / (sqrt(64) + sqrt(50)) ≈ 53%` to about 68%. A provider with
no monthly window, or one already at or above the line, keeps its unboosted
weight. The boost is a nudge, not a guarantee: eligibility and fresh evidence
still decide whether a model can be used.

The implementation uses weighted rendezvous ordering: each provider gets a
reproducible hash-derived draw `u`, and the smallest `-ln(u) / weight` wins.
The seed includes session, agent, plan and clock hour. Repeating diagnostics
with the same context and evidence does not consume a turn or change a scheduler
counter. Without a session ID, calls share the agent/plan/hour draw; they are not
independent draws per RPC. Missing, zero or invalid weights follow positive
weights, breaking ties by `providerPriority`, then `pick.path`, and then file
order.

Weighted pace, weighted priority and window protection all require
authenticated, error-free quota observations no older than five minutes, with
finite percentages from 0 to 100 and future resets, and use `providerPriority`
only as a tie-breaker ahead of `pick.path` (whereas `in-order`, `reset-soonest`,
and `pace` use `providerPriority` as a hard provider ordering). Eligibility, pins
and exclusive reservations still apply.

## Weighted priority: prefer the list, still follow usage

`pick.by: "weighted-priority"` is the weighted-pace draw with the model's place
in the category multiplying its weight:

```text
weight = sqrt(headroom) × (1 + monthlyDeficit / 25) × priority
priority = pick.weights["provider/model"] if listed, else 1 when any weight is
           listed, else 0.5 ^ position in the category
```

Without `weights`, a three-model category races 1 : 0.5 : 0.25, so the first
entry wins 57% of independent assignments, the second 29% and the third 14% when
their headroom is equal. A later entry still overtakes when its quota is clearly
roomier — the third at four times the headroom of the first ties the second at
25%, because the square root halves the headroom lead. With
`"weights": { "provider-a/flagship": 4 }`, the flagship races four times as hard
as each other entry, which is the knob for "one model first, the rest as backup".

A provider races once, on its strongest member, and the members of the winning
provider keep the order you wrote.

## Window protection: discount early exhaustion

`pick.by: "window-protection"` ranks by ordinary sustainable pace multiplied by
the smallest usable window factor:

```text
factor = clamp((minutes to 100% at observed rate) / minutes to reset, 0, 1)
protected pace = tightest-window pace × minimum factor
```

For example, a provider with pace 0.25 whose weekly window is forecast to exhaust
in 60 minutes but reset in 180 gets factor 1/3 and score about 0.083. A safe
provider scoring 0.15 then ranks ahead. Weekly and monthly windows participate,
not just the short window. This is a soft ranking penalty, never an extra quota
block or a promise that a window will last until reset.

The observed rate reuses the existing quota history: at least two fresh readings
spanning 15 minutes. A missing or flat trend, stale source, past reset or guessed
reset contributes no penalty (factor 1). Without usable history, this strategy
falls back to fresh pace ranking. No additional provider requests are made.
The ordinary 100%/provider-reported eligibility gate is unchanged.

Both strategies respect the existing one-hour idle preference within a category.
They primarily affect new or reassigned categories, not every turn of an active
sticky session. Earlier eligible plan slots still win.

## Laying out categories and plans

Categories describe **what a model is for**, not who sells it. A good set:

| category | holds | pick |
| --- | --- | --- |
| `cheap` | the small/free models you are happy to run anything on | `pace` |
| `standard` | your everyday mid-tier models | `pace` |
| `deep` | the expensive reasoning models, few requests | `in-order` |
| `long-context` | models with a large window, used rarely | `in-order` |
| `free` | OpenCode Zen free tier, shared bucket | `reset-soonest` |

Use `pace` for a greedy sustainable-budget ranking when the models are
interchangeable. Use `weighted-pace` to spread independent new assignments by
the square root of remaining headroom without favoring short windows, or
`window-protection` to discount providers whose observed trend exhausts early. Use
`reset-soonest` when you deliberately want to drain a bucket that is about to
expire — burst jobs, a free tier — and `in-order` where the order encodes
quality, or where the members share a provider bucket.

Then compose plans from the categories, cheapest first and escalating on
capability, with `free` as the last resort so a capped paid provider never
strands a turn:

```jsonc
"categories": {
  "cheap": {
    "models": ["opencode/deepseek-v4.1-flash-free", "opencode-go/deepseek-v4.1-flash"],
    "pick": { "by": "pace", "path": ["opencode-go", "opencode"] }
  },
  "standard": {
    "models": ["opencode-go/glm-5.3", "openai/gpt-6.1-sol"],
    "pick": { "by": "pace", "path": ["openai", "opencode-go"] }
  },
  "deep": ["claude-agent/opus", { "id": "openai/gpt-6.1-sol", "variant": "high" }]
},
"plans": {
  "daily": ["@cheap", "@standard"],
  "review": ["@standard", "@deep", "@cheap"]
}
```

Rules worth keeping:

- **Sticky within a category.** Automatic routing remembers the exact model
  (provider, model and variant) it last assigned or confirmed at admission for a
  session. For up to an hour of idle time, that model moves to the front of its
   own category, so a strategy rank flip does not churn the
  session between interchangeable models. It never moves across plan slots: an
  earlier literal or category still wins, and a recovered earlier category beats
  the sticky fallback. The hour is a routing preference, not a provider cache
  lifetime; plugin restart drops it harmlessly. Actual primary use and a finished
  turn refresh the clock; diagnostics do not.
- **One copy of a model.** A category is expanded inline, so editing it reaches
  every plan that names it. Never list the same model in two categories that
  appear in the same plan; `expandPlan` keeps the first occurrence and silently
  drops the rest.
- **Variants live in the category.** `{ "id": "...", "variant": "high" }` is how
  a thinking level is expressed, so a "thinking level" is a category of one or
  a variant inside a category, not a separate concept.
- **`pick.path` is a preference, not a requirement.** It only breaks ties, and
  it is ignored by `as listed`.
- **Categories in a budget, not yet.** Budgets still measure project, provider,
  model and plugin; there is no category dimension.

## Backstops that change the arithmetic

| setting | effect on this strategy |
| --- | --- |
| `sharedRateLimits` | several models share one bucket. One 429 cools the group, so never treat the members as independent options in a category. |
| `quotaExemptModels` | listed IDs are never skipped for quota. Use for a model you must always be able to reach, not to paper over a capped account. |
| `exclusiveModels` | one seat at a time. A busy model is skipped and the next candidate wins, so put it inside a category rather than in a plan of its own. |
| `providerCooldownMs` | the floor for a cooldown after a rate limit. A provider-stated reset can extend it, never shorten it. A `*-free` model is different: Zen's free allowance is a daily budget, so its rate limit is held until the next 00:00 UTC instead. A probe or a real successful turn still clears it earlier. |
| `probeRateLimits` | only for accounts where one request is cheap, such as a free tier. A probe spends a slot of the very bucket it is asking about. |
| `budgets` | advisory visibility today. They do not gate selection, so they cannot enforce a pace. |

## Reading the numbers

- Windows are cached for five minutes. Older than that, a source is `stale` and
  its availability becomes `unknown`: it does not block a model, but it has no
  pace and no clock, so it sorts last under either strategy.
- `claude-agent` windows come from rate-limit metadata the plugin observed on
  real calls, so they are stale until a Claude call happens in this session.
- An estimated reset (`resetEstimated`) does not restore eligibility on its own.
- Check the live picture with `/qm-status`, the Usage › Providers tab, or the
  dashboard's quota block before assuming a provider is available.

## Next steps that would make this sharper

1. Per-window targets: let a category say which window it cares about
   (`pick.ignore: ["monthly"]`) so a cheap tier can spend short windows hard
   while a premium tier protects the long one.
2. A category dimension for budgets, so spend can be capped by intent.
