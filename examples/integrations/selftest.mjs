// Real React state and stores, Chrome input, collector, diagnosis and statistical gate.
// One change per pair, no edits or HMR. Run all cases or pass names to focus on one.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import compiler from 'babel-plugin-react-compiler';
import { component, nativeCases } from './native.mjs';
import { reactiveCases } from './reactive.mjs';
import { serverCases } from './server-state.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const scripts = join(root, '../../skills/fix-rerenders/scripts');
const out = join(root, '../../.render-doctor/integrations');
const orderSteps = ['load', 'notifications', 'quantity'];
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const execute = promisify(execFile);
async function run(name, args) {
  try {
    return await execute(process.execPath, [join(scripts, `${name}.mjs`), ...args], {
      cwd: root, timeout: 180_000, maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    // compare exits 1 for a non-win and explains why on stdout.
    throw new Error(`${error.message}\n${error.stdout || ''}`);
  }
}

const updates = (c, step) => c.byStep[step]?.updates ?? 0;

function verifyStore(report, diagnosis, variant, projection) {
  const compiled = variant === 'compiled', narrow = variant === 'narrow' || variant === 'after';
  const list = component(report, 'QuoteList');
  assert.equal(list.compiler, compiled, 'React Compiler memo cache on QuoteList');
  const subscription = list.hooks.find((h) => h.kind === 'store' && h.changesPerRun > 0);
  assert.ok(subscription, 'missing store subscription');
  assert.equal(subscription.changesPerRun, narrow ? 1 : 3);
  assert.equal(subscription.equalChangesPerRun, projection && !narrow ? 2 : 0);
  // A compiler can reuse children but cannot unsubscribe a store reader.
  assert.equal(updates(list, 'notifications'), narrow ? 0 : 2, 'store reader on unrelated updates');
  assert.equal(updates(list, 'quantity'), 1, 'a new quantity still reaches the reader');
  assert.equal(updates(component(report, 'Inbox'), 'notifications'), 2);
  assert.equal(updates(component(report, 'Inbox'), 'quantity'), 0);
  const findings = diagnosis.findings;
  const roots = findings.filter((f) => ['store-subscription-broad', 'equal-value-update'].includes(f.symptom));
  const expected = projection ? ['equal-value-update', 'F16'] : ['store-subscription-broad', 'F3'];
  assert.deepEqual(roots.map((f) => [f.component, f.kind, f.symptom, f.fix]),
    narrow || compiled ? [] : [['QuoteList', 'root-cause', ...expected]]);
  assert.ok(!findings.some((f) => f.component === 'QuoteList' && f.fix === 'F7'), 'a store is not local state');
  assert.equal(findings.some((f) => f.fix === 'F11'), !compiled && !narrow, 'compiler recommendation');
}

async function verify(spec, variant, file, findings) {
  const report = json(file), diagnosis = json(findings);
  assert.equal(report.react.buildType, 'development');
  assert.deepEqual(report.pageErrors, []);
  assert.ok(report.metrics.interactionInputs.median >= 3, 'expected trusted input');
  assert.equal(report.behavior.samples.length, 2);
  for (const sample of report.behavior.samples) {
    assert.deepEqual(sample.steps.map((s) => s.step), spec.steps || orderSteps, 'scenario checkpoints');
  }
  assert.ok(report.behavior.samples.every(({ steps }) =>
    steps[0].texts.some((line) => line.endsWith(`\t${spec.label}`))), `wrong fixture: expected ${spec.label}`);
  if (spec.scenario) return spec.verify(report, diagnosis, variant === 'after');
  const { byStep } = component(report, 'QuoteRow');
  assert.deepEqual(byStep.notifications?.why ?? {}, variant === 'before' ? { parent: 48 } : {});
  assert.deepEqual(byStep.quantity.changedProps, { quantity: 24 });
  for (const name of ['QuoteRow', 'Total', 'Shipping']) {
    const child = component(report, name);
    assert.equal(updates(child, 'notifications'), variant === 'before' ? 48 : 0, `${name} on unrelated updates`);
    assert.equal(updates(child, 'quantity'), 24, `${name} on a real price change`);
  }
  if (spec.verify) {
    const scoped = join(out, `${spec.name}-${variant}-notifications.json`);
    await run('diagnose', [file, '--step', 'notifications', '--out', scoped]);
    spec.verify(report, diagnosis, variant === 'after', json(scoped));
  } else verifyStore(report, diagnosis, variant, spec.projection);
}

async function measure(spec, variant, baseline) {
  const compiled = variant === 'compiled';
  const prefix = join(out, `${spec.name}-${variant}`);
  const file = `${prefix}.json`, findings = `${prefix}-findings.json`;
  const mode = spec.app ? `${spec.name}-${variant}` : spec.projection ? `projection-${variant}`
    : variant === 'narrow' ? 'narrow' : 'broad';
  console.log(`Measuring ${spec.name} · ${variant}`);
  // Separate dev servers prevent HMR and transform caches from carrying a variant over.
  const server = await createServer({
    root, configFile: false, mode, logLevel: 'error',
    server: { host: '127.0.0.1', port: baseline?.port, strictPort: Boolean(baseline), hmr: false },
    resolve: { alias: {
      'fixture-app': join(root, `src/${spec.app || 'StoreApp'}/index.jsx`),
      'fixture-store': join(root, `src/${spec.store || spec.name}.js`),
    } },
    plugins: [react({ babel: { plugins: compiled ? [compiler] : [] } })],
  });
  let port;
  try {
    await server.listen();
    port = server.httpServer.address().port;
    const url = `http://127.0.0.1:${port}`;
    if (!spec.app) {
      const transformed = await server.transformRequest('/src/StoreApp/components/QuoteList/index.jsx');
      assert.equal(/compiler-runtime/.test(transformed.code), compiled, 'compiler transform in the served module');
    }
    const common = ['--url', url, '--scenario', join(root, spec.scenario || 'scenario.mjs')];
    if (!baseline) await run('measure', [...common, '--dry-run']);
    await run('measure', [...common, '--runs', '5', '--cpu', '4', '--out', file, '--label', `${spec.label} ${variant}`,
      ...(baseline ? ['--expect-diff', baseline.file] : [])]);
  } finally {
    await server.close();
  }
  await run('diagnose', [file, '--out', findings]);
  await verify(spec, variant, file, findings);
  return { file, findings, port };
}

async function compare(spec, variant, before, after) {
  const file = join(out, `${spec.name}-${variant}-verdict.json`);
  const result = await run('compare', [before.file, after.file, '--out', file]);
  const v = json(file);
  assert.equal(v.verdict, 'improved', result.stdout);
  assert.equal(v.sameCodeCheck, 'different');
  assert.equal(v.evidence, 'render-count');
  assert.equal(v.behavior.status, 'same');
  assert.equal(v.behavior.checkedSteps, (spec.steps || orderSteps).length);
  assert.deepEqual(v.behavior.ignored, []);
  const counts = v.metrics.find((m) => m.metric === 'interactionRenders');
  console.log(`PASS ${spec.name} ${variant}: ${counts.before} → ${counts.after} renders, same output at all ${v.behavior.checkedSteps} steps`);
  return file;
}

mkdirSync(out, { recursive: true });
const cases = [
  { name: 'zustand', label: 'Zustand' },
  { name: 'redux', label: 'Redux' },
  { name: 'external', label: 'useSyncExternalStore' },
  { name: 'zustand-shallow', label: 'Zustand', store: 'zustand', projection: 'useShallow' },
  { name: 'redux-shallow', label: 'Redux', store: 'redux', projection: 'shallowEqual' },
  ...nativeCases,
  ...reactiveCases,
  ...serverCases,
];
const only = process.argv.slice(2);
for (const name of only) assert.ok(cases.some((c) => c.name === name), `Unknown integration: ${name}`);
async function checkCase(spec) {
  const before = await measure(spec, 'before');
  const inputs = [before.findings];
  for (const variant of spec.app || spec.projection ? ['after'] : ['narrow', 'compiled']) {
    const after = await measure(spec, variant, before);
    const verdict = await compare(spec, variant, before, after);
    const label = spec.app ? spec.label : `${spec.label} · ${spec.projection || (variant === 'narrow' ? 'Narrow selector' : 'React Compiler')}`;
    inputs.push(verdict, after.findings, '--label', label);
  }
  return inputs;
}

const inputs = [];
// Run serially to keep CPU measurements independent. A failing adapter should not hide
// the results of the other state mechanisms, or publish a partial report as a pass.
for (const spec of cases.filter((c) => !only.length || only.includes(c.name))) {
  try { inputs.push(...await checkCase(spec)); }
  catch (error) {
    console.error(`FAIL ${spec.name}:`, error);
    process.exitCode = 1;
  }
}
if (!process.exitCode) {
  const { stdout } = await run('report', [...inputs, '--out', join(out, only.length ? 'focused.html' : 'report.html')]);
  console.log(stdout.trim());
}
