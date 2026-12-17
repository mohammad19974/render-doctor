# Output files

All paths default to `.render-doctor/`. Every number is per run (median over runs unless noted).

## report.json (measure.mjs)
- `timing`: `{ totalMs, runMedianMs, scenarioMedianMs }` — wall-clock elapsed ms for the whole
  `measure.mjs` invocation, median per-run wall ms, and median per-run scenario ms.
- `config`: `{ url, path, scenario, scenarioHash, scenarioImports?, runs, cpu, warmup, viewport }`.
  `scenarioHash` is a SHA-256 prefix over the scenario file and every local file it imports,
  recursively (relative `import` / `export … from` / `import()` / `require()` and
  `new URL('./x', import.meta.url)`; packages are not followed); compare.mjs refuses a verdict when
  it changes. `scenarioImports` lists those files relative to the scenario's folder (absent when
  there are none; the hash is then the hash of the scenario file alone, as in older reports).
- `environment`: `{ chrome, headless, node, os, cpu }` — for reproducibility.
- `react`: `{ version, buildType }` — buildType `development` | `profiling` | `production` | null.
- `config.har`: `{ file, hash, entries }` when API responses were replayed (`--record-har` / `--har`),
  else `null`; `network`: `{ replayed, live, liveRuns }` — API requests per run answered from the file
  (median), sent to the live backend (the worst run) and in how many runs. compare.mjs warns when a
  side has live requests or the two sides differ in `replayed`. compare.mjs refuses a verdict when the two reports differ in `config.har.hash`.
  `config.appDir`: the app's folder relative to the monorepo root (`--app-dir`, or detected).
- `networkByStep.<step>` counts observed page fetch/XHR traffic in measured runs, with or
  without HAR replay. `requests`, `gets`, `httpErrors` (HTTP ≥400), `failed` (including
  cancellations), `pending` (unfinished when capture stops) and `crossStep` (finished under
  a later step label) are **means** across runs, including zeroes. `peakRequests` is the
  maximum count in a run; `runsWithErrors` counts runs with an HTTP or transport error.
  A request belongs to its starting step. A response can have an HTTP error and then fail in
  transit; categories overlap. No URLs, headers, bodies or timing values are recorded by these
  counters. They do not distinguish cache hits, retries, framework traffic or the caller.
- `codeState`: `{ hash, files }` — a fingerprint of the project's source files as they were in the
  working tree before the first run (taken by `lib/code-state.mjs`): a hash of git's blob ids of the
  files, staged or not, untracked ones included, ignored ones excluded, computed through a temporary
  index so the user's index is untouched. Tests, specs, stories, `__tests__`, `__mocks__`, lockfiles
  and `.render-doctor/` are not source. `null` outside a git repository.
- `served`: `{ v, hash, code, rest, resources, payloads, unread }` — fingerprint of what the browser
  received during the warm-up run (`v: 2`; older reports have only `{ hash, resources, unread }`).
  `code` hashes the app's own scripts and stylesheets; `rest` hashes documents, server-rendered
  payloads (RSC `text/x-component`, `?_rsc=`, loader `.data` responses; `payloads` counts them) and
  cross-site scripts; `hash` covers both and is `null` when either is unknown. Dev-server stamps are
  stripped before hashing (timestamp cache-busters of any short name, Next.js HMR and request ids,
  webpack's hot-update hash, inline source maps), and an empty or 304 script body is fetched again.
  compare.mjs refuses a verdict when both parts are equal (the edit never reached the page); equal
  `code` with a different `rest` (a Server Component or loader edit) is `skipped`, never refused.
  `unread` counts bodies that could not be read; the whole field is `null` with `--warmup 0`; an
  unknown fingerprint never blocks a verdict.
- `warnings[]`: read these first.
- `metrics.<name>`: `{ median, mad, samples[] }` over runs. Lower is better for all:
  - `interactionRenders`, `interactionSelfMs`, `interactionLoafMs` — renders, React render time and LoAF
    blocking time excluding the initial load (step `load`). Primary gate metrics, with `inpMs`.
  - `inpMs` — interaction to next paint (worst interaction, ignoring one per 50; Event Timing API,
    which rounds durations to 8 ms: the gate ignores a difference of one step).
  - `interactionBlockingFrames`, `blockingFrames` — long animation frames that had blocking time,
    outside the load and in the whole scenario. Not gated: the gate uses them to scale the minimum
    effect of the two LoAF blocking-time metrics.
  - `cascadeCommits` — commits caused by the previous commit (setState in an effect) during interactions.
  - `reactCascadeMarks` — React 19.2+ DEV "Cascading Update" marks during interactions (cross-check).
  - `interactionMounts` — component mounts during interactions.
  - `interactionInputs` — trusted user input events during interactions (proof that the scenario drove
    the page; not gated).
  - `commits`, `renders` — React commits and component renders in the whole scenario.
  - `reactSelfMs` — sum of component self render time (dev/profiling builds only).
  - `loafCount`, `loafBlockingMs` — Long Animation Frames and their blocking time.
  - `longTaskMs`, `scriptMs`, `layoutMs`, `taskMs`, `heapMB` — Chrome CDP Performance metrics.
  - `renderScore`, `avoidableRenders`, `judgedRenders` — the render score, the avoidable interaction
    renders and the judged ones (needed plus avoidable: the journey's renders whose cause could be
    judged, so not `children`, `unknown-props` or `unknown-context`) of each run on its own (same
    definition as `renderReport`). The score is not gated: its spread is the noise a score difference
    has to beat; measure.mjs warns from a 5-point spread, compare.mjs judges the score difference
    against it. `avoidableRenders` and `judgedRenders` decide whether a rise in render counts is a
    regression (see verdict.json). `judgedRenders` is recorded from the version after 1.5.0.
  - `collectorOverheadMs` — time spent by the collector itself inside React's commits. It is part of
    `scriptMs`, `inpMs` and the LoAF metrics (not of React render time or render counts) and grows
    with the number of renders, so those three shrink a little more than the app's own work when a
    fix removes renders. measure.mjs and compare.mjs print it.
- `components[]`, sorted by `selfMs`:
  - `name`, `site` (where the element is created, source-mapped; `generated` keeps the dev-server
    position; `mapped: false` when no source map could be read, and the position is then in the
    served bundle), `definedAt`, `owner` (name of the component that created the first element seen).
  - `key` (name + creation site as served, the component's identity in a report) and `ownerKeys`
    (keys of up to 8 components that create this one). diagnose.mjs builds the component tree from
    them, so two components with the same name are never charged with each other's subtree. Empty
    for the root, for elements created by Server Components and in production builds (React keeps
    no owner there); diagnose then falls back to `owner`.
  - `memo`, `compiler` (React Compiler memo cache detected; React 19 only), `instances`. `memo` is
    also true for the component inside `memo(forwardRef)`, `memo(C, compare)` and `memo(Class)`,
    which is one entry (the wrapper fiber is not reported separately).
  - `site.file` may be `webpack-internal:///<module id>` (kept whole, mapped by symbolicate).
  - `renders`, `selfMs` (medians), `maxSelfMs`, `mountsPerRun`, `updatesPerRun`.
  - `reasonsPerRun`: `state`, `props` (real value change), `unstable-props` (new reference, equal value),
    `context` (real change), `unstable-context` (new object, same content), `parent-equal-props` (wasted), `parent`.
    `reasonsPerRun` also has `unknown-props` and `unknown-context`: values that could not be compared.
  - `unstableProps`, `changedProps`, `unknownProps`, `contexts`, `unstableContexts`, `stepsPerRun`:
    per-key counts (a context in `unknownProps` is `<Name> (context)`).
  - `unknownPropKinds`: why a value could not be compared: `function` (an inline function that is not
    a handler), `function-deps`, `bound-function`, `instance`, `hidden-keys` (non-enumerable or symbol
    keys), `accessors` (getters, never run), `large`, `deep`, `ref`, `react-type`, `set-of-objects`,
    `map-of-objects`, `throws`, `unseen` (the previous value was never recorded). Values are compared
    against a snapshot taken when they were first rendered, never against the live object.
  - `stateHooks`: `{ "hook#i": { perRun, last (value preview), steps } }` — which useState/useReducer
    (by call order) changed, and in which step.
  - `typeCount` — distinct function identities seen at this call site; `interactionTypesPerRun` — new
    ones first seen during interactions (F13 needs ≥ 3 and at least half of the interaction mounts).
  - `interactionMountsPerRun`, `sameDataRemountsPerRun`, `keyedResetsPerRun`, `sampleKeys` — remounts
    during interactions; `sameDataRemountsPerRun` counts mounts for which React unmounted, in the same
    commit, an instance of the same component that the same owner instance had given the same data;
    deliberate keyed resets (the key follows an owner state or prop) are excluded and counted in
    `keyedResetsPerRun`.
  - `cascadeSetsPerRun`, `cascadeMsPerRun`, `cascadeSteps` — state updates that caused a cascading commit.
  - `unstablePropKinds`: `{ prop: function | object | array | element | date }` for unstable props.
  - `byStep`: `{ <step>: { mounts, updates, selfMs, maxSelfMs, maxPerCommit, newTypes, cascadeMs, reasons,
    why, whyMs, unstableProps, changedProps, contexts, unstableContexts } }` — the component in each
    scenario step, with the same meaning as the whole-run fields of those names (`newTypes`: function
    identities first seen in the step). `hooks[].byStep` holds the hook counters per step.
    `diagnose --step` reads only these, so nothing of another step enters its findings. `why` puts every render in
    exactly ONE bucket (`whyMs`: its render time): avoidable `parent` (identical props), `unstable-props`,
    `unstable-context`, `equal-state` (state set to an equal new object), `remount` (same-data remount);
    needed `state`, `props`, `context`, `children` (only `children` is a new element: content unknown),
    `self` (same props object: the component updated itself through a deferred value, a Suspense
    retry or forceUpdate), `mount`. A real change wins over an unstable one. `reasonsPerRun` has
    `self` too, so such a render is never reported as a wasted parent render. The render report and `diagnose --step` read it.
  - `triggerByStep`: `{ <step>: { commits, renders, ms, avoidable, avoidableMs } }` — the commits the
    component scheduled in each step and what they rendered.
  - `triggerAvoidablePerRun`, `triggerAvoidableMsPerRun` — of the renders in the commits this component
    scheduled, those in an avoidable `why` bucket, and their render time. A root cause needs at least
    10 per run, and its `impactMs` is that time.
  - `triggersPerRun`, `triggerRendersPerRun`, `triggerMsPerRun`, `triggerSteps` — commits this component
    scheduled (setState, dispatch, store update) and the renders and render time they caused, from
    React's updater tracking (React 18+ development and profiling builds). `null` when React did not
    report updaters (React 17, production builds); diagnose then estimates from the subtree.
  - `hooksNamed` — true when hook names and call sites came from React's hook inspection.
  - `hooks[]`, one per hook the collector could classify, in hook-list order:
    `{ i, kind (memo | effect | layout-effect | insertion-effect | state | store), name (Memo, Callback,
    Effect, State, Reducer, SyncExternalStore… or null), part (> 0 for internal entries such as the
    useSyncExternalStore subscription), path (custom hooks it is inside, outermost first, without the
    "use" prefix), site, via (the call of the outermost custom hook in the component), code, variable,
    deps (dependency source text), updatesPerRun, recomputesPerRun (memo), runsPerRun (effects),
    unstablePerRun (re-runs whose changed deps were all equal by value), noDepsPerRun, unstableDeps
    ({ depIndex: count }), depKinds, changesPerRun, equalChangesPerRun (state/store set to a new
    object with equal content), last (value preview) }`. Hooks are inspected after the measurement,
    only for components with a hook signal, so naming adds no measurement overhead.
- `readiness`: `{ firstCommitTimeoutMs, quietTimeoutMs, quietMs, states[], firstCommitMs[], lateRuns,
  lateSteps[] }` — how each measured run started. `states[i]` is `ready` (React committed, then made
  no commit for `quietMs`), `busy` (it never went quiet within `quietTimeoutMs`) or `no-commit` (React
  had not committed when `firstCommitTimeoutMs` ran out: `--ready-timeout`, default 5 s × `--cpu`, at
  least 10 s). `lateRuns` counts the `no-commit` runs in which React rendered later, and `lateSteps`
  the steps its first commit fell into; measure.mjs and compare.mjs warn about them. Absent in older reports.
- `behavior`: `{ version, samples[] }` — what the user sees at the end of every scenario step, recorded
  in the runs that are not measured (all warm-ups and at least one extra run, at least
  `config.behaviorSamples` in total, default 2). `samples[i]`: `{ run, steps[] }`, and each step: `{ step, settled,
  unsettled? (why the page had not settled), url, title, focus, styles[], texts[], controls[],
  truncated, masked }` or `{ step, error }` when the snapshot could not be taken. `masked` counts
  visible text runs replaced by placeholders under `config.dynamicText` CSS selectors. `texts[]`: one string per
  visible text in the viewport, `"<index into styles>\t<text>"`, in document order (text in one block
  with one style is one entry, at most 1500 entries of 160 characters). `styles[]`:
  `"color|background|font-size|font-weight|font-style|text-decoration|text-transform|opacity"`
  (background: the nearest ancestor's that is not transparent). `controls[]`:
  `"<kind>\t<name>\t<state>"` for inputs, selects, textareas, images, `<details>`, `<dialog>`,
  disabled buttons and elements with an `aria-checked / -selected / -expanded / -pressed / -current /
  -disabled / -invalid` attribute (a password's value is stored as its length). compare.mjs compares
  the samples of both reports (`verdict.json`: `behavior`). The texts are the page's content: keep
  reports in `.render-doctor/`. Absent in older reports.
- `pageErrors[]`: uncaught page errors (first stack frames), HTTP ≥ 400 on the page load, and errors that
  React error boundaries or dev-server overlays only log (`console.error: …`); any entry makes
  compare.mjs return `invalid`.
- `steps[]` includes explicit scenario steps even if no component committed. `stepMetrics.<step>`:
  per-step `renders`, `selfMs`, `loafMs`, `inpMs` (median + samples).
- `interactions[]`: slowest Event Timing entries with `input / proc / present` breakdown and `step`.
- `loafScripts[]`: scripts most often responsible for long animation frames, with their steps.
- `trace` (`--trace`; otherwise null): path of the Chrome trace, recorded in one extra run after the
  measured ones (not part of any metric).
- `cpuProfile` (`--profile`; otherwise null): `{ cpu, samplingUs, frames, unmappedFrames, steps }`.
  One extra run after the measured ones (not part of any metric) records a Chrome CPU profile per
  step. `steps.<step>`: `{ cpuMs, measurementMs (the collector's own time, left out), categories[]:
  { category (app | react | library | browser | gc), label, ms, pct }, functions[] (heaviest by self
  time, React's own functions left out), app[] (your functions by total time), packages[] }`. A
  function: `{ name, category, pkg, location (original file:line; a built-in shows "in <caller>"),
  selfMs, totalMs, pct, via: { name, location, ms } }` — `via` is the function of yours that called a
  library or built-in. Times are of the profiled run, at the measured CPU throttling.

## findings.json (diagnose.mjs)
`stateActivity[]` groups the network counters (`api`, null on older reports) with the most
active observed readers in the same step. `readerCount` counts rows before the top-10 limit.
Each reader has `component`, `kind` (state, store, context), `hook`, `changes` and `equal`.
For hooks these are mean value changes and equal-content replacements per run. For context
these count renders classified as context or unstable-context, and the unstable subset.
Neither is a trace of setter calls. A request and a change in the same step do not prove a
causal link. Use `--step <name>` to isolate a step and `check.*` to verify the result.

`renderReport` (null for reports without `byStep`): `{ scope (interactions | step | load), steps[], score
(0–100: floor of the share of the judged renders that were needed), label (good ≥ 75, needs work ≥ 50,
critical), renders, needed, avoidable, unknown (only `children` changed and they differ or are too deep
to compare: not in the score), ms, avoidableMs, causes[]: { cause, renders, pct, ms, avoidable, class
(avoidable | unknown | needed), fix, meaning,
components[] (the three largest: name, location, renders), componentCount },
bySteps[]: { step, renders, avoidable, score }, schedulers[]: { name, location, commits, renders, ms,
state[] }, components[]: { name, location, definedAt, owner, thirdParty, renders, avoidable, ms,
avoidableMs, causes, why[]: { cause, renders, fix, detail } } }`. Per run; the page load is left out
unless the scenario has no step. With `--step <name>` the report, `headline` and the findings cover
that step only (`step` is set); every count is of that step alone (long-script time is shared out by
the number of long frames).

`cpuProfile` (reports measured with `--profile`; otherwise null): the `report.json` profile of one
step, with `step` and `cpu` added — the `--step` asked for, else the step of the slowest interaction,
else the step with the most CPU time.

`findings[]`: `{ id, kind (root-cause | avoidable-renders | wasted-work | cost | interaction | load-only |
systemic), symptom, fix ("F1+F2" when causes combine), causes[], alsoFixedBy, component, location,
componentAt?, definedAt, thirdParty?, appOwner?, evidence, action, impactMs, props?, context?, step?, hook?, hooks? }`,
ordered with app-owned findings first (root causes, then avoidable re-renders / costs by ms), then
`interaction`, then `thirdParty` library findings, then `load-only` and `systemic`. Hook findings put
`location` at the hook call and `componentAt` at the element. A location ending in "(bundle position)"
could not be source-mapped: search the source for the component or hook instead of opening that line.

Symptoms: `state-too-high`, `equal-value-update`, `memo-defeated-unstable-props`, `context-value-unstable`,
`wasted-parent-render`, `remount-unstable-key`, `component-defined-in-render`, `cascading-update`,
`unstable-hook-deps`, `context-broad-consumers`, `expensive-render`, `large-list`, `slow-interaction`,
`long-script`, `systemic-memoization`. Options: `--top N`, `--expensive-ms 1` (per-render threshold for F5).

A finding repeated at several creation sites of one component carries `duplicateOf` (the id of the one
that is printed, which lists the other sites in `alsoAt`).

## verdict.json (compare.mjs)
`stateActivity: { before, after }` holds those step summaries for the dashboard. They are
diagnostic only. A handled failure can be the point of a rollback test; a lower request count
alone never proves a render improvement.

`renderScore`: `{ before, after, change }`, each side `{ score, label, renders, avoidable, perRun }`
(`perRun`: `{ min, max, samples }` of the per-run scores, or null) — shown, not judged (the gate
judges `interactionRenders`); null when a report has no `byStep`. `change`: `{ diff, p, status
(better | worse | noise) }` when both sides have three or more per-run scores: `noise` when the
difference is under 3 points, inside the run-to-run spread, or not significant.

`{ verdict: improved | no-change | regressed | inconclusive | behavior-changed | invalid, perfVerdict,
mismatches[], broken[], warnings[], behavior, codeState, metrics[]: { metric, before, after, deltaPct,
shift, cliffsDelta, p, status, needed? }, collectorOverheadMs: { before, after }, steps[], components[] }`.

- `codeState`: the after report's `codeState` (`{ hash, files }` or null). The Stop hook hashes the
  code again at the end of the session; a different hash means the code changed after the measurement
  (a shell edit, a formatter, git) and the verdict no longer covers it.
- `avoidableRenders` is a judged metric (a counted one, like the render counts): the avoidable renders
  of the journey steps per run (the render report's `parent`, unstable props or context, equal state
  and remount buckets). A rise in `interactionRenders` or `renders` is excused (the row carries
  `needed: true`, shown as `+ … more, all needed`, with a warning: a feature adds the renders that
  show it) only when `avoidableRenders` did not rise at all (after ≤ before), `judgedRenders` rose
  with the count (a rise of renders that could not be judged is not excused), each rise within
  max(1, `--min-effect` % of the count), and, for `renders`, the rise is also inside the journey. Any
  other rise is a regression. React render time is judged on its own, so needed renders that cost 10%
  or more React time are still `regressed`. A report without `judgedRenders` (1.5.0) or
  `avoidableRenders` is judged by the count alone.

- `behavior`: `{ status (same | changed | uncertain | skipped), allowed, reason?, steps?, checkedSteps, samples?:
  { before, after }, differences[]: { step, kind (style | text | removed | added | control | url |
  title | focus), count, message }, ignored[]: { step, what, count, example }, maskedSteps[],
  uncertain[]: { step, kind (unstable | incomplete), message, what?, side?, count? }, notes[] }`.
  Align every sample to the first before snapshot by longest common subsequence of visible texts
  and control names. Fixed times are compared like any other text. Only fields varying at the same
  position on both sides with matching value sets or clock/ID patterns go to `ignored[]`.
  One-sided variation, conflicting outcomes, inconsistent journeys, too few
  samples, missing, unsettled or truncated captures go to `uncertain[]`. Any uncertainty demotes
  a performance win to `inconclusive` (exit 1), even with `--allow-behavior-change`. A confirmed
  difference has priority; both lists are preserved. `skipped` is for legacy reports without a
  behavior field and does not block a verdict.
- `behavior-changed` (exit 1): `behavior.status` is `changed` and `--allow-behavior-change` was not
  given. It outranks every performance verdict (`perfVerdict` keeps what the numbers alone say) and
  is outranked only by `invalid`. It is not `invalid` because measuring again cannot repair it: the
  code has to change. With `--allow-behavior-change` and no uncertainty the verdict is `perfVerdict`, `behavior.allowed`
  is true and the differences are kept; the Stop hook then lets an `improved` verdict pass and shows
  the differences to the user.

- Significance: two-sided exact Mann–Whitney U (tie-aware permutation over midranks; normal approximation
  for large samples) at `--alpha` (0.05). Counts that are constant within each side (renders, commits,
  mounts, cascades) are compared exactly, given at least 3 runs per side; timings are always tested.
- Practical threshold: `--min-effect` (5%) of the before value for counts; `--min-timing-effect` (10%)
  and at least 1 ms for time metrics, plus the drift between the two measurements in the direction of
  the change: the larger of `machineDrift` (the fixed workload both reports time) and `controlDrift`
  (`{ ratio, pct, components, weighting }`: the median change in render time of the components
  that rendered exactly as often on both sides, weighted by render time with no component weighing
  more than a tenth (`weighting: time`), or every component alike when there are ten or fewer
  (`weighting: equal`); null with fewer than five such components).
- `evidence`: what an `improved` or `regressed` verdict rests on: `render-count`, `react-render-time`
  or `browser-timings`. Browser timings (`inpMs`, `interactionLoafMs`, `scriptMs`, `loafBlockingMs`)
  carry a verdict only with `--trust-timings` (`trustTimings: true`); without it a change in them
  alone is `no-change` (with a warning on what to do for an F8–F10 fix), or `inconclusive` when one
  of them moved 50% or more beyond the machine drift.
- Two metrics have a floor set by how they are produced: `inpMs` must move by more than one 8 ms
  rounding step, and the LoAF blocking-time metrics must move by `--min-effect` of the frame time
  behind them (blocking time + 50 ms per blocking frame), because blocking time counts only the part
  of a frame above 50 ms and so magnifies small shifts.
- `improved` needs a significant primary win and no primary metric that is visibly worse (`worse?`);
  otherwise a visible but untested change of a metric that can carry the verdict gives `inconclusive`.
- `heapMB` needs 10% and 1 MB to be `better` or `worse`.
- `invalid`: page errors, a setup mismatch (`mismatches[]`: scenario file or content, CPU throttle, URL,
  path, viewport, React build type; `--allow-mismatch` downgrades it to a warning, but the Stop hook
  never accepts such a verdict), or a broken measurement (`broken[]`: no React commits on a side; no
  journey renders and no user input after the change while before had renders, where zero renders
  WITH recorded input is a real result and only adds a warning; or the after run was served
  byte-identical code to the before run (`served`), which `--allow-mismatch` turns into a
  warning for a deliberate noise check). `sameCodeCheck` is `identical` / `different` / `skipped`;
  `sameCodeReason` says why a check was skipped: `no-fingerprint` (an older report or `--warmup 0`),
  `version` (fingerprints of two different formats), `server-output` (same client code, different
  server output: a server-side edit), or `null`.
- `shift`: Hodges–Lehmann estimate of after − before (metric units). `cliffsDelta`: −1 = every after run
  is lower than every before run.
- `status`: `better` / `worse` (significant and practical), `better?` / `worse?` (practical, not
  significant; primary metrics only — a secondary metric that moved without significance is `same`),
  `same`.
