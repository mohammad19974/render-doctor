#!/usr/bin/env node
// Statistical before/after gate.
//   node compare.mjs .render-doctor/before.json .render-doctor/after.json [--min-effect 5] [--alpha 0.05]
//        [--out verdict.json] [--html report.html] [--allow-mismatch] [--trust-timings] [--allow-behavior-change]
// Exit code: 0 = improved with no significant regression and the same visible behavior,
// 1 = no change / regressed / inconclusive / behavior changed / invalid, 2 = usage error.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { mannWhitney, median, mad, round, hodgesLehmann } from './lib/stats.mjs';
import { ensureOutDir } from './lib/gitignore.mjs';
import { servedCheck } from './lib/served.mjs';
import { renderReport, scoreLine } from './lib/render-report.mjs';
import { controlDrift } from './lib/drift.mjs';
import { compareBehavior, describeDifference } from './lib/behavior.mjs';
import { renderHtmlReport } from './lib/html-report.mjs';
import { writeHtml } from './lib/write-html.mjs';
import { stateActivity } from './lib/state-activity.mjs';

const argv = process.argv.slice(2);
const FLAGS = new Set(['--allow-mismatch', '--trust-timings', '--allow-behavior-change']);
const files = argv.filter((a, i) => !a.startsWith('--') && !(argv[i - 1]?.startsWith('--') && !FLAGS.has(argv[i - 1])));
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
if (files.length < 2) { console.error('Usage: node compare.mjs <before.json> <after.json> [--min-effect 5] [--min-timing-effect 10] [--alpha 0.05] [--out verdict.json] [--html report.html] [--allow-mismatch] [--trust-timings] [--allow-behavior-change]'); process.exit(2); }
const load = (f) => {
  let r;
  try { r = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { console.error(`Cannot read report ${f}: ${e.message}`); process.exit(2); }
  if (!r || typeof r !== 'object' || !r.config || !r.metrics || !r.react || !Array.isArray(r.components)) {
    console.error(`${f} is not a measure.mjs report (missing config, metrics, react or components).`); process.exit(2);
  }
  return r;
};
const [before, after] = files.map(load);
const MIN_EFFECT = +opt('--min-effect', 5); // percent, for counts
// Timings need more. Two measurements of identical code, minutes apart on a quiet machine,
// differ by up to 7% in React render time with every run of one apart from the other's
// (docs/decisions.md, ADR-18): below 10% a timing change cannot be told from that.
const MIN_TIMING_EFFECT = Math.max(MIN_EFFECT, +opt('--min-timing-effect', 10));
const ALPHA = +opt('--alpha', 0.05);
const ALLOW_MISMATCH = argv.includes('--allow-mismatch');
// Let browser timings alone (INP, long frames) carry a verdict. Off by default: see the verdict rules below.
const TRUST_TIMINGS = argv.includes('--trust-timings');
// The change is MEANT to alter what the user sees (the user asked for it, or it repairs a visible
// bug such as lost focus). Recorded in the verdict; the Stop hook tells the user.
const ALLOW_BEHAVIOR = argv.includes('--allow-behavior-change');
const outPath = opt('--out', resolve(dirname(files[1]), 'verdict.json'));
const htmlPath = opt('--html', null);
if (argv.includes('--html') && (!htmlPath || htmlPath.startsWith('--') || !/\.html?$/i.test(htmlPath) ||
  [outPath, ...files].some((file) => resolve(file) === resolve(htmlPath)))) {
  console.error('--html needs a separate .html output file.'); process.exit(2);
}
if (!(MIN_EFFECT >= 0) || !(MIN_TIMING_EFFECT >= 0) || !(ALPHA > 0 && ALPHA < 1)) { console.error('--min-effect and --min-timing-effect must be >= 0 and --alpha in (0, 1).'); process.exit(2); }

const warnings = [];
// A before/after comparison is only meaningful under identical conditions.
// Each mismatch makes the verdict INVALID unless --allow-mismatch is given.
const mismatches = [];
const same = (label, a, b) => { if (a !== undefined && b !== undefined && a !== b) mismatches.push(`${label} differs (${a} → ${b})`); };
same('scenario file', before.config.scenario, after.config.scenario);
same('scenario content (the file or a local file it imports; hash)', before.config.scenarioHash, after.config.scenarioHash);
same('dynamicText', JSON.stringify(before.config.dynamicText ?? []), JSON.stringify(after.config.dynamicText ?? []));
same('behavior samples', before.config.behaviorSamples ?? 2, after.config.behaviorSamples ?? 2);
same('CPU throttle', before.config.cpu, after.config.cpu);
same('URL', before.config.url, after.config.url);
same('path', before.config.path, after.config.path);
same('viewport', before.config.viewport, after.config.viewport);
same('React build type', before.react.buildType || '', after.react.buildType || '');
// Frozen API responses (measure.mjs --record-har / --har): both sides replay the same data, or
// both use the live backend. Replayed responses arrive at once, so one of each is not comparable.
same('API replay (HAR)', before.config.har?.hash || 'live backend', after.config.har?.hash || 'live backend');
if (before.environment?.chrome && after.environment?.chrome && before.environment.chrome !== after.environment.chrome)
  warnings.push(`Chrome version differs (${before.environment.chrome} → ${after.environment.chrome}); timings may shift.`);
// Replayed API responses: requests the HAR did not answer went to the live backend (their
// latency is not frozen), and a change in how many were answered means the app's requests changed.
if (before.network || after.network) {
  const net = (r) => r.network || { replayed: 0, live: 0 };
  const b = net(before), a = net(after);
  if (b.live > 0 || a.live > 0)
    warnings.push(`API requests went to the live backend although a HAR was used (before: up to ${b.live}/run, after: up to ${a.live}/run): their latency and data are not frozen, so timings carry backend noise. Record again with --record-har if the app's requests changed.`);
  if (b.replayed !== a.replayed)
    warnings.push(`The number of API requests answered from the HAR differs (${b.replayed} → ${a.replayed} per run): the change added or removed requests. Replayed requests cost no network time, so read timing changes with that in mind.`);
}
if (Math.min(before.config.runs, after.config.runs) < 4)
  warnings.push('Fewer than 4 runs per side: timing metrics cannot reach significance. Use --runs 5+.');
// A run in which React first committed after measure.mjs stopped waiting for it has a late
// hydration inside a scenario step: that step's timings are of the page load, not of the journey.
for (const [side, rep] of [['before', before], ['after', after]]) {
  const late = rep.readiness?.lateRuns, where = (rep.readiness?.lateSteps || []).filter((st) => st !== 'load');
  if (late > 0 && where.length)
    warnings.push(`In ${late} of ${rep.config.runs} runs of ${side}, React first rendered during ${where.map((st) => `"${st}"`).join(', ')} (after measure.mjs's --ready-timeout): the page load is inside that step, so its render counts and timings are not the journey's. Re-measure with a longer --ready-timeout.`);
}
if (mismatches.length)
  warnings.push((ALLOW_MISMATCH ? 'Setup mismatch (allowed by --allow-mismatch): ' : 'Setup mismatch — verdict refused, re-measure with the same setup: ') + mismatches.join('; '));

// Lower is better for every metric we gate on.
// Primary = the user journey (after initial load). Totals incl. mount are secondary.
const PRIMARY = ['interactionSelfMs', 'interactionRenders', 'inpMs', 'interactionLoafMs'];
const SECONDARY = ['reactSelfMs', 'renders', 'avoidableRenders', 'commits', 'cascadeCommits', 'interactionMounts', 'loafBlockingMs', 'scriptMs', 'longTaskMs', 'layoutMs', 'taskMs', 'heapMB'];

// Counts are the same in every run of a fixed scenario; timings and sizes never are, so equal
// timing samples (INP is rounded to 8 ms) are a rounding artifact, not determinism.
const COUNTS = new Set(['interactionRenders', 'renders', 'avoidableRenders', 'commits', 'cascadeCommits', 'interactionMounts']);
// How each metric is produced sets the smallest difference that can be a change. Measured on
// identical code, the plain percentage rule called rounding and threshold effects wins
// (docs/decisions.md, ADR-18).
const INP_STEP_MS = 8; // Event Timing rounds durations to 8 ms: one step can be pure rounding
const LONG_FRAME_MS = 50; // LoAF blocking time counts only the part of a long frame above 50 ms
const BLOCKING_FRAMES = { interactionLoafMs: 'interactionBlockingFrames', loafBlockingMs: 'blockingFrames' };

// Machine drift. Before and after are measured minutes apart, and every timing moves with the
// machine (heat, other processes): on a busy machine identical code measured 16% faster the
// second time, each run apart from the first block's, so no test on the runs can see it. Both
// reports time the same fixed workload (measure.mjs: calibrate). A timing change in the
// direction the machine moved counts only for the part beyond that movement.
const speedOf = (rep) => { const v = rep.metrics.calibrationMs?.median; return Number.isFinite(v) && v > 0 ? v : null; };
const drift = speedOf(before) && speedOf(after) ? speedOf(after) / speedOf(before) - 1 : null; // > 0: after ran on a slower machine
const driftPct = drift === null ? null : round(drift * 100, 1);
// The fixed workload did not move in the cases that fooled the gate on real apps. The second
// witness is in the reports: components that rendered exactly as often before and after did
// the same work, so the change in their render time is drift (lib/drift.mjs).
const control = controlDrift(before.components, after.components);
// Either witness is enough: the larger movement in each direction is what a timing has to beat.
const moves = [drift, control ? control.ratio - 1 : null].filter((x) => x !== null);
const fasterBy = Math.max(0, ...moves.map((x) => -x)), slowerBy = Math.max(0, ...moves);
const isTiming = (k) => k.endsWith('Ms');
const minEffectFor = (k, ma, mb) => (isTiming(k) ? MIN_TIMING_EFFECT + (mb < ma ? fasterBy : slowerBy) * 100 : MIN_EFFECT);

// The run-to-run noise of a difference of medians: ~2 standard errors, estimated from the MAD of
// both sides (σ ≈ 1.483 MAD, SE of a median ≈ 1.253 σ/√n). Used for the render score, which is
// shown and not gated: a score difference inside it is called noise. The gated metrics keep
// INCONCLUSIVE for a visible, untested move instead: more runs can still settle a real change.
function noiseFloor(a, b) {
  const pooled = Math.max(mad(a), mad(b));
  return 2 * 1.253 * 1.483 * pooled * Math.sqrt(1 / a.length + 1 / b.length);
}

function practicalChange(k, ma, mb, deltaPct) {
  const diff = Math.abs(mb - ma);
  const minEffect = minEffectFor(k, ma, mb);
  if (k.endsWith('Ms') && diff < 1) return false;
  if (k === 'inpMs' && diff <= INP_STEP_MS) return false;
  // The JS heap moves with garbage-collection timing: it needs 10% and 1 MB.
  if (k === 'heapMB') return diff >= 1 && Math.abs(deltaPct) >= Math.max(10, minEffect);
  // A small shift in frame time is a large relative shift in blocking time (a 60 ms frame that
  // becomes 3% slower blocks 18% longer), so the minimum effect is taken against the frame time
  // behind the number: blocking time + 50 ms per blocking frame. The difference itself stays in
  // blocking time on purpose: frames that newly cross 50 ms raise the frame count a lot and the
  // blocking time hardly at all, which is the same artifact. New frames that do block show up
  // in the blocking time.
  const fa = before.metrics[BLOCKING_FRAMES[k]]?.median, fb = after.metrics[BLOCKING_FRAMES[k]]?.median;
  if (typeof fa === 'number' && typeof fb === 'number')
    return diff >= (minEffect / 100) * Math.max(ma + LONG_FRAME_MS * fa, mb + LONG_FRAME_MS * fb);
  return Math.abs(deltaPct) >= minEffect;
}

function judge(k) {
  const a = before.metrics[k]?.samples, b = after.metrics[k]?.samples;
  if (!a || !b) return null;
  const ma = median(a), mb = median(b);
  const deltaPct = ma === 0 ? (mb === 0 ? 0 : 100) : ((mb - ma) / ma) * 100;
  // Counts identical in every run need no test, but only with enough runs to call them
  // identical: one or two samples prove nothing.
  const deterministic = COUNTS.has(k) && a.length >= 3 && b.length >= 3 && new Set(a).size === 1 && new Set(b).size === 1;
  const { p } = mannWhitney(a, b);
  const significant = deterministic ? ma !== mb : p < ALPHA;
  const practical = practicalChange(k, ma, mb, deltaPct);
  let status = 'same';
  if (significant && practical) status = mb < ma ? 'better' : 'worse';
  // Visible but not significant: only worth a "~" where it can change the verdict. Secondary
  // metrics (totals, heap) never carry one, so there it is shown as unchanged.
  else if (practical && PRIMARY.includes(k)) status = mb < ma ? 'better?' : 'worse?';
  // Effect sizes: Hodges–Lehmann shift (after − before, in the metric's unit) and
  // Cliff's delta (−1 = every after run is lower than every before run).
  const shift = hodgesLehmann(a, b);
  let gt = 0, lt = 0;
  for (const x of a) for (const y of b) { if (y > x) gt++; else if (y < x) lt++; }
  const cliffs = (gt - lt) / (a.length * b.length);
  return { metric: k, before: round(ma), after: round(mb), deltaPct: round(deltaPct, 1), shift: round(shift), cliffsDelta: round(cliffs, 2), p: round(p, 4), status };
}

const rows = [...PRIMARY, ...SECONDARY].map(judge).filter(Boolean);
const primary = rows.filter((r) => PRIMARY.includes(r.metric));
// What can carry a verdict. Render counts are exact. React render time is measured inside React
// and checked against the unchanged components. INP and long-frame time are browser timings with
// no such control: between two measurements of identical code on real apps they moved 13–32%,
// with every run of one block apart from the other's, so no test on the runs can tell that from
// a change. They confirm a verdict; alone they give INCONCLUSIVE, unless --trust-timings.
const BROWSER = new Set(['inpMs', 'interactionLoafMs', 'scriptMs', 'loafBlockingMs']);
const better = primary.filter((r) => r.status === 'better');
const carried = better.filter((r) => !BROWSER.has(r.metric));
// More renders are not a regression by themselves: a pull request that adds a feature adds the
// renders that show it. They pass when all of the rise is needed renders: the journey's avoidable
// renders (the render report's buckets: parent, unstable props or context, equal state, remount)
// did not rise at all, and its judged renders rose with the count, so the new renders are not
// ones whose cause could not be judged; for the whole-run count, the rise is also in the journey
// (a load that renders more is not judged here). Each "rise" may differ by the gate's own effect
// size. React render time is judged on its own. Reports without these counts (older measure.mjs)
// are judged on the count alone, as before.
const waste = rows.find((r) => r.metric === 'avoidableRenders');
const journey = rows.find((r) => r.metric === 'interactionRenders');
const medianOf = (rep, k) => (rep.metrics?.[k]?.samples?.length ? median(rep.metrics[k].samples) : null);
const judgedBefore = medianOf(before, 'judgedRenders'), judgedAfter = medianOf(after, 'judgedRenders');
const neededRenders = (r) => {
  if (!waste || judgedBefore == null || judgedAfter == null || waste.after > waste.before) return false;
  const rise = r.after - r.before, slack = Math.max(1, (r.before * MIN_EFFECT) / 100);
  if (rise - (judgedAfter - judgedBefore) > slack) return false; // renders that could not be judged
  if (r.metric === 'interactionRenders') return true;
  return r.metric === 'renders' && !!journey && rise - Math.max(0, journey.after - journey.before) <= slack;
};
// Regressions count on primary metrics, total React/script time and avoidable renders.
const worse = rows.filter((r) => r.status === 'worse' && !neededRenders(r) && [...PRIMARY, 'reactSelfMs', 'renders', 'avoidableRenders', 'scriptMs', 'loafBlockingMs'].includes(r.metric));
const carriedWorse = worse.filter((r) => !BROWSER.has(r.metric));
for (const r of rows.filter((x) => x.status === 'worse' && neededRenders(x))) {
  r.needed = true; // verdict.json: a rise in needed renders, not counted as a regression
  warnings.push(`${r.metric} rose (${r.before} → ${r.after} per run) but the avoidable renders did not (${waste.before} → ${waste.after}) and the rise is in renders judged needed: more UI, not waste, so it is not a regression by itself. React render time is judged on its own.`);
}

// Component-level deltas (matched by name; sites can move after edits).
const byName = (rep) => {
  const m = {};
  for (const c of rep.components) {
    const x = (m[c.name] ||= { renders: 0, selfMs: 0 });
    x.renders += c.renders; x.selfMs += c.selfMs;
  }
  return m;
};
const cb = byName(before), ca = byName(after);
const compDeltas = [...new Set([...Object.keys(cb), ...Object.keys(ca)])].map((n) => ({
  name: n,
  renders: [cb[n]?.renders || 0, ca[n]?.renders || 0],
  selfMs: [round(cb[n]?.selfMs || 0), round(ca[n]?.selfMs || 0)],
})).filter((d) => d.renders[0] !== d.renders[1] || Math.abs(d.selfMs[0] - d.selfMs[1]) > 1)
  .sort((x, y) => (y.selfMs[0] - y.selfMs[1]) - (x.selfMs[0] - x.selfMs[1]));

// Per-step view (which part of the journey changed).
const stepRows = [];
for (const st of Object.keys(after.stepMetrics || {})) {
  const a = before.stepMetrics?.[st], b = after.stepMetrics[st];
  if (!a) continue;
  stepRows.push({ step: st, selfMs: [a.selfMs.median, b.selfMs.median], renders: [a.renders.median, b.renders.median], inpMs: [a.inpMs.median, b.inpMs.median] });
}

const pageErrors = [...(before.pageErrors || []).map((e) => 'before: ' + e), ...(after.pageErrors || []).map((e) => 'after: ' + e)];
if (pageErrors.length) warnings.push('Page errors in a report — verdict refused. Fix or re-measure: ' + pageErrors.slice(0, 2).join(' || '));
// A measurement that recorded nothing is broken, not fast: -100% would otherwise read as a win.
const broken = [];
for (const [side, rep] of [['before', before], ['after', after]])
  if (!(rep.metrics.commits?.median > 0)) broken.push(`${side} recorded no React commits (collector not loaded, wrong URL, or the app did not render)`);
// No journey renders after the change is a real (best possible) result when the scenario still
// drove the page, e.g. hover state moved to CSS. Without recorded user input it is broken.
if (before.metrics.interactionRenders?.median > 0 && after.metrics.interactionRenders?.median === 0) {
  if (after.metrics.interactionInputs?.median > 0)
    warnings.push('after recorded no React renders during the journey although user input was recorded: check the UI still responds (the change should have moved this work out of React).');
  else broken.push('after recorded no React renders and no user input during the journey while before had renders (did the scenario reach the same UI? check for an error screen or a changed selector)');
}
// The after run must have executed different code. Equal hashes mean every document, script and
// stylesheet the browser received was byte-identical: the edit never reached the page (the dev
// server missed the file change, the wrong server was measured, or the change was reverted).
// Judging that would be judging noise, and NO-CHANGE would get a correct fix reverted.
// A hash is only known when measure.mjs could read every served file (and ran a warm-up).
const codeHash = (rep) => (typeof rep.served?.hash === 'string' && rep.served.hash ? rep.served.hash : null);
const sameCode = servedCheck(before.served, after.served);
const sameCodeCheck = sameCode.check;
if (sameCodeCheck === 'identical') {
  const what = `after ran identical code to before (${sameCode.message}, in the warm-up runs)`;
  if (ALLOW_MISMATCH) warnings.push(`${what}: this compares the noise of two measurements, not a change (allowed by --allow-mismatch).`);
  else broken.push(`${what}: the edit did not reach the browser. Check that the dev server picked up the change (its log shows the reload), wait for it, and re-measure. If the change is deliberately outside the code the page loads (a backend or data change), compare with --allow-mismatch`);
}
if (broken.length) warnings.push('Broken measurement — verdict refused: ' + broken.join('; '));
// INCONCLUSIVE = a primary metric moved by more than --min-effect but not significantly:
// the honest answer is "measure more", not "no change". A significant win on one primary
// metric does not outweigh a visible, untested loss on another (e.g. fewer renders, worse INP).
const unsure = primary.filter((r) => r.status === 'better?' || (r.status === 'worse?' && !neededRenders(r)));
const possibleLoss = primary.some((r) => r.status === 'worse?' && !neededRenders(r));
const wins = TRUST_TIMINGS ? better : carried, losses = TRUST_TIMINGS ? worse : carriedWorse;
const timingOnlyWin = better.length > 0 && !carried.length, timingOnlyLoss = worse.length > 0 && !carriedWorse.length;
// INCONCLUSIVE means "more runs can settle this". A visible move of a metric that can carry the
// verdict qualifies. Browser timings cannot carry one alone however many runs are added, so when
// only they moved the verdict is NO-CHANGE (with what to do for a timing-only fix, F8–F10):
// identical code then gives the same verdict every time instead of INCONCLUSIVE or NO-CHANGE.
const carryingUnsure = TRUST_TIMINGS ? unsure : unsure.filter((r) => !BROWSER.has(r.metric));
// A browser timing that moved far beyond what identical code shows (13–32%, ADR-18) is not noise:
// long frames that appeared or vanished, INP that halved. It still cannot carry the verdict, but
// it is worth a careful re-measurement, not a NO-CHANGE.
const BROWSER_NOISE_PCT = 50;
// Significant or not: with three runs a side even +190% INP cannot reach significance.
const bigTiming = TRUST_TIMINGS ? [] : rows.filter((r) => BROWSER.has(r.metric) && r.status !== 'same'
  && Math.abs(r.deltaPct) >= BROWSER_NOISE_PCT + 100 * (r.deltaPct < 0 ? fasterBy : slowerBy));
const bigLoss = bigTiming.filter((r) => r.deltaPct > 0), bigWin = bigTiming.filter((r) => r.deltaPct < 0);
const invalid = pageErrors.length || broken.length || (mismatches.length && !ALLOW_MISMATCH);
// What the numbers alone say.
const perfVerdict = invalid ? 'invalid'
  : losses.length ? 'regressed'
    : wins.length ? (worse.length || possibleLoss ? 'inconclusive' : 'improved') // a win next to a visible loss
      : carryingUnsure.length || bigTiming.length ? 'inconclusive' : 'no-change';
// Faster by showing something else is not a fix. Both reports hold what the user sees at the end
// of every step (lib/behavior.mjs); a difference there outranks every number. It is a verdict of
// its own and not INVALID: measuring again cannot repair it, only changing the code can. An
// invalid comparison stays invalid, because an error screen or another scenario differs visibly too.
const behavior = { ...compareBehavior(before.behavior, after.behavior), allowed: ALLOW_BEHAVIOR };
const behaviorChanged = behavior.status === 'changed';
const behaviorLines = behavior.differences.map(describeDifference);
const uncertainWin = behavior.uncertain.length > 0 && perfVerdict === 'improved';
const verdict = !invalid && behaviorChanged && !ALLOW_BEHAVIOR ? 'behavior-changed'
  : uncertainWin ? 'inconclusive' : perfVerdict;
if (behaviorChanged && ALLOW_BEHAVIOR)
  warnings.push(`The visible output changed (allowed by --allow-behavior-change): ${behaviorLines.slice(0, 3).join(' | ')}${behaviorLines.length > 3 ? ` | and ${behaviorLines.length - 3} more` : ''}. Tell the user what changed.`);
for (const g of behavior.ignored)
  warnings.push(`Visible-behavior check, after ${g.step}: ${g.count} ${g.what}${g.count === 1 ? '' : 's'} differed between runs of the SAME code on both sides (${g.example}) and ${g.count === 1 ? 'was' : 'were'} left out.`);
if (behavior.maskedSteps.length) warnings.push(`Scenario dynamicText masked text in: ${behavior.maskedSteps.join(', ')}. Its presence and styles were still checked.`);
for (const note of behavior.notes) warnings.push(`Visible-behavior check, ${note}`);
// What the verdict rests on, strongest first.
const evidence = verdict !== 'improved' && verdict !== 'regressed' ? null
  : (verdict === 'improved' ? wins : losses).some((r) => COUNTS.has(r.metric)) ? 'render-count'
    : (verdict === 'improved' ? wins : losses).some((r) => !BROWSER.has(r.metric)) ? 'react-render-time' : 'browser-timings';
if (perfVerdict === 'inconclusive' && unsure.length)
  warnings.push(`Visible but not significant change on ${unsure.map((r) => r.metric).join(', ')}. Re-measure BOTH sides with --runs 10 before deciding.`);
if (perfVerdict === 'inconclusive' || verdict === 'no-change') {
  // A loss beyond the noise outweighs any timing win next to it, so it decides the wording.
  const gotWorse = worse.some((r) => BROWSER.has(r.metric)) || bigLoss.length > 0;
  if (!TRUST_TIMINGS && (timingOnlyWin || gotWorse)) {
    const listed = gotWorse ? [...new Set([...worse.filter((r) => BROWSER.has(r.metric)), ...bigLoss])] : better;
    const which = listed.map((r) => r.metric).join(', ');
    const pctOf = (r) => `${r.metric} ${r.deltaPct > 0 ? '+' : ''}${r.deltaPct}%`;
    const big = bigLoss.length ? ` ${bigLoss.map(pctOf).join(', ')} is beyond that noise: likely a real regression — revert unless a back-to-back measurement clears it.`
      : bigWin.length ? ` ${bigWin.map(pctOf).join(', ')} is beyond that noise: likely a real improvement.` : '';
    warnings.push(`Only browser timings got ${gotWorse ? 'worse' : 'better'} (${which}): render counts and React render time did not ${gotWorse ? 'get worse' : 'improve'}. Browser timings moved 13–32% between two measurements of IDENTICAL code on real apps, so alone they prove nothing.${big} `
      + (!gotWorse ? 'If the fix is meant to change only these (a transition, layout or long-task fix: F8–F10), measure before and after back to back on an idle machine, check that the machine-speed lines below show no drift, and run compare.mjs again with --trust-timings; say in your report that the evidence is timing only.'
        : 'Re-measure both sides back to back on an idle machine; use --trust-timings to have them judged.'));
  }
}
// The collector's own work runs inside React's commit, so it is part of scriptMs, INP and LoAF
// (not of React render time or render counts) and shrinks when a fix removes renders. Reported,
// not judged, so those three deltas can be read with it in mind.
const slower = driftPct > 0 ? 'slower' : 'faster';
if (control && Math.abs(control.pct) >= 10)
  warnings.push(`${control.components} components that rendered exactly as often before and after took ${Math.abs(control.pct)}% ${control.pct > 0 ? 'more' : 'less'} render time in after: the measurement conditions changed (machine load, or React's element-stack limit in busy commits). Timing changes in that direction only count beyond it; render counts are unaffected.`);
if (driftPct !== null && Math.abs(driftPct) >= 10)
  warnings.push(`The machine ran ${Math.abs(driftPct)}% ${slower} during the after measurement (fixed workload ${round(speedOf(before))} → ${round(speedOf(after))} ms). Timing changes in that direction only count beyond it; render counts are unaffected. For a cleaner timing comparison, re-measure both sides back to back on an idle machine.`);
const machineDrift = driftPct === null ? null : { before: round(speedOf(before)), after: round(speedOf(after)), pct: driftPct };
const overheadOf = (rep) => rep.metrics.collectorOverheadMs?.median;
const overhead = Number.isFinite(overheadOf(before)) && Number.isFinite(overheadOf(after))
  ? { before: round(overheadOf(before)), after: round(overheadOf(after)) } : null;
// Render score (share of interaction renders that were needed): shown, not judged. The gate
// judges the render count itself.
const rrBefore = renderReport(before), rrAfter = renderReport(after);
const side = (rr) => ({ score: rr.score, label: rr.label, renders: rr.renders, avoidable: rr.avoidable, perRun: rr.perRun });
// Whether the score difference beats its own run-to-run spread (per-run scores, newer reports).
// Higher is better here. A difference inside the noise is "noise", never a change.
function scoreChange() {
  const finite = (xs) => (Array.isArray(xs) ? xs.filter(Number.isFinite) : []);
  const a = finite(before.metrics.renderScore?.samples), b = finite(after.metrics.renderScore?.samples);
  if (a.length < 3 || b.length < 3) return null;
  const diff = rrAfter.score - rrBefore.score;
  const same = new Set(a).size === 1 && new Set(b).size === 1;
  const p = same ? (diff ? 0 : 1) : mannWhitney(a, b).p;
  if (Math.abs(diff) < Math.max(3, noiseFloor(a, b)) || p >= ALPHA) return { diff, p: round(p, 4), status: 'noise' };
  return { diff, p: round(p, 4), status: diff > 0 ? 'better' : 'worse' };
}
const renderScore = rrBefore && rrAfter ? { before: side(rrBefore), after: side(rrAfter), change: scoreChange() } : null;
const out = { verdict, perfVerdict, before: resolve(files[0]), after: resolve(files[1]), minEffectPct: MIN_EFFECT, minTimingEffectPct: MIN_TIMING_EFFECT, alpha: ALPHA,
  // The source code the after report measured (lib/code-state.mjs): the Stop hook compares it
  // with the code at the end, so an edit the hooks could not see still voids the proof.
  codeState: after.codeState || null,
  // Observations only: a request, failure or rollback can be the point of the scenario.
  stateActivity: { before: stateActivity(before), after: stateActivity(after) },
  mismatches, broken, warnings, evidence, behavior, trustTimings: TRUST_TIMINGS, sameCodeCheck, sameCodeReason: sameCode.reason, machineDrift, controlDrift: control, renderScore, metrics: rows, collectorOverheadMs: overhead, steps: stepRows, components: compDeltas.slice(0, 20), createdAt: new Date().toISOString() };
if (htmlPath) {
  try {
    writeHtml(htmlPath, renderHtmlReport(out));
  } catch (e) {
    console.error(`Cannot write --html ${htmlPath}: ${e.message}`);
    process.exit(2);
  }
}
ensureOutDir(resolve(outPath));
writeFileSync(outPath, JSON.stringify(out, null, 1));

const icon = { better: '✅', worse: '❌', same: '·', 'better?': '~', 'worse?': '~' };
console.log(`VERDICT: ${verdict.toUpperCase()}   (→ ${outPath})`);
if (htmlPath) console.log(`HTML report: ${htmlPath}`);
if (verdict === 'behavior-changed') {
  console.log(`The change alters what the user sees (the numbers alone would read ${perfVerdict.toUpperCase()}). Captured at the end of each step, in the runs that are not measured:`);
  for (const line of behaviorLines.slice(0, 12)) console.log(`  ✗ ${line}`);
  if (behaviorLines.length > 12) console.log(`  … and ${behaviorLines.length - 12} more (verdict.json: behavior.differences)`);
  console.log('Make the change keep the visible output (the step and the texts above say where), or revert it; then re-measure. Only when the visible change is what the user asked for: run compare.mjs again with --allow-behavior-change and tell the user what changed.');
}
if (verdict === 'no-change') console.log(`No carrying metric moved enough: render counts need ${MIN_EFFECT}%, React render time ${MIN_TIMING_EFFECT}% beyond the drift below. A ✅ on another row (commits, cascades, heap…) does not carry a verdict.`);
if (evidence) console.log(`Evidence: ${{ 'render-count': 'render count (counted, not timed: the same code gives the same count within a few renders)', 'react-render-time': `React render time${control ? `, checked against ${control.components} unchanged components` : ' (no unchanged components to check it against)'}`,
  'browser-timings': 'browser timings only (--trust-timings): not confirmed by render counts or React render time' }[evidence]}`);
for (const r of rows) console.log(`  ${r.needed ? '+' : icon[r.status]} ${r.metric.padEnd(18)} ${String(r.before).padStart(9)} → ${String(r.after).padEnd(9)} ${r.deltaPct > 0 ? '+' : ''}${r.deltaPct}%  shift=${r.shift > 0 ? '+' : ''}${r.shift}  p=${r.p}  ${r.needed ? 'more, all needed' : r.status}`);
if (renderScore) {
  const ch = renderScore.change;
  const note = !ch ? '' : ch.status === 'noise' ? ' — within the run-to-run spread: not a change' : ` — ${ch.status} (${ch.diff > 0 ? '+' : ''}${ch.diff} points beyond the spread, p=${ch.p})`;
  console.log(`Render score: ${scoreLine(rrBefore)} → ${scoreLine(rrAfter)}${note}  (avoidable renders/run: ${rrBefore.avoidable} of ${rrBefore.renders} → ${rrAfter.avoidable} of ${rrAfter.renders}; shown, not judged)`);
}
if (overhead) console.log(`Collector overhead: ${overhead.before} → ${overhead.after} ms/run (inside scriptMs, inpMs and the LoAF metrics; not in React render time or render counts).`);
if (machineDrift) console.log(Math.abs(driftPct) < 0.5
  ? `Machine speed: the same during both measurements (fixed workload ${machineDrift.before} → ${machineDrift.after} ms).`
  : `Machine speed: after ran ${Math.abs(driftPct)}% ${slower} than before (fixed workload ${machineDrift.before} → ${machineDrift.after} ms); a timing that got ${driftPct > 0 ? 'worse' : 'better'} counts only beyond ${round(MIN_TIMING_EFFECT + Math.abs(driftPct), 1)}%.`);
else console.log('Machine-speed check skipped: it needs a calibration in both reports (older report). Timings were compared as measured.');
console.log(control
  ? `Unchanged components: ${control.components} components with the same render count took ${Math.abs(control.pct) < 0.5 ? 'the same render time' : `${Math.abs(control.pct)}% ${control.pct > 0 ? 'more' : 'less'} render time`} in after${Math.abs(control.pct) < 0.5 ? '' : ' (drift, not the change); timings are judged beyond it'}.`
  : 'Unchanged components: fewer than 5 components rendered equally often on both sides, so render time has no internal control.');
console.log(behavior.status === 'skipped' ? `Visible-behavior check skipped: ${behavior.reason}. Nothing checked that the page still shows the same; verify the changed UI yourself.`
  : behavior.status === 'uncertain' ? 'Visible behavior: UNCERTAIN. The snapshots do not prove the page stayed the same.'
  : behavior.status === 'same' ? `Visible behavior: the same at the end of ${behavior.checkedSteps === behavior.steps ? `all ${behavior.steps}` : `${behavior.checkedSteps} of ${behavior.steps}`} steps (visible text and its styles, form state, focus, URL; ${behavior.samples.before} and ${behavior.samples.after} snapshots).`
    : `Visible behavior: CHANGED at the end of ${[...new Set(behavior.differences.map((d) => d.step))].map((st) => `"${st}"`).join(', ')}${ALLOW_BEHAVIOR ? ' (allowed by --allow-behavior-change)' : ''}.`);
if (behavior.uncertain.length) {
  for (const item of behavior.uncertain.slice(0, 8)) console.log(`  ? ${describeDifference(item)}`);
  if (behavior.uncertain.length > 8) console.log(`  … and ${behavior.uncertain.length - 8} more (verdict.json: behavior.uncertain)`);
  console.log('Resolve incomplete snapshots or unstable results first. Assert the expected result with check.text or check.visible, replay changing data with --har or mark unrelated live clocks with dynamicText, then measure both sides again.');
}
if (sameCodeCheck === 'skipped') {
  console.log(`Same-code check skipped: ${sameCode.message}. Make sure the dev server reloaded your edit before trusting this verdict.`);
}
if (stepRows.length) {
  console.log('Per step (renders | React ms | INP ms, before → after):');
  for (const r of stepRows) console.log(`  ${r.step.padEnd(18)} ${r.renders[0]} → ${r.renders[1]} | ${r.selfMs[0]} → ${r.selfMs[1]} | ${r.inpMs[0]} → ${r.inpMs[1]}`);
}
if (compDeltas.length) {
  console.log('Components (renders, selfMs before → after):');
  for (const d of compDeltas.slice(0, 8)) console.log(`  ${d.name.padEnd(24)} ${d.renders[0]} → ${d.renders[1]}   ${d.selfMs[0]} → ${d.selfMs[1]}ms`);
}
let comb = 1; { const n1 = before.config.runs, n2 = after.config.runs; for (let i = 1; i <= n1; i++) comb = comb * (n2 + i) / i; }
const minP = round(2 / comb, 4);
console.log(`(p = two-sided Mann–Whitney U; with ${before.config.runs} vs ${after.config.runs} runs the smallest possible p is ~${minP} — identical p values are expected. shift = Hodges–Lehmann estimate of after − before. "~" = visible change, not significant: rerun with more --runs before trusting it.)`);
if (warnings.length) console.log('WARNINGS:\n' + warnings.map((w) => '  ! ' + w).join('\n'));
process.exit(verdict === 'improved' ? 0 : 1);
