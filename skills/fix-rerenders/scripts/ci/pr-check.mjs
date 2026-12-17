#!/usr/bin/env node
// PR performance check: run the same scenario on the base and on the head of a change, and say
// what the change did to the page at runtime — verdict, evidence, and the findings it introduced.
//
//   node pr-check.mjs --base-ref origin/main --start "npm run dev" --url http://localhost:5173 \
//        --scenario perf/search.mjs                      # base is checked out into a git worktree
//   node pr-check.mjs --base-dir ../base --head-dir . --start … --url … --scenario …   # two checkouts
//
// For each side: install, start the dev server, wait for the URL, measure.mjs, stop the server.
// Then compare.mjs (the gate) and diagnose.mjs on both sides, a findings diff and a Markdown
// summary. Writes base.json, head.json, verdict.json, *-findings.json, result.json and
// summary.md to --out-dir.
//
// Exit code: 0 = the outcome is not in --fail-on, 1 = it is, 2 = usage error,
// 3 = the check could not run (install, server, scenario or measurement failed).
//
// Order: both installs first, then base and head measured back to back, one server at a time on
// the same URL. Not interleaved (base, head, base, head): that needs the dev server restarted for
// every batch and the batches merged outside measure.mjs, to protect only the timings — and the
// gate already discounts those by the drift it measures (a fixed workload timed in both reports,
// and the components that rendered equally often on both sides). Render counts carry the verdict
// on CI and do not drift at all.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs as nodeParseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { run, startServer, stopAll, ServerError } from './proc.mjs';
import { ensureOutDir } from '../lib/gitignore.mjs';
import { diffFindings } from './findings-diff.mjs';
import { renderSummary, evidenceLine } from './summary.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = resolve(here, '..');

export const VERDICTS = ['improved', 'no-change', 'regressed', 'inconclusive', 'behavior-changed', 'invalid'];
// What --fail-on accepts. IMPROVED never fails; a check that could not run always does (exit 3).
export const FAILABLE = ['regressed', 'behavior-changed', 'invalid', 'inconclusive', 'no-change'];

// The environment of everything the check starts from the PR (install, dev server, measure.mjs
// with the scenario): the job's own, without what would let that code act as the workflow, such as
// tokens, the action's inputs (the comment token among them), and the files through which a step
// sets the environment, PATH or outputs of the steps after it. The workflow's own `env:` values stay:
// an app may need them to start.
const RUNNER_ONLY = /^(?:INPUT_|ACTIONS_)|^(?:GITHUB_TOKEN|GH_TOKEN|GITHUB_ENV|GITHUB_PATH|GITHUB_OUTPUT|GITHUB_STATE|GITHUB_STEP_SUMMARY)$/i;
export const childEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !RUNNER_ONLY.test(k)));

// Output of the PR's commands goes to the job log: a line of it that starts with "::" would be a
// workflow command (a fake annotation, ::add-mask::, ::stop-commands::). An invisible zero-width
// space in front of it keeps it a line of text. Lines end at \r, \n or \r\n and the runner trims
// any leading whitespace (NEL included) before it looks for "::"; the zero-width space is not
// whitespace to it. `text` may end mid-line (or within the indent of a line); the next call
// continues it. reset(): a line was written in between, so the next text starts a line.
const INDENT = '(?:[^\\S\\r\\n]|\\u0085)*';
const COMMAND_AFTER_BREAK = new RegExp(`(\\r\\n|\\r|\\n)(${INDENT})::`, 'g');
const COMMAND_AT_START = new RegExp(`^(${INDENT})::`);
const TRAILING_INDENT = new RegExp(`${INDENT}$`);
export function commandProof() {
  let atStart = true;
  const proof = (text) => {
    const s = String(text);
    let out = s.replace(COMMAND_AFTER_BREAK, '$1$2\u200b::');
    if (atStart) out = out.replace(COMMAND_AT_START, '$1\u200b::');
    // Still at a line start when all after the last line break is indentation.
    const rest = s.slice(0, s.length - TRAILING_INDENT.exec(s)[0].length);
    if (rest.length) atStart = /[\r\n]$/.test(rest);
    return out;
  };
  proof.reset = () => { atStart = true; };
  return proof;
}
export const DEFAULT_FAIL_ON = 'regressed,behavior-changed';

export class UsageError extends Error { constructor(m) { super(m); this.name = 'UsageError'; } }
// The check could not run: `stage` (checkout | install | start | measure | compare) on `side`.
export class CheckError extends Error {
  constructor(stage, side, message, { tail = '', hint = null } = {}) { super(message); this.name = 'CheckError'; Object.assign(this, { stage, side, tail, hint }); }
}

export const USAGE = `Usage: node pr-check.mjs (--base-ref <git ref> | --base-dir <dir>) --start <command> --url <url> --scenario <file>
  --base-ref <ref>            the base to compare with (a branch, tag or commit): checked out into a temporary git worktree
  --base-dir <dir>            or: a checkout of the base that already exists
  --head-dir <dir>            the checkout of the change (default: the current directory)
  --working-directory <dir>   folder inside each checkout where install and start run (default: .)
  --install <command>         run in each checkout before its server starts (default: "npm ci"; --no-install to skip)
  --start <command>           starts the dev server; stopped (with every process it started) after each measurement
  --url <url>                 where the app answers; both sides are served there, one after the other
  --scenario <file>           scenario file, relative to the head's working directory; the same file drives both sides
  --runs 5  --cpu 4           measured runs per side, CPU throttle
  --app-dir <dir>             the app's folder when the working directory is a monorepo root
  --storage-state <file>  --har <file>      passed to measure.mjs for both sides (relative to the head's working directory)
  --fail-on <list>            outcomes that fail the check (default: ${DEFAULT_FAIL_ON}; also: ${FAILABLE.slice(2).join(', ')}, none)
  --out-dir <dir>             reports and summary (default: .render-doctor/pr-check)
  --top 5                     findings shown per list in the summary
  --id <name>                 marks the summary, so several checks on one PR keep separate comments (default: the scenario's name)
  --start-timeout 120  --install-timeout 600  --measure-timeout 1200      seconds
  --measure-args="…"  --compare-args="…"    extra arguments for measure.mjs / compare.mjs (use the = form)
  --base-sha <sha>  --head-sha <sha>        commits to show in the summary
  --verbose                   show the output of install and the dev server (default inside GitHub Actions)`;

const STRING = ['base-ref', 'base-dir', 'head-dir', 'working-directory', 'install', 'start', 'url', 'scenario', 'runs', 'cpu', 'app-dir',
  'storage-state', 'har', 'fail-on', 'out-dir', 'top', 'id', 'start-timeout', 'install-timeout', 'measure-timeout', 'measure-args', 'compare-args', 'base-sha', 'head-sha'];
const BOOLEAN = ['no-install', 'verbose', 'help'];

export function parseFailOn(text) {
  const tokens = String(text ?? '').split(/[\s,]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const bad = tokens.filter((t) => t !== 'none' && !FAILABLE.includes(t));
  if (bad.length) throw new UsageError(`--fail-on: unknown outcome ${bad.map((b) => `"${b}"`).join(', ')}. Use a comma-separated list of: ${FAILABLE.join(', ')}, or none.`);
  return [...new Set(tokens.filter((t) => t !== 'none'))];
}

// The name of a check when none is given: the scenario's file name.
export const defaultId = (scenario) => basename(String(scenario)).replace(/\.[cm]?[jt]s$/, '');

// Extra arguments for another script, as one string: split on spaces, quotes keep a value together.
const splitArgs = (text) => (String(text || '').match(/"[^"]*"|'[^']*'|\S+/g) || []).map((a) => a.replace(/^(["'])(.*)\1$/, '$2'));

/** Command line → validated options. Throws UsageError; touches nothing on disk. */
export function parseArgs(argv, { cwd = process.cwd(), env = process.env } = {}) {
  let values;
  try {
    ({ values } = nodeParseArgs({ args: argv, strict: true, allowPositionals: false,
      options: Object.fromEntries([...STRING.map((k) => [k, { type: 'string' }]), ...BOOLEAN.map((k) => [k, { type: 'boolean' }])]) }));
  } catch (e) { throw new UsageError(e.message.split('\n')[0]); }
  if (values.help) return { help: true };
  const need = (k) => { if (!values[k]?.trim()) throw new UsageError(`--${k} is required.`); return values[k].trim(); };
  const number = (k, d, ok, what) => {
    if (values[k] === undefined || values[k] === '') return d;
    const n = Number(values[k]);
    if (!ok(n)) throw new UsageError(`Invalid --${k} value: ${values[k]} (${what}).`);
    return n;
  };
  const baseRef = values['base-ref']?.trim() || null, baseDir = values['base-dir']?.trim() || null;
  if (!baseRef && !baseDir) throw new UsageError('Give the base to compare with: --base-ref <git ref> or --base-dir <dir>.');
  if (baseRef && baseDir) throw new UsageError('Use --base-ref or --base-dir, not both.');
  if (baseRef && baseRef.startsWith('-')) throw new UsageError(`Invalid --base-ref: ${baseRef}`);
  const url = need('url');
  try { if (!/^https?:$/.test(new URL(url).protocol)) throw new Error('not http'); } catch { throw new UsageError(`Invalid --url: ${url} (an http(s) URL such as http://localhost:5173).`); }
  const start = need('start'), scenario = need('scenario');
  const positiveInt = (n) => Number.isInteger(n) && n >= 1, positive = (n) => n > 0;
  const workingDirectory = values['working-directory']?.trim() || '.';
  const inside = relative(resolve('/x'), resolve('/x', workingDirectory));
  if (inside.startsWith('..') || isAbsolute(inside)) throw new UsageError(`--working-directory must be a folder inside the checkout: ${workingDirectory}`);
  const install = values['no-install'] ? '' : (values.install ?? 'npm ci').trim();
  return {
    baseRef, baseDir: baseDir && resolve(cwd, baseDir), headDir: resolve(cwd, values['head-dir']?.trim() || '.'),
    workingDirectory, install, start, url, scenario,
    runs: number('runs', 5, positiveInt, 'a whole number, 1 or more'), cpu: number('cpu', 4, (n) => n >= 1, '1 or more'),
    appDir: values['app-dir']?.trim() || null, storageState: values['storage-state']?.trim() || null, har: values.har?.trim() || null,
    failOn: parseFailOn(values['fail-on'] ?? DEFAULT_FAIL_ON),
    outDir: resolve(cwd, values['out-dir']?.trim() || '.render-doctor/pr-check'),
    top: number('top', 5, positiveInt, 'a whole number, 1 or more'),
    id: values.id?.trim() || defaultId(scenario),
    startTimeoutMs: number('start-timeout', 120, positive, 'seconds') * 1000,
    installTimeoutMs: number('install-timeout', 600, positive, 'seconds') * 1000,
    measureTimeoutMs: number('measure-timeout', 1200, positive, 'seconds') * 1000,
    measureArgs: splitArgs(values['measure-args']), compareArgs: splitArgs(values['compare-args']),
    baseSha: values['base-sha']?.trim() || null, headSha: values['head-sha']?.trim() || null,
    verbose: values.verbose ?? env.GITHUB_ACTIONS === 'true',
  };
}

const git = (repo, args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const lastLines = (text, n = 12) => String(text || '').replace(/\u001b\[[0-9;]*m/g, '').trim().split('\n').slice(-n).join('\n');

// Check the base out next to the change, in a worktree of the same clone (no second clone, no
// change to the working tree being tested). A shallow CI clone does not have the base commit:
// it is fetched alone.
function addBaseWorktree(repoDir, ref) {
  const top = git(repoDir, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) throw new CheckError('checkout', 'base', `--base-ref needs a git checkout, and ${repoDir} is not inside one. Use --base-dir with a prepared copy of the base instead.`);
  const repo = top.stdout.trim();
  const commit = (name) => { const r = git(repo, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]); return r.status === 0 ? r.stdout.trim() : null; };
  let sha = commit(ref) || commit(`origin/${ref}`);
  if (!sha) {
    const fetched = git(repo, ['fetch', '--no-tags', '--depth=1', 'origin', ref]);
    sha = fetched.status === 0 ? commit('FETCH_HEAD') : null;
    if (!sha) throw new CheckError('checkout', 'base', `Base ref "${ref}" is not in this clone and could not be fetched from origin.`,
      { tail: fetched.stderr, hint: 'Check the ref, or check out with `fetch-depth: 0` so the base is already there.' });
  }
  const dir = mkdtempSync(join(tmpdir(), 'render-doctor-base-'));
  const added = git(repo, ['worktree', 'add', '--detach', dir, sha]);
  if (added.status !== 0) { rmSync(dir, { recursive: true, force: true }); throw new CheckError('checkout', 'base', `git worktree add failed for ${sha.slice(0, 7)}.`, { tail: added.stderr }); }
  const remove = () => {
    git(repo, ['worktree', 'remove', '--force', dir]);
    rmSync(dir, { recursive: true, force: true });
    git(repo, ['worktree', 'prune']);
  };
  // Where the head directory sits inside its repository: the base is the same folder of the
  // worktree. Asked of git, not computed from the two paths: one of them may go through a symlink.
  const prefix = git(repoDir, ['rev-parse', '--show-prefix']).stdout.trim();
  return { root: join(dir, prefix), sha, headSha: commit('HEAD'), remove };
}

// Cleanups of a running check (the base worktree), for a signal that ends the process early.
const cleanups = new Set();
export async function shutdown() {
  await stopAll();
  for (const fn of [...cleanups]) { try { fn(); } catch { /* best effort */ } cleanups.delete(fn); }
}

/**
 * Run the whole check. Resolves with the result (also written to result.json); never rejects for
 * a failed install, server or measurement — that is outcome "error" with exit code 3.
 * @param {ReturnType<typeof parseArgs>} o
 * @param {{ log?: (line: string) => void, write?: (text: string) => void, links?: { base?: string, head?: string }, runUrl?: string, measureScript?: string }} [io]
 *   log: the check's own progress lines; write: output of the commands it runs, as it arrives;
 *   links and runUrl go into the summary; measureScript replaces measure.mjs in tests (no browser there)
 */
export async function prCheck(o, { log = (line) => process.stderr.write(`${line}\n`), write = (text) => process.stderr.write(text), links = null, runUrl = null,
  measureScript = join(SCRIPTS, 'measure.mjs') } = {}) {
  const began = Date.now();
  // Child output reaches the job log through one filter (commandProof); a line written by the
  // check itself ends any partial line of it.
  const proof = commandProof();
  const inActions = process.env.GITHUB_ACTIONS === 'true';
  const rawLog = log, rawWrite = write;
  log = (line) => { proof.reset(); rawLog(line); };
  write = (text) => rawWrite(inActions ? proof(text) : text);
  ensureOutDir(o.outDir); // inside .render-doctor/: the folder ignores itself, so reports never show in git status
  mkdirSync(o.outDir, { recursive: true });
  const files = { result: join(o.outDir, 'result.json'), summary: join(o.outDir, 'summary.md'), verdict: join(o.outDir, 'verdict.json') };
  const side = (name) => ({ name, root: null, cwd: null, ref: null, sha: null, report: join(o.outDir, `${name}.json`), findingsFile: join(o.outDir, `${name}-findings.json`),
    measured: false, pageErrors: [], warnings: [], timings: {} });
  const base = side('base'), head = side('head');
  const result = {
    tool: 'render-doctor/pr-check', version: 1, id: o.id, createdAt: new Date().toISOString(),
    outcome: null, failed: false, exitCode: 0, failOn: o.failOn, evidence: '',
    config: { url: o.url, scenario: null, scenarioName: basename(o.scenario), runs: o.runs, cpu: o.cpu, workingDirectory: o.workingDirectory, appDir: o.appDir,
      har: !!o.har, storageState: !!o.storageState, install: o.install || null, start: o.start },
    base, head, verdict: null, findingsDiff: null, error: null, files, durationMs: 0,
  };
  const group = async (title, fn) => {
    log(o.verbose && process.env.GITHUB_ACTIONS === 'true' ? `::group::${title}` : `[render-doctor] ${title}`);
    try { return await fn(); } finally { if (o.verbose && process.env.GITHUB_ACTIONS === 'true') log('::endgroup::'); }
  };
  const echo = o.verbose ? write : null;
  const timed = async (s, stage, fn) => { const t = Date.now(); try { return await fn(); } finally { s.timings[stage] = Date.now() - t; } };
  let removeWorktree = null;

  try {
    // ---- the two checkouts ----
    head.root = o.headDir;
    if (!existsSync(head.root)) throw new CheckError('checkout', 'head', `--head-dir not found: ${head.root}`);
    if (o.baseRef) {
      const wt = addBaseWorktree(head.root, o.baseRef);
      removeWorktree = wt.remove; cleanups.add(removeWorktree);
      Object.assign(base, { root: wt.root, ref: o.baseRef, sha: wt.sha });
      head.sha = wt.headSha;
    } else {
      base.root = o.baseDir;
      if (!existsSync(base.root)) throw new CheckError('checkout', 'base', `--base-dir not found: ${base.root}`);
    }
    if (o.baseSha) base.sha = o.baseSha;
    if (o.headSha) head.sha = o.headSha;
    for (const s of [base, head]) {
      s.cwd = resolve(s.root, o.workingDirectory);
      if (!existsSync(s.cwd)) throw new CheckError('checkout', s.name, `The working directory ${o.workingDirectory} does not exist on ${s.name} (${s.cwd}).`,
        { hint: s === base ? 'A PR that adds or moves the app cannot be compared with its base.' : null });
    }
    // One scenario for both sides, the head's: compare.mjs refuses reports of two scenario files,
    // and the PR is what may have added or adjusted it.
    const inHead = (p) => resolve(head.cwd, p);
    const scenario = inHead(o.scenario);
    if (!existsSync(scenario)) throw new CheckError('checkout', 'head', `Scenario not found: ${scenario} (--scenario is relative to the head's working directory).`);
    result.config.scenario = scenario;
    for (const [flag, p] of [['--storage-state', o.storageState], ['--har', o.har]])
      if (p && !existsSync(inHead(p))) throw new CheckError('checkout', 'head', `${flag} not found: ${inHead(p)}`);
    const envFor = (s) => ({ ...childEnv(process.env), BROWSER: 'none', FORCE_COLOR: '0', RENDER_DOCTOR_SIDE: s.name, RENDER_DOCTOR_BASE_DIR: base.cwd, RENDER_DOCTOR_HEAD_DIR: head.cwd });

    // ---- install both sides first: nothing slow then sits between the two measurements ----
    if (o.install) for (const s of [base, head]) {
      await group(`${s.name}: install (${o.install})`, () => timed(s, 'installMs', async () => {
        const r = await run(o.install, [], { cwd: s.cwd, env: envFor(s), shell: true, timeoutMs: o.installTimeoutMs, logFile: join(o.outDir, `${s.name}-install.log`), onOutput: echo });
        if (r.timedOut) throw new CheckError('install', s.name, `The install command did not finish within ${o.installTimeoutMs / 1000} s: ${o.install}`, { tail: r.tail });
        if (r.code !== 0) throw new CheckError('install', s.name, `The install command failed (${r.error?.message || r.signal || `exit code ${r.code}`}): ${o.install}`, { tail: r.tail });
      }));
    }

    // ---- measure base, then head ----
    let sameCode = false;
    for (const s of [base, head]) {
      const server = await group(`${s.name}: start (${o.start}) and wait for ${o.url}`, () => timed(s, 'startMs', async () => {
        try {
          return await startServer({ command: o.start, url: o.url, cwd: s.cwd, env: envFor(s), timeoutMs: o.startTimeoutMs, logFile: join(o.outDir, `${s.name}-server.log`) });
        } catch (e) {
          if (e instanceof ServerError) throw new CheckError('start', s.name, e.message, { tail: e.tail, hint: e.hint });
          throw e;
        }
      }));
      try {
        await group(`${s.name}: measure (${o.runs} runs, CPU ${o.cpu}x)`, () => timed(s, 'measureMs', async () => {
          const args = [measureScript, '--url', o.url, '--scenario', scenario, '--runs', String(o.runs), '--cpu', String(o.cpu), '--out', s.report, '--label', s.name,
            ...(o.storageState ? ['--storage-state', inHead(o.storageState)] : []), ...(o.har ? ['--har', inHead(o.har)] : []), ...(o.appDir ? ['--app-dir', o.appDir] : []),
            // Head must run other code than base, or five runs would measure noise: measure.mjs
            // checks that after its warm-up and stops there when the code is the same.
            ...(s === head ? ['--expect-diff', base.report] : []), ...o.measureArgs];
          rmSync(s.report, { force: true });
          // measure.mjs reports its progress (warm-up, each run) on stderr: always shown.
          const r = await run(process.execPath, args, { cwd: s.cwd, env: envFor(s), timeoutMs: o.measureTimeoutMs, logFile: join(o.outDir, `${s.name}-measure.log`),
            onOutput: (text, isOut) => { if (!isOut || o.verbose) write(text); } });
          if (r.code === 0 && existsSync(s.report)) { s.measured = true; return; }
          if (s === head && r.code === 1 && /^SAME CODE:/m.test(r.tail)) { sameCode = true; return; }
          const died = server.exited();
          if (r.timedOut) throw new CheckError('measure', s.name, `The measurement did not finish within ${o.measureTimeoutMs / 1000} s.`, { tail: r.tail });
          throw new CheckError('measure', s.name, lastLines(r.tail, 8) || `measure.mjs exited with code ${r.code}`, {
            tail: died ? `${r.tail}\n--- the dev server exited during the measurement (${died.signal || `code ${died.code}`}) ---\n${server.tail()}` : r.tail,
            hint: s === base ? 'The scenario is the head\'s and has to pass on the base too. A PR that changes the UI the scenario drives (a renamed control, a new page) cannot be compared with its base: adjust the scenario in a PR of its own, or use selectors both sides have.'
              : 'The scenario passed on base and fails on head: the PR breaks the journey, or changes a control the scenario uses.' });
        }));
      } finally {
        await server.stop();
      }
      const rep = s.measured ? readJson(s.report) : null;
      if (rep) { s.pageErrors = rep.pageErrors || []; s.warnings = rep.warnings || []; s.react = rep.react || null; }
      if (sameCode) break;
    }

    if (sameCode) {
      result.outcome = 'same-code';
    } else {
      // ---- the gate ----
      await group('compare (the gate)', async () => {
        rmSync(files.verdict, { force: true });
        const r = await run(process.execPath, [join(SCRIPTS, 'compare.mjs'), base.report, head.report, '--out', files.verdict, ...o.compareArgs], { capture: true, onOutput: echo });
        writeFileSync(join(o.outDir, 'compare.txt'), r.stdout);
        result.verdict = readJson(files.verdict);
        // 0 = improved, 1 = any other verdict; anything else (or no file) is a crash or a usage error.
        if (![0, 1].includes(r.code) || !VERDICTS.includes(result.verdict?.verdict)) throw new CheckError('compare', null, lastLines(r.tail, 6) || `compare.mjs exited with code ${r.code}`, { tail: r.tail });
        result.outcome = result.verdict.verdict;
      });
      // ---- what the change introduced: findings of both sides ----
      await group('diagnose both sides', async () => {
        const sides = {};
        for (const s of [base, head]) {
          const r = await run(process.execPath, [join(SCRIPTS, 'diagnose.mjs'), s.report, '--out', s.findingsFile], { cwd: s.cwd, capture: true });
          writeFileSync(join(o.outDir, `${s.name}-diagnose.txt`), r.stdout);
          const findings = r.code === 0 ? readJson(s.findingsFile) : null;
          // An INVALID comparison often has a report that cannot be diagnosed: not an error of the check.
          if (!findings) { log(`[render-doctor] ${s.name}: diagnose.mjs gave no findings (${lastLines(r.tail, 1) || `exit ${r.code}`})`); s.findingsFile = null; return; }
          const report = readJson(s.report);
          sides[s.name] = { findings, report, renderReport: await fullRenderReport(report) };
        }
        result.findingsDiff = diffFindings(sides.base, sides.head, { verdict: result.verdict });
      });
    }
  } catch (e) {
    if (!(e instanceof CheckError)) throw e;
    result.outcome = 'error';
    result.error = { stage: e.stage, side: e.side, message: e.message, hint: e.hint, logTail: lastLines(e.tail, 40) };
  } finally {
    result.failed = result.outcome === 'error' || o.failOn.includes(result.outcome);
    result.exitCode = result.outcome === 'error' ? 3 : result.failed ? 1 : 0;
    result.evidence = result.outcome ? evidenceLine(result) : '';
    result.durationMs = Date.now() - began;
    if (result.outcome) {
      // Rendered while the base worktree still exists: locations are linked only to files that are there.
      const summary = renderSummary(result, { id: o.id, top: o.top, links, runUrl });
      writeFileSync(files.summary, summary);
      writeFileSync(files.result, JSON.stringify(result, null, 1));
      result.summary = summary;
    }
    await stopAll();
    if (removeWorktree) { try { removeWorktree(); } finally { cleanups.delete(removeWorktree); } }
  }
  return result;
}

// The render report with every component (diagnose.mjs keeps the top 8): the exact avoidable
// render counts the findings diff uses. Optional: without it the diff falls back to findings.json.
async function fullRenderReport(report) {
  try {
    const { renderReport } = await import('../lib/render-report.mjs');
    return renderReport(report, { top: 100000 });
  } catch { return null; }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  let options;
  try { options = parseArgs(process.argv.slice(2)); } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message}\n\n${USAGE}`); process.exit(2);
  }
  if (options.help) { console.log(USAGE); process.exit(0); }
  // A cancelled job must not leave a dev server or a worktree behind.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.once(signal, () => { shutdown().finally(() => process.exit(code)); });
  const result = await prCheck(options);
  const d = result.findingsDiff;
  console.log([
    `render-doctor pr-check: ${String(result.outcome).toUpperCase()}${result.failed ? `  (fails the check${result.outcome === 'error' ? '' : `: --fail-on ${options.failOn.join(',')}`})` : ''}`,
    result.evidence,
    ...(d ? [`Findings: ${d.new.length} introduced, ${d.worse.length} worse, ${d.resolved.length} resolved (${d.totals.base} on base, ${d.totals.head} on head)`] : []),
    ...(result.error?.hint ? [result.error.hint] : []),
    ...(result.error?.logTail ? ['--- last output ---', result.error.logTail] : []),
    `Summary → ${result.files.summary}`,
    `Reports → ${options.outDir}`,
  ].filter(Boolean).join('\n'));
  process.exit(result.exitCode);
}
