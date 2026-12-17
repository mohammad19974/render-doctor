// The PR comment (ci/summary.mjs). Verdicts come from the real compare.mjs on synthetic reports,
// so the renderer is tested against what the gate writes, not against a copy of its format.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { report, metric, flat, tmp, writeJson, runScript, SCRIPTS } from './helpers/report.mjs';
import { renderSummary, evidenceLine, invalidReasons, marker, plain, md as escapeMd } from '../skills/fix-rerenders/scripts/ci/summary.mjs';
import { diffFindings } from '../skills/fix-rerenders/scripts/ci/findings-diff.mjs';

function gate(before, after, extra = []) {
  const dir = tmp();
  const out = join(dir, 'verdict.json');
  const r = runScript('compare.mjs', [writeJson(dir, 'before.json', before), writeJson(dir, 'after.json', after), '--out', out, ...extra]);
  assert.ok(r.code === 0 || r.code === 1, r.stderr);
  return JSON.parse(readFileSync(out, 'utf8'));
}
const calibrated = (ms) => ({ calibrationMs: metric([ms, ms, ms, ms, ms]) });
const FAST = { interactionRenders: flat(28), interactionSelfMs: metric([20, 22, 21, 19, 23]), inpMs: metric([40, 40, 48, 40, 40]), interactionLoafMs: flat(0), ...calibrated(20) };
const SLOW = { interactionRenders: flat(10270), interactionSelfMs: metric([440, 452, 445, 438, 449]), inpMs: metric([88, 96, 88, 88, 96]), interactionLoafMs: metric([22, 24, 21, 22, 25]), ...calibrated(20) };

const finding = (over = {}) => ({ kind: 'avoidable-renders', symptom: 'wasted-parent-render', fix: 'F4', causes: [{ symptom: 'wasted-parent-render', fix: 'F4' }],
  component: 'Stats', location: 'src/App.jsx:102', definedAt: 'src/App.jsx:19', impactMs: 121.73, scope: 'app', id: 'P1', ...over });
const row = finding({ symptom: 'memo-defeated-unstable-props', fix: 'F1+F2', causes: [{ symptom: 'memo-defeated-unstable-props', fix: 'F1' }, { symptom: 'context-value-unstable', fix: 'F2' }],
  component: 'Row', location: 'src/App.jsx:42', props: ['style', 'onSelect'], context: 'ThemeContext', impactMs: 1354.9, id: 'P2' });
const withCounts = (findings, comps) => ({ findings: { findings }, report: { components: Object.entries(comps).map(([name, [renders, selfMs]]) => ({ name, renders, selfMs })) },
  renderReport: { components: Object.entries(comps).map(([name, [, , avoidable]]) => ({ name, avoidable })), componentCount: Object.keys(comps).length } });

function result(verdict, over = {}) {
  const outcome = over.outcome || verdict.verdict;
  const failOn = over.failOn || ['regressed', 'behavior-changed'];
  const r = {
    tool: 'render-doctor/pr-check', version: 1, id: 'search', outcome, failed: outcome === 'error' || failOn.includes(outcome), failOn,
    config: { url: 'http://localhost:5173', scenario: '/repo/perf/search.mjs', scenarioName: 'search.mjs', runs: 5, cpu: 4, workingDirectory: '.', appDir: null, har: false },
    base: { name: 'base', sha: 'aaaaaaa1111111', pageErrors: [], warnings: [] }, head: { name: 'head', sha: 'bbbbbbb2222222', pageErrors: [], warnings: [] },
    verdict, findingsDiff: null, error: null, ...over,
  };
  return r;
}
const section = (md, title) => { const m = md.split(/^#### /m).find((s) => s.startsWith(title)); return m || ''; };

// ---------- the marker ----------
test('the first line is a hidden marker that stays the same from push to push, one per check id', () => {
  const md = renderSummary(result(gate(report({ metrics: FAST }), report({ metrics: SLOW }))), { id: 'search' });
  assert.equal(md.split('\n')[0], '<!-- render-doctor:pr-check:search -->');
  assert.equal(marker(), '<!-- render-doctor:pr-check -->');
  assert.equal(marker('apps/web checkout.mjs'), '<!-- render-doctor:pr-check:apps-web-checkout.mjs -->', 'an id cannot end the HTML comment');
  assert.notEqual(marker('search'), marker('checkout'));
});

// ---------- REGRESSED ----------
test('REGRESSED: verdict, the render count it rests on, the key metrics base → head and what the PR introduced', () => {
  const verdict = gate(report({ metrics: FAST }), report({ metrics: SLOW }));
  assert.equal(verdict.verdict, 'regressed');
  const diff = diffFindings(withCounts([], { Row: [400, 12, 0], Stats: [1, 2, 0] }), withCounts([row, finding()], { Row: [10400, 1400, 9600], Stats: [14, 130, 13] }), { verdict });
  const md = renderSummary(result(verdict, { findingsDiff: diff }));
  assert.match(md, /^### render-doctor: REGRESSED$/m);
  assert.match(md, /\*\*This PR makes the measured journey slower\.\*\* Component renders during the journey: 28 → 10,270 per run \(\+36,579%\)\. Evidence: render count, counted and not timed\./);
  assert.match(md, /Scenario `search\.mjs` · 5 runs per side · CPU 4× · base `aaaaaaa` → head `bbbbbbb` · fails the check \(`fail-on: regressed,behavior-changed`\)/);
  assert.match(md, /\| Component renders \| 28 \| 10,270 \| \+36,579% \| worse \|/);
  assert.match(md, /\| React render time \| 21 ms \| 445 ms \| \+2,019% \| worse \|/);
  assert.match(md, /\| INP \| 40 ms \| 88 ms \| \+120% \| worse \|/);
  assert.match(md, /\| Long-frame blocking time \| 0 ms \| 22 ms \| \+22 ms \| worse \|/, 'a change from zero is shown in ms, not as a percentage');
  const introduced = section(md, 'Introduced by this PR (2)');
  assert.match(introduced, /\| `Row` \| memo is defeated: props are new references with equal values \(`style`, `onSelect`\); context value is a new object with identical content \(`ThemeContext`\) \| F1\+F2 \| `src\/App\.jsx:42` \| 9,600 avoidable renders · ~1,355 ms \|/);
  assert.match(introduced, /\| `Stats` \| re-renders with unchanged props because its parent re-rendered \| F4 \| `src\/App\.jsx:102` \| 13 avoidable renders · ~122 ms \|/);
  assert.doesNotMatch(md, /#### Resolved by this PR/);
  assert.equal(evidenceLine(result(verdict)), 'Component renders during the journey: 28 → 10,270 per run (+36,579%). Evidence: render count, counted and not timed.');
});

// ---------- IMPROVED ----------
test('IMPROVED: the resolved findings are listed with what they cost on base', () => {
  const verdict = gate(report({ metrics: SLOW }), report({ metrics: FAST }));
  assert.equal(verdict.verdict, 'improved');
  const diff = diffFindings(withCounts([row, finding()], { Row: [10400, 1400, 9600], Stats: [14, 130, 13] }), withCounts([], { Row: [400, 12, 0], Stats: [1, 2, 0] }), { verdict });
  const md = renderSummary(result(verdict, { findingsDiff: diff }));
  assert.match(md, /^### render-doctor: IMPROVED$/m);
  assert.match(md, /Component renders during the journey: 10,270 → 28 per run \(−99\.7%\)/);
  assert.match(section(md, 'Resolved by this PR (2)'), /\| `Row` \|.*\| F1\+F2 \| `src\/App\.jsx:42` \| was 9,600 avoidable renders · ~1,355 ms \|/);
  assert.doesNotMatch(md, /fails the check/);
  assert.doesNotMatch(md, /#### Introduced by this PR/);
});

test('a verdict carried by React render time alone says so, and is marked as timing-only evidence', () => {
  const verdict = gate(report({ metrics: { ...FAST, interactionRenders: flat(100) } }), report({ metrics: { ...FAST, interactionRenders: flat(100), interactionSelfMs: metric([60, 62, 61, 59, 63]) } }));
  assert.equal(verdict.verdict, 'regressed');
  assert.equal(verdict.evidence, 'react-render-time');
  const md = renderSummary(result(verdict));
  assert.match(md, /React render time during the journey: 21 → 61 ms per run \(\+191%\)\. Evidence: React render time; no render count moved\./);
  assert.match(section(md, 'Notes'), /\*\*Timing-only evidence:\*\* no render count moved; the verdict rests on React render time/);
});

// ---------- NO-CHANGE / INCONCLUSIVE ----------
test('NO-CHANGE: says what did not move, and that no finding changed', () => {
  const verdict = gate(report({ metrics: FAST }), report({ metrics: FAST }));
  assert.equal(verdict.verdict, 'no-change');
  const same = withCounts([finding()], { Stats: [14, 130, 13] });
  const md = renderSummary(result(verdict, { findingsDiff: diffFindings(same, same) }));
  assert.match(md, /^### render-doctor: NO-CHANGE$/m);
  assert.match(md, /No metric that can carry a verdict moved enough: component renders 28 → 28, React render time 21 → 21 ms per run\./);
  assert.match(md, /No finding was introduced, resolved or made worse \(1 on head, 1 on base\)\./);
});

test('INCONCLUSIVE: uncertain output explains the step without prescribing extra timing runs', () => {
  const verdict = { verdict: 'inconclusive', perfVerdict: 'improved', behavior: { status: 'uncertain',
    uncertain: [{ step: 'save', message: 'after alternated between Saved and <Failed> @someone' }] } };
  const pr = result(verdict);
  const md = renderSummary(pr);
  assert.match(evidenceLine(pr), /visible behavior.*save/i);
  assert.match(md, /save.*Saved.*\\<Failed\\>/);
  assert.doesNotMatch(md, /@someone|more runs/i);
  assert.match(md, /check\.text/);
  const both = renderSummary(result({ ...verdict, perfVerdict: 'inconclusive' }));
  assert.match(both, /more runs/i);
  assert.match(both, /check\.text/);
});

test('INCONCLUSIVE: names the metric that moved without proof', () => {
  const noisy = { ...FAST, interactionSelfMs: metric([19, 45, 22, 60, 30]) };
  const verdict = gate(report({ metrics: FAST }), report({ metrics: noisy }));
  assert.equal(verdict.verdict, 'inconclusive');
  const md = renderSummary(result(verdict));
  assert.match(md, /^### render-doctor: INCONCLUSIVE$/m);
  assert.match(md, /Moved visibly but not significantly: interactionSelfMs \+42\.9%\. More runs can settle it\./);
  assert.match(md, /\| React render time \| 21 ms \| 30 ms \| \+42\.9% \| worse, not significant \|/);
});

// ---------- BEHAVIOR-CHANGED ----------
const LIGHT = 'rgb(17, 17, 17)|none|16px|400|normal|none|none|1', DARK = 'rgb(238, 238, 238)|none|16px|400|normal|none|none|1';
const shot = (step, style) => ({ step, settled: true, url: '/', title: 'demo', focus: null, styles: [style], texts: ['Item 0', 'Item 1'].map((t) => `0\t${t}`), controls: [], truncated: false });
const seen = (afterToggle) => ({ version: 1, samples: [1, 2].map((i) => ({ run: `sample ${i}`, steps: [shot('load', LIGHT), shot('toggle-theme', afterToggle)] })) });

test('BEHAVIOR-CHANGED: what the user sees differently comes before the numbers, with the step', () => {
  const verdict = gate({ ...report({ metrics: SLOW }), behavior: seen(DARK) }, { ...report({ metrics: FAST }), behavior: seen(LIGHT) });
  assert.equal(verdict.verdict, 'behavior-changed');
  const md = renderSummary(result(verdict));
  assert.match(md, /^### render-doctor: BEHAVIOR-CHANGED$/m);
  assert.match(md, /Visible output differs at the end of "toggle-theme"; the numbers alone would read IMPROVED\./);
  assert.match(section(md, 'What the user sees differently'), /- after `toggle-theme`: 2 visible texts: color rgb\(238, 238, 238\) → rgb\(17, 17, 17\)/);
  assert.ok(md.indexOf('What the user sees differently') < md.indexOf('| Component renders |'), 'the visible change is above the metric table');
  assert.match(md, /fails the check/);
});

// ---------- INVALID ----------
test('INVALID: the reasons are listed in PR terms, and a page error only head has is called that', () => {
  const err = 'TypeError: Cannot read properties of undefined (reading "map")';
  const verdict = gate(report({ metrics: FAST }), report({ metrics: FAST, pageErrors: [err] }));
  assert.equal(verdict.verdict, 'invalid');
  const r = result(verdict, { head: { name: 'head', sha: 'bbbbbbb2222222', pageErrors: [err], warnings: [] } });
  const md = renderSummary(r);
  assert.match(md, /^### render-doctor: INVALID$/m);
  assert.match(md, /Why it could not be compared:\n\n- The page threw an error on head that base does not have: TypeError: Cannot read properties of undefined/);
  assert.doesNotMatch(md, /fails the check/, 'INVALID does not fail by default');
  assert.doesNotMatch(md, /#### Introduced by this PR/);
  const both = result(verdict, { base: { pageErrors: [err], warnings: [] }, head: { pageErrors: [err], warnings: [] } });
  assert.match(invalidReasons(both)[0], /^The page throws an error on base and head: TypeError/);
});

test('INVALID from a setup mismatch or a side that recorded nothing: before/after become base/head', () => {
  const mismatch = gate(report({ metrics: FAST }), report({ metrics: FAST, config: { cpu: 1 } }));
  assert.deepEqual(invalidReasons(result(mismatch)), ['Setup mismatch: CPU throttle differs (4 → 1)']);
  const dead = gate(report({ metrics: FAST }), report({ metrics: { ...FAST, commits: flat(0) } }));
  assert.match(invalidReasons(result(dead))[0], /^head recorded no React commits/);
});

// ---------- SAME CODE / error ----------
test('SAME CODE: three lines, no table, no details', () => {
  const md = renderSummary(result(null, { outcome: 'same-code' }));
  assert.match(md, /^### render-doctor: SAME CODE$/m);
  assert.match(md, /byte-identical code/);
  assert.doesNotMatch(md, /<details>|\| Base \|/);
  assert.ok(md.split('\n').length < 12, md);
});

test('a check that could not run names the side, the step, the message and the last output', () => {
  const error = { stage: 'start', side: 'head', message: 'The start command exited (code 1) before http://localhost:5173 answered.', hint: null,
    logTail: '\u001b[31merror\u001b[0m when starting dev server:\nError: Port 5173 is already in use' };
  const r = result(null, { outcome: 'error', error });
  const md = renderSummary(r);
  assert.match(md, /^### render-doctor: CHECK DID NOT RUN$/m);
  assert.match(md, /The start step failed on \*\*head\*\*:/);
  assert.match(md, /The start command exited \(code 1\) before http:\/\/localhost:5173 answered\./);
  assert.match(md, /\*\*Last output of the failed step\*\* \(head start\)\n\n```\nerror when starting dev server:\nError: Port 5173 is already in use\n```/, 'ANSI colors are stripped');
  assert.match(md, /fails the check/);
  // Markdown keeps the URL from linking; the plain-text form (the action's evidence output) is the text as it was.
  assert.equal(plain(evidenceLine(r)), 'head: start failed — The start command exited (code 1) before http://localhost:5173 answered.');
});

// ---------- notes ----------
test('notes: runner drift, skipped checks and a timing-only move are said in one line each', () => {
  const before = report({ metrics: { ...FAST, ...calibrated(20) } }), after = report({ metrics: { ...SLOW, ...calibrated(27) } });
  const notes = section(renderSummary(result(gate(before, after))), 'Notes');
  assert.match(notes, /\*\*Runner drift:\*\* the runner was 35% slower while head was measured \(fixed workload 20 → 27 ms\)\. Timings count only beyond that; render counts are unaffected\./);
  assert.match(notes, /\*\*Visible-behavior check skipped:\*\* before and after have no behavior snapshots/);
  assert.match(notes, /\*\*Same-code check skipped\*\*/);

  const uncalibrated = (m) => { const { calibrationMs, ...rest } = m; return rest; };
  const old = section(renderSummary(result(gate(report({ metrics: uncalibrated(FAST) }), report({ metrics: uncalibrated(SLOW) })))), 'Notes');
  assert.match(old, /\*\*Machine-speed check skipped:\*\*/);

  const inpOnly = gate(report({ metrics: FAST }), report({ metrics: { ...FAST, inpMs: metric([56, 56, 64, 56, 56]) } }));
  assert.equal(inpOnly.verdict, 'no-change');
  assert.match(section(renderSummary(result(inpOnly)), 'Notes'), /\*\*Browser timings only:\*\* INP or long-frame time got worse, render counts and React render time did not/);
});

test('fewer than 4 runs is a note', () => {
  const few = (m) => report({ runs: 3, metrics: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, metric(v.samples.slice(0, 3))])) });
  const r = result(gate(few(FAST), few(SLOW)));
  r.config.runs = 3;
  assert.match(section(renderSummary(r), 'Notes'), /\*\*Few runs:\*\*/);
});

// ---------- lists, links, limits ----------
test('each list shows the top N and names the rest in one line', () => {
  const many = Array.from({ length: 9 }, (_, i) => finding({ component: `Card${i}`, location: `src/Card${i}.jsx:${10 + i}`, impactMs: 100 - i, id: `P${i + 1}` }));
  const verdict = gate(report({ metrics: FAST }), report({ metrics: SLOW }));
  const r = result(verdict, { findingsDiff: diffFindings({ findings: { findings: [] } }, { findings: { findings: many } }) });
  const top3 = section(renderSummary(r, { top: 3 }), 'Introduced by this PR (9)');
  assert.equal((top3.match(/^\| `Card\d` /gm) || []).length, 3);
  assert.match(top3, /…and 6 more: Card3 \(F4\), Card4 \(F4\), Card5 \(F4\), Card6 \(F4\), Card7 \(F4\), Card8 \(F4\)/);
  assert.equal((section(renderSummary(r), 'Introduced by this PR (9)').match(/^\| `Card\d` /gm) || []).length, 5, 'five by default');
});

test('a location is linked to the file at the head commit when the file is in the checkout, and left as text otherwise', () => {
  const root = tmp();
  mkdirSync(join(root, 'apps/web/src'), { recursive: true });
  writeFileSync(join(root, 'apps/web/src/App.jsx'), '');
  const verdict = gate(report({ metrics: FAST }), report({ metrics: SLOW }));
  const lib = finding({ component: 'Grid', location: 'node_modules/grid/index.js:9', id: 'P3' });
  const gone = finding({ component: 'Gone', location: 'src/Gone.jsx:4', id: 'P4' });
  const r = result(verdict, { findingsDiff: diffFindings({ findings: { findings: [] } }, { findings: { findings: [row, lib, gone] } }) });
  r.head = { ...r.head, root, cwd: join(root, 'apps/web') };
  const md = renderSummary(r, { links: { head: 'https://github.com/acme/shop/blob/bbbbbbb2222222' } });
  assert.match(md, /\[`src\/App\.jsx:42`\]\(https:\/\/github\.com\/acme\/shop\/blob\/bbbbbbb2222222\/apps\/web\/src\/App\.jsx#L42\)/);
  assert.match(md, /\| `node_modules\/grid\/index\.js:9` \|/);
  assert.match(md, /\| `src\/Gone\.jsx:4` \|/);
  assert.doesNotMatch(renderSummary(r), /\]\(https:/, 'no links without a repository');
});

test('text from the page cannot break the table or the comment', () => {
  const odd = finding({ component: 'A|B', location: 'src/a|b.jsx:1', props: ['on`Click'], symptom: 'memo-defeated-unstable-props', causes: [{ symptom: 'memo-defeated-unstable-props', fix: 'F1' }], fix: 'F1' });
  const verdict = gate(report({ metrics: FAST }), report({ metrics: SLOW }));
  const md = renderSummary(result(verdict, { findingsDiff: diffFindings({ findings: { findings: [] } }, { findings: { findings: [odd] } }) }));
  const line = md.split('\n').find((l) => l.startsWith('| `A'));
  assert.equal(line.replace(/\\\|/g, '').split('|').length, 7, line); // 5 cells
});

test('the body stays under GitHub\'s comment limit whatever the details hold', () => {
  const verdict = gate(report({ metrics: FAST }), report({ metrics: SLOW }));
  verdict.warnings = Array.from({ length: 8 }, (_, i) => `warning ${i} ${'x'.repeat(400)}`);
  verdict.components = Array.from({ length: 20 }, (_, i) => ({ name: `C${i}`, renders: [1, 2], selfMs: [1, 2] }));
  const r = result(verdict, { outcome: 'error', error: { stage: 'measure', side: 'head', message: 'm'.repeat(5000), logTail: 'l'.repeat(200000) } });
  const md = renderSummary(r);
  assert.ok(md.length < 65536, String(md.length));
  assert.match(md, /<\/details>/);
  assert.match(md, /<sub>render-doctor PR check/);
});

test('the details hold every judged metric, the steps and how it was measured; the run is linked', () => {
  const stepMetrics = (r) => ({ type: { renders: metric([r, r, r]), selfMs: metric([5, 5, 5]), inpMs: metric([40, 40, 40]), loafMs: metric([0, 0, 0]) } });
  const verdict = gate(report({ metrics: FAST, stepMetrics: stepMetrics(22) }), report({ metrics: SLOW, stepMetrics: stepMetrics(4619) }));
  const md = renderSummary(result(verdict), { runUrl: 'https://github.com/acme/shop/actions/runs/42' });
  const details = md.slice(md.indexOf('<details>'), md.indexOf('</details>'));
  assert.match(details, /\| `type` \| 22 → 4,619 \|/);
  assert.match(details, /\| `interactionRenders` \| 28 \| 10,270 \|/);
  assert.match(details, /Base first, then head, back to back on the same runner\./);
  assert.match(md, /\[run and reports\]\(https:\/\/github\.com\/acme\/shop\/actions\/runs\/42\)/);
});

test('CLI: summary.mjs renders a result.json again', () => {
  const dir = tmp();
  const file = writeJson(dir, 'result.json', result(gate(report({ metrics: FAST }), report({ metrics: SLOW }))));
  const r = spawnSync(process.execPath, [join(SCRIPTS, 'ci/summary.mjs'), file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^<!-- render-doctor:pr-check:search -->\n### render-doctor: REGRESSED/);
  assert.equal(spawnSync(process.execPath, [join(SCRIPTS, 'ci/summary.mjs')], { encoding: 'utf8' }).status, 2);
});

// ---------- text from the PR or its page is shown as text ----------
const WJ = '\u2060';
test('md(): escapes markdown, breaks mentions, bare URLs and issue references; plain() undoes all of it', () => {
  assert.equal(escapeMd('[a] <b> !c *d* _e_ `f` ~g~ \\h'), '\\[a\\] \\<b\\> \\!c \\*d\\* \\_e\\_ \\`f\\` \\~g\\~ \\\\h');
  assert.equal(escapeMd('@alice'), `@${WJ}alice`, 'no mention');
  assert.equal(escapeMd('thanks @alice-b and @team/x'), `thanks @${WJ}alice-b and @${WJ}team/x`);
  assert.equal(escapeMd('mail me @ home'), 'mail me @ home', 'a lone @ is left alone');
  assert.equal(escapeMd('https://evil.example'), `https${WJ}://evil.example`);
  assert.equal(escapeMd('www.evil.example'), `www${WJ}.evil.example`);
  assert.equal(escapeMd('#123'), `#${WJ}123`);
  assert.equal(escapeMd('owner/repo#45'), `owner/repo#${WJ}45`);
  assert.equal(escapeMd('#hashtag'), '#hashtag', 'only numbers are references');
  assert.equal(escapeMd(null), '');
  assert.equal(escapeMd(undefined), '');
  const all = 'a [b] <c> !d *e* _f_ `g` ~h~ \\i @alice https://evil.example www.evil.example #123 owner/repo#45 \\*end\\';
  assert.notEqual(escapeMd(all), all);
  assert.equal(plain(escapeMd(all)), all);
});

test('a hostile visible-text difference is shown inert in the comment', () => {
  const verdict = gate({ ...report({ metrics: SLOW }), behavior: seen(DARK) }, { ...report({ metrics: FAST }), behavior: seen(LIGHT) });
  assert.equal(verdict.verdict, 'behavior-changed');
  verdict.behavior.differences[0].message = '<img src=x> @alice [click](https://evil.example) #12';
  const md = renderSummary(result(verdict));
  assert.doesNotMatch(md, /(^|[^\\])<img/m, 'no raw HTML');
  assert.match(md, /\\<img src=x\\>/);
  assert.doesNotMatch(md, /@alice/, 'no mention');
  assert.ok(md.includes(`@${WJ}alice`));
  assert.doesNotMatch(md, /\]\(https:\/\//, 'no link');
  assert.ok(md.includes(`https${WJ}://evil.example`));
  assert.doesNotMatch(md, /#12\b/, 'no issue reference');
  assert.ok(md.includes(`#${WJ}12`));
});

test('the last output of a failed step is fenced so that it cannot close the fence', () => {
  const error = (logTail, message = 'exited') => ({ stage: 'install', side: 'head', message, hint: null, logTail });
  const triple = renderSummary(result(null, { outcome: 'error', error: error('npm ERR!\n```\n## injected heading') }));
  assert.match(triple, /\n````\nnpm ERR!\n```\n## injected heading\n````\n/, 'a fence of 4 backticks around a log with a run of 3');
  const long = renderSummary(result(null, { outcome: 'error', error: error('x\n``````\ny') }));
  assert.match(long, /\n`{7}\nx\n`{6}\ny\n`{7}\n/, 'longer than any run in the text');
  const plainLog = renderSummary(result(null, { outcome: 'error', error: error('just text') }));
  assert.match(plainLog, /\n```\njust text\n```\n/, 'three backticks when the text has none');
});

test('a finding cause keeps its `code` spans and escapes the text around them', () => {
  const verdict = gate(report({ metrics: FAST }), report({ metrics: SLOW }));
  const diff = diffFindings({ findings: { findings: [] } }, { findings: { findings: [finding()] } }, { verdict });
  diff.new[0].cause = 'props `style` and `on_Select` changed, <b>bold</b> @alice *star* https://evil.example';
  const md = renderSummary(result(verdict, { findingsDiff: diff }));
  const line = md.split('\n').find((l) => l.startsWith('| `Stats`'));
  assert.ok(line, md);
  assert.ok(line.includes('props `style` and `on_Select` changed,'), 'spans are untouched: ' + line);
  assert.ok(line.includes(`\\<b\\>bold\\</b\\> @${WJ}alice \\*star\\* https${WJ}://evil.example`), line);
});
