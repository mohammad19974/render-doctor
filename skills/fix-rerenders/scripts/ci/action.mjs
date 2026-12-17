#!/usr/bin/env node
// GitHub Actions entry point of the PR check (action.yml at the repository root).
//
// action.yml passes every input as an INPUT_* environment variable and nothing through the
// shell, so a value with quotes or `$(…)` in it stays a value. This file turns them into
// pr-check options, runs the check, and does the GitHub part: job summary, step outputs,
// annotations and the PR comment. It exits 0 whenever the check produced a result — the exit
// code travels in the `exit-code` output, and the action's last step fails the job with it —
// so the reports are uploaded and the comment is posted before a failing verdict stops the job.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs, prCheck, shutdown, defaultId, UsageError, commandProof } from './pr-check.mjs';
import { upsertComment } from './comment.mjs';
import { plain } from './summary.mjs';

// Inputs that map one to one onto a pr-check option.
const PASS_THROUGH = ['scenario', 'url', 'start', 'working-directory', 'app-dir', 'runs', 'cpu', 'storage-state', 'har', 'fail-on', 'id',
  'start-timeout', 'install-timeout', 'measure-timeout', 'measure-args', 'compare-args'];

const inputOf = (env) => (name) => String(env[`INPUT_${name.toUpperCase().replace(/-/g, '_')}`] ?? '').trim();
const isTrue = (v, d = true) => (v === '' ? d : /^(true|1|yes|on)$/i.test(v));
const readEvent = (env) => { try { return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')); } catch { return {}; } };

// Workflow commands: the message must not contain raw newlines or '%'.
const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
export const annotation = (level, message) => `::${level} title=render-doctor::${escapeData(message)}`;

function setOutput(file, name, value) {
  if (!file) return;
  const delimiter = `rd_${randomUUID()}`; // multi-line safe, and a value cannot end the block early
  appendFileSync(file, `${name}<<${delimiter}\n${value ?? ''}\n${delimiter}\n`);
}

// The base of the change, from the event that started the workflow. A pull_request run checks
// out the merge of the PR into its base, so the base branch's tip is exactly "without this PR".
export function baseOf(event, explicit = '') {
  if (explicit) return { ref: explicit, sha: null };
  const zero = (sha) => !sha || /^0+$/.test(sha);
  const sha = event.pull_request?.base?.sha || event.merge_group?.base_sha || (zero(event.before) ? null : event.before);
  return sha ? { ref: sha, sha } : null;
}

// ubuntu-latest and macos-latest runners ship Google Chrome. measure.mjs finds the usual
// installs itself; naming the binary keeps both sides on the same browser for certain.
export function findChrome(env = process.env) {
  if (env.CHROME_PATH) return env.CHROME_PATH;
  const fixed = process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : process.platform === 'win32' ? [`${env.PROGRAMFILES || 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`, `${env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`]
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  const hit = fixed.find((p) => existsSync(p));
  if (hit || process.platform === 'win32') return hit || null;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const r = spawnSync('which', [name], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

const checkId = (input) => (input('id') || defaultId(input('scenario') || 'check')).replace(/[^\w.-]+/g, '-');

/** Inputs + event → pr-check argv and what the GitHub part needs. Throws UsageError. */
export function plan(env = process.env) {
  const input = inputOf(env), event = readEvent(env);
  const base = baseOf(event, input('base-ref'));
  if (!base) throw new UsageError(`No base to compare with: the "${env.GITHUB_EVENT_NAME || 'unknown'}" event names none. Run on pull_request, or set the base-ref input (for example: main).`);
  const headSha = event.pull_request?.head?.sha || env.GITHUB_SHA || '';
  // One folder per check: two scenarios in one job keep their own reports.
  const id = checkId(input);
  const outDir = join(env.RUNNER_TEMP || tmpdir(), 'render-doctor', id);
  // Always the --name=value form: a value may start with a dash.
  const argv = [`--base-ref=${base.ref}`, `--head-dir=${env.GITHUB_WORKSPACE || process.cwd()}`, `--out-dir=${outDir}`, '--verbose'];
  for (const name of PASS_THROUGH) if (input(name)) argv.push(`--${name}=${input(name)}`);
  // An empty install input means "nothing to install"; an absent one means the default.
  if (env.INPUT_INSTALL !== undefined) argv.push(input('install') ? `--install=${input('install')}` : '--no-install');
  if (base.sha) argv.push(`--base-sha=${base.sha}`);
  if (headSha) argv.push(`--head-sha=${headSha}`);
  const server = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, ''), repo = env.GITHUB_REPOSITORY || '';
  const fromFork = !!event.pull_request && event.pull_request.head?.repo?.full_name !== event.pull_request.base?.repo?.full_name;
  // pull_request_target runs with the base repository's write token and secrets. The check installs,
  // starts and drives the checked-out code: when that is a fork's pull request, its code would run
  // with them. A fork's PR runs on pull_request, whose token is read-only (the result then goes to
  // the job summary).
  if (env.GITHUB_EVENT_NAME === 'pull_request_target' && fromFork && !isTrue(input('allow-fork-code'), false))
    throw new UsageError('This is a pull_request_target run for a pull request from a fork: measuring it would run the fork\'s code (install, dev server, scenario) with this repository\'s write token and secrets. Run the check on pull_request instead, or set allow-fork-code: true if every such PR is reviewed before the workflow runs.');
  return {
    argv, outDir, repo, fromFork,
    pr: event.pull_request?.number ?? null,
    comment: isTrue(input('comment')),
    // Only the token input, never GITHUB_TOKEN from the environment: in action.yml this step runs the
    // PR's code and has no token input; the comment step posts.
    token: input('token'),
    tokenInEnv: !!(env.GITHUB_TOKEN || env.GH_TOKEN),
    // Events that run with write access and secrets without naming a pull request whose origin
    // could be checked: the code checked out is the workflow's responsibility.
    trustedCheckout: ['issue_comment', 'workflow_run'].includes(env.GITHUB_EVENT_NAME),
    apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
    links: repo && headSha ? { head: `${server}/${repo}/blob/${headSha}`, base: `${server}/${repo}/blob/${base.sha || base.ref}` } : null,
    runUrl: repo && env.GITHUB_RUN_ID ? `${server}/${repo}/actions/runs/${env.GITHUB_RUN_ID}` : null,
  };
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {{ check?: typeof prCheck, comment?: typeof upsertComment, print?: (line: string) => void }} [deps] replaced in tests
 * @returns {Promise<number>} the exit code of the check (0 pass, 1 fails by --fail-on, 2 bad input, 3 could not run)
 */
export async function main(env = process.env, { check = prCheck, comment = upsertComment, print = console.log } = {}) {
  let p, options;
  try { p = plan(env); options = parseArgs(p.argv, { env }); } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    print(annotation('error', e.message));
    setOutput(env.GITHUB_OUTPUT, 'exit-code', 2);
    return 2;
  }
  if (p.tokenInEnv) print(annotation('warning', 'GITHUB_TOKEN or GH_TOKEN is set in the env of the job or workflow: the pull request\'s code (install, dev server, scenario) can read it in this step. Set it only on the steps that need it.'));
  if (p.trustedCheckout) print(annotation('warning', `This ${env.GITHUB_EVENT_NAME} run has write access and secrets, and the check installs, starts and drives the code checked out: make sure it is not a fork's unreviewed code.`));
  const chrome = findChrome(env);
  if (chrome && !env.CHROME_PATH) process.env.CHROME_PATH = chrome;
  print(`render-doctor PR check: base ${options.baseRef} · scenario ${options.scenario} · ${options.runs} runs per side · Chrome ${chrome || '(found by measure.mjs)'}`);

  const result = await check(options, { links: p.links, runUrl: p.runUrl });
  const out = env.GITHUB_OUTPUT, d = result.findingsDiff;
  if (env.GITHUB_STEP_SUMMARY && result.summary) appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.summary}\n`);
  for (const [name, value] of [
    ['verdict', result.outcome], ['passed', String(!result.failed)], ['evidence', plain(result.evidence)], ['exit-code', result.exitCode], ['id', options.id],
    ['out-dir', p.outDir], ['summary', result.files.summary], ['result', result.files.result],
    ['base-report', result.base.measured ? result.base.report : ''], ['head-report', result.head.measured ? result.head.report : ''],
    ['verdict-file', result.verdict ? result.files.verdict : ''],
    ['new-findings', d ? d.new.length : ''], ['worse-findings', d ? d.worse.length : ''], ['resolved-findings', d ? d.resolved.length : ''],
  ]) setOutput(out, name, value);

  const title = String(result.outcome).toUpperCase();
  // INVALID is not a pass: it is shown as a warning even when it does not fail the job.
  const level = result.failed ? 'error' : result.outcome === 'invalid' || result.outcome === 'inconclusive' ? 'warning' : 'notice';
  print(annotation(level, `${title}: ${plain(result.evidence)}${result.error?.hint ? ` ${result.error.hint}` : ''}`));
  if (result.error?.logTail) print(`--- last output of the failed step ---\n${commandProof()(result.error.logTail)}`);

  if (p.comment && p.pr && result.summary) {
    // A PR that does not touch the page gets no new comment; one from an earlier push is corrected.
    const job = { repo: p.repo, pr: p.pr, body: result.summary, id: options.id, updateOnly: result.outcome === 'same-code', fromFork: p.fromFork, apiUrl: p.apiUrl };
    // In action.yml the token is not in this step, whose children run the PR's code: the comment is
    // posted by the next step (`action.mjs comment`), from these outputs.
    if (p.token) await postComment({ ...job, token: p.token }, { comment, print });
    else if (out) for (const [name, value] of [['comment-pr', p.pr], ['comment-update-only', String(job.updateOnly)], ['from-fork', String(p.fromFork)]]) setOutput(out, name, value);
    else print(annotation('warning', 'No token for the PR comment: the summary is on the job page only.'));
  }
  return result.exitCode;
}

async function postComment({ fromFork, ...job }, { comment = upsertComment, print = console.log } = {}) {
  if (!job.token) { print(annotation('warning', 'No token for the PR comment: the summary is on the job page only.')); return; }
  try {
    const r = await comment(job);
    if (r.action === 'forbidden') print(annotation('warning', fromFork
      ? 'This pull request comes from a fork: its token cannot write comments. The result is in the job summary and in the uploaded reports.'
      : `The token may not comment on this pull request (${r.message}). Give the job "permissions: pull-requests: write"; the result is in the job summary.`));
    else if (r.action === 'failed') print(annotation('warning', `The PR comment could not be written (${r.message}); the result is in the job summary.`));
    else print(`PR comment ${r.action}${r.url ? `: ${r.url}` : ''}${r.message ? ` (${r.message})` : ''}`);
  } catch (e) { print(annotation('warning', `The PR comment could not be written (${e.message}); the result is in the job summary.`)); }
}

/** The comment step of action.yml: posts the summary the measuring step wrote. */
export async function commentStep(env = process.env, deps = {}) {
  const input = inputOf(env);
  // The check's id and summary path from the action's own inputs, as plan() computes them, not
  // from the measuring step's outputs (which the PR's code could write). body-file: tests, local use.
  const id = checkId(input);
  const file = input('body-file') || join(env.RUNNER_TEMP || tmpdir(), 'render-doctor', id, 'summary.md');
  let body = '';
  try { body = readFileSync(file, 'utf8'); } catch (e) { (deps.print || console.log)(annotation('warning', `No summary to post (${e.message}).`)); return; }
  await postComment({ repo: env.GITHUB_REPOSITORY || '', pr: +input('pr'), token: input('token') || env.GITHUB_TOKEN || '', body, id,
    updateOnly: isTrue(input('update-only'), false), fromFork: isTrue(input('from-fork'), false), apiUrl: env.GITHUB_API_URL || 'https://api.github.com' }, deps);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (+process.versions.node.split('.')[0] < 20) { console.log(annotation('error', `Node ${process.versions.node} is too old: the check needs Node 20 or newer (set the node-version input).`)); process.exit(2); }
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.once(signal, () => { shutdown().finally(() => process.exit(code)); });
  if (process.argv[2] === 'comment') { await commentStep(); process.exit(0); }
  const code = await main();
  // Inside Actions the last step of action.yml fails the job; anywhere else the code is the exit code.
  process.exit(process.env.GITHUB_OUTPUT && code !== 2 ? 0 : code);
}
