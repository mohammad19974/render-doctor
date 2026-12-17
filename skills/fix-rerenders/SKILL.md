---
name: fix-rerenders
description: Finds and fixes React performance problems using real runtime measurement. It drives the running app in Chrome with a scripted scenario, records every component render and why it happened (props, unstable references, state, context, parent cascade), remounts, cascading updates, INP and long animation frames, then fixes the worst offenders one at a time and proves each gain with a statistical before/after gate. Use when the user says a React or Next.js app, page or component is slow, laggy, janky or re-renders too much, reports bad INP or typing/scrolling lag, or asks to profile or optimize React rendering (including "react-scan"-style analysis).
license: MIT
compatibility: Node 20+, Google Chrome or Chromium, a React 17–19 app runnable in development mode.
metadata:
  version: "1.5.0"
---

# React performance fix (measure → diagnose → fix → prove)

Never optimize React by guessing. Every change in this workflow must be justified by a
measured finding and kept only if a re-measurement proves it helped.

`SCRIPTS` below is the `scripts/` folder next to this file: `${CLAUDE_SKILL_DIR}/scripts` in
Claude Code, otherwise the `scripts/` folder in the directory that contains this SKILL.md.
Shell variables usually do not persist between agent commands, so write the absolute path into
every command. Run every script with `node`.

## 0. One-time setup

```bash
[ -d "$SCRIPTS/node_modules" ] || npm install --prefix "$SCRIPTS"   # playwright-core + source-map-js only
```
Chrome is found automatically (`channel: chrome`); otherwise pass `--chrome <path>` or set `CHROME_PATH`.

## 1. Start a session

```bash
node "$SCRIPTS/detect-env.mjs"                      # React version, framework, dev URL, running servers, workspaces, checks
node "$SCRIPTS/session.mjs" start                   # creates .render-doctor/, .render-doctor/.gitignore, and ACTIVE (skip for profile-only audits)
```

Read the `!` notes it prints (monorepo workspaces → re-run with `--cwd <app-workspace>`, running
local servers, old React versions, uncommitted files). Note the project's `typecheck` / `lint` /
`test` scripts: you must run them after each edit. `.render-doctor/.gitignore` is created automatically
so reports, traces and auth state stay untracked in git. Started in a sub-folder of a git repository,
`session.mjs start` also leaves `.render-doctor/ACTIVE-APP` at the repository root, which the hooks follow
when Claude works from the root; `end` removes it.

The app must run in **development mode** (render timings need a dev or `react-dom/profiling` build).
If `detect-env`'s dev URL (or a reported running local server) already responds (`curl -sf <url>`),
use it. Otherwise start the dev script in the background and wait until the URL responds. With only
a production URL you can still measure render **counts and reasons**, not timings — say so.

## 1b. Auth (if the app requires login)

Capture a logged-in storage state **once** (never commit auth files; `.render-doctor/.gitignore` keeps
them untracked, or save outside the repo):

```bash
node "$SCRIPTS/probe.mjs" --url http://localhost:3000/login --save-auth .render-doctor/auth.json
```

Pass `--storage-state .render-doctor/auth.json` to `probe.mjs` and `measure.mjs` below.

## 2. Write the scenario (the most important step)

Need routes, entity IDs or visible button/tab names before writing the scenario? Inspect the live page:

```bash
node "$SCRIPTS/probe.mjs" --url http://localhost:3000 --path / --storage-state .render-doctor/auth.json --link-match "/builder/"
```

Reproduce exactly the interaction the user says is slow. A scenario is an ES module:

```js
// .render-doctor/scenario.mjs
export const path = '/editor';                       // optional, appended to --url
export default async function ({ page, step, check }) {
  await page.waitForSelector('[data-testid=editor]');
  await step('type-title');                           // label → per-step attribution
  await page.click('[data-testid=title]');
  await page.keyboard.type('Hello performance', { delay: 30 });
  await check.text('[data-testid=preview]', 'Hello performance');   // what must keep working
  await step('open-panel');
  await page.click('text=Settings');
  await check.visible('[role=dialog]');
}
```

- Use real input (`click`, `keyboard.type`), never `fill()`: only real input produces INP data.
- End each step with a `check` on the result the user is waiting for (`check.text`, `.value`,
  `.visible`, `.hidden`, `.count`, `.style`, `.url`, or `check(condition, message)`). It waits for
  that result, and a fix that breaks it fails the measurement with the step and the difference.
  The gate also compares what is visible at the end of every step by itself (section 6); a
  `check` covers what that cannot see (see `references/scenarios.md`).
- No full-page navigation after the first `step()` (a form that posts, a plain `<a href>`,
  `page.goto`, `page.reload`): the run fails, because the recorder lives in the document. Log in
  and open the page before the first `step()`; inside the journey use the app's own links.
- Validate selectors quickly before running 5 throttled runs:
  `node "$SCRIPTS/measure.mjs" --url http://localhost:3000 --scenario .render-doctor/scenario.mjs --dry-run`
  (runs once unthrottled and reports the exact failing `step()` label and selector tip).
- **Dynamic routes / entity IDs:** ask the user for a URL, discover one with `probe.mjs --link-match`,
  or navigate from the list/home page **before** calling `step(...)` (setup stays in `load`).
- Read `references/scenarios.md` for selector pitfalls (`{ exact: true }`, `:visible`, dynamic
  sidebars), mocking the network, scrolling, drag-and-drop and Playwright codegen. The scenario is
  frozen for the whole session: `compare.mjs` refuses a verdict if its content changes.

## 3. Measure the baseline

```bash
node "$SCRIPTS/measure.mjs" --url http://localhost:5173 --scenario .render-doctor/scenario.mjs \
  --runs 5 --cpu 4 --out .render-doctor/before.json --label before
  # add --storage-state .render-doctor/auth.json when the app requires login
```

- **The app calls a backend?** Add `--record-har .render-doctor/api.har` to this first measurement, and
  `--har .render-doctor/api.har` to every later one. The fetch/XHR responses are recorded once and replayed
  in every run, so backend latency and changing data stop adding noise (code is never replayed).
  Read the warning about requests that still went to the live backend. The HAR holds the API
  responses (user data, tokens in response bodies): keep it in `.render-doctor/` (written mode 0600,
  request bodies stored only as a SHA-256), and commit one only when it was recorded against test data.
- **Running from a monorepo root?** Pass `--app-dir <app folder>` (or run from the app folder).
- `--runs 5` (minimum 4) so the gate can reach significance. `--cpu 4` emulates a mid-range laptop.
  `measure.mjs` prints per-run and total elapsed time so you can plan your re-run budget.
- You do not wait for hydration in the scenario: after the page loads, `measure.mjs` waits until React
  has committed and then stopped committing (hydration, lazy chunks) before the scenario starts, so
  that work is in `load`. It waits 5 s × `--cpu` (at least 10 s) for React's first commit; a warning
  that React rendered nothing in that time means a late hydration ended up inside a step: raise
  `--ready-timeout <ms>` (or pass `--ready-timeout 0` when the scenario itself mounts React).
- By default, besides the measured runs there is the warm-up and one extra run at the end. In those two,
  `measure.mjs` records what the user sees at the end of every step (visible text and its styles,
  form state, focus, URL), after the page has settled; `compare.mjs` uses it in section 6. The
  measured runs are untouched by it. For intermittent outcomes, `--behavior-samples 4` takes
  at least four unmeasured samples per step. Use the same setting on both sides.
- Read the **WARNINGS** lines. Production build, zero commits, no interactions recorded, noisy metrics
  or page errors must be fixed before continuing. A warning about renders without a source location
  or about React's element-stack limit cannot be fixed: it tells you which numbers to trust (render
  counts) and that some findings show `?` as their location.
- **The complaint is a slow interaction (INP, typing lag)?** Add `--profile`: one extra run, after the
  measured ones and not part of them, records a CPU profile per step and prints where the slowest
  step's time went: your code, React, libraries, browser work (style/layout/paint), GC, and the
  heaviest functions by original file:line, with library and built-in time traced back to the
  function of yours that called it. `measure.mjs` suggests it when INP or long frames reach 200 ms.
- Add `--trace .render-doctor/trace.json` when a human needs a Chrome trace (DevTools Performance panel or Chrome DevTools MCP); nothing in this skill reads it. It is recorded in one more extra run, so tracing never slows a measured one.

## 4. Diagnose

```bash
node "$SCRIPTS/diagnose.mjs" .render-doctor/before.json --top 10   # --compact for 1-line table; --app-only to hide [third-party]
node "$SCRIPTS/diagnose.mjs" .render-doctor/before.json --step <step>   # only the slow step of the journey
```

The output starts with the **RENDER REPORT**. Read it first; it tells you where to look:
- **Render score** 0–100: of the renders that could be judged, the share that was needed (75+ good,
  50–74 needs work, below 50 critical), with how many renders per run were avoidable (means over the
  runs; counted, not timed). Renders that could not be judged are `unknown` and left out: only
  `children` changed, or a prop or context value could not be compared (`unknown-props`,
  `unknown-context`: a function prop the collector could not trace to its `useCallback`, an object
  with getters or hidden keys such as react-hook-form's `formState`, a class instance, a value too
  large to compare). The **Not judged** list names the component, the props and why. Never treat
  them as waste. A fix can lower the score while removing renders (it removed
  more needed than avoidable ones): judge a fix by the render count, the score describes the app.
  The score is also computed in every run: `per run 61–67` next to it, and a warning from 5 points
  up, mean the scenario renders a varying amount (timers, network, debounce); a difference smaller
  than that spread between two measurements is noise (`compare.mjs` says so).
- **Why components rendered**: every render under one cause. Avoidable: `parent` (F4), `unstable-props`
  (F1), `unstable-context` (F2), `equal-state` (F16), `remount` (F12/F13). Needed: `state`, `props`,
  `context`, `self`, `mount`. Not judged: `children`, `unknown-props`, `unknown-context`. The
  largest avoidable cause is the pattern to fix. Values are compared as they were when they were
  rendered, so a Set or array mutated in place and then copied is a real change, never "equal".
- **By step**: which step of the journey wastes renders. Re-run with `--step <name>` for that step.
- **Who scheduled the renders**: the components whose state changes caused them, with the state or
  the hook call (`useLocation()`) by name. Several readers of one store share the same commits.
- **Components that re-rendered for nothing**: renders, avoidable renders, the cause with the exact
  props / context / state, and the line where the element is created.

Findings come **already ordered**; work top-down. Without `--step`, component findings count the
interaction steps only, as the gate does (`scope` in `findings.json`); a component that renders only
at load keeps its load numbers and is `load-only`.
1. `root-cause` (app code): one component whose updates cost the most, because its state lives too high (F7),
   because it is set to new objects with equal content (F16), or because it subscribes to more of a
   store than it shows (`store-subscription-broad`, F3). Its `impactMs` is the render time the commits
   that component scheduled wasted (renders that produced the same output again); a component whose
   updates re-render only what needed to is never a root cause. Fix it **alone** and re-measure: findings marked `[may be fixed by Pn]` often vanish.
2. `avoidable-renders` (app code): one finding per component listing **every cause** (F1 unstable props, F2 unstable
   context value, F4 parent re-render…). Several causes are fixed **in one change**: memo only bails out
   when all are gone. Also here: remounts (F12 unstable key, F13 component defined in render),
   cascading updates (F14 setState in an effect), hooks re-run by unstable dependencies (F15: the hook,
   its line and the dependency by name) and equal-value state/store updates (F16). A non-memo
   component whose parent passes new-but-equal props gets `F4+F1`: `memo` alone would be defeated by
   those props, so stabilize them in the same change. A `cascading-update` with `confidence: low`
   names a store reader (or comes from a build without updater tracking): find the writer first.
   A deliberate keyed reset (`<Form key={version}/>`) is never reported as a remount.
3. `wasted-work` (F15, a memo or effect re-run by unstable dependencies) and `cost` (app code): necessary but
   expensive work (heavy render body, large lists).
4. `interaction`: the INP symptom the user feels, with its input / processing / presentation split.
5. `[third-party]` findings (components created or defined inside `node_modules`, including library
   root causes like MUI/Blueprint/Radix): ranked after app findings.
6. `load-only`: costs that happen only at page load. Ignore them when the complaint is about an interaction.

Each finding gives the fix id (look it up in `references/fix-catalog.md`), ms per run, **where the element
is created** (`location`, source-mapped; inline props live there) and **where the component is defined**.
Open both before editing. Skip findings under ~1 ms/run unless they belong to a root cause.

- A root cause that reads a store is charged with what it and the components below it wasted, which is
  what narrowing its subscription can save, not with the whole commits it shares with other readers.
- A finding marked `[third-party]` (whose action starts with "(Inside library code…") is created or
  defined inside `node_modules` (`thirdParty` in `findings.json`). Never edit `node_modules`: act on
  the app component or call site the action names, or skip it. All actionable app findings rank ahead
  of third-party findings.
- A `wasted-parent-render` (F4) is only waste if the component reads nothing but props, state and
  context. Open it first: one that reads a mutable object (a table or row instance, a ref) must keep
  rendering, and `memo` would break it.
- A location of `?` means React recorded no creation site for that element: find the component by name.

Optional leads: `node "$SCRIPTS/static-check.mjs" <files…>` runs the project's own ESLint limited to
React Hooks / React Compiler rules. Lint hits are leads; only runtime evidence justifies a change.

## 5. Fix — one hypothesis at a time

- Make the smallest change that addresses the finding, following the catalog pattern.
- Preserve behavior: a change that is faster because the page now shows something else is not a
  fix, and the gate answers it with `BEHAVIOR-CHANGED`. Run the project's type-check / tests / lint
  for touched files, and its formatter
  (prettier) BEFORE measuring: a format pass after the proof is an edit and needs a new measurement.
  A check that does not exist or cannot run (no script, a browser that is not installed): say so in
  the final report (measure.mjs still fails the run on page errors).
- Prefer structural fixes (move state down, stable references and keys, split context, virtualize,
  derive instead of syncing state) over sprinkling `memo`. If a finding says React Compiler is active,
  do not hand-write `useMemo`/`useCallback`/`memo`; fix what the compiler cannot see instead.
- One finding per change. A `state-too-high` finding lists each changing state hook (its variable and
  line when known, value preview and step): each hook is its own change.
- Writing new code as part of a fix (a new provider, hook or list component): follow the
  `write-fast-react` skill so the new code does not add findings of its own.
- If the catalog fix measures NO-CHANGE, re-read the evidence and try the structural alternative in the
  same catalog entry (e.g. F3: CSS variables instead of context) — don't stack more memoization.
  After three attempts without IMPROVED on the same finding, revert them and report it as unresolved.
- After saving an edit, wait ~2 s for the dev server's hot reload before measuring.

## 6. Prove it

```bash
node "$SCRIPTS/measure.mjs" --url <same> --scenario .render-doctor/scenario.mjs --runs 5 --cpu 4 \
  --out .render-doctor/after.json --label after --expect-diff .render-doctor/before.json
  # plus --har .render-doctor/api.har when the baseline used --record-har
node "$SCRIPTS/compare.mjs" .render-doctor/before.json .render-doctor/after.json
```

`--expect-diff` stops after the warm-up run with `SAME CODE` (exit 1, nothing measured) when the page
still runs the baseline's code: the dev server has not picked up your edit. Check its log and measure again.
For a local, expandable report, add `--html .render-doctor/report.html` to `compare.mjs`.
Keep it private like the JSON reports: it can show data from the page.

The gate uses the **interaction** metrics (everything after the initial load) as primary, so mount cost
does not hide or fake a win; totals are secondary, plus a per-step and per-component table.

| Verdict | Exit | Do this |
|---|---|---|
| `IMPROVED` | 0 | Keep the change. `cp .render-doctor/after.json .render-doctor/before.json` — it is the new baseline (the first time, keep the original: `cp .render-doctor/before.json .render-doctor/first.json`, for the final report). |
| `NO-CHANGE` | 1 | Revert the change (speculative memoization is clutter) and re-read the evidence. If the warning says only browser timings moved, within their noise, and the fix targets INP itself (F8–F10), follow it (`--trust-timings` on a careful back-to-back measurement). |
| `REGRESSED` | 1 | Revert immediately. |
| `INCONCLUSIVE` | 1 | For uncertain visible behavior, fix the named snapshot or flaky step first (see below). For a non-significant metric change, re-measure BOTH sides with `--runs 10`. For a large browser-only move, follow the warning. |
| `BEHAVIOR-CHANGED` | 1 | The change alters what the user sees, whatever the numbers say (they are printed too). Each `✗` line names the step and the difference (`after toggle-theme: 27 visible texts: color rgb(238, 238, 238) → rgb(17, 17, 17)`). Fix the change so the output is the same again, or revert it; re-measure. Measuring again without changing the code cannot help. |
| `INVALID` | 1 | Page errors, a setup mismatch (scenario, CPU, URL, viewport, build), a broken measurement (nothing rendered), or an after run that was served the same code as before (the dev server missed your edit: check its log, wait, re-measure). Fix the cause, re-measure. Re-measure once first if it may be an HMR race. |

`shift` is the Hodges–Lehmann estimate of after − before. With 5 vs 5 runs the smallest possible p is
0.0079, so many metrics show the same p — that is expected.

**Visible behavior.** The `Visible behavior:` line says what was compared: at the end of every step,
the visible text in the viewport with its color, background, font and decoration, form values and
checked / selected / expanded state, the focused element and the URL. Structure is not compared, so
wrappers, CSS variables, moved state and a virtualized list do not trip it. Only fields that vary
at the same position on **both** sides are ignored automatically, with a warning. Fixed times
are data. One-sided instability, missing, unsettled or truncated snapshots block `IMPROVED`.
Read each `?` line, check the result with `check.text` or `check.visible`, stabilize the data,
then measure both sides again. For a known live clock only, declare `dynamicText` before the
baseline (see [scenarios](references/scenarios.md)); never mask an outcome you need to verify.

A `BEHAVIOR-CHANGED` verdict is a bug in your change until shown otherwise: read the `✗`
lines, open the step in the app, repair or revert. Only when the visible change is the point (the
user asked for it, or the fix repairs a visible defect such as focus lost on every keystroke, F12/F13)
run `compare.mjs` again with `--allow-behavior-change`: this accepts known differences, not uncertainty;
the differences stay in `verdict.json`, and you must list them in your report (the Stop hook shows
them to the user as well). `Visible-behavior check skipped` (a report from an older version) means
nothing checked it: verify the changed UI yourself.

More renders than before are a regression unless the avoidable renders (`avoidableRenders`) did not
rise and the rise is made of renders judged needed (`judgedRenders`, inside the journey). A feature
that adds needed renders reads `+ … more, all needed` and is `NO-CHANGE`, or `REGRESSED` only if
React render time rose 10% or more.

The `Evidence:` line says what the verdict rests on, strongest first:
- **render count**: exact per run; on a quiet scenario the same in every run. Most re-render fixes are proven this way.
- **React render time**: needs a 10% change, beyond what the components that rendered exactly as
  often before and after show as drift (`Unchanged components:` line) and beyond the machine-speed
  change (`Machine speed:` line). A fix that makes a render cheaper without changing how often it
  happens (F5) is proven this way.
- **Browser timings** (INP, long frames) confirm a verdict but do not carry one: between two
  measurements of identical code they moved 13–32% on real apps. For a fix that can only show there
  (a transition, layout or long-task fix: F8–F10), measure before and after back to back on an idle
  machine and run `compare.mjs` with `--trust-timings`; tell the user the evidence is timing only.
  When only they moved and by less than 50%, the verdict is NO-CHANGE (more runs could not make them
  carry it), so identical code reads the same every time.

INP is rounded to 8 ms by the browser, so a one-step difference is not a change. Totals and the JS
heap are shown but never decide the verdict; the heap needs 10% and 1 MB to be marked at all.

Repeat 4–6 until the top findings are resolved or the user's target is met (e.g. INP < 200 ms).

**Renders dropped but the interaction is still slow?** The remaining time is work that is needed,
or not React's. Measure with `--profile` if you have not; `diagnose.mjs` then prints the **CPU
PROFILE** of the slowest interaction's step under its `SLOWEST INTERACTION` line. Read them
together: mostly *processing* → the heaviest functions of yours in the profile (an expensive render
body or handler: F5, memoize or move the work; a library called from your code: call it less or
cache it), then a long list (F6) or a transition (F8); React's share is the cost of the renders that
are left; mostly *presentation* or a large browser-work share → layout and paint (F9); *input delay*
→ long tasks (F10). Fix the top function, re-measure, compare. Tell the user plainly what was proven
(fewer renders, a function made cheaper) and what was not (INP, unless `--trust-timings` was earned).

## 7. Report and close

Give the user a short table: metric before → after (render score, `interactionRenders`,
`interactionSelfMs` = React render ms, `inpMs`, `interactionLoafMs` = long-frame blocking) from the
first baseline to the final code, with the verdict and its `Evidence:` line, the `Visible behavior:`
line (and every visible difference you accepted with `--allow-behavior-change`), the list of changes (file:line, what, why, which finding), checks you ran, and any remaining
findings you chose not to fix. Then run `node "$SCRIPTS/session.mjs" end` to clear `.render-doctor/ACTIVE`
(the scripts work without a session; `ACTIVE` only arms the Claude Code hooks).
(`.render-doctor/.gitignore` is created automatically so artifacts stay untracked.)

## Rules

- Same scenario, same `--cpu`, same build mode, same API data (both sides with the same `--har` file, or
  both live) for before and after — compare.mjs enforces it.
- Never claim an improvement without a `compare.mjs` verdict measured after your last edit. The Stop
  hook also hashes the project's source files (`codeState` in the reports): a change made through the
  shell, a formatter or git, which no edit hook sees, voids the proof as well.
- Never pass `--allow-behavior-change` to get past a `BEHAVIOR-CHANGED` verdict you did not intend:
  it is for a visible change the user wants, and it is reported to them.
- Never measure while other heavy processes run (tests, builds); it adds noise. Measure before and
  after close together; if `compare.mjs` warns that the machine speed differed by 10% or more,
  re-measure both sides before trusting a timing-only verdict.
- If `measure.mjs` reports `No React commits observed`, the collector loaded too late (a custom script
  loader) or the page is not React — investigate before going further.
- Large output stays in files; read `findings.json` selectively instead of dumping reports into context.

## Optional extra evidence

- **Chrome DevTools MCP** (if available): `performance_start_trace` / `performance_stop_trace` /
  `performance_analyze_insight` for LCP/CLS/INP insights, network and layout issues outside React.
  Do not run it during gated measurements; it changes timings.
- Report fields are documented in `references/report-schema.md`.
