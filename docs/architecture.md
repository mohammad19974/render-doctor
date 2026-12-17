# Architecture

render-doctor turns "this React page feels slow" into a closed loop that a coding agent can run
on its own: **measure → diagnose → fix → prove**. The product is not the measurement (React DevTools,
react-scan and Chrome DevTools MCP all measure). The product is the contract that forces an agent to
justify every change with runtime evidence and to keep it only when a statistical gate says it helped.

## Layers

```
┌──────────────────────── portable Agent Skills (any agent) ───────────────────────┐
│ skills/fix-rerenders/SKILL.md      workflow, rules, verdict table                 │
│ references/fix-catalog.md           F1–F16: evidence → fix → when not to apply     │
│ references/scenarios.md             writing interaction scenarios                  │
│ references/report-schema.md         every field of report / findings / verdict     │
│ scripts/                            the engine (plain Node ESM, JSON in and out)   │
│ skills/write-fast-react/    13 ranked authoring rules, review checklist,   │
│                                     each mapped to the F-id that measures it       │
└────────────────────────────────────────────────────────────────────────────────────┘
┌──────────────────────── Claude Code layer (optional) ──────────────────────────────┐
│ hooks/track-edit.mjs     PostToolUse: record edits, re-measure reminder, lint leads│
│ hooks/require-verdict.mjs Stop: no finishing without a fresh IMPROVED verdict      │
│ agents/render-profiler.md  subagent that measures and returns short summaries  │
│ evals/                   claude plugin eval suite                                  │
└────────────────────────────────────────────────────────────────────────────────────┘
```

The skills work without the plugin layer: SKILL.md itself requires re-measuring after the last edit.
The hooks enforce the same rule in Claude Code, where they exist. `AGENTS.md` is both SKILL.md files,
the fix catalog and the authoring rules compiled for agents that do not load skills.

The two skills split by moment, not by topic. `fix-rerenders` runs when something is slow and a
gain must be proven. `write-fast-react` runs while code is written or reviewed and has no
engine of its own: its rules name the finding (F-id) that would catch each violation, so a hot path
written with it can be proven with the first skill.

## Data flow

```
detect-env.mjs ─► framework, dev URL, React version, Compiler, checks, git state
      │
scenario.mjs  (Playwright: page.click / keyboard.type, step('label') marks)
      │
measure.mjs ──► for each run: new browser context
      │           ├─ addInitScript(collector.iife.js)   ← before react-dom loads
      │           ├─ CDP: Emulation.setCPUThrottlingRate, Performance.getMetrics
      │           ├─ goto(url) → step('load') → scenario → settle
      │           └─ window.__RPA__.dump()  → commits, components, events, LoAF, long tasks
      │         aggregate N runs (medians + samples), symbolicate creation sites and hook call
      │         sites via source maps, read hook variables and dependency text from the source
      ▼
report.json ──► diagnose.mjs ──► findings.json (ranked; F1–F16)
                                   │
                         agent edits one thing  ──► track-edit hook: last-edit.json + lint leads
                                   │
report.json (after) ──► compare.mjs ──► verdict.json + exit code ──► require-verdict hook
```

Every script prints a short human summary and writes the full result to a file, so large data stays
out of the agent's context.

## The collector (`scripts/collector/src.js`)

Built on [bippy](https://github.com/aidenybai/bippy) (the instrumentation library under react-scan),
bundled to an IIFE with esbuild and injected with Playwright's `addInitScript`. It must load before
`react-dom` registers its renderer with the DevTools global hook; injecting after load misses the
renderer entirely. Every callback catches its own errors and records them in `errors[]`: an exception
inside a React commit hook must never break the app under test.

The pure parts are split out so they run under `node --test` without a browser: `collector/values.js`
(value snapshots and the three-way equal / different / unknown comparison, frame parsing, render
buckets) and `collector/fibers.js` (reading fibers: memo wrappers, keyed resets, context reads by
context object, the `useCallback`/`useMemo` that produced a function prop). Values are compared
against a bounded snapshot taken when they were first rendered, never against the live object, so a
value mutated in place and then copied is a real change. A part that is compared by identity (a class
instance, an object beyond the size or depth limits, an object inside a Set) also records a cheap
fingerprint: its exact key count and first 50 own data values, non-enumerable ones included
(primitives by value, objects by identity), an array's length, a Date's time, a Set's or Map's size
and, when small, members, all read through descriptors and the built-in getters (no getter or
subclass code runs; React's own objects keep their identity alone). The same object with a different
fingerprint was mutated in place and is a change. The keys of an object of more than 1000 keys are
listed once per object (a store passed down in every render would otherwise cost milliseconds per
render), so a key added to it in place is not seen; neither are values past the first 50, a typed
array's contents, a change one level below, or `#private` fields. A fingerprint has a budget of 1000
values per snapshot; past it the content is unverified. Anything whose content cannot be seen
(getters, hidden or symbol keys, as on a MobX observable or a react-hook-form `formState`; a function
whose origin cannot be traced, see below) is `unknown`, even when it is the same object, and is never
counted as avoidable. Order is content: a Set, Map or object with the same entries in another order is
a change. React development elements, whose props carry React's key and ref warning getters, are
compared by content.

For each commit (`onCommitFiberRoot`) it walks the rendered fibers and records per component
(name + element creation site):

| Signal | How it is computed |
|---|---|
| Render cost | `fiber.selfBaseDuration` (needs a development or profiling build) |
| Why it rendered | state hooks whose `memoizedState` changed (with value preview and hook index), context values that changed (and whether the new value has identical content: an unstable provider value), props that changed vs. props that are new references with equal values (unstable props), or none of these (wasted render from the parent) |
| Where | element creation site from `_debugStack` (React 19.1+, a generated position, source-mapped later in Node) or `_debugSource` (React ≤ 18, already an original position from the JSX dev transform, so it is not mapped again); owner from `_debugOwner` |
| Unstable prop kinds | for each unstable prop: function, object, array, element (same type, key and props) or date, so the action names the right fix |
| Who scheduled a commit | `root.memoizedUpdaters` (React's own updater tracking in development and profiling builds): the commit, renders and render time are charged to the components that called setState, dispatch or a store update |
| Hook waste (F15, F16) | see below |
| React Compiler | `hasMemoCache(fiber)` (React 19 compiled components) |
| Remounts (F12) | see below; mounts of fibers that already existed (Suspense re-showing preserved content) are not counted |
| Defined in render (F13) | distinct function identities at one creation site, counting new ones first seen during interactions |
| Cascades (F14) | see below |

Browser observers record Event Timing entries (INP and its input / processing / presentation split),
Long Animation Frames with script attribution, long tasks, and React 19.2+ "Cascading Update"
Performance Track marks. Each entry is tagged with the scenario step it started in.

### One cause per render, per step

Besides the reasons above (a render can have several), every render is put in exactly one bucket,
with its render time, under the scenario step it happened in (`byStep[step].why`). A real change
decides first: own state or store value (`state`), a prop other than `children` (`props`), a context
value (`context`). Then `children`: only `children` is a new element. One element or a short
list is compared by value (types, keys, props, a few levels deep): equal means the same output, an
unstable prop like any other. Different, or too large or deep to compare, is not judged: it is
`children`, listed as `unknown` and left out of the score (on a real app 70 % of the renders were
in this bucket while it was counted as needed). Everything else rendered the same output again: `equal-state`
(every changed state hook stored an equal new object), `unstable-context`, `unstable-props`, `parent`
(identical props). When nothing changed and the props are the very same object, no parent created
a new element: the component updated itself (useDeferredValue, a Suspense retry, forceUpdate), which
is `self` and needed. Mounts are `mount`, or `remount` for a same-data remount. The decision is a
pure function (`collector/values.js`, `renderBucket`) with its own unit tests. The step also keeps
its own unstable props and contexts, render-time maximum, list size, hook counters, cascades and
the commits the component scheduled (`triggerByStep`). Known limits: a function prop is compared by
source, so one that closes over changed data counts as unstable; a class component's `setState`
always counts as a state change; `children`-only renders count as needed, so the score is an upper
bound. Because these are counts of renders, they are the
same in every run of the same code.

### Remount detection

bippy reports mounts and updates but not unmounts, so "this element was thrown away and rebuilt" is
inferred. A mount during an interaction counts as a **same-data remount** when:

1. its owner instance (`_debugOwner`) re-rendered in the same commit (only a re-rendering owner can
   produce a new key or a new element type), and
2. the same owner instance rendered this component at this site with an identical data signature at
   or after its own previous render.

The data signature serializes primitive props, Dates and small plain objects or arrays by value;
large, nested or non-plain objects (Map, Set, URL, class instances, typed arrays) by identity; and
skips functions and React elements. Sizes are checked before any key is read, so the signature costs
microseconds even for huge props. Strings over 96 characters keep their length and an FNV-1a hash of the whole string (above 4096 characters the component's data is not judged). A panel re-opened by its own toggle
(the owner did not re-render), a new list row (a new owner instance) and rows that appear after
filtering (data not rendered before) do not match. Unmounts are remembered per commit (up to 5,000 instances, matched against the mounts of that same commit);
instance records live in a `WeakMap` and are collected with their fibers.

A same-data remount whose key is unchanged and whose old parent is still mounted is an item moved to
another parent (a kanban card dragged to another column), not a remount: React cannot move an
instance between parents, but there is no key to fix. A wrapper whose type switched unmounts its old
parent in the same commit, and a wrapper that appeared around the item is a parent created in the
same commit (no alternate fiber yet): both are still counted. The collector's own time, including the unmount
handler's, is reported as `collectorOverheadMs`.

Known gap: a wrapper whose element type switches (`cond ? <A>{children}</A> : <B>{children}</B>`)
remounts `children`, but when those children were created by an owner that did not re-render, the
remount is not counted. The same switch inside the component that creates the children is detected.

### Hook analysis

On every update the collector walks the component's hook list (`fiber.memoizedState`) and the
previous one in lockstep and classifies each entry by shape, which is the same in React 17–19 (only
the effect tag bits differ in React 17):

| Shape | Kind | Recorded |
|---|---|---|
| `{ tag, create, deps }` | effect (`tag` bit 8 passive, 4 layout, 2 insertion; React 17: 4 passive, 2 layout) | runs (`tag` bit 1, HasEffect, set for this commit) and runs whose changed dependencies were all equal by value |
| `[value, deps]` | useMemo / useCallback | recomputes (a new array means a recompute) and recomputes whose changed dependencies were all equal by value, or that had no dependency array |
| `queue` with `getSnapshot` | useSyncExternalStore | changes, and changes to a new object with equal content |
| other `queue` | useState / useReducer | changes, and changes to a new object with equal content |

"Equal by value" uses the same bounded comparison as props (depth 3, 50 keys; plain objects and
arrays by content; Maps and Sets by entries; Dates by time; functions by name, arity and source, the
"same function, new closure" rule of why-did-you-render, so closures over changed values also
match; elements by type, key and props). Other class instances (URL, RegExp, Promise, models) are
equal only as the same object with an unchanged fingerprint, and bound
functions are never equal. The two force-update idioms are not counted as equal-value
changes: a new empty plain object (`setTick({})`) and the `useSyncExternalStore` shim's
`forceUpdate({ inst })`. Anything else equal by value is, including a selector that returns a new
`{ user, cart }` around the same references.
Only re-runs where *every* changed dependency was equal count as waste, so a hook whose inputs really
changed is never reported.

A function whose origin cannot be told is `unknown` instead of "created during render": there is no
owner chain (a production build, an element a Server Component made), the component is compiled by
React Compiler, or the owner took the function from a context value, a state, reducer or store hook
or a ref. A `useMemo` that returns an object holding the function is followed to its dependencies
like a `useCallback`, unless it lists the function among them (then it uses the function, which was
made before it).

Names come after the measurement. For components with a hook signal (at most 120, within a 2 s budget, waste signals first),
`dump()` calls bippy's `getFiberHooks` (a port of React DevTools' react-debug-tools) once. It
re-runs the component with a shim dispatcher and returns each primitive hook with its custom-hook
path and call site. Because that re-run executes the component body again (render-phase side
effects included), `measure.mjs` reads Chrome's script, task and heap metrics before `dump()`, and
the collector keeps only a weak reference to each component's last fiber. Primitives occupy a known number of list entries (useSyncExternalStore and useTransition 2,
useActionState 3, useContext none), which gives each named hook its list index. The mapping is kept
only when the named primitives account for every entry of the hook list and every classified entry
has the shape its name implies; otherwise findings fall back to "hook #i". In Node, `measure.mjs` maps each call site through the source map and reads the original
line: the variable the hook is assigned to (`[pointer, setPointer]`) and the source text of each
dependency (`options`), so a finding names the exact code to change.

### Cascade detection

A commit is a cascade when the previous commit itself caused it, with no trusted user input
(`isTrusted` capture listeners) in between. Two signals:

1. **Same task.** A `MessageChannel` message posted at the end of each commit marks the end of that
   commit's task. A commit that starts before the message arrives, while the previous commit left a
   sync, input-continuous or default lane pending (lane bits 0–5 in React 19, 0–4 in React 17/18),
   was caused by a layout effect or ref callback.
   Work already queued in a transition lane is excluded, and so is any lane that was already pending
   when the last user input arrived: in React 18 a hover update scheduled before a click renders
   right after the click's commit, which is the user's update, not a cascade.
2. **Passive effects.** In React 19 a `setState` inside `useEffect` gets a default lane and renders
   in a later task, which signal 1 cannot see. `onPostCommitFiberRoot` runs after the passive
   effects; if the root then has pending lanes it did not have at commit time, the effects scheduled
   the next commit.

On the demo app both signals together count 54–55 cascading commits across five runs, against 55
"Cascading Update" marks from React's own Performance Tracks (`reactCascadeMarks`, 11 per run; the
latest five-run selftest matched 55 of 55). A miss happens when a keystroke lands between a commit
and its passive effects: input in between means the commit is no longer attributed to the effect.
The cross-check is part of every report. React 18 has no Performance Tracks; there the demo counts 11
per run, one per typed character, as the planted bug implies.

## Diagnosis (`diagnose.mjs`)

Findings are ranked so that each millisecond is counted once and the agent fixes causes before
symptoms:

1. **Root causes**: a state owner whose changes re-render components that did not need to. It is
   charged with the render time its commits wasted: the renders, in the commits it scheduled (from
   `memoizedUpdaters`), that produced the same output again. Commits in which every render was needed
   are the app working, however many components they render, and give no root cause (measured: apps
   written to the authoring rules had their search input reported before this rule). Without updater
   tracking the subtree's update cost is used. If most of its state changes stored a new object with equal
   content, the root cause is the equal-value update (F16), not where the state lives (F7). Findings
   inside that subtree get `alsoFixedBy`, so the agent fixes the root first and re-measures.
2. **Avoidable renders**: one finding per component listing every cause that must be removed
   together (memo only bails out when all are gone; unstable props are listed with their kind),
   plus remounts (F12, F13), cascades (F14) and equal-value updates outside root causes (F16).
3. **Wasted work** (F15): a useMemo, useCallback or effect re-run only because a dependency was
   recreated with the same value, located at the hook call (or inside the custom hook, with the
   caller), with the dependency named. A recomputed useMemo is charged the component's render time;
   a recreated useCallback the memoized children that receive it; effect bodies are not timed. An
   expensive-render finding on the same component is linked to it, because the memo already exists.
4. **Costs**: necessary but expensive work: heavy render bodies (≥ 1 ms per render, react.dev's
   threshold for `useMemo`), large lists (the list plus its rows ≥ 1 ms per render of the list),
   context fan-out.
5. **Interaction** symptoms: the INP breakdown the user feels.
6. **Load-only** costs, which do not matter for an interaction complaint, and the systemic
   suggestion (F11, enable React Compiler).

When a component is compiled by React Compiler, actions say so and steer away from hand-written
`useMemo`/`useCallback`/`memo`.

## The render report (`lib/render-report.mjs`)

`diagnose.mjs` prints it before the findings and writes it to `findings.json`. It adds up the
per-step buckets over the interaction steps (the page load is left out; `--step` takes one step):
the render score (`floor(100 × needed / total)`), the causes by size, the steps, the components
that scheduled the renders with the state that changed, and the components with the most avoidable
renders, each with what exactly was unstable and where its element is created. The score has
react-doctor's bands (75 and 50) and measures one thing only: how much of the rendering was needed.
It says nothing about renders that are needed but expensive; those are the `cost` findings.

`diagnose.mjs --step <name>` runs the whole diagnosis on one step (`lib/steps.mjs`). Every number it
reads is the step's own, recorded by the collector; components that did not render in the step are
left out, and a component whose owner is among them is not handed to a namesake.

The score is also computed in every run (`metrics.renderScore`, from the collector's raw buckets of
that run). On real apps renders vary between runs of the same code, so measure.mjs warns from a
5-point spread and compare.mjs judges a score difference against it (ADR-22).

## CPU profile (`--profile`, `lib/cpu-profile.mjs`)

One extra run after the measured runs, never part of a metric, records a Chrome CPU profile per
step: the CDP `Profiler` samples every 200 µs and is stopped and started again where the step
changes. The collector is installed (the run needs its readiness wait and step marks) under a script
name of its own, so its frames are removed and its time reported apart. measure.mjs maps every
sampled function to its original file:line with the same source maps as the components (sources of
pre-bundled dependencies are resolved against the bundle's path first), and `lib/cpu-profile.mjs`
adds the samples up per step: self and total time per function, a category (your code, React,
libraries, browser work, GC), built-ins filed under the function that called them, and for library
time the nearest function of yours on the stack (`via`). diagnose.mjs prints the profile of the
slowest interaction's step under its `SLOWEST INTERACTION` line (ADR-21).

## Frozen API responses (`lib/har.mjs`)

`measure.mjs --record-har` records the fetch/XHR responses of the last warm-up run into a HAR 1.2
file; the measured runs of that invocation and every later `--har` run answer the same requests
from it (method + full URL + body; repeats in order). Only URLs that are in the file are routed,
and only fetch/XHR requests are answered: code always comes from the dev server, or the after run
would execute the code from before the edit. Requests without a match go to the network and are
counted (`network.live`, the worst run; a warning). A response is left out of the recording, and
named, when replaying it would freeze a wrong answer: the request failed or was aborted, the body
could not be read within 10 s (a stream), or it is shorter than its Content-Length. Service
workers are blocked in both modes, because requests they answer never reach routing and a replay
would stay live without a sign. The file holds response bodies (user data, tokens), so it is written
readable by its owner only (mode 0600) and `measure.mjs` warns when its real path is outside
`.render-doctor/`. It is written to a temporary file that is renamed into place, so a symlink planted at
the target is replaced, not written through, and a failed `chmod` is a warning, not a lost
measurement. The file still keeps query strings as recorded (tokens in URLs, OAuth codes, signed
URLs) and the response bodies, and a request body as a SHA-256, which can confirm a guessed body (a
login form with a weak password): a HAR with real credentials stays private.
Request bodies are stored only as their SHA-256 (`postData._sha256`, empty text), which is all that
matching needs; older files that kept the text still replay. The file's hash is in `config.har`; the gate treats a
different hash, or one replayed side and one live side, as a setup mismatch.

## The gate (`compare.mjs`)

| Step | Rule |
|---|---|
| Same setup | Scenario file and content hash (including the local files it imports), CPU throttle, URL, path, viewport, React build type and API replay must match, otherwise `invalid` |
| Sane measurement | No page errors (uncaught, HTTP ≥ 400, error-boundary or dev-server overlay logs); React commits on both sides; after the change, journey renders or at least recorded user input (zero renders with input is a real win, e.g. state moved to CSS); after must not run the same code as before (`lib/served.mjs`: the app's scripts and stylesheets decide "different"; "identical" needs documents and server payloads equal too, so a Server Component edit is never refused); otherwise `invalid` |
| Same visible behavior | `lib/behavior.mjs`: unmeasured runs capture each settled step (viewport text and styles, form and ARIA state, details/dialogs, images, focus, URL, title). Align each sample by LCS within the step. A field that varies at that position on both sides is ignored with a warning. A stable difference gives `behavior-changed`; `--allow-behavior-change` accepts known differences only. One-sided variation or incomplete captures demote a win to `inconclusive`. Legacy reports with no behavior field are explicitly skipped |
| Primary metrics | Interaction-phase React self time, interaction renders, INP, interaction LoAF time. Load cost is secondary, so mount cost can neither hide nor fake a win |
| Significance | Two-sided exact Mann–Whitney U (tie-aware permutation over midranks) at α = 0.05, plus a practical minimum effect: 5 % for counts; 10 % and ≥ 1 ms for timings. Values identical in every run (render counts) are compared exactly when each side has ≥ 3 runs |
| Drift | A timing must also beat the drift between the two measurements in its direction: the larger of the change in a fixed workload both reports time, and the time-weighted median change in render time of the components that rendered exactly as often on both sides (`lib/drift.mjs`: a change leaves most components alone, and those are a control group) |
| Evidence | Render counts and React render time can carry a verdict. INP and long-frame time confirm one; alone they give `no-change` with the F8–F10 guidance (`inconclusive` when they moved 50%+ beyond the drift) unless `--trust-timings`. Secondary metrics never show `?`; the heap needs 10% and 1 MB. The verdict names its evidence |
| Effect size | Hodges–Lehmann shift (median of pairwise after − before differences) and Cliff's delta |
| Needed renders | A feature that adds UI adds the renders that show it, so a rise in `interactionRenders` or `renders` is excused only when all of this holds: `avoidableRenders` (the render report's avoidable buckets over the journey steps, per run) did not rise at all (after ≤ before, no effect-size tolerance); `judgedRenders` (the journey's renders whose cause could be judged, needed plus avoidable; a rise made of renders that could not be judged, such as `children`, `unknown-props` or `unknown-context`, is not excused) rose with the count; each rise is within max(1, `--min-effect` % of the count); and, for the whole-run `renders`, the rise is also inside the journey (more renders at load are not excused). Excused rows are marked `needed` in `verdict.json` and print as `+ … more, all needed`, with a warning. React render time is judged on its own, so needed renders that cost 10 % or more are still `regressed`. Reports without `judgedRenders` (made by 1.5.0) or `avoidableRenders` are judged by the count alone |
| Verdict | `invalid` first, then `behavior-changed` if the visible output differs; otherwise `regressed` if a carrying metric is significantly worse; `improved` if a carrying primary metric is significantly better, none is visibly worse and no snapshot uncertainty remains; `inconclusive` for an uncertain win or visible but non-significant movement; else `no-change`. Exit 0 only for `improved` |

With five runs per side the smallest possible p-value is 2/252 ≈ 0.0079, which is why many rows show
the same p. Five runs per side detect only large effects; `inconclusive` tells the agent to re-measure
both sides with ten runs instead of guessing.

## Hooks

Both hooks are opt-in per session: they do nothing unless `.render-doctor/ACTIVE` exists (the skill
creates it at the start and removes it at the end). They look for it from the hook's `cwd` up to
`CLAUDE_PROJECT_DIR`, so a `cd` into a subfolder does not switch them off. `session.mjs start`
writes `session=<CLAUDE_CODE_SESSION_ID>` into `ACTIVE` when that variable is set, and the hooks of
another Claude Code session in the same folder ignore it. In a monorepo, `start` in a sub-folder of a
git repository also writes `<repo root>/.render-doctor/ACTIVE-APP` with the folder's relative path, which
the hooks follow when Claude works from the root (a pointer that leads outside its folder is ignored;
`end` removes it and reports a failure to). `ACTIVE` and the pointer are written to a temporary file
and renamed into place, so a planted symlink is replaced, not written through. There is one pointer
per repository: `start` warns when it replaces a pointer to another app's active session, and says
when git could not answer (no pointer then).

- **track-edit** (PostToolUse `Write|Edit|MultiEdit`): for source files anywhere in the project (the
  same set the code fingerprint below counts: scripts, styles, markup, `.json`, `.mdx`, `.svg`,
  `.vue`, `.svelte`, `.astro` and `.env` files; not tests, specs, stories, `__tests__`, `__mocks__`
  or lockfiles) it
  replaces `.render-doctor/last-edit.json` atomically (temp file + rename, never through a symlink) and
  returns `additionalContext` with a re-measure reminder and React Hooks lint leads from
  `static-check.mjs`, or a note that lint did not run.
- **require-verdict** (Stop): blocks finishing when there is no baseline, no verdict newer than the
  session start, an unreadable verdict, a verdict over different setups, a missing after report, an
  edit newer than the measurement, a change of the source code since the measurement, a verdict other than `improved` (including `behavior-changed`),
  or an `improved` that lists a visible change not accepted with `--allow-behavior-change`, each with
  specific guidance. An accepted visible change, or a skipped behavior check, lets Claude finish with
  a `systemMessage` that tells the user.
  The code check compares the `codeState` of the verdict with the code now (`lib/code-state.mjs`:
  a hash of git's blob ids of the source files in the working tree, staged or not, untracked
  included, computed through a temporary index in a private `mkdtemp` folder, so the user's index is
  untouched; git runs with `core.fsmonitor=false` and one time budget covers all its commands, 10 s
  in `measure.mjs` and 6 s of the Stop hook's 10 s). `measure.mjs` records it in `report.json`
  before the first run (and prints a line when it has none: not git, or git took over 10 s) and
  `compare.mjs` copies it into `verdict.json`. An edit through the shell, a formatter or git, which
  the PostToolUse hook never sees, therefore voids the proof. Outside a git repository it is null and
  the hook falls back to `last-edit.json`; when the fingerprint cannot be computed at stop time it
  still decides from the edits it saw and says so in a `systemMessage`. A side effect: computing it
  stores the blobs of changed and untracked, non-ignored files in the repository's object store
  (local only; `git gc` cleans them).
  It blocks at most once per stop: the block is recorded in `.render-doctor/STOP-BLOCKED` (the session
  id), so when another plugin's Stop hook blocked first (`stop_hook_active`) this hook still gets
  its turn. A second stop after its own block ends with a `systemMessage` to the user that the work
  is unproven (a symlinked `.render-doctor` keeps the old rule: `stop_hook_active` alone decides). When
  the only `ACTIVE` found belongs to another Claude Code session (for example after `/clear`
  changed the session id), it says so in a `systemMessage` and never blocks.

## Statistics and noise budget

Render counts are nearly deterministic and carry most gates. Timings vary between runs; `measure.mjs`
reports the median and MAD of every metric and warns when MAD exceeds 15 % of the median. CPU
throttling (4× by default) amplifies main-thread costs so that differences rise above timer noise.
A different Chrome version between before and after only produces a warning, because a browser
update shifts timings but not render counts.
