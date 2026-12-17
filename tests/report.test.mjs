import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { report, runScript, SCRIPTS, tmp, writeJson } from './helpers/report.mjs';

function fixture(t) {
  const dir = tmp(), out = join(dir, '.render-doctor/report.html');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => runScript('report.mjs', args, { cwd: dir });
  return { dir, out, run };
}

// Inspect the entire model passed to the renderer, including fields intentionally omitted from HTML.
function capture(dir, args) {
  mkdirSync(join(dir, 'lib'), { recursive: true });
  for (const file of ['report.mjs', 'lib/gitignore.mjs', 'lib/write-html.mjs'])
    copyFileSync(join(SCRIPTS, file), join(dir, file));
  writeFileSync(join(dir, 'lib/html-report.mjs'), 'export const renderDashboard = cases => JSON.stringify(cases);');
  const r = spawnSync(process.execPath, ['report.mjs', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(readFileSync(join(dir, '.render-doctor/report.html'), 'utf8'));
}

const verdict = (dir, result = 'no-change') => ({
  verdict: result, before: join(dir, 'before.json'), after: join(dir, 'after.json'),
  metrics: [{ metric: 'interactionRenders', before: 100, after: 90 }], warnings: [],
});
const diagnosis = (source, count = 90) => ({
  source, headline: { interactionRenders: count }, renderReport: null, scope: 'run', findings: [],
});

test('matches explicit findings on either side by source, preserving case order, labels and independent verdicts', (t) => {
  const { dir } = fixture(t);
  const one = verdict(join(dir, 'one'), 'improved'), two = verdict(join(dir, 'two'), 'regressed');
  const before = diagnosis(one.before, 100), after = diagnosis(one.after), solo = diagnosis(two.after + '.other');
  writeJson(dir, 'before-findings.json', before);
  writeJson(dir, 'after-findings.json', after);
  writeJson(dir, 'solo-findings.json', solo);
  writeJson(dir, 'verdict.json', one);
  writeJson(dir, 'second-verdict.json', two);
  // These paths identify measurements; the CLI must not open them.
  mkdirSync(join(dir, 'one'));
  writeFileSync(one.after, 'not JSON');
  assert.deepEqual(capture(dir, ['before-findings.json', 'verdict.json', 'solo-findings.json', 'second-verdict.json',
    'after-findings.json', '--label', 'A', '--label', 'No gate', '--label', 'B']), [
    { label: 'A', verdict: one, before, after }, { label: 'No gate', after: solo }, { label: 'B', verdict: two },
  ]);
});

test('two archived verdicts can reuse the same source path without swapping diagnoses', (t) => {
  const { dir } = fixture(t);
  const older = verdict(dir), newer = verdict(dir);
  newer.metrics[0].after = 41;
  const oldFindings = diagnosis(older.after), newFindings = diagnosis(newer.after, 41);
  writeJson(dir, 'old.json', older);
  writeJson(dir, 'new.json', newer);
  writeJson(dir, 'old-findings.json', oldFindings);
  writeJson(dir, 'new-findings.json', newFindings);
  const cases = capture(dir, ['old.json', 'new.json', 'new-findings.json', 'old-findings.json']);
  assert.deepEqual(cases.map((c) => c.after), [oldFindings, newFindings]);
});

test('directories accept either or both artifacts and keep archived runs with reused paths separate', (t) => {
  const { dir } = fixture(t);
  const v = verdict(dir), a = diagnosis(v.after), b = { ...a, warnings: ['other run'] };
  for (const name of ['one', 'two', 'solo', 'gate']) mkdirSync(join(dir, name));
  for (const name of ['one', 'two', 'gate']) writeJson(dir, `${name}/verdict.json`, v);
  writeJson(dir, 'one/findings.json', a);
  writeJson(dir, 'two/findings.json', b);
  const solo = diagnosis(join(dir, 'report.json'));
  writeJson(dir, 'solo/findings.json', solo);
  const cases = capture(dir, ['one', 'two', 'solo', 'gate']);
  assert.ok(cases.every(({ label }) => typeof label === 'string' && label.length && !label.includes(dir)));
  assert.deepEqual(cases.map(({ label, ...data }) => data), [
    { verdict: v, after: a }, { verdict: v, after: b }, { after: solo }, { verdict: v },
  ]);
});

test('rejects invalid or mismatched inputs without replacing an existing output', (t) => {
  const { dir, run } = fixture(t);
  const v = verdict(dir);
  mkdirSync(join(dir, 'empty'));
  writeFileSync(join(dir, 'out.html'), 'old');
  writeFileSync(join(dir, 'broken.json'), '{');
  writeJson(dir, 'verdict.json', v);
  writeJson(dir, 'findings.json', diagnosis(join(dir, 'other.json')));
  writeJson(dir, 'bad.json', { ...v, metrics: [null] });
  writeJson(dir, 'bad-steps.json', { ...v, steps: [null] });
  writeJson(dir, 'bad-activity.json', { ...v, stateActivity: { after: [{ step: 'save', readers: 'bad' }] } });
  writeJson(dir, 'bad-readers.json', { ...diagnosis(v.after), stateActivity: [{ step: 'save', readers: [null] }] });
  writeJson(dir, 'bad-findings.json', { source: v.before, findings: 'bad' });
  writeJson(dir, 'bad-source.json', diagnosis('relative.json'));
  writeJson(dir, 'bad-warnings.json', { ...diagnosis(v.after), warnings: 'oops' });
  writeJson(dir, 'after-findings.json', diagnosis(v.after));
  writeJson(dir, 'report.json', report());
  for (const [args, reason] of [
    [[], /Usage/], [['missing'], /missing/], [['empty'], /verdict\.json.*findings\.json/],
    [['broken.json'], /broken\.json/], [['bad.json'], /bad\.json/], [['bad-findings.json'], /bad-findings\.json/],
    [['bad-source.json'], /bad-source\.json/], [['bad-steps.json'], /bad-steps\.json/], [['bad-warnings.json'], /bad-warnings\.json/],
    [['bad-activity.json'], /bad-activity\.json/], [['bad-readers.json'], /bad-readers\.json/],
    [['verdict.json', 'after-findings.json', 'after-findings.json'], /multiple findings/i],
    [['report.json'], /diagnose\.mjs/], [['.'], /source does not match/i],
    [['--label', 'one', 'verdict.json', 'findings.json'], /--label/],
    [['--label', '  ', 'verdict.json'], /--label/],
  ]) {
    const r = run(...args, '--out', 'out.html');
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, reason);
    assert.equal(readFileSync(join(dir, 'out.html'), 'utf8'), 'old');
  }
  writeJson(dir, 'findings.json', diagnosis(v.after, 555));
  const stale = run('.', '--out', 'out.html');
  assert.equal(stale.code, 2, stale.stderr);
  assert.match(stale.stderr, /stale findings/i);
  writeJson(dir, 'verdict.json', { ...v, renderScore: { after: { score: 80 } } });
  writeJson(dir, 'findings.json', { ...diagnosis(v.after), renderReport: { score: 30 } });
  assert.match(run('.', '--out', 'out.html').stderr, /stale findings/i);
  assert.equal(readFileSync(join(dir, 'out.html'), 'utf8'), 'old');
});

test('refuses to overwrite input files and cleans up failed writes', (t) => {
  const { dir, run } = fixture(t);
  const file = writeJson(dir, 'findings.json', diagnosis(join(dir, 'report.json')));
  linkSync(file, join(dir, 'alias.html'));
  mkdirSync(join(dir, 'folder.html'));
  const original = readdirSync(dir);
  for (const out of ['findings.json', 'alias.html', 'folder.html']) {
    const r = run('findings.json', '--out', out);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /--out/);
    assert.deepEqual(readdirSync(dir), original);
    assert.equal(readFileSync(join(dir, 'alias.html'), 'utf8'), readFileSync(file, 'utf8'));
  }
});

test('renders actual compare and diagnose outputs privately, including a non-win', (t) => {
  const { dir, out, run } = fixture(t);
  const before = writeJson(dir, 'before.json', report()), after = writeJson(dir, 'after.json', report());
  const gate = runScript('compare.mjs', [before, after]);
  assert.equal(gate.code, 1, gate.stderr);
  const findings = runScript('diagnose.mjs', [after]);
  assert.equal(findings.code, 0, findings.stderr);
  const first = run('.', '--label', 'My journey');
  assert.equal(first.code, 0, first.stderr);
  const html = readFileSync(out, 'utf8');
  assert.match(html, /NO-CHANGE/i);
  assert.match(html, /My journey/);
  assert.ok(existsSync(join(dir, '.render-doctor/.gitignore')));
  const path = join(dir, 'other.html');
  writeFileSync(path, 'old report', { mode: 0o644 });
  const next = run('findings.json', '--out', path);
  assert.equal(next.code, 0, next.stderr);
  assert.match(readFileSync(path, 'utf8'), /<!doctype html>/i);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});
