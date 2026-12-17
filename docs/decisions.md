# Design decisions

Each entry records a decision, the alternatives that were considered, and why. Where the decision
departs from the original plan (`React.md`), the entry says so.

## ADR-1: Build the collector directly on bippy, not on react-scan

**Decision.** The in-page collector uses bippy 0.7 (`instrument`, `traverseRenderedFibers`,
`hasMemoCache`, `detectReactBuildType`) and computes render reasons itself.

**Alternatives.** react-scan's `lite` build (the plan's choice); react-scan full (`onRender`,
`getReport()`); `react-devtools-cdt-mcp`.

**Why.** react-scan 0.5.x pins bippy ^0.5 (no types for newer fibers such as Activity), its public API
has changed twice in a year, its "unnecessary render" signal is compiled off
(`TRACK_UNNECESSARY_RENDERS = false`), and no prebuilt global build of `lite` exists. bippy is the
stable layer underneath. Computing reasons ourselves gives exactly the signals the fix catalog needs
(unstable props by value equality, unstable context values, per-hook state changes).
`react-devtools-cdt-mcp` requires Experimental React and slows every commit; it remains a possible
future adapter.

## ADR-2: One skill for fixing, not two

*Still holds for measuring and fixing. ADR-14 adds a separate skill for a different moment: writing code.*

**Decision.** A single skill, `fix-rerenders`, with the measurement engine in its `scripts/` folder.

**Alternative.** The plan's `fixing-react-performance` and `measuring-react-performance` (gerund
names), with the measuring skill preloaded into the subagent.

**Why.** The two halves are never used apart: a fix without a measurement is exactly what the skill
forbids. One skill means one trigger description to tune and one portable folder to install. Long
outputs stay out of the main context anyway, because every script writes full results to files and
prints a short summary, and the optional `render-profiler` subagent can run the measurements.

## ADR-3: No hard dependency on Chrome DevTools MCP

**Decision.** SKILL.md mentions Chrome DevTools MCP as optional extra evidence; `plugin.json` declares
no `dependencies`.

**Why.** Plugin dependencies across marketplaces are not installed automatically, so a hard
dependency would break installation for many users. The engine already records INP, LoAF and CPU
metrics through CDP itself, and a Chrome trace can be written with `--trace` for DevTools or MCP
analysis. Running MCP tracing during a gated measurement would also change timings.

## ADR-4: No `userConfig` and no `engines` field

**Decision.** Dev URL, start command and run count come from `detect-env.mjs` and command flags, not
from plugin `userConfig`. The manifest has no `engines` field.

**Why.** Auto-detection works in every agent, while `userConfig` exists only in Claude Code and asks
the user questions the project already answers. The `engines` field breaks plugin loading in Claude
Code 2.0.15–2.1.75.

## ADR-5: No SessionStart hook to install dependencies

**Decision.** `measure.mjs` imports `playwright-core` lazily and, when it is missing, prints the exact
`npm install --prefix …` command. SKILL.md has a one-line setup step.

**Why.** The plan itself flagged SessionStart installs as unreliable across environments, and a hook
that installs packages on every session start is slow and surprising. Failing with a precise fix is
simpler and works for agents without hooks.

## ADR-6: Exact Mann–Whitney U with effect sizes and an INCONCLUSIVE verdict

**Decision.** The gate uses a two-sided exact Mann–Whitney U test (tie-aware, permutation over
midranks), a practical minimum effect, Hodges–Lehmann shift, Cliff's delta, and five verdicts.

**Alternatives.** Comparing medians with a fixed margin (the plan's suggestion of 10 %); a t-test.

**Why.** Run times are skewed and samples are small (5 per side), so a rank test without a normality
assumption fits. A margin alone cannot tell noise from effect. `inconclusive` makes the honest answer
("measure more") explicit instead of rounding a visible but non-significant change to "no change" or
"improved". Values identical across runs (render counts) are compared exactly, given at least three
runs per side, which is why render counts carry most verdicts.

## ADR-7: Expensive-render threshold of 1 ms per render

**Decision.** `diagnose.mjs` flags render bodies costing ≥ 1 ms per render (`--expensive-ms` to
change it).

**Why.** react.dev gives 1 ms as the point where memoizing a calculation starts to pay off. The
earlier fixed 2 ms threshold was machine-dependent: on an Apple M5 the demo's planted expensive
component cost about 1.15 ms and was missed.

## ADR-8: Infer remounts from same-data mounts

**Decision.** A remount is a mount whose owner instance re-rendered in the same commit and had just
rendered the same component with identical data (see `docs/architecture.md`).

**Why.** bippy's traversal reports mounts and updates but not deletions, so "unmounted and remounted"
cannot be observed directly. Comparing data signatures per owner instance separates key churn from
legitimate mounts (re-opened panels, new rows, filtered rows). Components with no data props cannot
be judged and are skipped; components defined inside render are caught separately by counting new
function identities (F13).

## ADR-9: Detect cascading updates with two signals and cross-check against React

**Decision.** Same-task detection (a commit before the previous commit's task ended, with urgent
lanes pending) plus passive-effect detection (new pending lanes after `onPostCommitFiberRoot`), with
React 19.2+ "Cascading Update" marks recorded alongside.

**Why.** In React 19 a `setState` inside `useEffect` renders in a later task, so the same-task signal
alone found about 0.7 cascades per run where React marked 6–11. Adding the passive-effect signal
brought the count to React's own within one per five runs (54–55 against 55 marks; a keystroke
between a commit and its effects can hide one). Restricting the same-task signal to urgent lanes
stops work already queued in a transition from being counted, and excluding lanes already pending
at the last user input stops React 18 from reporting a hover update rendered after a click's commit
(a false positive the React 18 selftest caught).
React's marks exist only in 19.2+ development builds, so they are a cross-check, not the source.

## ADR-10: Hooks are opt-in per session and never trust `.render-doctor/` blindly

**Decision.** Hooks act only while `.render-doctor/ACTIVE` exists, never follow a symlinked
`.render-doctor/`, write state atomically, block a stop at most once in a row, and only run an ESLint
found inside the project.

**Why.** The hooks run on every edit and every stop in every project where the plugin is installed.
Outside a perf session they must be invisible. `.render-doctor/` can arrive with a cloned repository, so
it is treated as untrusted input. A stop hook that can block forever traps the user; one that is
bypassed silently hides unproven work, hence the `systemMessage` on the second stop.

## ADR-11: Primary metrics exclude page load

**Decision.** The gate's primary metrics cover only what happens after the `load` step; totals
including mount cost are secondary.

**Why.** Interaction complaints are about the interaction. Moving work into mount (for example
precomputing at module scope) would otherwise look like a regression, and removing mount work would
look like a win for an interaction that did not change.

## ADR-12: Evals in both formats

**Decision.** `claude plugin eval` cases in `evals/` for CI, and skill-creator `evals.json` plus 20
trigger queries in the skill folder for description tuning.

**Why.** The two formats serve different loops (scored CI gate vs. human-in-the-loop skill iteration)
and neither tool reads the other's files. The behavior eval is seeded with a real recorded baseline,
because the eval sandbox has no browser; the end-to-end half is covered by `selftest.mjs`.

## ADR-13: Dependencies install into the skill folder, not `${CLAUDE_PLUGIN_DATA}`

**Decision.** `npm install --prefix "$SCRIPTS"` installs `playwright-core` and `source-map-js` next
to the scripts. Session state (baselines, verdicts) lives in the project's `.render-doctor/`.

**Alternative.** The plan's `${CLAUDE_PLUGIN_DATA}`, which survives plugin updates.

**Why.** `${CLAUDE_PLUGIN_DATA}` exists only in Claude Code, and the skill must run the same way in
every agent. The cost is one reinstall (two small packages, no browser download) after a plugin
update, and SKILL.md's setup step already checks for it. Baselines belong to the project being
optimized, not to the plugin.

## ADR-14: A second skill for writing performant React

**Decision.** `write-fast-react`: 13 ranked authoring rules, a review checklist and a lint
step, with no engine of its own. Each rule names the finding (F-id) that measures its violation.

**Alternative.** Fold the rules into `fix-rerenders`, or rely on the agent's general knowledge.

**Why.** The two skills fire at different moments with different triggers: "this is slow, fix it"
needs a browser and a baseline, "write this component" or "review this diff" needs neither. One
skill for both would either load the measurement workflow for every component written or never
fire while writing, which is when most performance problems are created. General knowledge is not
enough: agents default to blanket `memo`/`useCallback`, which the rules forbid without a memoized
consumer or measured cost, and they rarely know that React Compiler cannot move state, fix keys,
remove sync effects or stop equal-value updates. Mapping each rule to an F-id keeps the two skills
one system: a hot path written with `write-fast-react` can be proven with `fix-rerenders`.

## ADR-15: Hook-level waste from the hook list, names from React's hook inspection

**Decision.** Classify hooks by the shape of their `memoizedState` entry on every update (effect,
memo, state, store), count re-runs whose changed dependencies were all equal by value and state
changes to equal objects (F15, F16), and name hooks only after the measurement with bippy's
`getFiberHooks` plus the original source line (variable and dependency text).

**Alternatives.** why-did-you-render (patches `createElement` and the hooks, compares hook results);
react-render-tracker (a dispatcher trap); react-scan (its unnecessary-render tracking is switched
off in 0.5.x); React DevTools' profiler reasons (no memo or effect dependencies).

**Why.** Reading fibers changes nothing in the app, works with React Compiler output, and costs one
linked-list walk per update. Patching `createElement` or the dispatcher changes what is measured,
and why-did-you-render is archived, React 19 only and documented as incompatible with the
compiler. No existing tool reports *which dependency* of a useMemo or effect was recreated with an
equal value. That is what an agent needs to edit the right line. Running hook inspection once per
flagged component, after the scenario and after Chrome's metrics are read, keeps its cost (a
second render of the component with a shim dispatcher) out of the measurement. Validating every named hook against its observed shape
means a misaligned list degrades to "hook #i" instead of naming the wrong hook.

## ADR-16: Charge root causes with the commits they scheduled

**Decision.** Use `root.memoizedUpdaters` (React's updater tracking in development and profiling
builds) to charge each commit's renders and render time to the components that scheduled it.
State-too-high (F7) and equal-value (F16) root causes use that cost; without updater tracking they
fall back to the subtree's update cost. When most of a component's state changes are equal-value,
F16 replaces F7 as the root cause.

**Why.** The subtree's update cost counts renders that other components caused (in the demo, hover
updates inside List were charged to App's typed state). The updater set is what React DevTools
shows as "what caused this update". For equal-value updates the right fix is to not update, so
recommending to move the state (F7) would send the agent to the wrong change.

## ADR-17: Verify React 18 with the same demo source

**Decision.** `examples/demo-app-react18/` is only a package.json and a Vite config. It serves
`examples/demo-app` with React 18.3.1 from its own `node_modules` through absolute aliases, and CI
runs the selftest on React 19 and 18.

**Why.** A second copy of the demo would drift from the first. Absolute aliases make `react-dom`
resolve `react` from the React 18 folder, so the versions cannot mix. Running it found three real
problems that React 19 runs could not show: React 18's `_debugSource` positions were source-mapped a
second time (wrong lines), a frozen LoAF `scripts` array was sorted in place (a page error that
made verdicts INVALID at random on any version), and a hover update rendered after a click was
counted as a cascade.

## ADR-18: The gate judges each metric at the resolution it is produced with

**Decision.** INP must move by more than one 8 ms Event Timing step; LoAF blocking time must move by
the minimum effect of the frame time behind it (blocking + 50 ms per blocking frame); only counts
skip the rank test when identical in every run; a timing change in the direction the machine moved
(the fixed workload both reports time) counts only beyond that movement; two reports with the same
served-code fingerprint are refused.

**Why.** Measured on identical code (14 reports of the demo, every ordered pair), the plain 5 % rule
said IMPROVED in 13 % of comparisons: 88 against 96 ms INP is one rounding step, and a 3 % slower
frame is 18 % more blocking time. On two real apps identical code still gave IMPROVED and REGRESSED
on timings after these rules. Three more followed from that data. (1) Timings need 10 %: on a
quiet machine two measurements of the same code differed by up to 7 % in React render time. (2) The
drift is read from the reports: components that rendered exactly as often on both sides did the same
work, so the time-weighted median change in their render time (no component weighing more than a
tenth, so one fixed heavy component is not read as drift) is what a timing has to beat; the fixed
workload had stayed flat in the cases that fooled the gate. (3) INP and long-frame time, which have
no such control and moved 13–32 % on identical code, confirm a verdict but cannot carry one without
`--trust-timings`. With these, every ordered pair of identical-code reports I have (272 on the demo,
18 on the two real apps) gives NO-CHANGE or INCONCLUSIVE, never IMPROVED or REGRESSED, and the two
real fixes still give IMPROVED by render count. The price: a fix that only moves INP (F8–F10)
needs the flag and a careful measurement.

## ADR-19: A render score made of counts, one cause per render

**Decision.** The render report scores `floor(100 × needed / total)` over interaction renders, with
every render in exactly one bucket decided in the collector, and react-doctor's bands (75, 50).

**Alternatives.** A score weighted by render time; a penalty score per finding (react-doctor's own
model, which counts lint diagnostics); classifying from the existing multi-valued `reasons`.

**Why.** Counts are identical in every run of the same code, timings are not (ADR-18), and a score
that moves between two measurements of the same code would be read as a change. A penalty per
finding depends on thresholds in `diagnose.mjs`; a share of renders has one definition an agent can
check against the table next to it. Multi-valued reasons cannot be added up (a render with a real
prop change and an unstable one would be both needed and avoidable), so the collector decides once
per render, with a real change winning. `children`-only renders are counted as needed because their
content cannot be compared cheaply; the report names them so the number can be read with that in
mind. The score is not gated: the gate already judges the render count.

## ADR-20: Replay API responses from a recording, and nothing else

**Decision.** `--record-har` / `--har` record and replay fetch/XHR responses with a small matcher
of our own, in HAR 1.2 format, routing only URLs that are in the file.

**Alternatives.** Playwright's `routeFromHAR`; `recordHar` on the context; hand-written `page.route`
mocks in the scenario (still documented, for single endpoints).

**Why.** `routeFromHAR` and `recordHar` record and replay every request, including the app's
scripts: the after run would then execute the recorded code from before the edit, and a full dev
HAR with embedded bodies is tens of megabytes. They also give no count of requests that missed.
Recording only fetch/XHR keeps the file small and the code live, routing only known URLs leaves
every other request untouched, and the matcher is plain data that is unit-tested without a browser.
Request headers are not stored, so cookies and tokens stay out of the file.

## ADR-21: Attribute slow interactions with a CPU profile from an extra, unmeasured run

**Decision.** `measure.mjs --profile` runs the scenario once more after the measured runs, with
Chrome's sampling profiler (CDP `Profiler`, 200 µs) stopped and restarted at every step change, and
adds each step's samples up by function (`lib/cpu-profile.mjs`): self and total time, a category
(your code, React, libraries, browser work, GC), the original file:line, and for library and
built-in time the function of yours that called it. React's own functions are left out of the
function list; their share is reported as the cost of the renders.

**Alternatives.** Parse the `--trace` file; profile inside the measured runs; profile without the
collector installed; stream samples continuously and cut them by timestamp.

**Why.** A real trial cut renders by 22% and left INP at 456 ms, 428 ms of it processing, with
nothing to say which code ran. A trace is large, needs DevTools, and was never read by any tool.
The profiler adds overhead, so it must not run in a measured run (the gate would judge its cost).
Without the collector the page would have no readiness signal and no `step()` marks, so the
collector is installed and its script named (`sourceURL`) so its frames can be removed; its time is
reported apart. Stopping the profiler at each step change gives exact per-step profiles without
mapping V8 timestamps to page time. Pre-bundled dependencies name their sources relative to the
bundle (`../../react-dom/…`), so those are resolved against the bundle's path before being
classified: the first real run classified React as app code until this was done.

## ADR-22: Identical code gives the same verdict every time

**Decision.** (1) When only browser timings moved, within 50% (beyond the machine drift), the verdict
is NO-CHANGE with the F8–F10 guidance, not INCONCLUSIVE. (2) A secondary metric that moved without
significance is `same`, not `better?`/`worse?`; the JS heap needs 10% and 1 MB. (3) The render score
is computed in every run; measure.mjs warns from a 5-point spread, and compare.mjs calls a score
difference noise when it is under 3 points, inside about two standard errors of the per-run scores
(from their MAD), or not significant.

**Why.** On a real app, identical code gave INCONCLUSIVE and then NO-CHANGE: INP and long-frame time
move 13–32% between measurements of the same code (ADR-18), and INCONCLUSIVE ("measure more") could
never settle them, because browser timings cannot carry a verdict however many runs are added. The
same measurements printed `heapMB … worse?` for a small move that garbage-collection timing explains, and the
render score went from 65 to 62 (avoidable renders 1554 → 1785) with nothing saying that this is the
app's own run-to-run variation (timers, network, debounce). A move of 50% or more is beyond any
noise seen on identical code, so it still asks for a careful re-measurement. On the demo, 90
ordered pairs of identical-code measurements (two of the ten under full CPU load) all give
NO-CHANGE.

