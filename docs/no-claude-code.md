# Without Claude Code: manual and other-agent use

The measurement engine is plain Node scripts (`skills/fix-rerenders/scripts/`).
Claude Code adds the plugin wrapper — skill triggering, the hooks that enforce
the proof, and the `render-profiler` subagent. Everything else, including the
statistical gate, runs exactly the same without it: by hand in a terminal, or
driven by any coding agent. This guide is the by-hand path, and the contract
any other agent follows.

What you give up without the Claude Code plugin, honestly:

- **No automatic enforcement.** The `track-edit` / `require-verdict` hooks are
  Claude Code's; they record edits and stop the agent from finishing without a
  fresh `IMPROVED` verdict. By hand (or in another agent), keeping that
  discipline is on you — the loop below is written so a human or agent sticks
  to it.
- **No skill triggering, no subagent.** You run the commands yourself, or you
  point another agent at this guide / [`AGENTS.md`](../AGENTS.md).

What does not change: same scripts, same reports, same verdicts, same exit
codes. `$SCRIPTS` below is the absolute path of `skills/fix-rerenders/scripts`
in your checkout of this repository; write the absolute path into every
command (shell variables usually do not persist between agent commands) and
run every script with `node`.

## 0. Setup

Requirements: Node 20+, Google Chrome or Chromium, and a React 17–19 app that
runs in development mode (render timings need a dev or `react-dom/profiling`
build; a production build gives render counts and causes only).

```bash
git clone https://github.com/mohammad19974/render-doctor.git render-doctor && cd render-doctor
npm run setup   # installs the engine's packages (playwright-core, source-map-js) and the demo app
```

Chrome is found automatically (`channel: chrome`); otherwise pass
`--chrome <path>` or set `CHROME_PATH`.

## 1. Look at the app, then start a session

Run this in **your React project** (not in this repository):

```bash
cd /path/to/your-app
node "$SCRIPTS/detect-env.mjs"     # React version, framework, dev URL, running servers, workspaces
node "$SCRIPTS/session.mjs" start  # creates .render-doctor/ (git-ignored artifacts) + ACTIVE marker
```

Note the `!` lines it prints (monorepo workspaces → re-run with
`--cwd <app-workspace>`; old React versions; uncommitted files) and the
project's `typecheck` / `lint` / `test` scripts — you will run those after
each edit. `session.mjs` is optional (the scripts work without a session);
`ACTIVE` only arms the Claude Code hooks.

The app must be serving in development mode. If `detect-env`'s dev URL (or a
reported running local server) already responds (`curl -sf <url>`), use it.
Otherwise start the dev script in the background and wait until the URL
responds.

## 2. Auth, only if the app requires a login

Capture a logged-in storage state once (never commit auth files):

```bash
node "$SCRIPTS/probe.mjs" --url http://localhost:3000/login --save-auth .render-doctor/auth.json
# then pass --storage-state .render-doctor/auth.json to probe.mjs and measure.mjs below
```

`probe.mjs --link-match <text>` also lists visible links and controls on a
page — the fastest way to learn the selectors and routes a scenario needs.

## 3. Write the scenario (the most important step)

A scenario is an ES module at `.render-doctor/scenario.mjs` that performs exactly
the interaction that is slow:

```js
export const path = '/products';                     // optional, appended to --url
export default async function ({ page, step, check }) {
  await page.waitForSelector('[data-testid=search]');
  await step('type-query');
  await page.click('[data-testid=search]');
  await page.keyboard.type('shoes', { delay: 30 });
  await check.text('[data-testid=results]', 'running shoes');  // what must keep working
}
```

The rules that keep a measurement honest (full guide:
[scenarios.md](../skills/fix-rerenders/references/scenarios.md)):

- Real input (`click`, `keyboard.type`), never `fill()` — only real input
  produces INP data.
- Every `step()` ends with a `check` on the result the user is waiting for.
  A fix that breaks it fails the measurement, with the step and the difference.
- No full-page navigation after the first `step()` (form posts, plain `<a>`
  hrefs, `page.goto`): the recorder lives in the document, so the run fails.
  Log in and open the page before the first `step()`; navigate inside the
  journey with the app's own links.
- Validate selectors in one fast unthrottled run before spending five
  throttled runs:

```bash
node "$SCRIPTS/measure.mjs" --url http://localhost:5173 \
  --scenario .render-doctor/scenario.mjs --dry-run
```

The scenario is frozen for the whole session: `compare.mjs` refuses a verdict
if its content changes between before and after.

## 4. Measure the baseline

```bash
node "$SCRIPTS/measure.mjs" --url http://localhost:5173 \
  --scenario .render-doctor/scenario.mjs --runs 5 --cpu 4 \
  --out .render-doctor/before.json --label before
```

- Read the **WARNINGS** lines (production build, zero commits, no inputs,
  noisy metrics, page errors) and fix them before continuing.
- The app calls a backend? Add `--record-har .render-doctor/api.har` to this
  first measurement and `--har .render-doctor/api.har` to every later one: every
  fetch/XHR response is recorded once and replayed in every run, so backend
  latency and changing data stop adding noise (code is never replayed).
- Running from a monorepo root? Pass `--app-dir <app folder>`.
- The complaint is a slow interaction (INP, typing lag)? Add `--profile`: one
  extra, unmeasured run records a CPU profile per step and prints where the
  slowest step's time went (your code, React, libraries, browser work, GC),
  by original file:line.

You do not wait for hydration in the scenario: `measure.mjs` waits until React
has committed and gone quiet after the load, so hydration lands in `load`, not
in your first step.

## 5. Diagnose, then fix one cause at a time

```bash
node "$SCRIPTS/diagnose.mjs" .render-doctor/before.json --top 10
node "$SCRIPTS/diagnose.mjs" .render-doctor/before.json --step <slow step>   # one step only
```

The output starts with the **render report**: a 0–100 render score, every
render under exactly one cause (avoidable: `parent`, `unstable-props`,
`unstable-context`, `equal-state`, `remount`; needed: `state`, `props`,
`context`, `children`, `mount`), the steps, who scheduled the renders, and
the components that re-rendered for nothing — each with its finding id
(F1–F16), the source line where the element is created, and the fix pattern
in the [fix catalog](../skills/fix-rerenders/references/fix-catalog.md).

Work top-down:

1. Fix the top finding **alone** — the smallest change that removes the
   measured cause. Open the element's creation site and the component
   definition before editing.
2. Run the project's typecheck, tests, lint and formatter **before**
   re-measuring (a format pass after the proof is another edit and needs a
   new measurement). Prefer structural fixes (move state down, stable
   references and keys, split context, virtualize, derive instead of syncing
   state) over sprinkling `memo`.
3. Wait ~2 s for the dev server's hot reload.

## 6. Prove it

```bash
node "$SCRIPTS/measure.mjs" --url http://localhost:5173 \
  --scenario .render-doctor/scenario.mjs --runs 5 --cpu 4 \
  --out .render-doctor/after.json --label after --expect-diff .render-doctor/before.json
node "$SCRIPTS/compare.mjs" .render-doctor/before.json .render-doctor/after.json
```

Add `--html .render-doctor/report.html` to `compare.mjs` for an offline report with expandable
metric evidence and step and component breakdowns. It can contain page content; keep it local.

`--expect-diff` stops after the warm-up run (`SAME CODE`, exit 1, nothing
measured) when the page still runs the baseline's code — the dev server missed
your edit; check its log and measure again.

| Verdict | Exit | Do this |
|---|---|---|
| `IMPROVED` | 0 | Keep the change. `cp .render-doctor/after.json .render-doctor/before.json` — the first time, keep the original (`cp .render-doctor/before.json .render-doctor/first.json`) for the final report. |
| `NO-CHANGE` | 1 | Revert the change (speculative memoization is clutter) and re-read the evidence. |
| `REGRESSED` | 1 | Revert immediately. |
| `INCONCLUSIVE` | 1 | For uncertain behavior, resolve the snapshot or unstable result with a [scenario check](../skills/fix-rerenders/references/scenarios.md) first. For statistical uncertainty, re-measure **both** sides with `--runs 10` or follow the timing guidance. |
| `BEHAVIOR-CHANGED` | 1 | The change alters what the user sees. Each `✗` line names the step and the difference. Fix the change, or revert it — re-measuring unchanged code cannot help. |
| `INVALID` | 1 | Setup mismatch, page errors, or a broken measurement. Fix the cause, re-measure. |

Repeat steps 5–6 until the top findings are resolved or your target is met
(e.g. INP < 200 ms). Never claim an improvement without a `compare.mjs`
verdict measured after your last edit — that rule is the whole point of the
tool, and without the Claude hooks it is a habit, not a lock.

## 7. Report and close

Write down, before → after from the first baseline to the final code: render
score, `interactionRenders`, React render ms, `inpMs`, the verdict and its
evidence line, the changes (file:line, what, why, which finding), the checks
you ran, and any findings you chose not to fix. Then:

```bash
node "$SCRIPTS/session.mjs" end   # clears .render-doctor/ACTIVE
```

Field reference for everything in the reports:
[report-schema.md](../skills/fix-rerenders/references/report-schema.md).

## With other coding agents

Two supported shapes, no Claude Code needed:

- **Agents that load Agent Skills** (agentskills.io-compatible): copy
  `skills/fix-rerenders/` and `skills/write-fast-react/` into the agent's
  skills folder. The second uses the first's scripts for its lint step.
- **Any other agent**: point it at [`AGENTS.md`](../AGENTS.md) in this
  repository — the compiled form of both skills, the fix catalog and the
  authoring rules, with the same loop and the same commands. Tell it to
  follow that file in your project. (`AGENTS.md` is generated from the skills;
  after editing either skill, regenerate it with `npm run build:agents-md`.)

Either way the agent drives the same scripts in this guide and owes you the
same verdict table. The Claude-only extras (edit tracking, the stop hook, the
`render-profiler` subagent) are conveniences, not prerequisites.

## Try it on the demo first

The repository's demo app has ten planted bugs and a recorded scenario, so
you can walk the whole loop without touching your own app:

```bash
npm run setup     # once
npm run demo      # terminal 1: demo app on http://localhost:5173
# terminal 2: measure/diagnose with examples/scenarios/demo-typing.mjs, as above
npm run selftest  # or let the selftest run the entire loop for you, end to end
```

Recorded results: [case-studies.md](case-studies.md).
