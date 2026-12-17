// The GitHub side of the PR check: the comment that is updated in place (ci/comment.mjs) and
// the action's entry point (ci/action.mjs) — inputs and event → options, outputs, job summary,
// annotations, and what happens when the token may not comment (a fork).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, writeJson, REPO } from './helpers/report.mjs';
import { upsertComment } from '../skills/fix-rerenders/scripts/ci/comment.mjs';
import { marker } from '../skills/fix-rerenders/scripts/ci/summary.mjs';
import { main, plan, baseOf, annotation, commentStep } from '../skills/fix-rerenders/scripts/ci/action.mjs';
import { parseArgs, UsageError } from '../skills/fix-rerenders/scripts/ci/pr-check.mjs';

// ---------- a fake GitHub ----------
function github(comments = [], { deny = null } = {}) {
  const BOT = { login: 'github-actions[bot]', type: 'Bot' }; // who GITHUB_TOKEN writes as
  for (const c of comments) c.user ||= BOT;
  const calls = [];
  let nextId = 1000;
  const reply = (status, json) => ({ status, json: async () => json });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET', path = new URL(url).pathname + new URL(url).search;
    calls.push({ method, path, body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
    if (deny && deny.methods.includes(method)) return reply(deny.status, { message: deny.message });
    if (method === 'GET' && path === '/user') return reply(403, { message: 'Resource not accessible by integration' }); // as for GITHUB_TOKEN
    let m;
    if (method === 'GET' && (m = path.match(/^\/repos\/acme\/shop\/issues\/7\/comments\?per_page=100&page=(\d+)$/))) return reply(200, comments.slice((m[1] - 1) * 100, m[1] * 100));
    if (method === 'POST' && path === '/repos/acme/shop/issues/7/comments') { const c = { id: nextId++, body: JSON.parse(init.body).body, user: BOT, html_url: 'https://github.com/acme/shop/pull/7#issuecomment-new' }; comments.push(c); return reply(201, c); }
    if (method === 'PATCH' && (m = path.match(/^\/repos\/acme\/shop\/issues\/comments\/(\d+)$/))) { const c = comments.find((x) => x.id === +m[1]); c.body = JSON.parse(init.body).body; return reply(200, c); }
    return reply(404, { message: 'Not Found' });
  };
  return { fetchImpl, calls, comments };
}
const body = (text, id = 'search') => `${marker(id)}\n### render-doctor: ${text}\n`;
const post = (gh, over = {}) => upsertComment({ repo: 'acme/shop', pr: 7, token: 't0ken', body: body('REGRESSED'), id: 'search', fetchImpl: gh.fetchImpl, ...over });

// ---------- the comment ----------
test('the first result creates a comment; the next push updates that comment instead of adding one', async () => {
  const gh = github([{ id: 1, body: 'LGTM', html_url: 'u1' }]);
  const first = await post(gh);
  assert.deepEqual([first.action, first.url], ['created', 'https://github.com/acme/shop/pull/7#issuecomment-new']);
  const second = await post(gh, { body: body('IMPROVED') });
  assert.equal(second.action, 'updated');
  assert.equal(gh.comments.length, 2, 'still one render-doctor comment next to the human one');
  assert.match(gh.comments[1].body, /IMPROVED/);
  assert.equal(gh.comments[0].body, 'LGTM');
  const call = gh.calls[0];
  assert.equal(call.headers.authorization, 'Bearer t0ken');
  assert.equal(call.headers['x-github-api-version'], '2022-11-28');
  assert.ok(call.headers['user-agent']);
});

test('the same result again changes nothing; another check id keeps its own comment', async () => {
  const gh = github();
  await post(gh);
  assert.equal((await post(gh)).action, 'skipped');
  assert.equal(gh.calls.filter((c) => c.method !== 'GET').length, 1);
  assert.equal((await post(gh, { id: 'checkout', body: body('NO-CHANGE', 'checkout') })).action, 'created');
  assert.equal(gh.comments.length, 2);
  await post(gh, { body: body('IMPROVED') });
  assert.match(gh.comments[0].body, /IMPROVED/);
  assert.match(gh.comments[1].body, /NO-CHANGE/, 'the other check was not overwritten');
});

test('the comment is found on any page of a long thread', async () => {
  const thread = Array.from({ length: 230 }, (_, i) => ({ id: i + 1, body: i === 204 ? body('REGRESSED') : `comment ${i}`, html_url: `u${i}` }));
  const gh = github(thread);
  const r = await post(gh, { body: body('IMPROVED') });
  assert.equal(r.action, 'updated');
  assert.match(thread[204].body, /IMPROVED/);
  assert.deepEqual(gh.calls.filter((c) => c.method === 'GET' && c.path !== '/user').map((c) => c.path.match(/page=(\d+)$/)[1]), ['1', '2', '3']);
  assert.equal(thread.length, 230);
});

test('update-only: nothing new is posted, but an earlier comment is corrected', async () => {
  const empty = github();
  assert.deepEqual(await post(empty, { updateOnly: true, body: body('SAME CODE') }), { action: 'skipped', message: 'no earlier comment to update' });
  assert.equal(empty.comments.length, 0);
  const stale = github([{ id: 5, body: body('REGRESSED'), html_url: 'u5' }]);
  assert.equal((await post(stale, { updateOnly: true, body: body('SAME CODE') })).action, 'updated');
  assert.match(stale.comments[0].body, /SAME CODE/);
});

test('a token that may not write is "forbidden", not an exception: the caller falls back to the job summary', async () => {
  const fork = github([], { deny: { methods: ['POST', 'PATCH'], status: 403, message: 'Resource not accessible by integration' } });
  assert.deepEqual(await post(fork), { action: 'forbidden', status: 403, message: 'Resource not accessible by integration' });
  const noRead = github([], { deny: { methods: ['GET'], status: 401, message: 'Bad credentials' } });
  assert.equal((await post(noRead)).action, 'forbidden');
  const down = github([], { deny: { methods: ['GET'], status: 502, message: 'Bad Gateway' } });
  assert.deepEqual(await post(down), { action: 'failed', status: 502, message: 'Bad Gateway' });
});

test('bad input is refused before anything is sent', async () => {
  const gh = github();
  await assert.rejects(post(gh, { repo: 'acme' }), /Invalid repository/);
  await assert.rejects(post(gh, { pr: 'abc' }), /Invalid pull request number/);
  await assert.rejects(post(gh, { token: '' }), /No token/);
  await assert.rejects(post(gh, { body: 'no marker here' }), /does not start with the marker/);
  assert.equal(gh.calls.length, 0);
});

test('a comment with the marker written by a person is never edited; a personal token edits its own', async () => {
  const human = { id: 1, body: body('REGRESSED'), user: { login: 'mallory', type: 'User' }, html_url: 'u1' };
  const gh = github([human]);
  const r = await post(gh, { body: body('IMPROVED') });
  assert.equal(r.action, 'created');
  assert.match(human.body, /REGRESSED/, 'the pasted marker did not hand over the comment');
  // A personal token: GET /user names the account, and only its comments count.
  const own = { id: 2, body: body('REGRESSED'), user: { login: 'me', type: 'User' }, html_url: 'u2' };
  const pat = github([{ ...human }, own]);
  const inner = pat.fetchImpl;
  pat.fetchImpl = async (url, init = {}) => (new URL(url).pathname === '/user' ? { status: 200, json: async () => ({ login: 'me' }) } : inner(url, init));
  assert.equal((await post(pat, { body: body('IMPROVED') })).action, 'updated');
  assert.match(own.body, /IMPROVED/);
});

test('a GitHub error on GET /user is reported, not guessed around (no duplicate comment)', async () => {
  const gh = github([]);
  const inner = gh.fetchImpl;
  gh.fetchImpl = async (url, init = {}) => (new URL(url).pathname === '/user' ? { status: 502, json: async () => ({ message: 'Bad Gateway' }) } : inner(url, init));
  const r = await post(gh);
  assert.deepEqual([r.action, r.status], ['failed', 502]);
  assert.equal(gh.comments.length, 0);
});

test('GitHub Enterprise: the API URL of the server is used', async () => {
  const seen = [];
  await upsertComment({ repo: 'acme/shop', pr: 7, token: 't', body: body('X'), id: 'search', apiUrl: 'https://ghe.example.com/api/v3/',
    fetchImpl: async (url) => { seen.push(url); return { status: 200, json: async () => [] }; } }).catch(() => {});
  assert.deepEqual(seen.slice(0, 2), ['https://ghe.example.com/api/v3/user', 'https://ghe.example.com/api/v3/repos/acme/shop/issues/7/comments?per_page=100&page=1']);
});

// ---------- the action ----------
const PR_EVENT = { pull_request: { number: 7, base: { sha: 'a'.repeat(40), repo: { full_name: 'acme/shop' } }, head: { sha: 'b'.repeat(40), repo: { full_name: 'acme/shop' } } } };
function actionEnv(inputs = {}, event = PR_EVENT, extra = {}) {
  const dir = tmp();
  const env = {
    GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: writeJson(dir, 'event.json', event), GITHUB_WORKSPACE: join(dir, 'workspace'),
    GITHUB_REPOSITORY: 'acme/shop', GITHUB_SERVER_URL: 'https://github.com', GITHUB_API_URL: 'https://api.github.com', GITHUB_RUN_ID: '42', GITHUB_SHA: 'c'.repeat(40),
    RUNNER_TEMP: join(dir, 'temp'), GITHUB_OUTPUT: join(dir, 'output.txt'), GITHUB_STEP_SUMMARY: join(dir, 'summary.md'), CHROME_PATH: '/usr/bin/google-chrome',
    INPUT_SCENARIO: 'perf/search.mjs', INPUT_URL: 'http://localhost:5173', INPUT_START: 'npm run dev', INPUT_INSTALL: 'npm ci', INPUT_TOKEN: 't0ken', INPUT_COMMENT: 'true',
    ...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`INPUT_${k.toUpperCase().replace(/-/g, '_')}`, v])), ...extra,
  };
  writeFileSync(env.GITHUB_OUTPUT, ''); writeFileSync(env.GITHUB_STEP_SUMMARY, '');
  return env;
}
// GITHUB_OUTPUT's heredoc format → { name: value }
function outputs(env) {
  const out = {}, lines = readFileSync(env.GITHUB_OUTPUT, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([\w-]+)<<(\S+)$/);
    if (!m) continue;
    const end = lines.indexOf(m[2], i + 1);
    out[m[1]] = lines.slice(i + 1, end).join('\n'); i = end;
  }
  return out;
}
const checkResult = (over = {}) => (options) => ({
  outcome: 'regressed', failed: true, exitCode: 1, evidence: 'Component renders during the journey: 28 → 10,270 per run (+36,579%).',
  summary: body('REGRESSED', options.id), base: { measured: true, report: join(options.outDir, 'base.json') }, head: { measured: true, report: join(options.outDir, 'head.json') },
  verdict: { verdict: 'regressed' }, findingsDiff: { new: [1, 2, 3], worse: [], resolved: [1] }, error: null,
  files: { summary: join(options.outDir, 'summary.md'), result: join(options.outDir, 'result.json'), verdict: join(options.outDir, 'verdict.json') }, ...over,
});
async function runAction(env, { result = {}, gh = github() } = {}) {
  const printed = [], seen = {};
  const code = await main(env, {
    check: async (options, io) => { seen.options = options; seen.io = io; return checkResult(result)(options); },
    comment: (args) => { seen.comment = args; return upsertComment({ ...args, fetchImpl: gh.fetchImpl }); },
    print: (line) => printed.push(line),
  });
  return { code, printed, seen, gh, out: outputs(env) };
}

test('action: inputs and the pull_request event become the options of the check', () => {
  const env = actionEnv({ 'working-directory': 'apps/web', runs: '7', 'fail-on': 'regressed', 'measure-args': '--ready-timeout 30000', har: 'perf/api.har' });
  const p = plan(env);
  const o = parseArgs(p.argv, { env });
  assert.equal(o.baseRef, 'a'.repeat(40), 'the base of the pull request');
  assert.equal(o.headDir, env.GITHUB_WORKSPACE);
  assert.equal(o.outDir, join(env.RUNNER_TEMP, 'render-doctor', 'search'), 'one folder per check');
  assert.deepEqual([o.scenario, o.url, o.start, o.install, o.workingDirectory, o.runs, o.har], ['perf/search.mjs', 'http://localhost:5173', 'npm run dev', 'npm ci', 'apps/web', 7, 'perf/api.har']);
  assert.deepEqual(o.failOn, ['regressed']);
  assert.deepEqual(o.measureArgs, ['--ready-timeout', '30000'], 'a value that starts with a dash survives');
  assert.deepEqual([o.baseSha, o.headSha], ['a'.repeat(40), 'b'.repeat(40)], 'the PR head commit, not the merge commit, is shown and linked');
  assert.equal(o.verbose, true);
  assert.deepEqual(p.links, { head: `https://github.com/acme/shop/blob/${'b'.repeat(40)}`, base: `https://github.com/acme/shop/blob/${'a'.repeat(40)}` });
  assert.equal(p.runUrl, 'https://github.com/acme/shop/actions/runs/42');
  assert.deepEqual([p.pr, p.comment, p.fromFork], [7, true, false]);
});

test('action: an empty install input skips the install; inputs are data, never shell', () => {
  assert.equal(parseArgs(plan(actionEnv({ install: '' })).argv, { env: {} }).install, '');
  const hostile = parseArgs(plan(actionEnv({ start: 'npm run dev -- --host "$(id)"; echo `x`', scenario: 'perf/my scenario.mjs' })).argv, { env: {} });
  assert.equal(hostile.start, 'npm run dev -- --host "$(id)"; echo `x`');
  assert.equal(hostile.scenario, 'perf/my scenario.mjs');
});

test('action: where the base comes from, by event', () => {
  assert.deepEqual(baseOf(PR_EVENT), { ref: 'a'.repeat(40), sha: 'a'.repeat(40) });
  assert.deepEqual(baseOf(PR_EVENT, 'release/2.x'), { ref: 'release/2.x', sha: null }, 'the base-ref input wins');
  assert.deepEqual(baseOf({ merge_group: { base_sha: 'd'.repeat(40) } }), { ref: 'd'.repeat(40), sha: 'd'.repeat(40) });
  assert.deepEqual(baseOf({ before: 'e'.repeat(40) }), { ref: 'e'.repeat(40), sha: 'e'.repeat(40) }, 'a push: the commit before it');
  assert.equal(baseOf({ before: '0'.repeat(40) }), null, 'the first push of a branch has nothing before it');
  assert.equal(baseOf({}), null);
  assert.throws(() => plan(actionEnv({}, {}, { GITHUB_EVENT_NAME: 'workflow_dispatch' })), (e) => e instanceof UsageError && /"workflow_dispatch" event names none.*base-ref input/.test(e.message));
});

test('action: a failing verdict is written to outputs, summary, an error annotation and the PR comment; the exit code travels as an output', async () => {
  const env = actionEnv();
  const { code, printed, seen, gh, out } = await runAction(env);
  assert.equal(code, 1);
  assert.deepEqual([out.verdict, out.passed, out['exit-code'], out.id], ['regressed', 'false', '1', 'search']);
  assert.match(out.evidence, /28 → 10,270 per run/);
  assert.deepEqual([out['new-findings'], out['worse-findings'], out['resolved-findings']], ['3', '0', '1']);
  assert.equal(out['out-dir'], join(env.RUNNER_TEMP, 'render-doctor', 'search'));
  assert.equal(out['base-report'], join(out['out-dir'], 'base.json'));
  assert.equal(out['verdict-file'], join(out['out-dir'], 'verdict.json'));
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /### render-doctor: REGRESSED/);
  assert.ok(printed.some((l) => /^::error title=render-doctor::REGRESSED: Component renders/.test(l)), printed.join('\n'));
  assert.equal(gh.comments.length, 1);
  assert.deepEqual([seen.comment.repo, seen.comment.pr, seen.comment.id, seen.comment.updateOnly], ['acme/shop', 7, 'search', false]);
  assert.deepEqual(seen.io.links.head, `https://github.com/acme/shop/blob/${'b'.repeat(40)}`);
  assert.ok(printed.some((l) => /^PR comment created/.test(l)));
});

test('action: a passing verdict is a notice; INVALID that does not fail is still a warning', async () => {
  const ok = await runAction(actionEnv(), { result: { outcome: 'improved', failed: false, exitCode: 0, evidence: 'fewer renders' } });
  assert.equal(ok.code, 0);
  assert.deepEqual([ok.out.verdict, ok.out.passed, ok.out['exit-code']], ['improved', 'true', '0']);
  assert.ok(ok.printed.some((l) => l.startsWith('::notice title=render-doctor::IMPROVED: fewer renders')));
  const invalid = await runAction(actionEnv(), { result: { outcome: 'invalid', failed: false, exitCode: 0, evidence: 'The page threw an error on head' } });
  assert.ok(invalid.printed.some((l) => l.startsWith('::warning title=render-doctor::INVALID: The page threw')));
  assert.equal(invalid.out.passed, 'true');
});

test('action: SAME CODE posts no new comment but corrects an earlier one', async () => {
  const same = { outcome: 'same-code', failed: false, exitCode: 0, evidence: 'identical code', verdict: null, findingsDiff: null, head: { measured: false, report: 'x' } };
  const fresh = await runAction(actionEnv(), { result: same });
  assert.equal(fresh.gh.comments.length, 0);
  assert.deepEqual([fresh.out.verdict, fresh.out['head-report'], fresh.out['verdict-file'], fresh.out['new-findings']], ['same-code', '', '', '']);
  const stale = await runAction(actionEnv(), { result: { ...same, summary: body('SAME CODE') }, gh: github([{ id: 9, body: body('REGRESSED'), html_url: 'u9' }]) });
  assert.equal(stale.seen.comment.updateOnly, true);
  assert.match(stale.gh.comments[0].body, /SAME CODE/, 'the REGRESSED of an earlier push no longer stands');
  assert.equal(stale.gh.comments.length, 1);
});

test('action: a pull request from a fork cannot be commented on — a warning, the job summary, and the verdict still decides', async () => {
  const event = { pull_request: { ...PR_EVENT.pull_request, head: { sha: 'b'.repeat(40), repo: { full_name: 'stranger/shop' } } } };
  const env = actionEnv({}, event);
  const gh = github([], { deny: { methods: ['POST'], status: 403, message: 'Resource not accessible by integration' } });
  const { code, printed, out } = await runAction(env, { gh });
  assert.equal(code, 1, 'the verdict still fails the job');
  assert.ok(printed.some((l) => /^::warning title=render-doctor::This pull request comes from a fork: its token cannot write comments\. The result is in the job summary/.test(l)), printed.join('\n'));
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /REGRESSED/);
  assert.equal(out.verdict, 'regressed');
  const sameRepo = await runAction(actionEnv(), { gh: github([], { deny: { methods: ['POST'], status: 403, message: 'Resource not accessible by integration' } }) });
  assert.ok(sameRepo.printed.some((l) => /permissions: pull-requests: write/.test(l)), 'in the same repository the missing permission is named');
});

test('action: no comment when it is switched off, when there is no pull request, or when the network fails', async () => {
  const off = await runAction(actionEnv({ comment: 'false' }));
  assert.equal(off.gh.calls.length, 0);
  const push = await runAction(actionEnv({}, { before: 'e'.repeat(40) }, { GITHUB_EVENT_NAME: 'push' }));
  assert.equal(push.gh.calls.length, 0);
  assert.equal(push.seen.options.baseRef, 'e'.repeat(40));
  const printed = [];
  const code = await main(actionEnv(), { check: async (o) => checkResult()(o), comment: async () => { throw new Error('getaddrinfo ENOTFOUND api.github.com'); }, print: (l) => printed.push(l) });
  assert.equal(code, 1);
  assert.ok(printed.some((l) => /^::warning title=render-doctor::The PR comment could not be written \(getaddrinfo ENOTFOUND/.test(l)));
});

test('action: a check that could not run shows the hint and the last output, and exits 3', async () => {
  const error = { stage: 'start', side: 'head', message: 'http://localhost:5173 did not answer within 120 s', hint: 'Check that the start command serves this URL.', logTail: 'vite v7\nError: listen EADDRINUSE' };
  const { code, printed, out } = await runAction(actionEnv(), { result: { outcome: 'error', failed: true, exitCode: 3, evidence: 'head: start failed — did not answer', error, verdict: null, findingsDiff: null } });
  assert.equal(code, 3);
  assert.equal(out['exit-code'], '3');
  assert.ok(printed.some((l) => /^::error title=render-doctor::ERROR: head: start failed — did not answer Check that the start command serves this URL\./.test(l)));
  assert.ok(printed.some((l) => /EADDRINUSE/.test(l)));
});

test('action: bad inputs are an error annotation and exit code 2, before anything runs', async () => {
  let ran = false;
  const printed = [];
  const env = actionEnv({ runs: 'many' });
  const code = await main(env, { check: async () => { ran = true; }, print: (l) => printed.push(l) });
  assert.equal(code, 2);
  assert.equal(ran, false);
  assert.match(printed[0], /^::error title=render-doctor::Invalid --runs value: many/);
  assert.equal(outputs(env)['exit-code'], '2');
  const typo = await main(actionEnv({ 'fail-on': 'regresed' }), { check: async () => {}, print: () => {} });
  assert.equal(typo, 2, 'a typo in fail-on must not become a check that never fails');
});

test('annotations cannot be broken by newlines or percent signs in a message', () => {
  assert.equal(annotation('error', 'INP +50%\nsecond line'), '::error title=render-doctor::INP +50%25%0Asecond line');
});

// ---------- action.yml ----------
test('action.yml: every input reaches the entry point as INPUT_*, none through a shell line, and the outputs it declares are written', async () => {
  const yml = readFileSync(join(REPO, 'action.yml'), 'utf8');
  const [, inputsBlock, outputsBlock, runsBlock] = yml.match(/\ninputs:\n([\s\S]*?)\noutputs:\n([\s\S]*?)\nruns:\n([\s\S]*)$/);
  // A plain YAML scalar ends at ": " or " #": a description with one of them has to be quoted.
  for (const m of yml.matchAll(/^\s+description: (?!['">|])(.*)$/gm)) assert.doesNotMatch(m[1], /: | #/, `quote this description: ${m[1]}`);
  const declared = [...inputsBlock.matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]);
  assert.ok(declared.length >= 15, declared.join(','));
  const handledInYaml = new Set(['node-version', 'artifact', 'artifact-name']);
  for (const name of declared.filter((n) => !handledInYaml.has(n)))
    assert.match(runsBlock, new RegExp(`INPUT_${name.toUpperCase().replace(/-/g, '_')}: \\$\\{\\{ inputs\\.${name} \\}\\}`), `input ${name} is not passed to action.mjs`);
  // The shell lines of every `run:` (one-line and block form): no ${{ }} expression in any of them.
  const shell = [];
  let block = null;
  for (const line of runsBlock.split('\n')) {
    const m = line.match(/^(\s*)run:\s*(.*)$/);
    if (m) { block = /^[|>]/.test(m[2]) ? m[1].length : null; if (block === null) shell.push(m[2]); continue; }
    if (block !== null) { if (!line.trim() || line.match(/^\s*/)[0].length > block) shell.push(line); else block = null; }
  }
  assert.ok(shell.filter((l) => l.trim()).length >= 4, shell.join('\n'));
  for (const line of shell) assert.doesNotMatch(line, /\$\{\{/, `an expression is interpolated into a shell line: ${line.trim()}`);
  const env = actionEnv();
  const { out } = await runAction(env);
  for (const name of [...outputsBlock.matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1])) {
    assert.ok(name in out, `declared output ${name} is never written`);
    assert.match(outputsBlock, new RegExp(`value: \\$\\{\\{ steps\\.check\\.outputs\\.${name} \\}\\}`));
  }
  assert.match(runsBlock, /uses: actions\/upload-artifact@v\d+\n/, 'pinned to a major version');
  assert.match(runsBlock, /exit "\$\{CODE:-3\}"/, 'the last step fails the job with the check\'s exit code');
});

// ---------- the action: where the token and the code of a pull request meet ----------
const FORK_EVENT = { pull_request: { ...PR_EVENT.pull_request, head: { sha: 'b'.repeat(40), repo: { full_name: 'stranger/shop' } } } };
const warned = (printed, re) => printed.some((l) => l.startsWith('::warning title=render-doctor::') && re.test(l));

test('action: pull_request_target for a fork is refused unless allow-fork-code is set; a same-repo one is fine', async () => {
  const target = { GITHUB_EVENT_NAME: 'pull_request_target' };
  assert.throws(() => plan(actionEnv({}, FORK_EVENT, target)), (e) => e instanceof UsageError && /allow-fork-code/.test(e.message));
  assert.equal(plan(actionEnv({ 'allow-fork-code': 'true' }, FORK_EVENT, target)).fromFork, true);
  assert.equal(plan(actionEnv({}, PR_EVENT, target)).fromFork, false);
  assert.throws(() => plan(actionEnv({ 'allow-fork-code': 'false' }, FORK_EVENT, target)), /allow-fork-code/);
  // pull_request (read-only token) from a fork is the supported way and needs no opt-in.
  assert.equal(plan(actionEnv({}, FORK_EVENT)).fromFork, true);
  // main(): the refusal is an error annotation and exit code 2, and nothing is measured.
  let ran = false;
  const printed = [];
  const env = actionEnv({}, FORK_EVENT, target);
  const code = await main(env, { check: async () => { ran = true; }, print: (l) => printed.push(l) });
  assert.equal([code, ran].join(), '2,false');
  assert.match(printed[0], /^::error title=render-doctor::.*allow-fork-code/);
  assert.equal(outputs(env)['exit-code'], '2');
});

test('action: the token comes from the token input only, never from GITHUB_TOKEN; a token in the env is warned about', async () => {
  assert.equal(plan(actionEnv({ token: '' }, PR_EVENT, { GITHUB_TOKEN: 'env-token' })).token, '');
  assert.equal(plan(actionEnv({ token: '' }, PR_EVENT, { GH_TOKEN: 'env-token' })).token, '');
  assert.equal(plan(actionEnv({ token: 'input-token' }, PR_EVENT, { GITHUB_TOKEN: 'env-token' })).token, 'input-token');
  const withEnv = await runAction(actionEnv({}, PR_EVENT, { GITHUB_TOKEN: 'env-token' }));
  assert.ok(warned(withEnv.printed, /GITHUB_TOKEN or GH_TOKEN is set in the env/), withEnv.printed.join('\n'));
  assert.ok(warned((await runAction(actionEnv({}, PR_EVENT, { GH_TOKEN: 'x' }))).printed, /GITHUB_TOKEN or GH_TOKEN/));
  assert.equal(warned((await runAction(actionEnv())).printed, /GITHUB_TOKEN or GH_TOKEN/), false, 'no warning without a token in the env');
  // The env token is not used to comment either.
  const noInput = await runAction(actionEnv({ token: '' }, PR_EVENT, { GITHUB_TOKEN: 'env-token' }));
  assert.equal(noInput.seen.comment, undefined);
  assert.equal(noInput.gh.calls.length, 0);
});

test('action: issue_comment and workflow_run runs get a warning about the code they check out', async () => {
  for (const name of ['issue_comment', 'workflow_run']) {
    const { printed } = await runAction(actionEnv({ 'base-ref': 'main' }, {}, { GITHUB_EVENT_NAME: name }));
    assert.ok(warned(printed, new RegExp(`This ${name} run has write access and secrets`)), `${name}: ${printed.join('\n')}`);
  }
  assert.equal(plan(actionEnv({ 'base-ref': 'main' }, {}, { GITHUB_EVENT_NAME: 'issue_comment' })).trustedCheckout, true);
  const pr = await runAction(actionEnv());
  assert.equal(warned(pr.printed, /write access and secrets/), false);
});

test('action: without a token input the comment is left to the next step through outputs, and nothing is posted', async () => {
  const forkEnv = actionEnv({ token: '' }, FORK_EVENT);
  const fork = await runAction(forkEnv);
  assert.equal(fork.gh.calls.length, 0);
  assert.equal(fork.seen.comment, undefined);
  assert.deepEqual([fork.out['comment-pr'], fork.out['comment-update-only'], fork.out['from-fork']], ['7', 'false', 'true']);
  const same = await runAction(actionEnv({ token: '' }), { result: { outcome: 'same-code', failed: false, exitCode: 0, evidence: 'identical', verdict: null, findingsDiff: null, head: { measured: false, report: 'x' } } });
  assert.deepEqual([same.out['comment-pr'], same.out['comment-update-only'], same.out['from-fork']], ['7', 'true', 'false']);
  // Not inside Actions (no GITHUB_OUTPUT): the summary is on the job page only, and that is said.
  const env = actionEnv({ token: '' });
  delete env.GITHUB_OUTPUT;
  const printed = [];
  const code = await main(env, { check: async (o) => checkResult()(o), comment: async () => { throw new Error('must not post'); }, print: (l) => printed.push(l) });
  assert.equal(code, 1);
  assert.ok(warned(printed, /No token for the PR comment/), printed.join('\n'));
});

test('action comment step: posts the summary file the measuring step wrote, with the inputs it was given', async () => {
  const dir = tmp();
  const file = join(dir, 'summary.md');
  writeFileSync(file, body('IMPROVED'));
  const calls = [], printed = [];
  const env = { INPUT_BODY_FILE: file, INPUT_PR: '7', INPUT_ID: 'search', INPUT_UPDATE_ONLY: 'true', INPUT_TOKEN: 'step-token', GITHUB_REPOSITORY: 'acme/shop', GITHUB_API_URL: 'https://ghe.example.com/api/v3' };
  await commentStep(env, { comment: async (args) => { calls.push(args); return { action: 'created', url: 'https://example.com/c' }; }, print: (l) => printed.push(l) });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { repo: 'acme/shop', pr: 7, token: 'step-token', body: body('IMPROVED'), id: 'search', updateOnly: true, apiUrl: 'https://ghe.example.com/api/v3' });
  assert.deepEqual(printed, ['PR comment created: https://example.com/c']);
  // update-only defaults to false
  await commentStep({ ...env, INPUT_UPDATE_ONLY: '' }, { comment: async (args) => { calls.push(args); return { action: 'skipped' }; }, print: () => {} });
  assert.equal(calls[1].updateOnly, false);
});

test('action comment step: a missing summary file is a warning, not a crash, and nothing is posted', async () => {
  let posted = false;
  const printed = [];
  await commentStep({ INPUT_BODY_FILE: join(tmp(), 'nope.md'), INPUT_PR: '7', INPUT_TOKEN: 't', GITHUB_REPOSITORY: 'acme/shop' },
    { comment: async () => { posted = true; return { action: 'created' }; }, print: (l) => printed.push(l) });
  assert.equal(posted, false);
  assert.ok(warned(printed, /No summary to post \(ENOENT/), printed.join('\n'));
});

test('action: the last output of a failed step cannot inject workflow commands into the log', async () => {
  const mk = (logTail) => ({ outcome: 'error', failed: true, exitCode: 3, evidence: 'head: start failed', verdict: null, findingsDiff: null,
    error: { stage: 'start', side: 'head', message: 'x', hint: null, logTail } });
  const { printed } = await runAction(actionEnv(), { result: mk('vite v7\n::error::pwned\n  ::add-mask::secret\nfine') });
  const tail = printed.find((l) => l.startsWith('--- last output of the failed step ---'));
  assert.ok(tail, printed.join('\n'));
  const lines = tail.split('\n').slice(1);
  assert.deepEqual(lines, ['vite v7', '\u200b::error::pwned', '  \u200b::add-mask::secret', 'fine']);
  for (const l of lines) assert.doesNotMatch(l, /^\s*::/, 'no line is a workflow command');
  const first = await runAction(actionEnv(), { result: mk('::error::pwned') });
  assert.equal(first.printed.find((l) => l.startsWith('--- last output')).split('\n')[1], '\u200b::error::pwned');
});

// ---------- the comment is found by its marker at the start of the body ----------
test('comment: a body that holds the marker only later is refused before anything is sent', async () => {
  const gh = github();
  await assert.rejects(post(gh, { body: `intro line\n${body('REGRESSED')}` }), /does not start with the marker/);
  await assert.rejects(post(gh, { body: ` ${body('REGRESSED')}` }), /does not start with the marker/, 'not even a leading space');
  assert.equal(gh.calls.length, 0);
});

test('comment: a bot comment that merely quotes the marker (not at the start) is not edited; a new comment is created', async () => {
  const quote = { id: 3, body: `Quoting the PR description:\n${body('REGRESSED')}`, html_url: 'u3' };
  const gh = github([quote]);
  const r = await post(gh, { body: body('IMPROVED') });
  assert.equal(r.action, 'created');
  assert.equal(gh.comments.length, 2);
  assert.match(quote.body, /REGRESSED/, 'the quoting comment is unchanged');
  assert.equal(gh.calls.some((c) => c.method === 'PATCH'), false);
});
