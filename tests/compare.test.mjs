import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { report, metric, flat, tmp, writeJson, runScript } from './helpers/report.mjs';

function compare(before, after, extra = []) {
  const dir = tmp();
  const b = writeJson(dir, 'before.json', before);
  const a = writeJson(dir, 'after.json', after);
  const out = join(dir, 'verdict.json');
  const r = runScript('compare.mjs', [b, a, '--out', out, ...extra]);
  let verdict = null;
  try { verdict = JSON.parse(readFileSync(out, 'utf8')); } catch {}
  return { ...r, verdict };
}

test('IMPROVED (exit 0) when a primary metric drops and nothing regresses', () => {
  const before = report({ metrics: { interactionRenders: flat(4800), interactionSelfMs: metric([210, 212, 215, 209, 214]) } });
  const after = report({ metrics: { interactionRenders: flat(40), interactionSelfMs: metric([20, 22, 21, 19, 23]) } });
  const r = compare(before, after);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.verdict.verdict, 'improved');
  const renders = r.verdict.metrics.find((m) => m.metric === 'interactionRenders');
  assert.equal(renders.status, 'better');
});

test('NO-CHANGE (exit 1) when nothing moves', () => {
  const r = compare(report(), report());
  assert.equal(r.code, 1);
  assert.equal(r.verdict.verdict, 'no-change');
});

test('REGRESSED (exit 1) when a primary metric gets significantly worse, even if another improves', () => {
  const before = report({ metrics: { interactionRenders: flat(100), interactionSelfMs: metric([10, 11, 12, 10, 11]) } });
  const after = report({ metrics: { interactionRenders: flat(50), interactionSelfMs: metric([30, 31, 32, 33, 30]) } });
  const r = compare(before, after);
  assert.equal(r.code, 1);
  assert.equal(r.verdict.verdict, 'regressed');
});

test('INVALID when a report contains page errors', () => {
  const r = compare(report(), report({ pageErrors: ['TypeError: x is undefined'], metrics: { interactionRenders: flat(1) } }));
  assert.equal(r.code, 1);
  assert.equal(r.verdict.verdict, 'invalid');
});

test('INVALID when the scenario file changed between before and after', () => {
  const after = report({ config: { scenarioHash: 'different' }, metrics: { interactionRenders: flat(1) } });
  const r = compare(report(), after);
  assert.equal(r.code, 1);
  assert.equal(r.verdict.verdict, 'invalid');
  assert.match(r.stdout, /scenario/i);
});

test('INVALID when CPU throttling differs', () => {
  const r = compare(report(), report({ config: { cpu: 1 }, metrics: { interactionRenders: flat(1) } }));
  assert.equal(r.verdict.verdict, 'invalid');
});

test('INVALID when the React build type differs', () => {
  const r = compare(report(), report({ react: { buildType: 'production' }, metrics: { interactionRenders: flat(1) } }));
  assert.equal(r.verdict.verdict, 'invalid');
});

test('--allow-mismatch downgrades a setup mismatch to a warning', () => {
  const after = report({ config: { cpu: 1 }, metrics: { interactionRenders: flat(1) } });
  const r = compare(report(), after, ['--allow-mismatch']);
  assert.equal(r.verdict.verdict, 'improved');
  assert.ok(r.verdict.warnings.some((w) => /cpu/i.test(w)));
});

test('reports written before scenarioHash existed are still comparable', () => {
  const before = report({ config: { scenarioHash: undefined } });
  const after = report({ config: { scenarioHash: undefined }, metrics: { interactionRenders: flat(1) } });
  const r = compare(before, after);
  assert.equal(r.verdict.verdict, 'improved');
});

test('verdict rows carry an effect estimate (Hodges-Lehmann shift)', () => {
  const before = report({ metrics: { interactionSelfMs: metric([210, 212, 215, 209, 214]) } });
  const after = report({ metrics: { interactionSelfMs: metric([20, 22, 21, 19, 23]) } });
  const row = compare(before, after).verdict.metrics.find((m) => m.metric === 'interactionSelfMs');
  assert.equal(typeof row.shift, 'number');
  assert.ok(row.shift < -180 && row.shift > -200, `shift=${row.shift}`);
});

test('usage error exits 2', () => {
  assert.equal(runScript('compare.mjs', []).code, 2);
});

test('INCONCLUSIVE when a primary metric moves visibly but not significantly', () => {
  const before = report({ metrics: { interactionSelfMs: metric([100, 140, 90, 150, 95]) } });
  const after = report({ metrics: { interactionSelfMs: metric([85, 130, 80, 145, 70]) } });
  const r = compare(before, after);
  assert.equal(r.code, 1);
  assert.equal(r.verdict.verdict, 'inconclusive');
  assert.match(r.stdout, /--runs 10/);
});

test('INVALID when the after measurement recorded no React commits (broken, not fast)', () => {
  const zero = Object.fromEntries(['interactionRenders', 'interactionSelfMs', 'interactionLoafMs', 'commits', 'renders', 'reactSelfMs', 'inpMs']
    .map((k) => [k, flat(0)]));
  const r = compare(report(), report({ metrics: zero }));
  assert.equal(r.code, 1);
  assert.equal(r.verdict.verdict, 'invalid');
  assert.match(r.verdict.broken.join(' '), /after recorded no React commits/);
});

test('INVALID when the journey stopped rendering after the change (scenario probably did not run)', () => {
  const r = compare(report(), report({ metrics: { interactionRenders: flat(0), interactionSelfMs: flat(0) } }));
  assert.equal(r.verdict.verdict, 'invalid');
  assert.match(r.verdict.broken.join(' '), /no React renders and no user input during the journey/);
});

test('one run per side is never enough for IMPROVED', () => {
  const before = report({ runs: 1, metrics: { interactionRenders: flat(500, 1), interactionSelfMs: flat(100, 1) } });
  const after = report({ runs: 1, metrics: { interactionRenders: flat(400, 1), interactionSelfMs: flat(80, 1) } });
  const r = compare(before, after);
  assert.equal(r.code, 1);
  assert.equal(r.verdict.verdict, 'inconclusive');
});

test('a significant win does not hide a visible loss on another primary metric -> INCONCLUSIVE', () => {
  const before = report({ metrics: { interactionRenders: flat(500), inpMs: metric([100, 104, 98, 110, 105]) } });
  const after = report({ metrics: { interactionRenders: flat(400), inpMs: metric([130, 96, 140, 101, 128]) } });
  const r = compare(before, after);
  assert.equal(r.verdict.metrics.find((m) => m.metric === 'inpMs').status, 'worse?');
  assert.equal(r.verdict.verdict, 'inconclusive');
});

test('an unreadable report is a usage error (exit 2), not a verdict', () => {
  const dir = tmp();
  const good = writeJson(dir, 'before.json', report());
  const bad = join(dir, 'after.json');
  writeFileSync(bad, '{"truncated":');
  const r = runScript('compare.mjs', [good, bad, '--out', join(dir, 'v.json')]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Cannot read report/);
});

test('zero journey renders with user input still recorded is a real win (state moved out of React), not broken', () => {
  const before = report({ metrics: { interactionRenders: flat(400), interactionInputs: flat(14) } });
  const after = report({ metrics: { interactionRenders: flat(0), interactionSelfMs: flat(0), interactionInputs: flat(14) } });
  const r = compare(before, after);
  assert.deepEqual(r.verdict.broken, []);
  assert.equal(r.verdict.verdict, 'improved');
});

// ---------- resolution of each metric (measured on identical code: docs/decisions.md ADR-18) ----------
const row = (r, k) => r.verdict.metrics.find((m) => m.metric === k);

test('INP: one 8 ms step is rounding, not a change (Event Timing rounds durations to 8 ms)', () => {
  const r = compare(report({ metrics: { inpMs: flat(88) } }), report({ metrics: { inpMs: flat(96) } }));
  assert.equal(row(r, 'inpMs').status, 'same');
  assert.equal(r.verdict.verdict, 'no-change');
});

test('INP: one 8 ms step the other way does not turn a real win into INCONCLUSIVE', () => {
  const before = report({ metrics: { interactionRenders: flat(500), inpMs: metric([40, 40, 48, 40, 40]) } });
  const after = report({ metrics: { interactionRenders: flat(40), inpMs: metric([48, 48, 40, 48, 48]) } });
  const r = compare(before, after);
  assert.equal(row(r, 'inpMs').status, 'same');
  assert.equal(r.verdict.verdict, 'improved');
});

test('INP: a drop of more than one step is a better INP, and confirms a render win', () => {
  const before = report({ metrics: { interactionRenders: flat(500), inpMs: metric([96, 96, 104, 96, 96]) } });
  const after = report({ metrics: { interactionRenders: flat(40), inpMs: metric([48, 48, 40, 48, 48]) } });
  const r = compare(before, after);
  assert.equal(row(r, 'inpMs').status, 'better');
  assert.equal(r.verdict.verdict, 'improved');
  assert.equal(r.verdict.evidence, 'render-count');
});

test('LoAF blocking time: a shift that is small against the frame time behind it is not a change', () => {
  // Three long frames of ~58 ms block ~25 ms. 25 -> 31 ms is +24% of blocking time but 3% of frame time.
  const before = report({ metrics: { interactionLoafMs: metric([24.7, 25.1, 24.9, 25.3, 24.5]), interactionBlockingFrames: flat(3) } });
  const after = report({ metrics: { interactionLoafMs: metric([30.7, 30.2, 31.1, 30.5, 30.9]), interactionBlockingFrames: flat(3) } });
  const r = compare(before, after);
  assert.equal(row(r, 'interactionLoafMs').status, 'same');
  assert.equal(r.verdict.verdict, 'no-change');
});

test('LoAF blocking time: removing the long frames is a win', () => {
  const before = report({ metrics: { interactionLoafMs: metric([22.4, 23, 21.9, 22.8, 22.1]), interactionBlockingFrames: flat(2) } });
  const after = report({ metrics: { interactionLoafMs: flat(0), interactionBlockingFrames: flat(0) } });
  const r = compare(before, after);
  assert.equal(row(r, 'interactionLoafMs').status, 'better');
  assert.equal(r.verdict.verdict, 'inconclusive'); // a browser timing alone does not carry a verdict
  assert.equal(compare(before, after, ['--trust-timings']).verdict.verdict, 'improved');
});

test('LoAF blocking time: reports without the frame count keep the plain percentage rule', () => {
  const before = report({ metrics: { interactionLoafMs: metric([24.7, 25.1, 24.9, 25.3, 24.5]), interactionBlockingFrames: undefined } });
  const after = report({ metrics: { interactionLoafMs: metric([30.7, 30.2, 31.1, 30.5, 30.9]), interactionBlockingFrames: undefined } });
  assert.equal(row(compare(before, after), 'interactionLoafMs').status, 'worse');
});

test('only counts are compared exactly: a timing identical in every run still needs the test', () => {
  // Three runs per side cannot reach significance (smallest p is 0.1), whatever the values are.
  const before = report({ runs: 3, metrics: { interactionSelfMs: flat(100, 3) } });
  const after = report({ runs: 3, metrics: { interactionSelfMs: flat(80, 3) } });
  const r = compare(before, after);
  assert.equal(row(r, 'interactionSelfMs').status, 'better?');
  assert.equal(r.verdict.verdict, 'inconclusive');
});

test('render counts identical in every run are compared exactly with three runs per side', () => {
  const before = report({ runs: 3, metrics: { interactionRenders: flat(500, 3) } });
  const after = report({ runs: 3, metrics: { interactionRenders: flat(400, 3) } });
  const r = compare(before, after);
  assert.equal(row(r, 'interactionRenders').status, 'better');
  assert.equal(r.verdict.verdict, 'improved');
});

// ---------- the after run must have executed different code ----------
test('INVALID when after ran byte-identical code to before (the edit never reached the browser)', () => {
  const before = report({ served: { hash: 'aaaa1111bbbb2222', resources: 12 } });
  const after = report({ served: { hash: 'aaaa1111bbbb2222', resources: 12 }, metrics: { interactionRenders: flat(1) } });
  const r = compare(before, after);
  assert.equal(r.code, 1);
  assert.equal(r.verdict.verdict, 'invalid');
  assert.match(r.verdict.broken.join(' '), /identical code/);
});

test('different served code compares normally', () => {
  const before = report({ served: { hash: 'aaaa1111bbbb2222', resources: 12 } });
  const after = report({ served: { hash: 'cccc3333dddd4444', resources: 12 }, metrics: { interactionRenders: flat(1) } });
  assert.equal(compare(before, after).verdict.verdict, 'improved');
});

test('an unknown served-code hash on either side never blocks a verdict', () => {
  const after = { metrics: { interactionRenders: flat(1) } };
  assert.equal(compare(report({ served: { hash: null, resources: 3, unread: 1 } }), report({ served: { hash: null, resources: 3, unread: 1 }, ...after })).verdict.verdict, 'improved');
  assert.equal(compare(report(), report({ served: { hash: 'aaaa1111bbbb2222', resources: 12 }, ...after })).verdict.verdict, 'improved');
});

test('--allow-mismatch permits comparing identical code (a noise check), with a warning', () => {
  const served = { hash: 'aaaa1111bbbb2222', resources: 12 };
  const r = compare(report({ served }), report({ served }), ['--allow-mismatch']);
  assert.equal(r.verdict.verdict, 'no-change');
  assert.ok(r.verdict.warnings.some((w) => /identical code/.test(w)));
});

test('the verdict records the collector overhead of both sides', () => {
  const before = report({ metrics: { interactionRenders: flat(500), collectorOverheadMs: flat(104) } });
  const after = report({ metrics: { interactionRenders: flat(40), collectorOverheadMs: flat(6) } });
  const r = compare(before, after);
  assert.deepEqual(r.verdict.collectorOverheadMs, { before: 104, after: 6 });
  assert.match(r.stdout, /Collector overhead: 104 → 6 ms\/run/);
});

test('a report without the react block is a usage error (exit 2)', () => {
  const dir = tmp();
  const { react, ...noReact } = report();
  const b = writeJson(dir, 'before.json', noReact);
  const a = writeJson(dir, 'after.json', report());
  const r = runScript('compare.mjs', [b, a, '--out', join(dir, 'v.json')]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not a measure\.mjs report/);
});

test('a served hash that is not a string never blocks a verdict', () => {
  const after = { metrics: { interactionRenders: flat(1) } };
  const r = compare(report({ served: { hash: true, resources: 3 } }), report({ served: { hash: true, resources: 3 }, ...after }));
  assert.equal(r.verdict.verdict, 'improved');
});

test('the output says when the same-code check could not run', () => {
  const after = { metrics: { interactionRenders: flat(1) } };
  const skipped = compare(report(), report({ served: { hash: 'aaaa1111bbbb2222', resources: 12 }, ...after }));
  assert.equal(skipped.verdict.sameCodeCheck, 'skipped');
  assert.match(skipped.stdout, /Same-code check skipped/);
  const ran = compare(report({ served: { hash: 'aaaa1111bbbb2222', resources: 12 } }), report({ served: { hash: 'cccc3333dddd4444', resources: 12 }, ...after }));
  assert.equal(ran.verdict.sameCodeCheck, 'different');
  assert.doesNotMatch(ran.stdout, /Same-code check skipped/);
});

test('malformed collector overhead is left out instead of printed as NaN', () => {
  const r = compare(report({ metrics: { collectorOverheadMs: {} } }), report({ metrics: { interactionRenders: flat(1) } }));
  assert.equal(r.verdict.collectorOverheadMs, null);
  assert.doesNotMatch(r.stdout, /NaN/);
});

test('LoAF blocking time: frames that newly cross 50 ms without adding much blocking are not a change', () => {
  // A 3% slower machine pushes 38 frames from 49 ms to 50.5 ms: 38 more "long" frames, 20 ms more
  // blocking. That is a threshold artifact, not 38 new slow frames (those would block far longer).
  const before = report({ metrics: { interactionLoafMs: metric([100, 101, 99, 100, 102]), interactionBlockingFrames: flat(2) } });
  const after = report({ metrics: { interactionLoafMs: metric([120, 121, 119, 120, 122]), interactionBlockingFrames: flat(40) } });
  assert.equal(row(compare(before, after), 'interactionLoafMs').status, 'same');
});

test('LoAF blocking time: new frames that do block are a regression', () => {
  const before = report({ metrics: { interactionLoafMs: metric([100, 101, 99, 100, 102]), interactionBlockingFrames: flat(2) } });
  const after = report({ metrics: { interactionLoafMs: metric([860, 861, 859, 860, 862]), interactionBlockingFrames: flat(40) } });
  const r = compare(before, after);
  assert.equal(row(r, 'interactionLoafMs').status, 'worse');
  assert.equal(r.verdict.verdict, 'inconclusive'); // not a pass, and not a proven regression either
  assert.equal(compare(before, after, ['--trust-timings']).verdict.verdict, 'regressed');
});

test('the same-code refusal says how to override it for a change outside the served code', () => {
  const served = { hash: 'aaaa1111bbbb2222', resources: 12 };
  const r = compare(report({ served }), report({ served }));
  assert.match(r.verdict.broken.join(' '), /--allow-mismatch/);
});

// ---------- machine drift: the same fixed workload timed on both sides (calibrationMs) ----------
const spread = (v) => metric([v, v * 1.01, v * 0.99, v * 1.005, v * 0.995]);

test('a timing win that a faster machine explains is not a win', () => {
  // Real case (identical code, busy machine): script time -16%, INP 480 -> 416, all runs apart.
  const before = report({ metrics: { calibrationMs: spread(20), inpMs: metric([480, 488, 472, 480, 496]), interactionSelfMs: spread(1467) } });
  const after = report({ metrics: { calibrationMs: spread(17), inpMs: metric([416, 408, 424, 416, 400]), interactionSelfMs: spread(1290) } });
  const r = compare(before, after);
  assert.equal(row(r, 'inpMs').status, 'same');
  assert.equal(row(r, 'interactionSelfMs').status, 'same');
  assert.equal(r.verdict.verdict, 'no-change');
  assert.equal(r.verdict.machineDrift.pct, -15);
  assert.match(r.stdout, /Machine speed: after ran 15% faster/);
});

test('a timing loss that a slower machine explains is not a regression', () => {
  const before = report({ metrics: { calibrationMs: spread(17), interactionSelfMs: spread(1290) } });
  const after = report({ metrics: { calibrationMs: spread(20), interactionSelfMs: spread(1467) } });
  assert.equal(compare(before, after).verdict.verdict, 'no-change');
});

test('a timing win beyond the machine drift still counts', () => {
  const before = report({ metrics: { calibrationMs: spread(20), interactionSelfMs: spread(200) } });
  const after = report({ metrics: { calibrationMs: spread(19), interactionSelfMs: spread(150) } });
  const r = compare(before, after);
  assert.equal(row(r, 'interactionSelfMs').status, 'better');
  assert.equal(r.verdict.verdict, 'improved');
});

test('a win measured on a slower machine needs no extra margin', () => {
  const before = report({ metrics: { calibrationMs: spread(20), interactionSelfMs: spread(200) } });
  const after = report({ metrics: { calibrationMs: spread(22), interactionSelfMs: spread(176) } }); // -12% although the machine was 10% slower
  assert.equal(row(compare(before, after), 'interactionSelfMs').status, 'better');
});

test('render counts do not depend on machine speed', () => {
  const before = report({ metrics: { calibrationMs: spread(20), interactionRenders: flat(500) } });
  const after = report({ metrics: { calibrationMs: spread(15), interactionRenders: flat(440) } });
  assert.equal(compare(before, after).verdict.verdict, 'improved');
});

test('a large machine drift is called out', () => {
  const r = compare(report({ metrics: { calibrationMs: spread(20) } }), report({ metrics: { calibrationMs: spread(24) } }));
  assert.ok(r.verdict.warnings.some((w) => /20% slower/.test(w) && /re-measure/i.test(w)));
});

test('reports without a calibration are compared as before, and the output says so', () => {
  const before = report({ metrics: { interactionSelfMs: spread(200) } });
  const after = report({ metrics: { interactionSelfMs: spread(180) } });
  const r = compare(before, after);
  assert.equal(row(r, 'interactionSelfMs').status, 'better');
  assert.equal(r.verdict.machineDrift, null);
  assert.match(r.stdout, /Machine-speed check skipped/);
});

// ---------- frozen API responses and the render score ----------
test('INVALID when one side replayed API responses from a HAR and the other used the live backend', () => {
  const after = report({ config: { har: { file: '/x/api.har', hash: 'aaaa1111bbbb2222', entries: 9 } }, metrics: { interactionRenders: flat(1) } });
  const r = compare(report(), after);
  assert.equal(r.verdict.verdict, 'invalid');
  assert.match(r.verdict.mismatches.join(' '), /API replay \(HAR\) differs \(live backend → aaaa1111bbbb2222\)/);
});

test('INVALID when the two sides replayed different API data; the same HAR compares normally', () => {
  const har = (hash) => ({ file: '/x/api.har', hash, entries: 9 });
  const before = report({ config: { har: har('aaaa1111bbbb2222') } });
  assert.equal(compare(before, report({ config: { har: har('cccc3333dddd4444') }, metrics: { interactionRenders: flat(1) } })).verdict.verdict, 'invalid');
  assert.equal(compare(before, report({ config: { har: har('aaaa1111bbbb2222') }, metrics: { interactionRenders: flat(1) } })).verdict.verdict, 'improved');
});

test('the verdict shows the render score of both sides, without judging it', () => {
  const step = (why) => ({ mounts: 0, updates: Object.values(why).reduce((a, b) => a + b, 0), selfMs: 1, reasons: {}, why, whyMs: {} });
  const side = (why, renders) => report({ steps: ['load', 'type'], metrics: { interactionRenders: flat(renders) },
    components: [{ key: 'Row|src/App.jsx:1', name: 'Row', renders, selfMs: 1, byStep: { type: step(why) } }] });
  const r = compare(side({ parent: 90, state: 10 }, 100), side({ state: 10 }, 10));
  assert.deepEqual(r.verdict.renderScore, { before: { score: 10, label: 'critical', renders: 100, avoidable: 90, perRun: null }, after: { score: 100, label: 'good', renders: 10, avoidable: 0, perRun: null }, change: null });
  assert.match(r.stdout, /Render score: 10\/100 \(critical\) → 100\/100 \(good\)  \(avoidable renders\/run: 90 of 100 → 0 of 10; shown, not judged\)/);
  assert.equal(r.verdict.verdict, 'improved');
  assert.equal(compare(report(), report({ metrics: { interactionRenders: flat(1) } })).verdict.renderScore, null); // older reports
});

test('requests that went to the live backend during a replay, or a changed number of replayed requests, are called out', () => {
  const har = { file: '/x/api.har', hash: 'aaaa1111bbbb2222', entries: 9 };
  const before = report({ config: { har }, network: { replayed: 6, live: 0 } });
  const after = report({ config: { har }, network: { replayed: 4, live: 2 }, metrics: { interactionRenders: flat(1) } });
  const r = compare(before, after);
  assert.equal(r.verdict.verdict, 'improved'); // told, not refused: a fix may change the app's requests
  assert.ok(r.verdict.warnings.some((w) => /live backend.*before: up to 0\/run, after: up to 2\/run/.test(w)));
  assert.ok(r.verdict.warnings.some((w) => /answered from the HAR differs \(6 → 4 per run\)/.test(w)));
  const same = compare(before, report({ config: { har }, network: { replayed: 6, live: 0 }, metrics: { interactionRenders: flat(1) } }));
  assert.equal(same.verdict.warnings.some((w) => /HAR/.test(w)), false);
});

// ---------- what can carry a verdict ----------
test('browser timings alone within their identical-code noise give NO-CHANGE with the way forward, never IMPROVED', () => {
  // Measured: identical code, a real app, INP 480 -> 416 with every run apart. More runs cannot
  // make a browser timing carry a verdict, so INCONCLUSIVE ("measure more") would never settle.
  const before = report({ metrics: { inpMs: metric([480, 488, 472, 480, 496]) } });
  const after = report({ metrics: { inpMs: metric([416, 408, 424, 416, 400]) } });
  const r = compare(before, after);
  assert.equal(row(r, 'inpMs').status, 'better');
  assert.equal(r.verdict.verdict, 'no-change');
  assert.equal(r.verdict.evidence, null);
  assert.ok(r.verdict.warnings.some((w) => /Only browser timings got better \(inpMs\)/.test(w) && /--trust-timings/.test(w)));
});

test('--trust-timings lets browser timings carry the verdict, and the verdict says so', () => {
  const before = report({ metrics: { inpMs: metric([480, 488, 472, 480, 496]) } });
  const after = report({ metrics: { inpMs: metric([216, 208, 224, 216, 200]) } });
  const r = compare(before, after, ['--trust-timings']);
  assert.equal(r.verdict.verdict, 'improved');
  assert.deepEqual([r.verdict.evidence, r.verdict.trustTimings], ['browser-timings', true]);
  assert.match(r.stdout, /Evidence: browser timings only/);
});

test('a render-count win is accepted on its own, and named as the evidence', () => {
  const r = compare(report({ metrics: { interactionRenders: flat(500) } }), report({ metrics: { interactionRenders: flat(440) } }));
  assert.equal(r.verdict.verdict, 'improved');
  assert.equal(r.verdict.evidence, 'render-count');
  assert.match(r.stdout, /Evidence: render count \(counted, not timed/);
});

test('timings need 10% (counts 5%): a 7% faster React time is block-to-block drift, not a win', () => {
  const before = report({ metrics: { interactionSelfMs: spread(200) } });
  assert.equal(row(compare(before, report({ metrics: { interactionSelfMs: spread(186) } })), 'interactionSelfMs').status, 'same');
  assert.equal(row(compare(before, report({ metrics: { interactionSelfMs: spread(176) } })), 'interactionSelfMs').status, 'better');
  assert.equal(row(compare(before, report({ metrics: { interactionSelfMs: spread(186) } }), ['--min-timing-effect', '5']), 'interactionSelfMs').status, 'better');
  assert.equal(row(compare(report({ metrics: { interactionRenders: flat(100) } }), report({ metrics: { interactionRenders: flat(94) } })), 'interactionRenders').status, 'better');
});

// ---------- drift read from the components that did not change ----------
const comp = (name, renders, selfMs) => ({ key: name + '|src/App.jsx:1', name, renders, selfMs });
const twenty = (factor = 1) => Array.from({ length: 20 }, (_, i) => comp('C' + i, 10 + i, +((5 + i) * factor).toFixed(3)));

test('every component slower by the same factor is drift: no regression (measured on a real app: +13% on identical code)', () => {
  const before = report({ components: twenty(), metrics: { interactionSelfMs: spread(1454) } });
  const after = report({ components: twenty(1.13), metrics: { interactionSelfMs: spread(1645) } });
  const r = compare(before, after);
  assert.equal(row(r, 'interactionSelfMs').status, 'same');
  assert.equal(r.verdict.verdict, 'no-change');
  // lib/drift.mjs may report more about how it got there; these three are what the gate uses.
  const { ratio, pct, components } = r.verdict.controlDrift;
  assert.deepEqual({ ratio, pct, components }, { ratio: 1.13, pct: 13, components: 20 });
  assert.match(r.stdout, /Unchanged components: 20 components with the same render count took 13% more render time/);
});

test('one heavy component made faster, the others unchanged, is a win carried by React render time', () => {
  // An F5 fix: Stats renders as often as before, in 3% of the time. It holds most of the render time.
  const before = report({ components: [...twenty(), comp('Stats', 13, 300)], metrics: { interactionSelfMs: spread(590) } });
  const after = report({ components: [...twenty(), comp('Stats', 13, 9)], metrics: { interactionSelfMs: spread(299) } });
  const r = compare(before, after);
  assert.equal(r.verdict.controlDrift.pct, 0); // the fixed component is not read as "the machine got faster"
  assert.equal(r.verdict.verdict, 'improved');
  assert.equal(r.verdict.evidence, 'react-render-time');
  assert.match(r.stdout, /Evidence: React render time, checked against 21 unchanged components/);
});

test('components that render more or less often are not controls; fewer than five controls give no estimate', () => {
  const before = report({ components: twenty(), metrics: { interactionRenders: flat(500) } });
  const changed = twenty(0.5).map((c) => ({ ...c, renders: c.renders / 2 })); // every component renders half as often
  const r = compare(before, report({ components: changed, metrics: { interactionRenders: flat(250) } }));
  assert.equal(r.verdict.controlDrift, null);
  assert.match(r.stdout, /fewer than 5 components rendered equally often/);
  assert.equal(r.verdict.verdict, 'improved');
});

test('NO-CHANGE says what would have counted, so a ✅ on another row is not read as a win', () => {
  const before = report({ metrics: { cascadeCommits: flat(50), interactionRenders: flat(19552) } });
  const after = report({ metrics: { cascadeCommits: flat(46), interactionRenders: flat(19429) } });
  const r = compare(before, after);
  assert.equal(r.verdict.verdict, 'no-change');
  assert.equal(row(r, 'cascadeCommits').status, 'better');
  assert.match(r.stdout, /No carrying metric moved enough: render counts need 5%, React render time 10%/);
});

test('the JS heap needs 10% and 1 MB: a small heap move is not shown as a possible loss', () => {
  // Reported on a real app: identical code printed a small heapMB move as "worse?".
  const before = report({ metrics: { interactionRenders: flat(500), heapMB: metric([41.2, 41.5, 40.9, 41.3, 41.1]) } });
  const after = report({ metrics: { interactionRenders: flat(500), heapMB: metric([42.9, 43.1, 42.6, 43.4, 42.8]) } });
  const r = compare(before, after);
  assert.equal(row(r, 'heapMB').status, 'same');
  assert.equal(r.verdict.verdict, 'no-change');
  assert.doesNotMatch(r.stdout, /heapMB.*~/);
  // A real growth is still shown, and still does not decide the verdict (secondary).
  const grown = compare(before, report({ metrics: { interactionRenders: flat(500), heapMB: metric([60.1, 60.4, 59.8, 60.6, 60.2]) } }));
  assert.equal(row(grown, 'heapMB').status, 'worse');
  assert.equal(grown.verdict.verdict, 'no-change');
});

test('secondary metrics never show a "?" status: only metrics that can decide the verdict do', () => {
  const before = report({ metrics: { interactionRenders: flat(500), renders: metric([100, 140, 90, 150, 95]) } });
  const after = report({ metrics: { interactionRenders: flat(500), renders: metric([85, 130, 80, 145, 70]) } });
  const r = compare(before, after);
  assert.equal(row(r, 'renders').status, 'same');
  assert.equal(r.verdict.verdict, 'no-change');
});

test('identical code gives NO-CHANGE every time: browser-timing noise alone no longer flips it to INCONCLUSIVE', () => {
  // INP and long frames moved within their identical-code noise (13–32%); counts did not move.
  const base = { interactionRenders: flat(1554), interactionSelfMs: metric([300, 310, 295, 305, 302]) };
  const before = report({ metrics: { ...base, inpMs: metric([456, 448, 464, 456, 472]), interactionLoafMs: metric([400, 420, 390, 410, 405]) } });
  const pairs = [
    report({ metrics: { ...base, inpMs: metric([400, 392, 408, 400, 416]), interactionLoafMs: metric([360, 350, 370, 365, 355]) } }),
    report({ metrics: { ...base, inpMs: metric([520, 512, 528, 536, 520]), interactionLoafMs: metric([470, 480, 460, 475, 490]) } }),
    report({ metrics: { ...base, inpMs: metric([480, 440, 500, 430, 470]), interactionLoafMs: metric([420, 380, 440, 390, 410]) } }),
  ];
  for (const after of pairs) {
    const r = compare(before, after);
    assert.equal(r.verdict.verdict, 'no-change', r.stdout);
  }
});

test('a browser timing far beyond its noise is INCONCLUSIVE, with the warning saying it is likely real', () => {
  // Long frames vanished: -100%. Not proof on its own, but not NO-CHANGE either.
  const before = report({ metrics: { inpMs: metric([480, 488, 472, 480, 496]) } });
  const after = report({ metrics: { inpMs: metric([200, 208, 192, 200, 216]) } });
  const r = compare(before, after);
  assert.equal(r.verdict.verdict, 'inconclusive');
  assert.ok(r.verdict.warnings.some((w) => /inpMs -5\d(\.\d+)?% is beyond that noise: likely a real improvement/.test(w)), r.verdict.warnings.join('\n'));
  // The other way: a likely regression says to revert unless a back-to-back run clears it.
  const slower = compare(after, before);
  assert.equal(slower.verdict.verdict, 'inconclusive');
  assert.ok(slower.verdict.warnings.some((w) => /beyond that noise: likely a real regression — revert unless/.test(w)));
});

test('the render score difference is judged against its per-run spread: inside it is noise, beyond it is a change', () => {
  const step = (why) => ({ mounts: 0, updates: Object.values(why).reduce((a, b) => a + b, 0), selfMs: 1, reasons: {}, why, whyMs: {} });
  const side = (why, scores) => report({ steps: ['load', 'type'], metrics: { interactionRenders: flat(100), renderScore: metric(scores) },
    components: [{ key: 'Row|src/App.jsx:1', name: 'Row', renders: 100, selfMs: 1, byStep: { type: step(why) } }] });
  // Measured on a real app: identical code scored 65, then 62.
  const noise = compare(side({ parent: 35, state: 65 }, [61, 67, 65, 63, 66]), side({ parent: 38, state: 62 }, [64, 60, 62, 66, 59]));
  assert.equal(noise.verdict.renderScore.change.status, 'noise');
  assert.match(noise.stdout, /Render score: 65\/100 \(needs work, per run 61–67\) → 62\/100 \(needs work, per run 59–66\) — within the run-to-run spread: not a change/);
  const real = compare(side({ parent: 90, state: 10 }, [10, 11, 10, 9, 10]), side({ state: 100 }, [100, 100, 99, 100, 100]));
  assert.equal(real.verdict.renderScore.change.status, 'better');
  assert.match(real.stdout, /— better \(\+90 points beyond the spread, p=0\.\d+\)/);
});

test('a score change is not judged from per-run scores that are not numbers', () => {
  const step = (why) => ({ mounts: 0, updates: Object.values(why).reduce((a, b) => a + b, 0), selfMs: 1, reasons: {}, why, whyMs: {} });
  const side = (why, samples) => report({ steps: ['load', 'type'], metrics: { interactionRenders: flat(100), renderScore: { median: 0, mad: 0, samples } },
    components: [{ key: 'Row|src/App.jsx:1', name: 'Row', renders: 100, selfMs: 1, byStep: { type: step(why) } }] });
  // Values that are not numbers are dropped; fewer than three left on a side gives no judgment at all.
  const r = compare(side({ parent: 50, state: 50 }, [50, 60, 'x', null, 52]), side({ parent: 18, state: 82 }, [80, 81, 82, 83, 84]));
  assert.equal(r.verdict.renderScore.change.status, 'better'); // 3 finite values remain: judged on those
  const few = compare(side({ parent: 50, state: 50 }, [NaN, null, 'x', 50, 51]), side({ parent: 18, state: 82 }, [80, 81, 82, 83, 84]));
  assert.equal(few.verdict.renderScore.change, null);
  assert.doesNotMatch(few.stdout, /NaN/);
});

test('a large browser-timing regression that misses significance is still INCONCLUSIVE, with a warning', () => {
  // +130% INP, but one run of each side crosses over: p = 0.06. Three runs a side never reach significance.
  const r = compare(report({ metrics: { inpMs: metric([200, 208, 216, 400, 224]) } }), report({ metrics: { inpMs: metric([480, 496, 512, 208, 520]) } }));
  assert.equal(row(r, 'inpMs').status, 'worse?');
  assert.equal(r.verdict.verdict, 'inconclusive');
  assert.ok(r.verdict.warnings.some((w) => /Only browser timings got worse \(inpMs\)/.test(w) && /likely a real regression/.test(w)), r.verdict.warnings.join('\n'));
  const three = compare(report({ runs: 3, metrics: { inpMs: metric([200, 208, 216]) } }), report({ runs: 3, metrics: { inpMs: metric([600, 610, 620]) } }));
  assert.equal(three.verdict.verdict, 'inconclusive');
});

test('a timing regression next to a timing win is worded as a regression, never as "likely a real improvement"', () => {
  const before = report({ metrics: { inpMs: metric([480, 488, 472, 480, 496]), scriptMs: metric([1000, 1010, 990, 1005, 995]) } });
  const after = report({ metrics: { inpMs: metric([400, 408, 392, 400, 416]), scriptMs: metric([1700, 1710, 1690, 1705, 1695]) } });
  const r = compare(before, after);
  assert.equal(r.verdict.verdict, 'inconclusive');
  const w = r.verdict.warnings.find((x) => /Only browser timings/.test(x));
  assert.match(w, /got worse \(scriptMs\)/);
  assert.match(w, /scriptMs \+70% is beyond that noise: likely a real regression/);
  assert.doesNotMatch(w, /real improvement|--trust-timings; say in your report/);
});


// ---------- visible behavior (lib/behavior.mjs; the comparison itself: tests/behavior.test.mjs) ----------
const LIGHT = 'rgb(17, 17, 17)|none|16px|400|normal|none|none|1', DARK = 'rgb(238, 238, 238)|none|16px|400|normal|none|none|1';
const shot = (step, style, texts = ['Item 0', 'Item 1', 'Item 2']) => ({ step, settled: true, url: '/', title: 'demo', focus: null, styles: [style], texts: texts.map((t) => `0\t${t}`), controls: [], truncated: false });
// The theme toggle recolors the rows (dark) or, after a broken "fix", no longer does (light).
const seen = (afterToggle, samples = 2) => ({ version: 1, samples: Array.from({ length: samples }, (_, i) => ({ run: `sample ${i + 1}`, steps: [shot('load', LIGHT), shot('toggle-theme', afterToggle)] })) });
const fewerRenders = { before: { interactionRenders: flat(4800) }, after: { interactionRenders: flat(40) } };
const withBehavior = (metrics, behavior, over = {}) => ({ ...report({ metrics, ...over }), ...(behavior ? { behavior } : {}) });

test('BEHAVIOR-CHANGED (exit 1): 99% fewer renders do not make a change that alters what the user sees an improvement', () => {
  const r = compare(withBehavior(fewerRenders.before, seen(DARK)), withBehavior(fewerRenders.after, seen(LIGHT)));
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.verdict.verdict, 'behavior-changed');
  assert.equal(r.verdict.perfVerdict, 'improved');
  assert.equal(r.verdict.behavior.status, 'changed');
  assert.equal(r.verdict.behavior.allowed, false);
  assert.match(r.stdout, /^VERDICT: BEHAVIOR-CHANGED/);
  assert.match(r.stdout, /✗ after toggle-theme: 3 visible texts: color rgb\(238, 238, 238\) → rgb\(17, 17, 17\) \("Item 0", "Item 1", "Item 2"\)/);
  assert.match(r.stdout, /the numbers alone would read IMPROVED/);
  assert.match(r.stdout, /--allow-behavior-change/);
  assert.equal(r.verdict.evidence, null, 'no evidence line for a verdict that is not a performance verdict');
});

test('the same visible output keeps IMPROVED and says what was checked', () => {
  const r = compare(withBehavior(fewerRenders.before, seen(DARK)), withBehavior(fewerRenders.after, seen(DARK)));
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.verdict.verdict, 'improved');
  assert.equal(r.verdict.behavior.status, 'same');
  assert.match(r.stdout, /Visible behavior: the same at the end of all 2 steps/);
});

test('a flaky result blocks a win, even when a separate visible change is allowed', () => {
  const before = withBehavior(fewerRenders.before, seen(DARK));
  const flaky = seen(DARK);
  flaky.samples[1].steps[0].texts = ['0\tFailed', '0\tItem 1', '0\tItem 2'];
  const after = withBehavior(fewerRenders.after, flaky);
  const r = compare(before, after);
  assert.equal(r.code, 1);
  assert.equal(r.verdict.verdict, 'inconclusive');
  assert.equal(r.verdict.perfVerdict, 'improved');
  assert.equal(r.verdict.evidence, null);
  assert.match(r.stdout, /Visible behavior: UNCERTAIN/);
  assert.match(r.stdout, /load.*Failed/);
  assert.match(r.stdout, /check\.text/);
  assert.equal(compare(after, before).verdict.verdict, 'regressed');
  assert.equal(compare(before, withBehavior(fewerRenders.before, flaky)).verdict.verdict, 'no-change');
  for (const sample of flaky.samples) sample.steps[1].styles = [LIGHT];
  assert.equal(compare(before, after).verdict.verdict, 'behavior-changed');
  const allowed = compare(before, after, ['--allow-behavior-change']);
  assert.equal(allowed.verdict.verdict, 'inconclusive');
  assert.equal(allowed.verdict.behavior.status, 'changed');
  assert.ok(allowed.verdict.behavior.uncertain.length);
});

test('different dynamic text declarations make the comparison invalid', () => {
  const r = compare(withBehavior(fewerRenders.before, seen(DARK)),
    withBehavior(fewerRenders.after, seen(DARK), { config: { dynamicText: ['time'] } }));
  assert.equal(r.verdict.verdict, 'invalid');
  assert.match(r.stdout, /dynamicText/);
});

test('a different requested behavior sample count requires a matching baseline', () => {
  const r = compare(withBehavior(fewerRenders.before, seen(DARK), { config: { behaviorSamples: 2 } }),
    withBehavior(fewerRenders.after, seen(DARK, 4), { config: { behaviorSamples: 4 } }));
  assert.equal(r.verdict.verdict, 'invalid');
  assert.match(r.stdout, /behavior samples/);
});

test('--html writes an offline report for a failed verdict without changing the exit status', () => {
  const path = join(tmp(), 'nested', 'report.html');
  const r = compare(withBehavior(fewerRenders.before, seen(DARK)), withBehavior(fewerRenders.after, seen(LIGHT)), ['--html', path]);
  assert.equal(r.code, 1);
  assert.equal(r.verdict.verdict, 'behavior-changed');
  assert.match(readFileSync(path, 'utf8'), /BEHAVIOR-CHANGED/i);
  assert.equal(compare(report(), report(), ['--html']).code, 2);
  const dir = tmp();
  const before = writeJson(dir, 'before.json', report());
  const after = writeJson(dir, 'after.json', report());
  assert.equal(runScript('compare.mjs', [before, after, '--html', after]).code, 2);
  assert.equal(JSON.parse(readFileSync(after, 'utf8')).tool, 'render-doctor');
});

test('--allow-behavior-change: an intended visible change keeps the performance verdict and is recorded with what changed', () => {
  const r = compare(withBehavior(fewerRenders.before, seen(DARK)), withBehavior(fewerRenders.after, seen(LIGHT)), ['--allow-behavior-change']);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.verdict.verdict, 'improved');
  assert.equal(r.verdict.behavior.status, 'changed');
  assert.equal(r.verdict.behavior.allowed, true);
  assert.equal(r.verdict.behavior.differences[0].step, 'toggle-theme');
  assert.ok(r.verdict.warnings.some((w) => /visible output changed \(allowed by --allow-behavior-change\): after toggle-theme/.test(w)), r.verdict.warnings.join('\n'));
  assert.match(r.stdout, /Visible behavior: CHANGED at the end of "toggle-theme" \(allowed by --allow-behavior-change\)/);
});

test('reports without behavior snapshots (older versions) are compared as before, with a line saying the check was skipped', () => {
  const old = compare(report({ metrics: fewerRenders.before }), report({ metrics: fewerRenders.after }));
  assert.equal(old.code, 0, old.stdout);
  assert.equal(old.verdict.verdict, 'improved');
  assert.equal(old.verdict.behavior.status, 'skipped');
  assert.match(old.stdout, /Visible-behavior check skipped: before and after have no behavior snapshots \(measured with an older version\)/);
  const mixed = compare(report({ metrics: fewerRenders.before }), withBehavior(fewerRenders.after, seen(LIGHT)));
  assert.equal(mixed.verdict.verdict, 'improved');
  assert.match(mixed.stdout, /Visible-behavior check skipped: before has no behavior snapshots/);
  const single = compare(withBehavior(fewerRenders.before, seen(DARK)), withBehavior(fewerRenders.after, seen(LIGHT, 1)));
  assert.equal(single.verdict.verdict, 'inconclusive');
  assert.match(single.stdout, /after has 1 usable behavior snapshot/);
});

test('a visible change outranks NO-CHANGE and REGRESSED; INVALID stays INVALID', () => {
  const same = compare(withBehavior({}, seen(DARK)), withBehavior({}, seen(LIGHT)));
  assert.equal(same.verdict.verdict, 'behavior-changed');
  assert.equal(same.verdict.perfVerdict, 'no-change');
  const worse = compare(withBehavior(fewerRenders.after, seen(DARK)), withBehavior(fewerRenders.before, seen(LIGHT)));
  assert.equal(worse.verdict.verdict, 'behavior-changed');
  assert.equal(worse.verdict.perfVerdict, 'regressed');
  // An error screen differs visibly too: the cause is the page error, and that is what is reported.
  const errors = compare(withBehavior(fewerRenders.before, seen(DARK)), withBehavior(fewerRenders.after, seen(LIGHT), { pageErrors: ['TypeError: x is undefined'] }));
  assert.equal(errors.verdict.verdict, 'invalid');
  assert.equal(errors.verdict.behavior.status, 'changed');
});

test('content that changes by itself is left out of the behavior check with a warning, not reported as a change', () => {
  const ticking = (ids) => ({ version: 1, samples: ids.map((id, i) => ({ run: `sample ${i + 1}`, steps: [shot('load', LIGHT, ['Order', `request ${id}`])] })) });
  const r = compare(withBehavior(fewerRenders.before, ticking(['a1', 'b2'])), withBehavior(fewerRenders.after, ticking(['c3', 'd4'])));
  assert.equal(r.verdict.verdict, 'improved');
  assert.equal(r.verdict.behavior.status, 'same');
  assert.ok(r.verdict.warnings.some((w) => /Visible-behavior check, after load: 1 text differed between runs of the SAME code/.test(w)), r.verdict.warnings.join('\n'));
});

test('a run in which React first rendered inside a step (late hydration) is warned about', () => {
  const late = { ...report({ metrics: fewerRenders.after }), readiness: { states: ['no-commit', 'ready', 'ready', 'ready', 'ready'], lateRuns: 1, lateSteps: ['type-query'] } };
  const r = compare(report({ metrics: fewerRenders.before }), late);
  assert.ok(r.verdict.warnings.some((w) => /In 1 of 5 runs of after, React first rendered during "type-query"/.test(w) && /--ready-timeout/.test(w)), r.verdict.warnings.join('\n'));
  const fine = compare(report({ metrics: fewerRenders.before }), { ...report({ metrics: fewerRenders.after }), readiness: { states: [], lateRuns: 0, lateSteps: [] } });
  assert.equal(fine.verdict.warnings.some((w) => /React first rendered/.test(w)), false);
});

// ---------- render-count gate: more renders are only a regression when they are avoidable or slower ----------
// judged: renders whose cause could be judged (default: all of them); load: renders outside the journey.
const gate = (beforeCount, afterCount, avoid, { selfMs = [40, 40.3], reactSelf = [100, 100.3], judged = [beforeCount, afterCount], load = [60, 60] } = {}) => {
  const mk = (i, avoidable, s, rs, j, l) => report({ metrics: {
    interactionRenders: flat(i), renders: flat(i + l), interactionSelfMs: flat(s), reactSelfMs: flat(rs),
    ...(avoidable === null ? {} : { avoidableRenders: flat(avoidable), ...(j === null ? {} : { judgedRenders: flat(j) }) }),
  } });
  return compare(mk(beforeCount, avoid?.[0] ?? null, selfMs[0], reactSelf[0], judged?.[0] ?? null, load[0]),
    mk(afterCount, avoid?.[1] ?? null, selfMs[1], reactSelf[1], judged?.[1] ?? null, load[1]));
};

test('render-count gate: more renders with no more avoidable renders and unchanged React time are not a regression', () => {
  const r = gate(200, 212, [30, 30]);
  assert.equal(r.verdict.verdict, 'no-change', r.stdout);
  const row = r.verdict.metrics.find((m) => m.metric === 'interactionRenders');
  assert.equal(row.needed, true);
  assert.ok(r.verdict.warnings.some((w) => /interactionRenders rose/.test(w) && /avoidable renders did not/.test(w)), r.verdict.warnings.join('\n'));
  assert.match(r.stdout, /more, all needed/);
});

test('render-count gate: more renders AND more avoidable renders is a regression', () => {
  const r = gate(200, 212, [30, 42]);
  assert.equal(r.verdict.verdict, 'regressed', r.stdout);
  const row = r.verdict.metrics.find((m) => m.metric === 'interactionRenders');
  assert.notEqual(row.needed, true);
});

test('render-count gate: needed renders that cost React time are still a regression', () => {
  const r = gate(200, 212, [30, 30], { selfMs: [40, 50], reactSelf: [100, 110] });
  assert.equal(r.verdict.verdict, 'regressed', r.stdout);
});

test('render-count gate: reports without avoidableRenders are judged on the count alone (older behavior)', () => {
  const r = gate(200, 212, null);
  assert.equal(r.verdict.verdict, 'regressed', r.stdout);
  assert.equal(r.verdict.metrics.some((m) => m.metric === 'avoidableRenders'), false);
});

test('render-count gate: a rise in renders whose cause could not be judged is still a regression', () => {
  const r = gate(200, 212, [30, 30], { judged: [150, 150] }); // the 12 new renders are unknown-props / children
  assert.equal(r.verdict.verdict, 'regressed', r.stdout);
  assert.notEqual(r.verdict.metrics.find((m) => m.metric === 'interactionRenders').needed, true);
});

test('render-count gate: any rise in avoidable renders, even below the effect size, keeps the count a regression', () => {
  const r = gate(200, 212, [30, 31]);
  assert.equal(r.verdict.verdict, 'regressed', r.stdout);
});

test('render-count gate: more renders at load are not excused by the journey (whole-run count)', () => {
  const r = gate(200, 200, [30, 30], { load: [60, 100] }); // renders 260 → 300, all of it outside the journey
  assert.equal(r.verdict.verdict, 'regressed', r.stdout);
  assert.notEqual(r.verdict.metrics.find((m) => m.metric === 'renders').needed, true);
});

test('render-count gate: reports with avoidableRenders but no judgedRenders (1.5.0) are judged on the count alone', () => {
  const r = gate(200, 212, [30, 30], { judged: null });
  assert.equal(r.verdict.verdict, 'regressed', r.stdout);
});

test('render-count gate: fewer renders with fewer avoidable renders is IMPROVED', () => {
  const r = gate(212, 200, [42, 30]);
  assert.equal(r.verdict.verdict, 'improved', r.stdout);
  assert.equal(r.code, 0);
});

test('verdict.json carries the codeState of the after report', () => {
  const after = { ...report(), codeState: { hash: 'abc', files: 3 } };
  const r = compare(report(), after);
  assert.deepEqual(r.verdict.codeState, { hash: 'abc', files: 3 });
  assert.equal(compare(report(), report()).verdict.codeState, null);
});
