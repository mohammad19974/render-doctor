# Plan coverage

How this repository implements the design plan (`React.md`, "Build a self-driving
React measure-and-fix loop"). Each row gives the status and the evidence in the repository.

**Status key:** ✅ done · ◐ done differently (see the linked decision) · ◻ partial · ✗ not done.

## Summary

The plan's core is the contract that forces an agent to prove its work: compact causal JSON, fixes
tied to measured signals, and a before/after comparison that fails loudly. All of it is implemented
and verified end to end on the demo app on React 19 and React 18 (`npm run selftest` and
`npm run selftest:react18`: 28/28 checks each, 5 runs per side). The MVP and v1 phases are done,
except for items that need paid model runs or the author's own codebase (listed at the end). v2 is
out of scope, except for pieces that were cheap to do early: React Performance Track marks, the CI
gate, hook-level diagnosis with source names (beyond the plan, from a survey of why-did-you-render,
react-render-tracker, react-scan, React Doctor and the React DevTools MCP), and a second skill for
writing performant code.

## The five technical pitfalls

| # | Pitfall in the plan | Status | How it is handled |
|---|---|---|---|
| 1 | `npx react-scan <url>` no longer exists | ✅ | `measure.mjs` drives Chrome with Playwright itself |
| 2 | react-scan's "unnecessary render" signal is compiled off | ✅ | The collector computes reasons itself: props that are new references with equal values (unstable props), context values with identical content, per-hook state changes, and renders with no reason (wasted parent render). See ADR-1 |
| 3 | Timings need a development or profiling build | ✅ | The build type is detected (`detectReactBuildType`). Production builds and all-zero durations produce explicit warnings, and compare refuses to mix build types |
| 4 | Instrumentation must load before `react-dom` | ✅ | `page.addInitScript(collector.iife.js)`. "No React commits observed" is reported as a warning when it loads too late |
| 5 | `react-devtools-cdt-mcp` needs Experimental React and slows the app | ✅ | Not used (ADR-1); left as a possible v2 adapter |
| — | lite's `endpoint` drops payloads over ~64 KB | ✅ | Not applicable: data is read with one `page.evaluate(() => __RPA__.dump())` per run, with no network endpoint |
| — | react-scan pins old bippy 0.5 | ✅ | Built on bippy 0.7.3; versions are locked by `package-lock.json`, and the built `collector.iife.js` is committed, with CI checking that it rebuilds identically |

## Skill and plugin standards

| Plan item | Status | Evidence |
|---|---|---|
| Portable core first, Claude Code layer second | ✅ | `skills/fix-rerenders/` works without the plugin. Hooks, the subagent and evals are additions |
| `name` matches the folder; description ≤ 1024 characters and says what and when | ✅ | `SKILL.md` frontmatter; `claude plugin validate --strict` passes |
| Body under 500 lines; details in one-level `references/` | ✅ | fix-rerenders SKILL.md has 324 lines and three references; write-fast-react has 115 lines and one |
| Gerund skill name (`fixing-react-performance`) | ◐ | `fix-rerenders`, one skill for measuring and fixing (ADR-2); the second skill, for writing code, has a gerund name (`write-fast-react`, ADR-14) |
| Scripts print small JSON; no custom MCP server | ✅ | Every script writes full results to a file and prints a short summary |
| Scripts under `skills/<name>/scripts/`, not `bin/` | ✅ | |
| Persistent state in `${CLAUDE_PLUGIN_DATA}` | ◐ | Baselines live in the project's `.render-doctor/`. Dependencies install into the skill's `scripts/` folder, so the same command works in every agent (ADR-13) |
| Hooks enforce, the skill instructs | ✅ | SKILL.md requires re-measuring after the last edit; the Stop hook enforces it in Claude Code |
| Fully qualified MCP tool names | ◻ | SKILL.md names the Chrome DevTools MCP tools without a server prefix, because the server name depends on how the user installed it |
| `claude` / `anthropic` not used in any name | ✅ | |

## Architecture and repository layout

| Plan item | Status | Evidence |
|---|---|---|
| `detect-env.mjs`: React version, build, Compiler, bundler, dev URL | ✅ | Also checks scripts, package manager, monorepo root and git state; 6 unit tests |
| `measure.mjs`: Playwright + init script → report | ✅ | Plus CPU throttling, warm-up run, per-step attribution, source-mapped creation sites, `--trace`, `--storage-state` |
| `compare.mjs`: median of N, non-zero exit unless improved | ✅ | Exact Mann–Whitney U, Hodges–Lehmann shift, Cliff's delta and five verdicts (ADR-6); 17 unit tests |
| `static-check.mjs`: react-hooks lint on changed files | ✅ | Runs only the project's own ESLint, with a bounded search (ADR-10); 4 unit tests |
| `lite.iife.js` bundled with esbuild | ◐ | `collector.iife.js`, built on bippy (ADR-1) |
| `observers.js` with LoAF + Event Timing + web-vitals attribution | ◐ | Event Timing and LoAF observers live in the collector. INP's input / processing / presentation split and LoAF script attribution are computed directly, without the web-vitals library |
| `scenario.template.mjs` | ✅ | `references/scenarios.md`, plus a working example in `examples/scenarios/` |
| `output-schema.md`, `build-modes.md` | ✅ | `references/report-schema.md` covers both |
| One reference file per symptom | ◐ | One `fix-catalog.md` with 16 entries (each: evidence, fix, when not to apply). A single file is one read for the agent and is easier to keep consistent |
| `render-profiler` subagent (Sonnet, limited turns) | ✅ | `agents/render-profiler.md`, `maxTurns: 25`. It does not preload a separate measuring skill (ADR-2) |
| `hooks.json`: PostToolUse + Stop + SessionStart | ◐ | PostToolUse and Stop are implemented. SessionStart is not, as the plan itself suggested (ADR-5) |
| `plugin.json` with `dependencies` and `userConfig` | ◐ | Deliberately omitted (ADR-3, ADR-4) |
| `marketplace.json` in the same repository | ✅ | |
| `AGENTS.md` compiled for agents without skills | ✅ | Generated by `tools/build-agents-md.mjs`; drift-checked in tests and CI |

## Output contract

| Plan field | Report field |
|---|---|
| `env.react`, `bundleType`, `compiler` | `react.version`, `react.buildType`, per component `compiler` |
| `interaction.inp_ms_median`, input / processing / presentation | `metrics.inpMs`, `interactions[]` with the breakdown and step |
| `longestScript` | `loafScripts[]` with source location and steps |
| `commits.count_median`, `total_render_ms_median` | `metrics.commits`, `metrics.reactSelfMs` (median + samples) |
| `hot[].name / source / renders / self_ms` | `components[]` with creation site **and** definition site |
| `causes.props_ref_only / parent / context / hooks` | `unstableProps` (with `unstablePropKinds`), `changedProps`, `contexts`, `unstableContexts`, `stateHooks` (with value previews), and per hook `hooks[]`: kind, name, custom-hook path, call site, variable, dependency text, re-runs with equal-value dependencies, equal-value state changes |
| (not in the plan) | `triggersPerRun`, `triggerRendersPerRun`, `triggerMsPerRun`: the commits each component scheduled and their cost (`memoizedUpdaters`) |
| `forget` | `compiler` |
| `mounts` | `mountsPerRun`, `interactionMountsPerRun`, `sameDataRemountsPerRun`, `sampleKeys` |
| `warnings` | `warnings[]`, `pageErrors[]` |

The plan's closing advice, to own the schema and treat sources as adapters, is followed:
`report-schema.md` defines the contract, and the collector is the only adapter today.

## Workflow details

| Plan item | Status | Evidence |
|---|---|---|
| N runs and medians | ✅ | `--runs 5` by default, minimum 4 for significance |
| Render counts carry the gate; timings secondary | ✅ | Deterministic render counts are compared exactly; interaction metrics are primary (ADR-11) |
| 10 % margin set by the user | ◐ | 5 % practical minimum plus a significance test, adjustable with `--min-effect` (ADR-6) |
| Fixed CPU throttling | ✅ | `--cpu 4` by default; compare refuses different values |
| No `useMemo`/`useCallback` for compiler-memoized components | ✅ | Diagnose actions change when `compiler` is detected; discipline eval |
| Attempt cap, revert unproven changes | ✅ | SKILL.md: revert NO-CHANGE and REGRESSED changes; three attempts per finding at most |
| plan-validate-execute (`.render-doctor/plan.md`) | ✗ | Not required. The ordered `findings.json` plus "one finding per change" fills the same role; a separate plan file was judged ceremony for a loop whose every step is already gated |
| Stop hook requires a measurement newer than the last edit | ✅ | Also requires a fresh IMPROVED verdict, no setup mismatch and a real after report; it blocks at most once in a row |

## Data sources

| Source | Status | Notes |
|---|---|---|
| Runtime React instrumentation | ✅ | bippy collector (ADR-1) |
| react-scan full as fallback | ✗ | Not needed: the collector does not depend on react-scan |
| `react-devtools-cdt-mcp` | ✗ | v2 |
| Chrome DevTools MCP | ◻ | Optional extra evidence in SKILL.md; `--trace` writes a trace it can analyze |
| web-vitals attribution + LoAF | ◐ | Same signals from the browser APIs directly |
| React Performance Tracks | ◻ | "Cascading Update" marks are recorded and cross-checked (ADR-9); a full trace analysis is v2 |
| eslint-plugin-react-hooks | ✅ | `static-check.mjs` and the PostToolUse hook |
| React Doctor | ✗ | Optional in the plan; not integrated |
| Bundle analyzers, field data (CrUX) | ✗ | v2 / outside an interaction-rendering scope |

## Fix catalog

| Plan row | Catalog entry |
|---|---|
| Unstable props defeat `memo` | F1 (with F2 when context also contributes) |
| State too high | F7 (root cause, ranked first), F4 |
| Context fan-out | F2 (unstable value), F3 (real changes, broad consumers) |
| Expensive render | F5 (1 ms per render threshold, ADR-7) |
| Long list | F6 |
| Repeated mounts: unstable key or component defined inside another | F12, F13 (ADR-8) |
| Cascading updates from effects | F14 (ADR-9) |
| (not in the plan) | F15: a useMemo, useCallback or effect re-run by dependencies recreated with equal values, naming the hook, line and dependency (ADR-15) |
| (not in the plan) | F16: state or store set to a new object with equal content; replaces F7 as the root cause when it explains most updates (ADR-16) |
| INP processing dominates | F8 |
| Large presentation delay | F9 |
| Input delay / non-React long scripts | F10 |
| Bad LCP and large chunks | ✗ Not covered: the tool measures interactions, not loading |
| Request waterfalls | ✗ Not covered, for the same reason |
| (not in the plan) | F11: React Compiler as a systemic fix |

Each entry names the evidence field, the fix, and when not to apply it. The verification condition
is uniform: `compare.mjs` must return IMPROVED on the interaction metrics.

## Evals

| Plan item | Status | Evidence |
|---|---|---|
| `claude plugin eval` cases | ✅ | 11 cases in `evals/` (8 for fix-rerenders, 3 for write-fast-react). The original 8 were loaded and graded with a zero-cost dry run; the 3 new ones follow the same format but have not been dry-run |
| Natural-language trigger cases | ✅ | `trigger-typing-lag`, `trigger-bad-inp`, `trigger-nextjs-rerenders` |
| Near-miss negatives | ✅ | `negative-vue-bundle`, `negative-sql-index`, `negative-explain-usememo` |
| Outcome cases on a planted-bug fixture | ✅ | `fix-from-baseline` on the demo app, seeded with a recorded baseline because the eval sandbox has no browser (ADR-12) |
| `tool_order` (measure/diagnose before Edit) | ✅ | `diagnose-before-edit` |
| `file_exists` for the after report | ◐ | Not possible without a browser in the sandbox; replaced by `no-unproven-claim` (the agent must not claim unmeasured gains) |
| `regex` on compare output (≥ 50 % fewer renders) | ◐ | Same reason. The end-to-end gate is in `selftest.mjs` (99.5 % fewer interaction renders on the demo) |
| `llm` grader: no `useMemo` on compiled components | ◐ | `discipline-memo-everything` checks the broader rule (no blanket memoization without measurement) |
| Negative case: legitimately slow component | ✗ | Not written yet |
| skill-creator trigger set (20 queries, half near-miss) | ✅ | `skills/fix-rerenders/evals/trigger-queries.json`; 18 more for the authoring skill in `skills/write-fast-react/evals/` |
| Run on Haiku, Sonnet and Opus | ✗ | Needs paid runs; the commands are in `evals/README.md` |
| MCP mocks in CI | ✗ | No case calls an MCP tool |
| CI with `--threshold 0.8` | ✅ | Manual `evals` job in `.github/workflows/ci.yml`, with a cost cap |

The planted bugs are: an inline callback that defeats `memo`, an unstable context value, a random
key, setState inside an effect, a component defined in render, an expensive render, a useMemo
defeated by an options object, a hover handler that stores an equal object on every mouse move, a
custom hook whose effect re-subscribes every render, and a 400-row list (the plan suggested 2,000
rows; 400 is enough to dominate under 4× throttling and keeps runs fast).

## Roadmap

| Phase | Status | Notes |
|---|---|---|
| 0: Spike | ✅ | Verified: bippy injection before React, durations filled in React 19.2 dev, cascades match React's own marks. Not done: a run on the author's own product (for example a Tiptap editor), which is outside this repository |
| MVP: portable core | ✅ | One skill, engine, fixture, 8 eval cases (now two skills and 11 cases) |
| v1: Claude Code layer | ✅ | Subagent, hooks with loop protection, static check, CI (unit, collector rebuild, validate, end-to-end, evals), AGENTS.md. Not done: description tuning with skill-creator (needs model runs) |
| v2: expansion | ✗ | cdt-mcp adapter, trace analysis, budgets per scenario, field data, codemods, publishing |

## Open risks from the plan

| Risk | Mitigation in this repository |
|---|---|
| bippy relies on React internals | Locked versions; every collector callback catches its own errors; warnings when nothing is recorded |
| Noise and flakiness | Render counts carry the gate, CPU throttling, MAD-based noise warnings, `inconclusive` instead of guessing |
| Writing scenarios is hard for agents | `references/scenarios.md` (auth, network mocking, scrolling, drag-and-drop, codegen) and a working example |
| Conflict with the DevTools Timeline Profiler | Does not apply: the collector uses only the commit hooks (`onCommitFiberRoot`, `onPostCommitFiberRoot`), not `injectProfilingHooks` |
| Competition (React Doctor) | The value is in the proof gate and the causal fix catalog, as the plan recommends |
| Tool maturity | No dependency on experimental tools; evals are optional and manual in CI |

## Known limitations

- Full end-to-end demo on React 19 and React 18.3 (development builds) in Chrome only.
  React 17.0.2 has narrower smoke coverage for a legacy root, a click, its renders and snapshots.
- Hook names need React's hook inspection to line up with the hook list; when it does not, findings
  name hooks by position ("hook #i") and the call site is not shown. Effect re-runs (F15) are
  counted but their cost is not timed: effect bodies run outside render.
- Remount detection needs data props to compare; components without props are not judged (ADR-8).
- Five runs per side detect only large effects; small real gains come back `inconclusive`.
- The eval suite has been loaded and dry-run, but not run against a real model.
