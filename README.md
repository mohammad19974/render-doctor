<div align="center">

<img src="assets/logo.svg" alt="Render Doctor logo" width="128" height="128">

# Render Doctor

**Measured, proven React performance fixes for coding agents.**

Measure real renders in Chrome · diagnose the root cause · fix one thing · prove it with a statistical gate

[![Version](https://img.shields.io/badge/version-1.5.0-22d3ee?style=flat-square)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-34d399?style=flat-square)](LICENSE)
[![React 17–19](https://img.shields.io/badge/React-17%E2%80%9319-61dafb?style=flat-square&logo=react&logoColor=white)](#requirements-and-limits)
[![Node 20+](https://img.shields.io/badge/node-%E2%89%A520-5fa04e?style=flat-square&logo=nodedotjs&logoColor=white)](#requirements-and-limits)
[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-d97757?style=flat-square&logo=claude&logoColor=white)](#quick-start)
[![Agent Skills](https://img.shields.io/badge/Agent%20Skills-compatible-a78bfa?style=flat-square)](https://agentskills.io)

[Quick start](#quick-start) · [Results](#result-on-the-demo-app) · [How it works](#how-it-works) · [What it finds](#what-it-finds) · [Case studies](docs/case-studies.md) · [Architecture](docs/architecture.md) · [Changelog](CHANGELOG.md)

<br>

<img src="assets/results.svg" alt="Result on the demo app: React render time −95% (445.3 → 21.6 ms), component renders −99.7% (10,270 → 28), INP −55% (88 → 40 ms), verdict IMPROVED with p = 0.008. memo(Row, () => true) cuts renders 97% but changes what the user sees, so it is refused as BEHAVIOR-CHANGED." width="100%">

<img src="assets/demo.gif" alt="Animated demo of the loop on the demo app: measure a laggy filter (render score 4/100, 10,270 renders per run), diagnose the F16, F1+F2 and F12 root causes by source line, fix one at a time, then prove it — renders 10,270 → 28, React render time 445.3 → 21.6 ms, INP 88 → 40 ms, verdict IMPROVED (p = 0.008)." width="100%">

</div>

<br>

Ask a coding agent to "make this React page faster" and it usually wraps things in `useMemo`,
`useCallback` and `memo`, then reports success without measuring anything. Render Doctor gives
the agent a repeatable way to check its work:

1. **Measure** the real interaction in Chrome: every component render, why it happened, what it cost.
2. **Diagnose** root causes, ranked by milliseconds per run, each tied to a fix pattern.
3. **Fix** one cause at a time.
4. **Prove** each change with a statistical before/after gate, and revert it if the gate says it did not help.

A change that is faster because it shows something else does not pass: the gate also compares what
the user sees at the end of every step (visible text and its colors, form state, focus, URL) and
answers a difference with `BEHAVIOR-CHANGED`, naming the step and the texts. Freezing a row with
`memo(Row, () => true)` cuts renders by 97% on the demo and is refused, while the real fixes pass.

A second skill, **write-fast-react**, keeps the problems from being written in the first
place: 13 rules ranked by impact and aware of React Compiler, a review checklist and a lint step.
Each rule names the finding that would catch its violation at runtime.

Both ship as portable [Agent Skills](https://agentskills.io), a Claude Code plugin (hooks that
enforce the proof, a measurement subagent, an eval suite) and an `AGENTS.md` for agents without
skill support.

## Highlights

- **Real runtime, not guesses.** Every render in Chrome, why it happened and what it cost, from a
  collector loaded before `react-dom`.
- **Named root causes.** Findings say `` `options` `` and `[pointer, setPointer]` with the source
  line, not "hook #2", and charge each cause with the renders it scheduled.
- **A gate that checks what users see.** A stable difference is `BEHAVIOR-CHANGED`. If only the new
  code sometimes shows "Failed" instead of "Saved", a performance win becomes `INCONCLUSIVE`.
- **Proof reminders.** In an active session the plugin checks for a fresh `IMPROVED` verdict,
  blocks the first unproven stop and warns the user if the agent stops again without proof.
- **Works on real apps.** Next.js (Turbopack and webpack) and Vite dev servers, saved logins, and
  recorded API responses replayed in every run.
- **Agent-agnostic.** The engine is plain CLI scripts: drive it by hand, or point any agent that
  reads `AGENTS.md` at this repository ([guide](docs/no-claude-code.md)). The Claude Code plugin
  only adds the enforcement hooks on top.
- **Prevention too.** `write-fast-react`: 13 rules aware of React Compiler, a review checklist and a
  lint step.

## Quick start

```bash
git clone https://github.com/mohammad19974/render-doctor.git render-doctor && cd render-doctor
npm run setup                                         # engine + demo app dependencies
claude plugin marketplace add "$PWD"
claude plugin install render-doctor@render-doctor     # then restart Claude Code
```

Then, in your React project with its dev server running, start `claude` and describe the problem:

> Typing in the search box on /products is laggy.

The skill measures, fixes one cause at a time and reports a before → after table with the verdict.
Details: [Install locally](#install-locally-claude-code) · [Use it with Claude Code](#use-it-with-claude-code).

**No Claude Code?** You do not need it — the engine is the same either way:

- **By hand, terminal only:** clone, `npm run setup`, then
  [the manual guide](docs/no-claude-code.md) walks the whole loop with the CLI (`detect-env` →
  scenario → `measure` → `diagnose` → fix → `compare`).
- **Another coding agent:** point it at [`AGENTS.md`](AGENTS.md) in this repository (or copy the
  two `skills/` folders for an agentskills.io-compatible agent) and tell it to follow it in your
  project. What you give up is only the Claude hooks that *enforce* the loop; the verdicts are
  identical.

Recorded before/after results on the demo app and on real apps:
[case-studies.md](docs/case-studies.md).

### Measure and diagnose in one command

After `npm run setup`, start the demo with `npm run demo`. In a second terminal in this checkout:

```bash
npm run audit -- --url http://localhost:5173 --scenario examples/scenarios/demo-typing.mjs
```

Open **`.render-doctor/audit/report.html`** in a browser. It includes the measurement, render
causes and suggested fixes. After editing the app, repeat with
`--baseline .render-doctor/audit/report.json`. This keeps the original measurement and updates the
same HTML file with the verdict, step charts, searchable component changes and metric evidence.
The comparison exits 0 only for `IMPROVED`. If the browser still has the old code it stops early.

For your own running app, run `node /path/to/render-doctor/skills/fix-rerenders/scripts/audit.mjs`
from the app directory, with its URL and [scenario](skills/fix-rerenders/references/scenarios.md)
(default `.render-doctor/scenario.mjs`). Use `--out-dir` for separate journeys. Already have two
reports? Add `--html .render-doctor/report.html` to `compare.mjs`. Keep reports private: they can
include page content. These are local commands; no npm package or hosted dashboard is required.

### One interactive report for several journeys

Keep separate audits in separate `--out-dir` folders. Combine their results without running
Chrome again:

```bash
npm run report -- .render-doctor/search .render-doctor/checkout \
  --label Search --label Checkout
```

Open **`.render-doctor/report.html`**. Switch cases, compare renders, React time or INP by
step, expand a finding to read the recommended action, or print the selected case. Each verdict
is independent. The HTML contains all of its controls and data; to move it, copy just that file.
Keep the JSON files locally for repeat measurements and the proof hooks.

- **Needs review** narrows the list to regressions, behavior changes, inconclusive results and
  invalid comparisons. Search case names or choose a verdict, including from **Choose case** on
  smaller screens. Use the arrow keys or Home/End inside a tab list. The URL fragment restores
  the case and active view on reload without including names or search terms.
- **Diagnosis** ranks the biggest sources of avoidable renders and shows a partial component
  tree from the reported owner names. Ambiguous relationships are left unlinked. **Components**
  sorts by the largest increase or decrease in renders; the sign is not a performance verdict.
  **Evidence** shows the available confidence checks alongside the statistical results.
- **Theme** follows the system unless overridden. **Compact** reduces spacing. Without
  JavaScript the cases and their sections are readable in sequence.

**State & API** groups changed state and store hooks, context-driven renders and fetch/XHR counts
by step. Compare how many requests started, failed, remained open or finished in another step.
The same evidence appears in `diagnose.mjs --step <name>`. The counters do not record URLs or
bodies. They show activity in the same step, not which request or cache key caused a render,
and they do not decide the performance verdict.

You can also supply `verdict.json` and individual diagnosis files from `diagnose.mjs`. A diagnosis
matching a verdict's input path and available metrics appears under **Before** or **After**.
Unmatched diagnoses stand alone. Supply one `--label` per resulting case in order, or none.
Raw measurements must be diagnosed first. Use `--out <file.html>` to change the destination.

## Result on the demo app

The demo app has ten planted bugs. Fixed version vs. buggy version, same scenario (type a query,
move the mouse over the list, select a row, toggle the theme), 5 runs per side, 4× CPU throttling,
React 19 development build, Chrome 158 on an Apple M5:

| Metric (interaction phase) | Buggy | Fixed | Change | Verdict |
|---|---:|---:|---:|---|
| React render time | 445.3 ms | 21.6 ms | −95.1 % | better, p = 0.008 |
| Component renders | 10,270 | 28 | −99.7 % | better |
| INP | 88 ms | 40 ms | −54.5 % | better, p = 0.008 |
| Long-animation-frame time | 22.4 ms | 0 ms | −100 % | better |
| Cascading commits | 11 | 0 | −100 % | better |
| Mounts during interactions (remounts) | 169 | 0 | −100 % | better |

`compare.mjs` verdict: **IMPROVED**. With 5 runs per side, 0.008 is the smallest p-value the exact
test can produce. Every planted bug was found with the right fix id, and the fixed app shows no
remount, cascade, hook-waste or avoidable-render finding above 1 ms. The same check passes on
React 18.3 (render time 85.9 → 3.3 ms, renders 11,072 → 28, IMPROVED). Reproduce it with
`npm run selftest` and `npm run selftest:react18`.

Before the findings, the agent reads a render report: a 0–100 score, how many renders were
avoidable, why, in which step, who scheduled them and which components re-rendered for nothing. On
the buggy demo (the fixed demo scores 100/100, 0 of 28 renders avoidable):

```
RENDER REPORT — interactions (steps: type-query, hover-list, select-row, toggle-theme), per run
  Render score 4/100 (critical): 9820 of 10270 renders were avoidable; ~435.6 of 453.8 ms React render time.
  Why components rendered (each render counted once):
    avoidable unstable-props        4811   46.8%  → F1  props are new references with equal values
              in: Row 4800 (src/App.jsx:42), List 11 (src/App.jsx:103)
    avoidable unstable-context      4800   46.7%  → F2  a context value is a new object with identical content
              in: Row 4800 (src/App.jsx:42)
    avoidable remount                156    1.5%  → F12/F13  unmounted and mounted again with the same data
              in: Tag 156 (src/App.jsx:58)
    needed    context                400    3.9%  a context value really changed
              in: Row 400 (src/App.jsx:42)
    …
  By step (renders, avoidable, score):
    type-query               4620     4576  0/100
    toggle-theme              419       16  96/100
  Who scheduled the renders (the state to look at first):
    List @ src/App.jsx:103: 14 commits → 5231 renders, 201.8 ms  (changed: `[pointer, setPointer]`)
    App @ src/main.jsx:3: 13 commits → 5028 renders, 250.5 ms  (changed: `[query, setQuery]`, `[selected, setSelected]`, `[theme, setTheme]`)
  Components that re-rendered for nothing (renders · avoidable · cause → where the element is created):
    Row: 10000 · 9600 · unstable-context ThemeContext [F2] + unstable-props props [style (object), onSelect (function)] [F1] → src/App.jsx:42 (in List)
    Tag: 156 · 156 · remount keys "0.97…", "0.83…" [F12/F13] → src/App.jsx:58 (in TagList)
```

The score is the share of renders that were needed (75+ good, 50–74 needs work, below 50 critical,
the bands react-doctor uses for its health score). It counts renders: on a quiet scenario it is the
same in every run, and it is also computed per run, so a scenario whose renders vary (timers,
network) shows its spread and a warning instead of a number that seems to move on its own.
`diagnose.mjs --step <name>` gives the report and the findings of one step.

The findings then say how to fix each cause. Two of them on the buggy demo:

```
[P2] root-cause: equal-value-update → F16  List @ src/App.jsx:38
   useState `[pointer, setPointer]` in List at src/App.jsx:38 was set to a NEW object with the SAME
   content 12 of 14 times/run (value object{inside}). React compares state with Object.is, so it
   cannot skip these renders. Updates scheduled by List: 14 commits/run rendering 5231 components
   and costing ~199.37ms/run (steps: hover-list, select-row, toggle-theme).
[P14] wasted-work: unstable-hook-deps → F15  App @ src/App.jsx:74
   useEffect inside useWindowWidth (src/App.jsx:74), called from App at src/App.jsx:86 ran 13×/run;
   13 of those only because `options` (object) was a new reference with the SAME value.
```

## How it works

```
scenario.mjs ─► measure.mjs ─► report.json ─► diagnose.mjs ─► findings.json (F1–F16, ranked)
(Playwright)    │ bippy collector injected before react-dom          │
                │ • renders, self ms and WHY per component            ▼
                │   (state hook / unstable props / context / parent)  agent edits ONE thing
                │ • hooks re-run by equal-value deps, equal-value     │
                │   updates, who scheduled each commit                │
                │ • remounts, cascading updates, INP, LoAF            │
                │ • CDP: CPU throttle, script / layout / task ms      ▼
                │ • source-mapped creation site + definition   measure.mjs ─► after.json
                └────────────────────────────────────────────► compare.mjs ─► IMPROVED / NO-CHANGE /
                                                    (exact Mann–Whitney U,    REGRESSED / INCONCLUSIVE /
                                                     effect size, visible     BEHAVIOR-CHANGED / INVALID
                                                     output, exit code)
```

- The collector is built on [bippy](https://github.com/aidenybai/bippy) and computes render causes
  itself: props that are new references with equal values, context values with identical content,
  which `useState`/`useReducer` changed (with a value preview), and renders caused only by a parent.
- It reads every component's **hook list**: a `useMemo`, `useCallback` or effect that re-ran only
  because a dependency was recreated with the same value (F15), and state or store updates to a new
  object with equal content (F16). After the run it names each hook with React DevTools' hook
  inspection and reads the original source line, so a finding says `` `options` `` and
  `[pointer, setPointer]`, not "hook #2". No other tool we surveyed (why-did-you-render, react-scan,
  react-render-tracker, React DevTools and its MCP) reports which dependency was recreated.
- It records **who scheduled each commit** (React's own updater tracking), so a root cause is charged
  with the renders it actually caused.
- It detects **remounts** with the same data (unstable keys), **components defined inside render**,
  and **cascading updates** (setState in an effect). On the demo the cascade count tracks React's
  own "Cascading Update" Performance Track marks: 55 cascading commits against React's 55 marks
  across five runs (one earlier run counted 54).
- The gate compares interaction metrics only, so page-load cost can neither hide nor fake a win. It
  refuses a verdict when the scenario (or a file it imports), CPU throttle, URL, viewport or React
  build differs between before and after, when a run had page errors, when the measurement is broken,
  or when after was served the same code as before. A scenario can also assert the feature still
  works with `check(...)`: a failed check fails the measurement.
- It refuses a change that alters **what the user sees**. In runs that are not measured, the page is
  captured at the end of every step once React, the DOM and the network have settled: visible text
  with its styles, form and ARIA state, focus and URL. DOM structure is not compared (a wrapper
  element is fine). A field that varies at the same position on both sides is left out with a
  warning. A stable appointment time is compared like any other text. One-sided instability or
  incomplete snapshots prevent a win. Use scenario checks for critical outcomes.
- It works on real apps, not just the demo: the code fingerprint understands Next.js (Turbopack and
  webpack) and Vite dev servers and never refuses a Server Component edit, source locations are
  mapped through `webpack-internal://` frames, a saved login keeps IndexedDB and sessionStorage
  (Firebase, MSAL), late hydration is waited for, and a full-page navigation inside a measured step
  fails the run instead of silently losing data.

Details: [docs/architecture.md](docs/architecture.md). Design choices and alternatives:
[docs/decisions.md](docs/decisions.md).

## Install locally (Claude Code)

You need Node 20+, Google Chrome (or Chromium) and Claude Code.

**1. Get the repository and its engine**

```bash
git clone https://github.com/mohammad19974/render-doctor.git render-doctor     # or use the folder you already have
cd render-doctor
npm run setup                               # the engine's two packages (playwright-core, source-map-js) and the demo app
```

**2. Register the folder as a marketplace and install the plugin from it**

```bash
claude plugin marketplace add /absolute/path/to/render-doctor
claude plugin install render-doctor@render-doctor
claude plugin list                          # render-doctor@render-doctor should be listed, without "failed to load"
```

The install is per user (`--scope project` or `--scope local` installs it for one project only).
Restart Claude Code if it was running.

**3. After you change or pull the repository**

Claude Code runs a copy of the plugin, not this folder, so refresh the copy:

```bash
claude plugin marketplace update render-doctor
claude plugin update render-doctor@render-doctor      # then restart Claude Code
```

**Try it without installing** (this session only, straight from the folder; edits apply on the
next start):

```bash
claude --plugin-dir /absolute/path/to/render-doctor
```

<details>
<summary><b>Remove it</b></summary>

```bash
claude plugin uninstall render-doctor@render-doctor
claude plugin marketplace remove render-doctor
```

</details>

<details>
<summary><b>Coming from <code>react-perf-agent</code></b> (the former name)</summary>

The skills were `react-perf-fix` and `writing-performant-react`. The old install stops loading once
this folder carries the new name. Remove it, then do step 2:

```bash
claude plugin uninstall react-perf-agent@react-perf-agent
claude plugin marketplace remove react-perf-agent
```

Existing `.render-doctor/` folders and reports keep working.

</details>

**Other agents, or no agent.** Any agent that loads Agent Skills: copy `skills/fix-rerenders/` and
`skills/write-fast-react/` into the agent's skills folder (the second uses the first's scripts for
its lint step). Agents without skill support: point them at [`AGENTS.md`](AGENTS.md). And with no
agent at all, the scripts are the whole product:
[docs/no-claude-code.md](docs/no-claude-code.md) is the complete manual walkthrough, including
what the Claude hooks add and what you lose without them.

The engine uses the installed Google Chrome; pass `--chrome <path>` or set `CHROME_PATH` to use
another build. If its two packages are missing, the skill's first step installs them.

## Use it with Claude Code

1. Open a terminal in **your React project** (not in this repository) and start its dev server
   (`npm run dev`), or let Claude start it. The app must run in development mode.
2. Start `claude` in that project and describe the problem in your own words:

   > Typing in the search box on /products is laggy.

   The skill starts by itself for a request like this. To call it explicitly:

   | Command | For |
   |---|---|
   | `/render-doctor:fix-rerenders` | a page or interaction that is slow, laggy or re-renders too much |
   | `/render-doctor:write-fast-react` | writing or reviewing React code so it renders efficiently |

3. What Claude then does, in your project:
   - creates `.render-doctor/` (ignored by git) and writes a Playwright scenario of the slow interaction;
   - measures a baseline in Chrome (five runs, 4× CPU throttle) and prints the render report and the
     findings;
   - fixes one finding, measures again and compares. Only `IMPROVED` keeps the change; anything else
     is reverted or re-measured;
   - repeats, then gives you a before → after table with the verdict and what it rests on.
4. During an active session, the hooks track source edits and check for a fresh `IMPROVED` verdict.
   They block one attempt to finish without proof and warn you on a second attempt. Outside a
   session the hooks do nothing.

If the app needs a login, save a signed-in session once, from your project folder. A browser
window opens; sign in, then press Enter in the terminal:

```bash
node /absolute/path/to/render-doctor/skills/fix-rerenders/scripts/probe.mjs \
  --url http://localhost:3000/login --save-auth .render-doctor/auth.json
```

Tell Claude the file exists; it passes it to every measurement. It is never committed.

When you ask Claude to write or review React code instead ("build a contacts list with search",
"review this PR for render performance"), `write-fast-react` applies its rules and checklist and
runs the project's React Hooks lint on the result.

**Try it on the demo first** (ten planted bugs, in this repository):

```bash
npm run demo                 # terminal 1: the demo app on http://localhost:5173
cd examples/demo-app && claude     # terminal 2, then: "Typing in the filter is slow. Fix it and prove it."
```

The scripts also work by hand, with no agent at all — the full walkthrough (setup, scenario,
auth, HAR replay, verdict table) is [docs/no-claude-code.md](docs/no-claude-code.md). The loop:

```bash
S=skills/fix-rerenders/scripts
node $S/measure.mjs --url http://localhost:5173 --scenario .render-doctor/scenario.mjs --runs 5 --cpu 4 --out .render-doctor/before.json
node $S/diagnose.mjs .render-doctor/before.json            # render report + findings; --step <name> for one step
# … edit …
node $S/measure.mjs --url http://localhost:5173 --scenario .render-doctor/scenario.mjs --runs 5 --cpu 4 --out .render-doctor/after.json \
  --expect-diff .render-doctor/before.json                # stops after the warm-up if the edit did not reach the browser
node $S/compare.mjs .render-doctor/before.json .render-doctor/after.json
```

For an app with a backend, add `--record-har .render-doctor/api.har` to the first measurement and
`--har .render-doctor/api.har` to the later ones: fetch/XHR responses are recorded once and replayed in
every run, so backend latency and changing data stop adding noise. From a monorepo root, pass
`--app-dir <app folder>`.

When an interaction is slow and fewer renders are not the whole answer, add `--profile`: one extra,
unmeasured run records a CPU profile per step, and `measure.mjs` / `diagnose.mjs` print where the
time went, by category and by function, with original file:line.

<details>
<summary>Example on the demo</summary>

```
CPU PROFILE — step "type-query": 490.5 ms of main-thread time in one extra run at cpu 4x (not a measured run; the collector's 48.7 ms left out)
  React (rendering and committing) 63.8% (314.6 ms) · browser work (style, layout, paint, parsing) 26.8% (132.2 ms) · your code 7.3% (36.1 ms) · garbage collection 2% (9.9 ms)
  Heaviest functions (self time; ← via = the function of yours that called it):
     1. (anonymous, called from Stats)  29.7 ms self (6%), 31.3 ms total  src/App.jsx:21
     2. Row  1.8 ms self (0.4%), 114.7 ms total  src/App.jsx:26
```

</details>

## How it compares

These tools answer different questions, and the honest split is worth stating once:

| Tool | Strongest at | Does not do |
|---|---|---|
| [react-scan](https://github.com/aidenybai/react-scan) | Live highlighting of renders in the browser as they happen, with no scenario to write; can scan a production site read-only | No measured before/after proof that a fix helped, and no diagnosis down to a fix line |
| [why-did-you-render](https://github.com/welldone-software/why-did-you-render) | Why one specific component re-rendered: prop/state diffs in the console | Manual; no interaction timing, no root-cause ranking, no regression gate |
| React DevTools Profiler | Native flamegraphs and render timings for a hand-driven session | Manual and unrepeatable as a CI verdict |
| Production RUM (Sentry, Vercel Speed Insights, `web-vitals`) | Real-user INP/LCP field data from actual traffic | Cannot attribute a slow interaction to a component or a source line |
| **render-doctor** | One interaction, measured repeatedly: why every render happened, the root cause by line, one fix at a time, and a statistical verdict (plus a visible-output check) on whether it worked | Development mode only; no field data; bundle size and LCP are out of scope |

In short: if you want to *see* renders happen, react-scan is faster to start. If you want to know
whether a change provably helped — and be stopped when it didn't — that is the question this tool
exists to answer. Recorded runs of both kinds: [case-studies.md](docs/case-studies.md).

## What it finds

| Id | Finding | Typical fix |
|---|---|---|
| F1 | `memo` defeated by unstable props | Hoist constants, `useCallback`/`useMemo` the props |
| F2 | Context value recreated every render | `useMemo` the value, split state and dispatch |
| F3 | Context changes reach many consumers | CSS variables, split contexts, store with selectors |
| F4 | Wasted render from a parent | Move state down, pass as `children`, then `memo` |
| F5 | Expensive render body (≥ 1 ms per render) | `useMemo`, precompute, `useDeferredValue` |
| F6 | Large list | Virtualize, memo rows with stable keys |
| F7 | State lives too high (root cause) | Colocate the state |
| F8 | Slow interaction: processing | `startTransition`, fix same-step component findings |
| F9 | Slow interaction: presentation | Smaller DOM, `content-visibility`, avoid forced layout |
| F10 | Long tasks, input delay, non-React scripts | Yield, defer, move to a worker |
| F11 | Many memo findings, no React Compiler | Propose enabling React Compiler |
| F12 | Remounts from unstable keys | Keys stable per item |
| F13 | Component defined inside another | Move it to module scope |
| F14 | Cascading update (setState in an effect) | Derive during render, key to reset, update in the handler |
| F15 | Hook re-run by unstable dependencies (named) | Module constant, primitive deps, `useCallback`, `useEffectEvent` |
| F16 | State or store set to an equal new object | Store primitives, return `prev` when equal, shallow-equal selectors |

Every entry lists the evidence, the fix, and when not to apply it:
[fix catalog](skills/fix-rerenders/references/fix-catalog.md).

## Repository

| Path | Contents |
|---|---|
| `skills/fix-rerenders/` | The fixing skill: `SKILL.md`, `references/` (fix catalog, scenario guide, report schema), `scripts/` (engine), `evals/` (skill-creator format) |
| `skills/write-fast-react/` | The authoring skill: `SKILL.md` (rules, checklist, workflow), `references/rules.md` (code for each rule), `evals/` |
| `skills/fix-rerenders/scripts/` | `detect-env`, `session`, `probe`, `measure`, `diagnose`, `compare`, `static-check`, `selftest`, and the collector (`collector/src.js` → `collector.iife.js`) |
| `hooks/` | `track-edit` (PostToolUse) and `require-verdict` (Stop), active only during a session |
| `agents/render-profiler.md` | Subagent that runs measurements and returns short summaries |
| `evals/` | `claude plugin eval` suite: trigger, near-miss, discipline and behavior cases ([guide](evals/README.md)) |
| `examples/` | Demo app with ten planted bugs and a reference fix; `demo-app-react18/` serves it with React 18. `integrations/` exercises state management and React Compiler in Chrome |
| `tests/` | Unit tests for the engine, hooks and the AGENTS.md generator (no browser needed) |
| `docs/` | Architecture, design decisions, the no-Claude manual guide, case studies, plan coverage |
| `assets/` | Logo (`logo.svg`, the source of `.claude-plugin/icon.png`), the README result card, the demo GIF (`demo.gif`, regenerated by `tools/render-demo.py`) and the GitHub social preview |
| `tools/` | `build-agents-md` (generates `AGENTS.md`), `render-assets` (renders the PNG assets from their SVG sources) and `render-demo` (renders the demo GIF) |
| `AGENTS.md` | Generated from both skills, the fix catalog and the authoring rules (`npm run build:agents-md`) |

## Development

```bash
npm run setup        # install engine and demo app dependencies
npm test             # unit tests (no browser needed)
npm run demo         # demo dev server on :5173 (separate terminal)
npm run selftest     # end-to-end checks against the demo
npm run demo:react18      # the same demo on React 18, on :5174 (needs npm install --prefix examples/demo-app-react18)
npm run selftest:react18  # the same checks on React 18
npm ci --prefix examples/integrations  # optional, isolated dependencies for the state tests
npm run selftest:state    # starts and closes its own Vite servers; Chrome required
npm run build:assets      # re-render .claude-plugin/icon.png and assets/social-preview.png from their SVGs
python3 tools/render-demo.py  # re-render assets/demo.gif (needs Pillow)
npm run validate     # claude plugin validate . --strict
npm run evals        # trigger, negative and discipline evals (uses a model, costs tokens)
```

CI (`.github/workflows/ci.yml`) runs the unit tests on Node 20 and 22, checks that the collector
bundle and `AGENTS.md` are up to date, validates the plugin, and runs the end-to-end selftest in
Chrome on React 19 and React 18, a legacy React 17 smoke test, and the state integration suite.
The eval job is manual because it costs money. See [CONTRIBUTING.md](CONTRIBUTING.md).

### State management and React Compiler

The [integration suite](examples/integrations/README.md) asks two questions about an order screen:
does receiving a notification unnecessarily re-render 24 prices, and does changing the quantity
still update all of them? It checks both the visible result and the component and hook reasons
recorded by the engine. Cases cover local state, reducers, Context, `useSyncExternalStore`,
Zustand, React Redux with Redux Toolkit, Jotai, MobX and Signals. Compiler comparisons keep the subscription unchanged
and run the Babel plugin only on the second build. The tests check compiler output and runtime
memo caches, not just the presence of a dependency.

`npm run selftest:state -- query swr` tests TanStack Query and SWR against controlled HTTP
responses. It checks pending UI, a confirmed write, rollback after a rejected write, and both
unrelated and required refetches. The full `npm run selftest:state` suite produces a
single offline dashboard at `.render-doctor/integrations/report.html`. These are controlled
tests of the diagnostic engine, not rankings of state libraries.

## Requirements and limits

- Node 20+, Google Chrome or Chromium, a React 17–19 app that runs in development mode. Timings need
  a development or profiling build; a production build gives render counts and causes only.
- Full demo selftests cover React 19 and React 18.3. React 17.0.2 has a narrower Chrome smoke
  test for legacy `ReactDOM.render`, a real click, component updates and visible snapshots.
- The collector must load before `react-dom`. A strict CSP or a custom script loader can block it;
  the tool then reports "No React commits observed".
- Five runs per side detect large effects. Small real gains come back `INCONCLUSIVE`, and the agent
  is told to re-measure with ten runs. A verdict rests on render counts (exact) or React render time
  (10% beyond the measured drift); INP and long-frame time confirm a verdict but do not carry one
  without `--trust-timings`. On 290 comparisons of identical code across the demo and two real apps
  the gate gave no IMPROVED and no REGRESSED.
- Covers interaction rendering. Bundle size, LCP and request waterfalls are out of scope.

[docs/plan-coverage.md](docs/plan-coverage.md) maps every item of the original design plan to its
status.

## License

[MIT](LICENSE)
