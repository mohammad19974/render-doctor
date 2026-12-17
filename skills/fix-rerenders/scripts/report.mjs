#!/usr/bin/env node
// Present existing decisions and diagnoses. Never re-run or combine the statistical gates.
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, win32 } from 'node:path';
import { parseArgs } from 'node:util';
import { renderDashboard } from './lib/html-report.mjs';
import { writeHtml } from './lib/write-html.mjs';

const usage = `Usage: node report.mjs [--out .render-doctor/report.html] [--label NAME ...] <path...>
  Supply compare.mjs verdicts, diagnose.mjs findings, or audit directories containing either or both.
  Findings matching a verdict's before or after report are attached to it; others stand alone.
  Cases follow input order, skipping attached findings. Give one --label per case or none.
  Keep the HTML private: it can contain visible page data.`;
const results = new Set(['improved', 'no-change', 'regressed', 'inconclusive', 'behavior-changed', 'invalid']);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const rows = (v) => Array.isArray(v) && v.every(object);
const optionalRows = (...tables) => tables.every((table) => table == null || rows(table));
const activity = (list) => list == null || (rows(list) && list.every((r) =>
  typeof r.step === 'string' && rows(r.readers) && (r.api == null || object(r.api))));
// The engine writes absolute paths. Accept reports from Windows and POSIX; only compare the strings.
const source = (v) => typeof v === 'string' && win32.isAbsolute(v);

function isVerdict(v) {
  return results.has(v?.verdict) && source(v.before) && source(v.after) &&
    (v.stateActivity == null || (object(v.stateActivity) && activity(v.stateActivity.before) && activity(v.stateActivity.after))) &&
    rows(v.metrics) && v.metrics.every((m) => typeof m.metric === 'string' && Number.isFinite(m.before) && Number.isFinite(m.after)) &&
    optionalRows(v.steps, v.components, v.behavior?.differences, v.behavior?.uncertain);
}

function isDiagnosis(d) {
  const rr = d?.renderReport;
  return source(d?.source) && rows(d.findings) && activity(d.stateActivity) && (d.headline == null || object(d.headline)) &&
    (rr == null || (object(rr) && optionalRows(rr.components, rr.causes, rr.bySteps)));
}

function read(path, output, expected) {
  const stat = expected ? lstatSync(path, { bigint: true, throwIfNoEntry: false }) : statSync(path, { bigint: true });
  if (!stat) return {}; // optional directory entry
  if (!expected && stat.isDirectory()) {
    const { verdict } = read(join(path, 'verdict.json'), output, 'verdict');
    const { diagnosis } = read(join(path, 'findings.json'), output, 'findings');
    if (!verdict && !diagnosis) throw new Error(`${path} contains neither verdict.json nor findings.json.`);
    return { path, verdict, diagnosis };
  }
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${path}`);
  if (output && output.dev === stat.dev && output.ino === stat.ino) throw new Error(`--out conflicts with input ${path}.`);
  let data;
  try { data = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { throw new Error(`Cannot read ${path}: ${error.message}`); }
  if (data?.warnings != null && !(Array.isArray(data.warnings) && data.warnings.every((w) => typeof w === 'string')))
    throw new Error(`${path}: expected warnings to be an array of strings.`);
  if (expected !== 'findings' && isVerdict(data)) return { path, verdict: data };
  if (expected !== 'verdict' && isDiagnosis(data)) return { path, diagnosis: data };
  throw new Error(`${path}: expected a compare.mjs verdict or diagnose.mjs findings. Run diagnose.mjs on raw measurements first.`);
}

// A path can be reused on a later run. Cross-check shared values, except for step-only diagnoses.
function stale(d, verdict, side) {
  if (d.step) return false;
  const score = verdict.renderScore?.[side]?.score;
  if (Number.isFinite(score) && Number.isFinite(d.renderReport?.score) && score !== d.renderReport.score) return true;
  return verdict.metrics.some((m) => Number.isFinite(d.headline?.[m.metric]) && d.headline[m.metric] !== m[side]);
}

function pair(inputs) {
  const comparisons = inputs.filter((item) => item.verdict);
  for (const item of inputs) {
    const d = item.diagnosis;
    if (!d) continue;
    let paired = false, mismatch = null;
    // Keep a directory's own pair together even when copied audits reuse the same source paths.
    for (const target of item.verdict ? [item] : comparisons) {
      for (const side of ['before', 'after']) {
        if (target.verdict[side] !== d.source) continue;
        if (stale(d, target.verdict, side)) {
          mismatch = `${item.path}: stale findings do not match ${side} metrics in ${target.path}.`;
          continue; // A later archived verdict may have reused the same measurement path.
        }
        if (target[side]) throw new Error(`Multiple findings match ${side} in ${target.path}. Supply only one diagnosis per side.`);
        target[side] = d;
        paired = true;
      }
    }
    if (!paired && mismatch) throw new Error(mismatch);
    if (!paired && item.verdict) throw new Error(`${item.path}: findings.json source does not match verdict.json before or after.`);
    if (!paired) item.after = d;
  }
  return inputs.filter((item) => item.verdict || item.after);
}

function report() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    out: { type: 'string', default: '.render-doctor/report.html' },
    label: { type: 'string', multiple: true }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(usage); return; }
  if (!positionals.length) throw new Error('Supply at least one input path.');
  if (!/\.html?$/i.test(values.out)) throw new Error('--out needs a separate .html file.');
  const output = statSync(resolve(values.out), { bigint: true, throwIfNoEntry: false });
  const inputs = pair(positionals.map((path) => read(path, output)));
  const labels = values.label;
  if (labels && (labels.length !== inputs.length || labels.some((label) => !label.trim())))
    throw new Error(`Provide one non-empty --label per case (${inputs.length}) or none.`);
  const cases = inputs.map(({ verdict, before, after }, i) => ({ label: labels?.[i] ?? `Case ${i + 1}`, verdict, before, after }));
  try { writeHtml(values.out, renderDashboard(cases)); }
  catch (error) { throw new Error(`Cannot write --out ${values.out}: ${error.message}`); }
  console.log(`HTML report: ${values.out}`);
}

try { report(); }
catch (error) { console.error(`report: ${error.message}\n${usage}`); process.exitCode = 2; }
