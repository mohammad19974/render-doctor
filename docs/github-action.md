# PR performance check (GitHub Action)

A linter can tell you a pull request added an inline object prop. It cannot tell you what that
did. This check runs your app: a scripted user journey in Chrome on the base of the pull request
and on the pull request itself, and a comment that says what changed at runtime.

> **REGRESSED.** Component renders during the journey: 28 → 10,268 per run. `Row` re-renders
> 9,600 times for nothing: memo is defeated, props `style` and `onSelect` are new references with
> equal values — `src/App.jsx:42`, fix F1+F2.

It is the same engine the `fix-rerenders` skill uses (`measure.mjs`, `diagnose.mjs`,
`compare.mjs`), so a verdict in CI means what it means locally.

- [Quick start](#quick-start)
- [What the comment says](#what-the-comment-says)
- [Inputs](#inputs) · [Outputs](#outputs)
- [Verdicts and what fails the job](#verdicts-and-what-fails-the-job)
- [Writing a scenario for CI](#writing-a-scenario-for-ci)
- [Noise on CI runners](#noise-on-ci-runners)
- [Forks and permissions](#forks-and-permissions)
- [Recipes](#recipes): monorepo, login, frozen API, several journeys, required checks
- [Without the action](#without-the-action)
- [How it works](#how-it-works) · [Limits](#limits)

## Quick start

1. Write a scenario for the journey you care about and commit it, e.g. `perf/search.mjs`
   ([references/scenarios.md](../skills/fix-rerenders/references/scenarios.md)):

   ```js
   export default async function ({ page, step, check }) {
     await page.waitForSelector('#q');
     await step('type-query');
     await page.click('#q');
     await page.keyboard.type('hello world', { delay: 30 });
     await check.text('#count', /\d+ results/); // waits for the result and proves it is still there
   }
   ```

2. Add the workflow:

   ```yaml
   # .github/workflows/render-doctor.yml
   name: Render check
   on: pull_request

   permissions:
     contents: read
     pull-requests: write # for the comment

   concurrency:
     group: render-doctor-${{ github.ref }}
     cancel-in-progress: true

   jobs:
     render-doctor:
       runs-on: ubuntu-latest
       timeout-minutes: 35
       steps:
         - uses: actions/checkout@v4
           with:
             persist-credentials: false # the PR's code must not find the job token in .git/config
             fetch-depth: 0             # the base is then in the clone and nothing is fetched
         - uses: mohammad19974/render-doctor@v1
           with:
             node-version: 22
             start: npm run dev
             url: http://localhost:5173
             scenario: perf/search.mjs
             install-timeout: '300'
             start-timeout: '120'
             measure-timeout: '420'
   ```

That is all: the action installs its own engine, uses the Chrome that is on the runner, checks
the base out next to the pull request, and measures both. Keep the default checkout (the merge of
the PR into its base): the comparison is then exactly "with and without this PR".

Set `timeout-minutes` above twice the sum of the three timeouts (one install, one server start and
one measurement per side), plus the setup steps: here 2 × 840 s = 28 minutes. With the defaults
(600 + 120 + 1200 s) the two sides can take about 64 minutes, so a job limit of 20 minutes ends the
job before the action's own timeout fires, and no summary or comment is written.

`start` must serve a fixed address (`vite --port 5173 --strictPort`): base and head are served at
the same URL, one after the other.

## What the comment says

One comment per check, edited in place on every push (it carries a hidden marker). From top to
bottom:

1. **The verdict and the one number it rests on**, with the kind of evidence: a render count
   (counted, not timed), React render time, or browser timings.
2. **The key metrics**, base → head, per run: component renders, React render time, INP,
   long-frame blocking time, render score.
3. **What the user sees differently**, when the verdict is `BEHAVIOR-CHANGED`: the step and the
   texts, colors, form state, focus or URL that differ.
4. **Introduced by this PR / Got worse / Resolved by this PR**: findings with component, cause,
   fix id (F1–F16, see the [fix catalog](../skills/fix-rerenders/references/fix-catalog.md)), a
   link to the line, and the cost per run. Five per list; the rest are named in one line.
5. **Notes** that change how far to trust the numbers: runner drift, timing-only evidence, a
   check that was skipped.
6. Folded away: per-step numbers, components that changed, every metric the gate judged with its
   p-value, warnings, and how it was measured.

The same text goes to the job summary, and `summary.md` is in the uploaded artifact.

**How findings are attributed.** A finding is the same on both sides when fix id, symptom,
component and hook agree; its line may have moved, and `F4+F1` that became `F4` is one finding
with one cause gone. "Introduced" means on head and not on base. Three rules keep that honest on a
noisy runner:

- A finding is **worse** by its render count (more than 5% more renders or avoidable renders; 35%
  for the renders a root cause scheduled, which move with how React batched the updates). Time
  makes a finding worse only when the gate itself found React render time significantly worse, and
  then with a 25% margin beyond the measured drift.
- A finding that exists on one side only because a number crossed a reporting threshold — the
  component rendered as often and did the same work on both sides — is listed as **within
  noise** in the details, not as introduced or resolved.
- Findings about the page load, findings read from browser timings alone (slow interaction, long
  scripts) and the React Compiler hint are counted, not attributed.

On identical code this gives "No finding was introduced, resolved or made worse", also on a busy
runner.

## Inputs

| Input | Default | |
|---|---|---|
| `scenario` | required | Scenario file, relative to `working-directory`. The pull request's version drives both sides. |
| `url` | required | Where the dev server answers, e.g. `http://localhost:5173`. |
| `start` | required | Command that starts the dev server. It is stopped after each measurement, with every process it started. |
| `install` | `npm ci` | Runs in the base and in the head checkout before anything is measured. Empty to skip. |
| `working-directory` | `.` | Folder inside the repository where `install` and `start` run. |
| `app-dir` | | The app's folder, relative to `working-directory`, when that is a monorepo root. |
| `runs` | `5` | Measured runs per side (plus a warm-up and one behavior run each). |
| `cpu` | `4` | CPU throttling factor in Chrome. |
| `base-ref` | the PR base | Branch, tag or commit to compare with. Default: the pull request's base, the merge-group base, or the commit before a push. |
| `storage-state` | | Saved login (`probe.mjs --save-auth`), relative to `working-directory`. |
| `har` | | Recorded API responses to replay (`measure.mjs --record-har`), relative to `working-directory`. |
| `comment` | `true` | Post and update the pull-request comment. Needs `pull-requests: write`. |
| `fail-on` | `regressed,behavior-changed` | Outcomes that fail the job: `regressed`, `behavior-changed`, `invalid`, `inconclusive`, `no-change`, or `none`. |
| `node-version` | | Node.js to set up (20 or newer). Empty: the Node already on the runner. |
| `token` | `github.token` | Token for the comment. Only the step that posts the comment gets it as an input; the measuring step does not (see [Forks and permissions](#forks-and-permissions) for what that does and does not protect). |
| `id` | scenario file name | Name of the check when a workflow runs several: one comment and one artifact per id. |
| `artifact` | `true` | Upload the reports as a workflow artifact. |
| `artifact-name` | `render-doctor-<id>` | Name of that artifact. |
| `start-timeout` | `120` | Seconds to wait for `url` after `start`. |
| `install-timeout` | `600` | Seconds one install may take. |
| `measure-timeout` | `1200` | Seconds one side's measurement may take. |
| `measure-args` | | Extra arguments for `measure.mjs`, e.g. `--ready-timeout 30000`. |
| `compare-args` | | Extra arguments for `compare.mjs`, e.g. `--min-effect 10`. |
| `allow-fork-code` | `false` | On `pull_request_target`, measure a pull request from a fork anyway. See [Forks and permissions](#forks-and-permissions). |

`install` and `start` see three variables: `RENDER_DOCTOR_SIDE` (`base` or `head`),
`RENDER_DOCTOR_BASE_DIR` and `RENDER_DOCTOR_HEAD_DIR` (the two working directories).

Everything started from the pull request (install, dev server, the measurement with the scenario)
gets the job's environment without `INPUT_*`, `ACTIONS_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_ENV`,
`GITHUB_PATH`, `GITHUB_OUTPUT`, `GITHUB_STATE` and `GITHUB_STEP_SUMMARY`, so that code cannot act as
the workflow. The `env:` values the workflow sets itself stay, because an app may need them to start.

## Outputs

| Output | |
|---|---|
| `verdict` | `improved`, `no-change`, `regressed`, `inconclusive`, `behavior-changed`, `invalid`, `same-code` or `error`. |
| `passed` | `true` unless the outcome is in `fail-on` or the check could not run. |
| `evidence` | The one line the verdict rests on. |
| `summary` | Path of the Markdown summary. |
| `base-report`, `head-report` | Paths of the two measurements (the `report.json` format). Empty when a side was not measured. |
| `verdict-file` | Path of `compare.mjs`'s `verdict.json`. |
| `out-dir` | Folder with all of it: reports, findings, `result.json`, `summary.md`, and the logs of install, server and measurement. |
| `new-findings`, `worse-findings`, `resolved-findings` | Counts. |

```yaml
      - id: perf
        uses: mohammad19974/render-doctor@v1
        with: { start: npm run dev, url: 'http://localhost:5173', scenario: perf/search.mjs, fail-on: none }
      - if: steps.perf.outputs.verdict == 'regressed'
        run: echo "${{ steps.perf.outputs.new-findings }} findings introduced"
```

## Verdicts and what fails the job

| Outcome | Meaning | Fails by default |
|---|---|---|
| `improved` | A metric that can carry a verdict got better, nothing got worse, the page shows the same. | no |
| `no-change` | Nothing that can carry a verdict moved enough (render counts 5%, React render time 10% beyond drift). | no |
| `regressed` | A carrying metric got significantly worse. | **yes** |
| `behavior-changed` | The page shows something else at the end of a step. Outranks every number. | **yes** |
| `inconclusive` | An apparent win has uncertain visible behavior, or the metrics lack proof. Resolve the named step before raising `runs`. | no |
| `invalid` | The two sides cannot be compared: the page threw an error, a side recorded nothing, the setup differs. | no |
| `same-code` | The browser received byte-identical code from base and head: the PR does not touch this page. Head is not measured; no comment is posted (an earlier one is corrected). | no |
| `error` | The check could not run: install, dev server or scenario failed, on the side named. | **always** |

- **Uncertain visible behavior.** One-sided variation (such as a save that sometimes fails) or
  incomplete snapshots can prevent an `improved` verdict. `--allow-behavior-change` does not
  override uncertainty. Set `fail-on: regressed,behavior-changed,inconclusive` to also block
  inconclusive results, including those caused by timing noise.
- **`behavior-changed` on purpose.** A PR that is meant to change what the journey shows fails this
  check, correctly: it says what changed. Either merge with the failure acknowledged, or pass
  `compare-args: --allow-behavior-change` for that PR (the differences are still listed).
- **`invalid` is a warning, not a pass.** It says nothing about the PR's performance, and its
  usual causes on CI are not the PR's (an error the base has too, a backend that changed between
  the two runs), so it does not block by default. It is never quiet: a warning annotation, the
  reasons at the top of the comment, and a page error that only head has is called exactly that.
  Once the check is stable in your repository, add it: `fail-on: regressed,behavior-changed,invalid`.
- **`error` cannot be switched off.** A check that did not measure anything must not be green. The
  comment and the job log name the side, the step and the last output of what failed.

## Writing a scenario for CI

The rules of [scenarios.md](../skills/fix-rerenders/references/scenarios.md) apply; CI adds five.

1. **Commit the scenario** next to the app. The pull request's version drives both sides, so a PR
   can add or adjust one — and it has to pass on the base too. A PR that renames a control the
   scenario clicks fails with "the scenario has to pass on the base": change scenario and UI in
   separate PRs, or use selectors both sides have (roles and labels survive refactors better than
   ids).
2. **Make the data the same for both sides.** Base and head each get a fresh dev server; whatever
   they fetch must not differ. Mock it in the scenario (`page.route`), start a seeded backend from
   `start`, or replay a recording (`har`).
3. **Depend only on tracked files.** The base is a clean checkout: no `.env.local`, no build
   output. Create what is needed in `install`, e.g. `install: cp .env.example .env.local && npm ci`.
4. **Keep it short and checked.** 2–10 seconds of interaction, a `step()` per phase, a `check` at
   the end of each step. One side costs about (2 + `runs`) × the scenario's duration, plus install
   and server start.
5. **Try it before you push.** `node …/measure.mjs --url … --scenario perf/search.mjs --dry-run`
   runs it once and names the failing step; `pr-check.mjs` runs the whole check locally (below).

## Noise on CI runners

Shared runners are noisy: even on a developer machine, identical code measured twice differed by
13–32% in browser timings. The
check is built so that this does not produce verdicts.

- **Render counts carry the verdict.** How often components render is counted, not timed: the
  same code gives the same count on any machine. Most regressions a PR introduces are of this kind
  (a memo that stopped working, state lifted too high, an unstable context value), and they are
  reported with `Evidence: render count`.
- **Timings are judged beyond the measured drift.** Both sides time a fixed workload, and the
  components that rendered equally often on both sides act as a control. A timing change counts
  only beyond the larger of the two movements; when the runner drifted by 10% or more the comment
  says so.
- **Timing-only verdicts are labelled.** `Evidence: React render time` with a "timing-only
  evidence" note means no count moved. Re-run the job before acting on it.
- **Browser timings never decide alone.** INP and long-frame time confirm a verdict; alone they
  give `no-change` (or `inconclusive` when they moved by more than half). `--trust-timings` exists
  in `compare.mjs`, but not for shared runners.
- **Base and head are measured back to back**, after both installs, on the same runner and the
  same URL. They are not interleaved: render counts do not drift, and timings are already corrected
  for it.
- Leave `runs` at 5 (the smallest p-value two sets of five can give is 0.008; with fewer than four
  timings cannot be significant at all). Do not run other work in the job while it measures.

## Forks and permissions

The comment needs `permissions: pull-requests: write`. A `pull_request` run for a **fork** gets a
read-only token whatever the workflow asks for, so there the comment cannot be written. The action
then says so in a warning and carries on: the result is in the **job summary**, in the outputs and
in the artifact, and the verdict still passes or fails the job.

Do not switch the workflow to `pull_request_target` to get a comment: this check installs and runs
the pull request's code, and `pull_request_target` would hand that code a token with write access
and your secrets. The action refuses a `pull_request_target` run for a pull request from a fork
unless `allow-fork-code: 'true'` is set; set it only when every such pull request is reviewed
before the workflow runs. If fork PRs need a comment, post it from a second workflow that never runs PR
code (`on: workflow_run`, download the artifact, send `summary.md` with `comment.mjs`). Take the pull
request number from the trusted event, never from the artifact (for a fork, `workflow_run.pull_requests`
is empty: look the PR up by `workflow_run.head_sha` through the API), and treat the artifact's
content as the PR's own: it was written in a job that ran the PR's code, so a comment posted from it
says what that code wanted it to say (links, images, mentions included). To keep the escaping, render
the comment again from `result.json` with `summary.mjs` instead of posting `summary.md` as it is.

What the token split does and does not do. The measuring step has no `token` input, and the
comment is posted by a separate step, "Post the PR comment", whose PR number comes from the event
(`github.event.pull_request.number`), not from the measuring step's outputs. That keeps the token
out of the measuring step's environment; the action warns when `GITHUB_TOKEN` or `GH_TOKEN` is set
in the environment of that step anyway (set it only on the steps that need it, not at job or
workflow level). It does not make the job safe against the code it runs: pull request code that
runs on the runner can still tamper with the later steps of the same job (the runner's environment
and path files, the action's own files, the summary file). The protection that holds is that a
fork's pull request runs on `pull_request` with a read-only token, and that `pull_request_target`
with fork code is refused unless `allow-fork-code` is set. If you pass a token with write access
(a personal access token) or set `allow-fork-code`, post the comment from a separate job that only
downloads the uploaded artifact, as described above: that keeps the token away from the PR's code,
though not the comment's content.

`issue_comment` and `workflow_run` runs get a warning annotation: they have write access and
secrets, and what is checked out in them is the workflow's responsibility.

The comment is edited only when it starts with the hidden marker and was written by the token's own
account (the login `GET /user` returns). For `GITHUB_TOKEN` or an app token, which get 401 or 403
there, it must be a comment by a bot; any other GitHub error on that call is reported as a failure
instead of posting a second comment. A comment that merely quotes the marker is never overwritten.

Text that comes from the pull request or its page (page errors, visible texts, step and component
names, warnings, finding causes, fix ids and scopes, cost text, reasons for a skipped check) is
escaped in the summary and the comment: no links, images, HTML, emphasis or `@mentions`. Bare URLs
(`http(s)://`, `www.`) and issue references (`#123`, `owner/repo#1`) are broken with an invisible
word joiner, so they neither link nor create backlinks; hints keep their code spans. Log tails are
fenced so they cannot close the block. The output of the pull request's commands (install, server,
measurement) and the failed step's log tail are echoed into the job log with a zero-width space
before any `::` at the start of a line, so they cannot issue workflow commands (annotations,
`::add-mask::`, `::stop-commands::`). The `evidence` output and the annotations are plain text.

## Recipes

**Monorepo.** Install at the root, start one app, tell the engine where the app is:

```yaml
        with:
          install: pnpm install --frozen-lockfile
          start: pnpm --filter web dev
          url: http://localhost:3000
          app-dir: apps/web
          scenario: apps/web/perf/checkout.mjs
```

**Login.** Produce a Playwright storage state in an earlier step (from secrets, never committed)
and pass it; it is used for both sides:

```yaml
      - run: node scripts/login-for-ci.mjs > "$RUNNER_TEMP/auth.json"   # your own script
        env: { E2E_USER: '${{ secrets.E2E_USER }}', E2E_PASSWORD: '${{ secrets.E2E_PASSWORD }}' }
      - uses: mohammad19974/render-doctor@v1
        with: { storage-state: '${{ runner.temp }}/auth.json', start: npm run dev, url: 'http://localhost:5173', scenario: perf/inbox.mjs }
```

**Frozen API.** Record once against test data or a seeded backend (`measure.mjs --record-har
perf/api.har`), commit it and pass `har: perf/api.har`. Both sides replay it. Record again when the
app's requests change. A HAR holds the API responses (user data, tokens in response bodies), so never
commit one recorded with a real account or real user data. Request bodies are stored only as a
SHA-256 and the file is written readable by its owner only; `measure.mjs` warns when it is not
inside `.render-doctor/` (judged by its real path). The file still keeps query strings as recorded
(tokens in URLs, OAuth codes, signed URLs), the response bodies, and a request body as a SHA-256,
which can confirm a guessed body (a login form with a weak password). A HAR recorded with real
credentials stays private.

**Several journeys.** One job per scenario; each gets its own comment and artifact:

```yaml
    strategy:
      fail-fast: false
      matrix:
        scenario: [perf/search.mjs, perf/checkout.mjs]
    steps:
      - uses: actions/checkout@v4
      - uses: mohammad19974/render-doctor@v1
        with: { node-version: 22, start: npm run dev, url: 'http://localhost:5173', scenario: '${{ matrix.scenario }}' }
```

**As a required check.** Do not combine a required check with `on.pull_request.paths`: GitHub
leaves a required check that never started pending forever. Run it on every PR instead; a PR
that does not touch the page ends in `same-code` or `no-change`, both of which pass.

**Report only.** `fail-on: none` posts the comment and never fails on a verdict.

## Without the action

The action is a thin wrapper around a CLI that runs anywhere Node 20 and Chrome do:

```bash
npm ci --prefix skills/fix-rerenders/scripts          # once
node skills/fix-rerenders/scripts/ci/pr-check.mjs \
  --base-ref origin/main --start "npm run dev" --url http://localhost:5173 --scenario perf/search.mjs
# or with two checkouts you made yourself:
node skills/fix-rerenders/scripts/ci/pr-check.mjs --base-dir ../app-main --head-dir . --start … --url … --scenario …
```

Exit code: 0 = passed, 1 = the outcome is in `--fail-on`, 2 = usage error, 3 = the check could
not run. It writes `summary.md` and `result.json` (and every report) to `--out-dir`
(`.render-doctor/pr-check` by default); `--help` lists the options. For another CI system, print
`summary.md` where it shows results; `ci/comment.mjs` posts it to a GitHub pull request
(`GITHUB_TOKEN=… node ci/comment.mjs --repo owner/name --pr 123 --body-file summary.md`).

## How it works

1. The base commit is checked out into a temporary git worktree; it is fetched alone (a shallow
   checkout is enough) only when it is not in the clone, which `fetch-depth: 0` avoids. The checkout under test is not touched.
2. `install` runs in both checkouts, so nothing slow sits between the two measurements.
3. For base, then head: `start` in its own process group, wait until `url` answers (an address
   that already answers is refused: it would be measured instead), `measure.mjs` with the
   scenario, then the whole process group is stopped and the address is waited free.
4. Head is measured with `--expect-diff`: after the warm-up run `measure.mjs` compares the code
   the browser received with the base's. Identical: stop there (`same-code`).
5. `compare.mjs` gives the verdict; `diagnose.mjs` runs on both reports; the findings are diffed;
   the summary is rendered.
6. Job summary, outputs, annotations, comment, artifact — and only then the job fails, if the
   outcome is in `fail-on`.

A cancelled job stops the dev server and removes the worktree.

## Limits

- **One journey per check**, on a dev server (a development build of React: production builds
  carry no render causes). React 18 and 19, Chrome.
- **The scenario must pass on the base.** New UI that only the PR has cannot be compared.
- **The base is a clean checkout of tracked files**: no submodules, no Git LFS smudge beyond what
  git does by default, no untracked configuration. Use `install` to create what is missing.
- **`same-code` needs byte-identical served code**, and a dev server can make two folders of the
  same commit differ. Vite's does: it writes the checkout's absolute path (JSX source locations,
  React Refresh ids), a token per server start and its dependency-cache hash into what it serves.
  With Vite, a PR that does not touch the page is therefore measured in full and comes back
  `no-change`: slower, never wrong.
- **Timing-only regressions are weaker evidence on CI** than locally (see above). A fix or a
  regression that moves only INP or long frames (transitions, layout, long tasks: F8–F10) is
  reported `no-change` or `inconclusive` with a note; confirm those locally with the skill.
- **Fork pull requests get no comment** (job summary only).
- **Linux and macOS runners.** The process handling has a Windows path (`taskkill /T`) that is not
  covered by tests.
- **The artifact holds what the page showed** (the visible-behavior snapshots: texts, form values)
  and the dev server's log. For an app with private data in the journey, set `artifact: 'false'`.
- **Time.** About (2 + `runs`) scenario runs per side, plus two installs and two server starts.
