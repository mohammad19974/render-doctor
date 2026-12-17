// Exercise the public CLI and real child processes, but never start Chrome.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runScript, SCRIPTS, tmp } from './helpers/report.mjs';

const url = 'http://localhost:5173/?a=1&b=2';

test('audit --help describes the required journey and optional comparison', () => {
  const result = runScript('audit.mjs', ['--help']);
  assert.equal(result.code, 0, result.stderr);
  for (const flag of ['--url', '--scenario', '--baseline', '--out-dir', '--behavior-samples']) {
    assert.ok(result.stdout.includes(flag), flag);
  }
});

function fixture(t) {
  const cwd = realpathSync(tmp()), scripts = join(cwd, 'tool directory');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(scripts, 'lib'), { recursive: true });
  for (const file of ['audit.mjs', 'lib/gitignore.mjs']) copyFileSync(join(SCRIPTS, file), join(scripts, file));
  for (const stage of ['measure', 'diagnose', 'compare', 'report']) {
    writeFileSync(join(scripts, `${stage}.mjs`), `
      import { writeFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      console.log(JSON.stringify(['${stage}', ...args]));
      if (process.env.STOP_AT === '${stage}') process.exit(7);
      if (process.env.SKIP_OUTPUT !== '${stage}') writeFileSync(args[args.indexOf('--out') + 1], '${stage}');
      if ('${stage}' === 'compare') process.exitCode = Number(process.env.VERDICT_EXIT || 0);
    `);
  }
  const run = (args, env = {}) => {
    const result = spawnSync(process.execPath, [join(scripts, 'audit.mjs'), ...args],
      { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
    const calls = result.stdout.split('\n').filter((line) => line.startsWith('[')).map((line) => JSON.parse(line));
    return { ...result, calls };
  };
  return { cwd, run };
}

test('requires a real scenario and rejects invalid arguments before running any stage', (t) => {
  const { cwd, run } = fixture(t);
  for (const [args, reason] of [
    [[], /--url/],
    [['--url', 'file:///tmp/app'], /--url/],
    [['--url', url], /--scenario.*\.render-doctor\/scenario\.mjs/],
    [['--url', url, '--scenario', '.'], /--scenario/],
    [['--url', url, '--scenario', 'missing.mjs'], /missing\.mjs/],
    [['--url', url, '--scenario', 'tool directory/audit.mjs', '--baseline', 'missing.json'], /--baseline.*missing\.json/],
    [['--url', url, '--runns', '4'], /runns/],
    [['--url', url, '--cpu'], /cpu/],
    [['--url', url, '--runs', '1.5'], /runs/],
    [['--url', url, '--cpu', 'NaN'], /cpu/],
    [['--url', url, '--behavior-samples', '0'], /behavior-samples/],
    [['--url', url, '--behavior-samples', '1'], /Invalid --behavior-samples/],
    [['--url', url, '--har', 'one', '--record-har', 'two'], /--har/],
    [['--url', url, 'extra'], /extra/],
  ]) {
    const result = run(args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, reason);
    assert.deepEqual(result.calls, []);
  }
  assert.equal(existsSync(join(cwd, '.render-doctor')), false);
});

test('renders findings without a baseline and clears a previous comparison', (t) => {
  const { cwd, run } = fixture(t);
  const doctor = join(cwd, '.render-doctor'), scenario = join(doctor, 'scenario.mjs');
  const dir = join(doctor, 'audit');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'verdict.json'), 'old verdict');
  writeFileSync(scenario, 'export default async function journey() {}');
  const result = run(['--url', url, '--record-har', 'my api.har']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(([stage]) => stage), ['measure', 'diagnose', 'report']);
  const [measure, diagnose, html] = result.calls;
  const report = join(dir, 'report.json');
  assert.equal(resolve(cwd, measure[measure.indexOf('--scenario') + 1]), scenario);
  assert.equal(measure[measure.indexOf('--url') + 1], url);
  assert.equal(measure[measure.indexOf('--record-har') + 1], 'my api.har');
  assert.equal(measure.includes('--expect-diff'), false);
  assert.deepEqual(diagnose, ['diagnose', report, '--out', join(dir, 'findings.json')]);
  assert.deepEqual(html, ['report', dir, '--out', join(dir, 'report.html')]);
  assert.equal(existsSync(join(dir, 'verdict.json')), false);
  assert.equal(readFileSync(join(dir, 'report.html'), 'utf8'), 'report');
  assert.equal(readFileSync(report, 'utf8'), 'measure');
  assert.ok(existsSync(join(doctor, '.gitignore')));
});

test('preserves the original report, forwards measure options verbatim, and returns the gate exit code', (t) => {
  const { cwd, run } = fixture(t);
  const out = join(cwd, 'audit results'), baseline = join(out, 'report.json'), after = join(out, 'after.json');
  mkdirSync(out);
  writeFileSync(baseline, 'before');
  writeFileSync(join(cwd, 'my journey.mjs'), 'export default async function journey() {}');
  const options = ['--runs', '7', '--cpu', '3.5', '--chrome', '/path with spaces/Chrome', '--storage-state', 'auth.json',
    '--app-dir', 'apps/web', '--har', 'my api.har', '--behavior-samples', '3'];
  const result = run(['--url', url, '--scenario', 'my journey.mjs', '--out-dir', 'audit results', '--baseline', baseline,
    ...options, '--profile'], { VERDICT_EXIT: '1' });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(result.calls.map(([stage]) => stage), ['measure', 'diagnose', 'compare', 'report']);
  const [measure, diagnose, compare, html] = result.calls;
  const expected = [...options, '--expect-diff', baseline, '--out', after, '--scenario', join(cwd, 'my journey.mjs')];
  for (let i = 0; i < expected.length; i += 2) assert.equal(measure[measure.indexOf(expected[i]) + 1], expected[i + 1], expected[i]);
  assert.ok(measure.includes('--profile'));
  assert.deepEqual(diagnose, ['diagnose', after, '--out', join(out, 'findings.json'), '--app-dir', 'apps/web']);
  assert.deepEqual(compare, ['compare', baseline, after, '--out', join(out, 'verdict.json')]);
  assert.deepEqual(html, ['report', out, '--out', join(out, 'report.html')]);
  assert.equal(readFileSync(baseline, 'utf8'), 'before');
  assert.equal(readFileSync(join(out, 'verdict.json'), 'utf8'), 'compare');
  assert.equal(readFileSync(join(out, 'report.html'), 'utf8'), 'report');
});

test('stops on each failed stage without leaving a previous verdict in place', (t) => {
  const { cwd, run } = fixture(t);
  const out = join(cwd, '.render-doctor/audit'), stages = ['measure', 'diagnose', 'compare', 'report'];
  mkdirSync(out, { recursive: true });
  writeFileSync(join(cwd, '.render-doctor/scenario.mjs'), 'export default async function journey() {}');
  writeFileSync(join(out, 'report.json'), 'before');
  for (const stage of stages) {
    writeFileSync(join(out, 'verdict.json'), 'stale');
    writeFileSync(join(out, 'report.html'), 'stale');
    const result = run(['--url', url, '--baseline', '.render-doctor/audit/report.json'], { STOP_AT: stage, VERDICT_EXIT: '1' });
    assert.equal(result.status, 7, result.stderr);
    assert.deepEqual(result.calls.map(([name]) => name), stages.slice(0, stages.indexOf(stage) + 1));
    if (stage === 'report') assert.equal(readFileSync(join(out, 'verdict.json'), 'utf8'), 'compare');
    else assert.equal(existsSync(join(out, 'verdict.json')), false);
    assert.equal(existsSync(join(out, 'report.html')), false);
    assert.equal(readFileSync(join(out, 'report.json'), 'utf8'), 'before');
  }
});

test('never renders an incomplete comparison or passes off old findings as new', (t) => {
  const { cwd, run } = fixture(t);
  const out = join(cwd, '.render-doctor/audit');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(cwd, '.render-doctor/scenario.mjs'), '');
  writeFileSync(join(out, 'report.json'), 'before');
  for (const stage of ['diagnose', 'compare']) {
    for (const name of ['findings.json', 'verdict.json', 'report.html']) writeFileSync(join(out, name), 'old');
    const result = run(['--url', url, '--baseline', '.render-doctor/audit/report.json'], { SKIP_OUTPUT: stage, VERDICT_EXIT: '1' });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, stage === 'diagnose' ? /findings\.json/ : /verdict\.json/);
    assert.equal(result.calls.at(-1)[0], stage);
    assert.equal(existsSync(join(out, 'report.html')), false);
    assert.equal(existsSync(join(out, 'verdict.json')), false);
  }
});

test('without a baseline, checks inputs before removing HTML or a stale verdict', (t) => {
  const { cwd, run } = fixture(t);
  const out = join(cwd, '.render-doctor/audit');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(cwd, '.render-doctor/scenario.mjs'), '');
  for (const [name, flag] of [['report.html', '--har'], ['verdict.json', '--chrome']]) {
    const input = join(out, name);
    writeFileSync(input, 'input');
    const result = run(['--url', url, flag, input]);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes(`conflicts with ${flag}`), result.stderr);
    assert.deepEqual(result.calls, []);
    assert.equal(readFileSync(input, 'utf8'), 'input');
  }
});

test('refuses to clobber a baseline, including through an alias or HAR recording', (t) => {
  const { cwd, run } = fixture(t);
  const out = join(cwd, '.render-doctor/audit');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(cwd, '.render-doctor/scenario.mjs'), 'export default async function journey() {}');
  writeFileSync(join(out, 'after.json'), 'before');
  linkSync(join(out, 'after.json'), join(cwd, 'alias.json'));
  writeFileSync(join(out, 'verdict.json'), 'before');
  writeFileSync(join(cwd, 'before.json'), 'before');
  for (const [file, ...extra] of [
    ['alias.json'], [join(out, 'after.json')], [join(out, 'verdict.json')],
    ['before.json', '--record-har', 'before.json'], ['before.json', '--record-har', 'new/../before.json'],
  ]) {
    const result = run(['--url', url, '--baseline', file, ...extra]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /baseline/i);
    assert.deepEqual(result.calls, []);
    assert.equal(readFileSync(resolve(cwd, file), 'utf8'), 'before');
  }
});
