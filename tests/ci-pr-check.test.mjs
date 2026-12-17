// The PR check (ci/pr-check.mjs, ci/proc.mjs): arguments, the dev-server lifecycle and the whole
// run. No browser: the start command is a small real HTTP server per checkout, and measure.mjs is
// replaced by a script that reads what that server serves and writes a report in the real format.
// compare.mjs and diagnose.mjs are the real ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { report, component, flat, metric, tmp, writeJson, SCRIPTS } from './helpers/report.mjs';
import { parseArgs, parseFailOn, prCheck, UsageError, DEFAULT_FAIL_ON, childEnv, commandProof } from '../skills/fix-rerenders/scripts/ci/pr-check.mjs';
import { startServer, run, answers, liveCount, ServerError } from '../skills/fix-rerenders/scripts/ci/proc.mjs';

const NODE = `"${process.execPath}"`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const usage = (argv, re) => assert.throws(() => parseArgs(argv, { cwd: '/work', env: {} }), (e) => e instanceof UsageError && re.test(e.message));
const REQUIRED = ['--base-ref', 'main', '--start', 'npm run dev', '--url', 'http://localhost:5173', '--scenario', 'perf/search.mjs'];

// ---------- arguments ----------
test('arguments: the defaults of a minimal command line', () => {
  const o = parseArgs(REQUIRED, { cwd: '/work', env: {} });
  assert.equal(o.baseRef, 'main');
  assert.equal(o.baseDir, null);
  assert.equal(o.headDir, '/work');
  assert.equal(o.install, 'npm ci');
  assert.deepEqual([o.runs, o.cpu, o.top], [5, 4, 5]);
  assert.deepEqual(o.failOn, ['regressed', 'behavior-changed']);
  assert.equal(o.outDir, '/work/.render-doctor/pr-check');
  assert.equal(o.id, 'search', 'the scenario name marks the comment');
  assert.equal(o.workingDirectory, '.');
  assert.deepEqual([o.startTimeoutMs, o.installTimeoutMs, o.measureTimeoutMs], [120000, 600000, 1200000]);
  assert.equal(o.verbose, false);
  assert.equal(parseArgs(REQUIRED, { cwd: '/work', env: { GITHUB_ACTIONS: 'true' } }).verbose, true, 'inside Actions the output of install and server is shown');
});

test('arguments: every option, in both --name value and --name=value form', () => {
  const o = parseArgs(['--base-dir', '../base', '--head-dir=head', '--working-directory', 'apps/web', '--no-install', '--start=pnpm dev', '--url', 'http://127.0.0.1:3000/app',
    '--scenario', 'perf/checkout.spec.mts', '--runs', '7', '--cpu=6', '--app-dir', 'packages/app', '--storage-state', '.auth/user.json', '--har', 'api.har',
    '--fail-on', 'regressed, invalid', '--out-dir', 'out', '--top', '3', '--id', 'checkout', '--start-timeout', '30',
    '--measure-args=--ready-timeout 30000 --viewport "390x844"', '--compare-args=--min-effect 10', '--base-sha', 'abc', '--head-sha', 'def'], { cwd: '/work', env: {} });
  assert.equal(o.baseDir, '/base');
  assert.equal(o.headDir, '/work/head');
  assert.equal(o.install, '');
  assert.deepEqual([o.runs, o.cpu, o.top, o.startTimeoutMs], [7, 6, 3, 30000]);
  assert.deepEqual(o.failOn, ['regressed', 'invalid']);
  assert.deepEqual(o.measureArgs, ['--ready-timeout', '30000', '--viewport', '390x844']);
  assert.deepEqual(o.compareArgs, ['--min-effect', '10']);
  assert.deepEqual([o.appDir, o.storageState, o.har, o.id, o.baseSha, o.headSha], ['packages/app', '.auth/user.json', 'api.har', 'checkout', 'abc', 'def']);
  assert.equal(parseArgs([...REQUIRED, '--scenario', 'perf/checkout.spec.mts'], { cwd: '/', env: {} }).id, 'checkout.spec');
});

test('arguments: what is missing or wrong is named', () => {
  usage([], /--base-ref <git ref> or --base-dir <dir>/);
  usage(['--base-ref', 'main', '--base-dir', 'x', '--start', 's', '--url', 'http://x', '--scenario', 's'], /not both/);
  usage(['--base-ref', 'main', '--url', 'http://localhost:1', '--scenario', 's.mjs'], /--start is required/);
  usage(['--base-ref', 'main', '--start', 's', '--scenario', 's.mjs'], /--url is required/);
  usage(['--base-ref', 'main', '--start', 's', '--url', 'http://localhost:1'], /--scenario is required/);
  usage([...REQUIRED, '--url', 'localhost:5173'], /Invalid --url/);
  usage([...REQUIRED, '--url', 'file:///etc/passwd'], /Invalid --url/);
  usage([...REQUIRED, '--runs', '0'], /Invalid --runs value: 0/);
  usage([...REQUIRED, '--runs', '2.5'], /Invalid --runs/);
  usage([...REQUIRED, '--cpu', 'fast'], /Invalid --cpu/);
  usage([...REQUIRED, '--start-timeout', '0'], /Invalid --start-timeout/);
  usage([...REQUIRED, '--measure-args', '--ready-timeout 30000'], /ambiguous/); // a value that starts with a dash needs the = form
  usage([...REQUIRED, '--frobnicate'], /frobnicate/);
  usage([...REQUIRED, '--working-directory', '../elsewhere'], /inside the checkout/);
  usage(['--base-ref', '--upload-pack=evil', '--start', 's', '--url', 'http://x', '--scenario', 's'], /base-ref/);
  assert.deepEqual(parseArgs(['--help']), { help: true });
});

test('--fail-on: a list of outcomes; none switches it off; a typo is an error, not a check that never fails', () => {
  assert.deepEqual(parseFailOn(DEFAULT_FAIL_ON), ['regressed', 'behavior-changed']);
  assert.deepEqual(parseFailOn('REGRESSED, behavior-changed,invalid inconclusive'), ['regressed', 'behavior-changed', 'invalid', 'inconclusive']);
  assert.deepEqual(parseFailOn('none'), []);
  assert.deepEqual(parseFailOn(''), []);
  assert.throws(() => parseFailOn('regresed'), /unknown outcome "regresed"/);
  assert.throws(() => parseFailOn('improved'), UsageError, 'an improvement cannot fail the check');
  assert.throws(() => parseFailOn('error'), UsageError, 'a check that could not run always fails: not a choice');
});

// ---------- the dev server ----------
// A real server, started the way `npm run dev` is: through a shell, and as a grandchild.
function fakeApp(dir, variant = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'variant.json'), JSON.stringify(variant));
  writeFileSync(join(dir, 'server.mjs'), `import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync('server.pid', String(process.pid));
createServer((req, res) => res.end(readFileSync('variant.json'))).listen(+process.argv[2], '127.0.0.1', () => console.log('ready on', process.argv[2]));
`);
  // npm → sh → node: the process that holds the port is not the one that was started.
  writeFileSync(join(dir, 'dev.mjs'), `import { spawn } from 'node:child_process';
console.log('dev wrapper', process.pid);
spawn(process.execPath, ['server.mjs', process.argv[2]], { stdio: 'inherit' });
setInterval(() => {}, 1000);
`);
  return dir;
}

test('startServer waits until the URL answers; stop() removes the whole process tree and frees the address', async () => {
  const dir = fakeApp(tmp()), port = await freePort(), url = `http://127.0.0.1:${port}`;
  const server = await startServer({ command: `${NODE} dev.mjs ${port}`, url, cwd: dir, logFile: join(dir, 'server.log') });
  assert.equal(await answers(url), true);
  const grandchild = +readFileSync(join(dir, 'server.pid'), 'utf8');
  assert.notEqual(grandchild, server.pid);
  assert.ok(alive(grandchild));
  await server.stop();
  assert.equal(alive(grandchild), false, 'the process holding the port is gone, not only the wrapper');
  assert.equal(await answers(url), false);
  assert.match(readFileSync(join(dir, 'server.log'), 'utf8'), /dev wrapper \d+\nready on/);
  assert.equal(liveCount(), 0);
});

test('startServer: a start command that exits before the URL answers fails with its last output', async () => {
  const dir = tmp(), port = await freePort();
  writeFileSync(join(dir, 'broken.mjs'), 'console.error("Error: Cannot find module vite"); process.exit(1);');
  await assert.rejects(startServer({ command: `${NODE} broken.mjs`, url: `http://127.0.0.1:${port}`, cwd: dir }),
    (e) => e instanceof ServerError && /exited \(code 1\) before http:\/\/127\.0\.0\.1:\d+ answered/.test(e.message) && /Cannot find module vite/.test(e.tail));
  assert.equal(liveCount(), 0);
});

test('startServer: a server that never answers is killed at the timeout', async () => {
  const dir = tmp(), port = await freePort();
  writeFileSync(join(dir, 'silent.mjs'), 'import { writeFileSync } from "node:fs"; writeFileSync("silent.pid", String(process.pid)); console.log("compiling…"); setInterval(() => {}, 1000);');
  await assert.rejects(startServer({ command: `${NODE} silent.mjs`, url: `http://127.0.0.1:${port}`, cwd: dir, timeoutMs: 1200, pollMs: 100 }),
    (e) => e instanceof ServerError && /did not answer within 1 s/.test(e.message) && /compiling/.test(e.tail) && /start timeout/.test(e.hint));
  assert.equal(alive(+readFileSync(join(dir, 'silent.pid'), 'utf8')), false);
  assert.equal(liveCount(), 0);
});

test('startServer refuses an address that already answers: it would be measured instead of this checkout', async () => {
  const dir = fakeApp(tmp()), port = await freePort(), url = `http://127.0.0.1:${port}`;
  const first = await startServer({ command: `${NODE} server.mjs ${port}`, url, cwd: dir });
  try {
    await assert.rejects(startServer({ command: `${NODE} server.mjs ${port}`, url, cwd: dir, freeTimeoutMs: 300 }), /already answers before the start command ran/);
  } finally { await first.stop(); }
});

test('a server answering 500 is not ready yet (a dev server that is still compiling)', async () => {
  assert.equal(await answers('http://x', { fetchImpl: async () => ({ status: 503, body: null }) }), false);
  assert.equal(await answers('http://x', { fetchImpl: async () => ({ status: 404, body: null }) }), true);
  assert.equal(await answers('http://x', { fetchImpl: async () => ({ status: 302, body: null }) }), true);
  assert.equal(await answers('http://x', { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }), false);
});

test('run: a command over its time limit is stopped with everything it started', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'hang.mjs'), 'import { writeFileSync } from "node:fs"; writeFileSync("hang.pid", String(process.pid)); console.log("installing…"); setInterval(() => {}, 1000);');
  const r = await run(`${NODE} hang.mjs`, [], { cwd: dir, shell: true, timeoutMs: 700 });
  assert.equal(r.timedOut, true);
  assert.match(r.tail, /installing/);
  await sleep(50);
  assert.equal(alive(+readFileSync(join(dir, 'hang.pid'), 'utf8')), false);
  const ok = await run(process.execPath, ['-e', 'console.log("out"); console.error("err")'], { capture: true });
  assert.deepEqual([ok.code, ok.timedOut, ok.stdout], [0, false, 'out\n']);
  assert.match(ok.tail, /err/);
  assert.equal((await run('definitely-not-a-command-xyz', [], {})).code === 0, false);
});

// ---------- the whole check ----------
// measure.mjs without a browser: "measures" the variant the dev server of this checkout serves.
function fakeMeasure(dir) {
  const template = writeJson(dir, 'template.json', report({
    steps: ['load', 'type'],
    components: [component({ name: 'App', line: 3, owner: null, renders: 13, selfMs: 7, updatesPerRun: 12, reasonsPerRun: { state: 12 } })],
    metrics: { calibrationMs: flat(20), interactionSelfMs: metric([20, 22, 21, 19, 23]) },
  }));
  const file = join(dir, 'fake-measure.mjs');
  writeFileSync(file, `import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const argv = process.argv.slice(2), opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
const variant = await (await fetch(opt('--url'))).json();
process.stderr.write('warmup 1/1 done\\n');
if (variant.fail) { console.error('Scenario failed in step "type": locator("#q") not found'); process.exit(1); }
const expected = opt('--expect-diff');
if (expected && JSON.parse(readFileSync(expected, 'utf8')).fake.code === variant.code) {
  console.error('SAME CODE: the page still runs the code of ' + expected + ' (fake). Nothing was measured.'); process.exit(1);
}
const r = JSON.parse(readFileSync(${JSON.stringify(template)}, 'utf8'));
const flat = (v) => ({ median: v, mad: 0, samples: Array(+opt('--runs')).fill(v) });
r.label = opt('--label');
r.config = { ...r.config, url: opt('--url'), scenario: opt('--scenario'), runs: +opt('--runs'), cpu: +opt('--cpu') };
r.metrics.interactionRenders = flat(variant.renders);
r.pageErrors = variant.pageErrors || [];
r.fake = { code: variant.code, argv, cwd: process.cwd(), side: process.env.RENDER_DOCTOR_SIDE, serverStillThere: existsSync('server.pid') };
writeFileSync(opt('--out'), JSON.stringify(r));
console.log('fake report → ' + opt('--out'));
`);
  return file;
}

async function check({ base, head, extra = [], files = {} }) {
  const root = tmp(), port = await freePort(), url = `http://127.0.0.1:${port}`;
  fakeApp(join(root, 'base'), base);
  fakeApp(join(root, 'head'), head);
  mkdirSync(join(root, 'head/perf'), { recursive: true });
  writeFileSync(join(root, 'head/perf/search.mjs'), 'export default async function () {}\n');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  const options = parseArgs(['--base-dir', join(root, 'base'), '--head-dir', join(root, 'head'), '--no-install', `--start=${NODE} dev.mjs ${port}`, '--url', url,
    '--scenario', 'perf/search.mjs', '--out-dir', join(root, 'out'), '--start-timeout', '20', ...extra], { cwd: root, env: {} });
  const lines = [];
  const result = await prCheck(options, { log: (l) => lines.push(l), write: () => {}, measureScript: fakeMeasure(root) });
  const read = (name) => JSON.parse(readFileSync(join(root, 'out', name), 'utf8'));
  return { root, url, result, lines, read };
}
const FAST = { code: 'fixed', renders: 28 }, SLOW = { code: 'buggy', renders: 10270 };

test('a PR that renders more: REGRESSED, exit 1, both sides measured on their own server, nothing left running', async () => {
  const { root, url, result, read, lines } = await check({ base: FAST, head: SLOW });
  assert.equal(result.outcome, 'regressed', JSON.stringify(result.error));
  assert.deepEqual([result.failed, result.exitCode], [true, 1]);
  assert.match(result.evidence, /Component renders during the journey: 28 → 10,270 per run/);
  const base = read('base.json'), head = read('head.json');
  assert.deepEqual([base.fake.code, head.fake.code], ['fixed', 'buggy'], 'each side was served by its own checkout');
  assert.deepEqual([base.fake.side, head.fake.side], ['base', 'head']);
  assert.ok(base.fake.cwd.endsWith('/base') && head.fake.cwd.endsWith('/head'));
  assert.equal(base.config.scenario, head.config.scenario, 'one scenario file drives both sides');
  assert.equal(head.config.scenario, join(root, 'head/perf/search.mjs'));
  assert.equal(base.fake.argv.includes('--expect-diff'), false);
  assert.equal(head.fake.argv[head.fake.argv.indexOf('--expect-diff') + 1], join(root, 'out/base.json'), 'head is checked against the base fingerprint before it is measured');
  assert.equal(read('verdict.json').verdict, 'regressed');
  assert.equal(read('result.json').outcome, 'regressed');
  assert.match(readFileSync(join(root, 'out/summary.md'), 'utf8'), /^<!-- render-doctor:pr-check:search -->\n### render-doctor: REGRESSED/);
  assert.equal(result.summary, readFileSync(join(root, 'out/summary.md'), 'utf8'));
  for (const f of ['base-findings.json', 'head-findings.json', 'compare.txt', 'base-diagnose.txt', 'base-server.log', 'head-measure.log']) assert.ok(existsSync(join(root, 'out', f)), f);
  assert.ok(result.findingsDiff, 'findings of both sides were compared');
  assert.equal(await answers(url), false, 'no server is left');
  for (const side of ['base', 'head']) assert.equal(alive(+readFileSync(join(root, side, 'server.pid'), 'utf8')), false);
  assert.equal(liveCount(), 0);
  const order = lines.filter((l) => /^\[render-doctor\] (base|head): (start|measure)/.test(l)).map((l) => l.match(/(base|head): (start|measure)/).slice(1).join(' '));
  assert.deepEqual(order, ['base start', 'base measure', 'head start', 'head measure'], 'back to back, one server at a time');
});

test('a PR that renders less: IMPROVED, exit 0', async () => {
  const { result } = await check({ base: SLOW, head: FAST });
  assert.deepEqual([result.outcome, result.failed, result.exitCode], ['improved', false, 0]);
});

test('--fail-on decides what fails: none lets a regression pass, a longer list fails NO-CHANGE', async () => {
  const lenient = await check({ base: FAST, head: SLOW, extra: ['--fail-on', 'none'] });
  assert.deepEqual([lenient.result.outcome, lenient.result.failed, lenient.result.exitCode], ['regressed', false, 0]);
  const strict = await check({ base: FAST, head: { code: 'other', renders: 28 }, extra: ['--fail-on', 'regressed,no-change'] });
  assert.deepEqual([strict.result.outcome, strict.result.failed, strict.result.exitCode], ['no-change', true, 1]);
});

test('INVALID (a page error on head) is reported and does not fail by default; --fail-on invalid makes it fail', async () => {
  const broken = { code: 'throws', renders: 28, pageErrors: ['TypeError: items.map is not a function'] };
  const def = await check({ base: FAST, head: broken });
  assert.deepEqual([def.result.outcome, def.result.failed, def.result.exitCode], ['invalid', false, 0]);
  assert.match(def.result.summary, /The page threw an error on head that base does not have: TypeError: items\.map is not a function/);
  const strict = await check({ base: FAST, head: broken, extra: ['--fail-on', 'regressed,behavior-changed,invalid'] });
  assert.deepEqual([strict.result.failed, strict.result.exitCode], [true, 1]);
});

test('a PR that does not change what the page loads: SAME CODE, passes, head is not measured', async () => {
  const { root, result, url } = await check({ base: FAST, head: FAST });
  assert.deepEqual([result.outcome, result.failed, result.exitCode], ['same-code', false, 0]);
  assert.equal(result.base.measured, true);
  assert.equal(result.head.measured, false);
  assert.equal(result.verdict, null);
  assert.equal(existsSync(join(root, 'out/verdict.json')), false);
  assert.match(result.summary, /SAME CODE/);
  assert.equal(await answers(url), false);
});

test('a scenario that fails on head: the check did not run (exit 3), with the reason, a hint and no server left', async () => {
  const { result, url } = await check({ base: FAST, head: { ...SLOW, fail: true } });
  assert.deepEqual([result.outcome, result.failed, result.exitCode], ['error', true, 3]);
  assert.deepEqual([result.error.stage, result.error.side], ['measure', 'head']);
  assert.match(result.error.message, /Scenario failed in step "type"/);
  assert.match(result.error.hint, /passed on base and fails on head/);
  assert.match(result.summary, /CHECK DID NOT RUN/);
  assert.equal(await answers(url), false);
  assert.equal(liveCount(), 0);
  const onBase = await check({ base: { ...FAST, fail: true }, head: SLOW });
  assert.deepEqual([onBase.result.error.stage, onBase.result.error.side], ['measure', 'base']);
  assert.match(onBase.result.error.hint, /has to pass on the base too/);
});

test('install runs in both checkouts before any server starts; a failing install stops the check', async () => {
  const marker = 'import { writeFileSync } from "node:fs"; writeFileSync("installed-" + process.env.RENDER_DOCTOR_SIDE, process.env.RENDER_DOCTOR_HEAD_DIR + "|" + process.env.BROWSER);';
  const root = tmp(), port = await freePort();
  fakeApp(join(root, 'base'), FAST); fakeApp(join(root, 'head'), SLOW);
  mkdirSync(join(root, 'head/perf'));
  writeFileSync(join(root, 'head/perf/search.mjs'), '');
  for (const side of ['base', 'head']) writeFileSync(join(root, side, 'install.mjs'), marker);
  const args = (install) => parseArgs(['--base-dir', 'base', '--head-dir', 'head', '--install', install, `--start=${NODE} dev.mjs ${port}`, '--url', `http://127.0.0.1:${port}`,
    '--scenario', 'perf/search.mjs', '--out-dir', 'out'], { cwd: root, env: {} });
  const lines = [];
  const ok = await prCheck(args(`${NODE} install.mjs`), { log: (l) => lines.push(l), write: () => {}, measureScript: fakeMeasure(root) });
  assert.equal(ok.outcome, 'regressed', JSON.stringify(ok.error));
  assert.equal(readFileSync(join(root, 'base/installed-base'), 'utf8'), `${join(root, 'head')}|none`, 'commands know which side they run for and where the other is');
  assert.ok(existsSync(join(root, 'head/installed-head')));
  const stages = lines.map((l) => l.match(/^\[render-doctor\] (base|head): (install|start)/)).filter(Boolean).map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(stages, ['base install', 'head install', 'base start', 'head start'], 'no install sits between the two measurements');

  const failed = await prCheck(args('echo "npm ERR! missing lockfile" && exit 7'), { log: () => {}, write: () => {}, measureScript: fakeMeasure(root) });
  assert.deepEqual([failed.outcome, failed.exitCode, failed.error.stage, failed.error.side], ['error', 3, 'install', 'base']);
  assert.match(failed.error.message, /exit code 7/);
  assert.match(failed.error.logTail, /missing lockfile/);
  assert.match(failed.summary, /The install step failed on \*\*base\*\*/);
});

test('what cannot be found is an error of the check, written to the summary: base folder, scenario, working directory', async () => {
  const root = tmp();
  fakeApp(join(root, 'head'), SLOW);
  const args = (extra) => parseArgs(['--head-dir', 'head', '--no-install', '--start', 'x', '--url', 'http://127.0.0.1:9', '--scenario', 'perf/search.mjs', '--out-dir', 'out', ...extra], { cwd: root, env: {} });
  const noBase = await prCheck(args(['--base-dir', 'nowhere']), { log: () => {} });
  assert.deepEqual([noBase.outcome, noBase.exitCode, noBase.error.stage, noBase.error.side], ['error', 3, 'checkout', 'base']);
  assert.ok(existsSync(join(root, 'out/summary.md')) && existsSync(join(root, 'out/result.json')));
  fakeApp(join(root, 'base'), FAST);
  const noScenario = await prCheck(args(['--base-dir', 'base']), { log: () => {} });
  assert.match(noScenario.error.message, /Scenario not found: .*head\/perf\/search\.mjs/);
  const noDir = await prCheck(args(['--base-dir', 'base', '--working-directory', 'apps/web']), { log: () => {} });
  assert.match(noDir.error.message, /working directory apps\/web does not exist on base/);
  const notGit = await prCheck(parseArgs(['--base-ref', 'main', '--head-dir', 'head', '--no-install', '--start', 'x', '--url', 'http://127.0.0.1:9', '--scenario', 's.mjs', '--out-dir', 'out'], { cwd: root, env: {} }), { log: () => {} });
  assert.deepEqual([notGit.error.stage, notGit.error.side], ['checkout', 'base']);
});

test('a start command that fails: the error says which side and shows the server output', async () => {
  const { result } = await check({ base: FAST, head: SLOW, extra: [`--start=${NODE} missing-script.mjs`] });
  assert.deepEqual([result.outcome, result.exitCode, result.error.stage, result.error.side], ['error', 3, 'start', 'base']);
  assert.match(result.error.logTail, /Cannot find module/);
});

// ---------- --base-ref: the base comes from git ----------
test('--base-ref checks the base out into a worktree, measures it there and removes it afterwards', async (t) => {
  const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  if (git('.', '--version').status !== 0) return t.skip('git is not available');
  const root = tmp(), repo = join(root, 'repo'), port = await freePort();
  fakeApp(join(repo, 'apps/web'), FAST);
  mkdirSync(join(repo, 'apps/web/perf'));
  writeFileSync(join(repo, 'apps/web/perf/search.mjs'), 'export default async function () {}\n');
  writeFileSync(join(repo, '.gitignore'), 'server.pid\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  assert.equal(git(repo, 'commit', '-q', '-m', 'base').status, 0);
  const baseSha = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  writeFileSync(join(repo, 'apps/web/variant.json'), JSON.stringify(SLOW)); // the PR
  git(repo, 'commit', '-q', '-am', 'head');
  const options = parseArgs(['--base-ref', 'HEAD~1', '--head-dir', repo, '--working-directory', 'apps/web', '--no-install', `--start=${NODE} dev.mjs ${port}`, '--url', `http://127.0.0.1:${port}`,
    '--scenario', 'perf/search.mjs', '--out-dir', join(root, 'out')], { cwd: root, env: {} });
  const result = await prCheck(options, { log: () => {}, write: () => {}, measureScript: fakeMeasure(root) });
  assert.equal(result.outcome, 'regressed', JSON.stringify(result.error));
  assert.equal(result.base.sha, baseSha);
  assert.equal(result.head.sha, git(repo, 'rev-parse', 'HEAD').stdout.trim());
  const base = JSON.parse(readFileSync(join(root, 'out/base.json'), 'utf8'));
  assert.equal(base.fake.code, 'fixed', 'the base commit was served, not the working tree');
  assert.match(base.fake.cwd, /render-doctor-base-.*\/apps\/web$/);
  assert.equal(existsSync(result.base.root), false, 'the worktree is gone');
  assert.equal(git(repo, 'worktree', 'list').stdout.trim().split('\n').length, 1);
  assert.equal(git(repo, 'status', '--porcelain').stdout.trim(), '', 'the checkout under test is untouched');
  assert.match(result.summary, new RegExp(`base \`${baseSha.slice(0, 7)}\` → head`));

  const missing = await prCheck({ ...options, baseRef: 'no-such-branch' }, { log: () => {}, write: () => {}, measureScript: fakeMeasure(root) });
  assert.deepEqual([missing.outcome, missing.error.stage], ['error', 'checkout']);
  assert.match(missing.error.message, /Base ref "no-such-branch" is not in this clone/);
});

// ---------- the command line ----------
test('CLI: exit 2 and the usage for a bad command line, exit 0 for --help', () => {
  const cli = (...args) => spawnSync(process.execPath, [join(SCRIPTS, 'ci/pr-check.mjs'), ...args], { encoding: 'utf8' });
  const bad = cli('--start', 'npm run dev');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Give the base to compare with[\s\S]*Usage: node pr-check\.mjs/);
  const help = cli('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--fail-on <list>\s+outcomes that fail the check \(default: regressed,behavior-changed/);
});

test('CLI: a check that could not run exits 3 and prints why', () => {
  const dir = tmp();
  const r = spawnSync(process.execPath, [join(SCRIPTS, 'ci/pr-check.mjs'), '--base-dir', 'nowhere', '--no-install', '--start', 'x', '--url', 'http://127.0.0.1:9', '--scenario', 's.mjs', '--out-dir', 'out'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /render-doctor pr-check: ERROR {2}\(fails the check\)\nbase: checkout failed — --base-dir not found/);
  assert.match(r.stdout, /Summary → .*out\/summary\.md/);
});

// ---------- what the PR's code is started with ----------
test('childEnv: tokens, action inputs and the runner files are removed (any case); the app\'s own values stay', () => {
  const dropped = ['INPUT_TOKEN', 'INPUT_ANYTHING', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_ENV', 'GITHUB_PATH',
    'GITHUB_OUTPUT', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY', 'github_token', 'Gh_Token', 'input_token'];
  const kept = ['PATH', 'HOME', 'NODE_ENV', 'MY_APP_SECRET', 'GITHUB_REPOSITORY', 'GITHUB_SHA', 'RUNNER_TEMP'];
  const env = Object.fromEntries([...dropped, ...kept].map((k) => [k, `v-${k}`]));
  const out = childEnv(env);
  assert.deepEqual(Object.keys(out).sort(), [...kept].sort());
  for (const k of kept) assert.equal(out[k], `v-${k}`);
});

test('commandProof: a line of command output that starts with "::" gets a zero-width space, so it is not a workflow command', () => {
  const ZW = '\u200b';
  assert.equal(commandProof()('ok\n::error::x\n  ::warning::y\n'), `ok\n${ZW}::error::x\n  ${ZW}::warning::y\n`);
  assert.equal(commandProof()('::stop-commands::x'), `${ZW}::stop-commands::x`, 'the first line of the output counts');
  assert.equal(commandProof()('a :: b\nc::d\n'), 'a :: b\nc::d\n', '"::" inside a line is untouched');
});

test('commandProof: a chunk that continues a line is not prefixed; the chunk after a complete line is', () => {
  const ZW = '\u200b';
  const mid = commandProof();
  assert.equal(mid('partial line'), 'partial line');
  assert.equal(mid('::not a command, same line\n'), '::not a command, same line\n', 'previous chunk ended mid-line');
  assert.equal(mid('::error::now at a line start'), `${ZW}::error::now at a line start`, 'previous chunk ended with a newline');
  const split = commandProof();
  assert.equal(split('ok\n'), 'ok\n');
  assert.equal(split('::warning::y\n'), `${ZW}::warning::y\n`);
});
