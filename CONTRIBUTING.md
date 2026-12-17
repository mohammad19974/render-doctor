# Contributing

Thanks for improving render-doctor. This file covers setup, the checks every change must pass,
and the conventions that keep the skill portable.

## Setup

Requirements: Node 20+, Google Chrome (or Chromium), and Claude Code 2.1.269+ for plugin validation
and evals.

```bash
npm run setup     # installs the engine (skills/fix-rerenders/scripts) and the demo app
```

## Checks

| Command | What it proves | Needs |
|---|---|---|
| `npm test` | Statistics, compare, diagnose, hooks, detect-env, static-check, AGENTS.md generator | Node only |
| `npm run selftest` | The engine finds every planted bug in the demo app, has no false positives on the fixed app, and the gate says IMPROVED | Chrome, `npm run demo` running |
| `npm run selftest:react18` | The same 28 checks on React 18 | Chrome, `npm install --prefix examples/demo-app-react18`, `npm run demo:react18` running |
| `npm run validate` | Plugin manifest, marketplace, skill and agent frontmatter | Claude Code |
| `npm run check:agents-md` | `AGENTS.md` matches both SKILL.md files, the fix catalog and the authoring rules | Node only |
| `npm run evals` | Model-graded trigger, negative and discipline cases | Claude Code, billed model calls |

Run `npm test` and `npm run selftest` before opening a pull request. Do not run the selftest while
other heavy processes are running; it measures real timings.

## Conventions

**Skill portability.** `skills/fix-rerenders/` and `skills/write-fast-react/` must work in any agent that supports Agent Skills.
Keep SKILL.md under 500 lines, keep references one level deep, and use only the portable frontmatter
keys (`name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`). Claude Code
specifics (hooks, subagent) live outside the skill folder.

**Scripts.** Engine scripts are plain Node ESM with no build step. `diagnose.mjs`, `compare.mjs`,
`detect-env.mjs` and `static-check.mjs` must stay dependency-free. Scripts print a short summary to
stdout and write full results to files; usage errors exit 2.

**Collector.** `scripts/collector/src.js` runs inside the user's page before React loads. Every
callback that React or the browser invokes must catch its own errors: an exception there must never
break the app under test. After editing it, run `npm run build` and commit `collector.iife.js`; CI
rebuilds it and fails on any difference.

**Findings.** A new detection needs: a fix catalog entry (`references/fix-catalog.md`) with evidence,
before/after code and when not to apply it; a field description in `references/report-schema.md`; a
unit test in `tests/diagnose.test.mjs`; and, when it can be planted, a demo app bug with a selftest
check plus its fix in `App.solution-example.jsx`.

**Hooks.** Hooks must never crash or print invalid JSON, must stay silent when `.render-doctor/ACTIVE`
does not exist, and must not follow symlinks inside `.render-doctor/`. Add a test in
`tests/hooks.test.mjs` for every new branch.

**Generated files.** After editing SKILL.md or the fix catalog, run `npm run build:agents-md`.

**Evals.** Prompts are written as a user would type them and never name the skill. Prefer free
graders (`regex`, `tool_used`, `tool_order`, `file_exists`). See `evals/README.md`.

## Releasing

1. Update the version in `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`,
   `skills/fix-rerenders/SKILL.md` (`metadata.version`) and `package.json`.
2. Add a `CHANGELOG.md` entry.
3. Run `npm run build:agents-md`, `npm test`, `npm run selftest` and `npm run validate`.
