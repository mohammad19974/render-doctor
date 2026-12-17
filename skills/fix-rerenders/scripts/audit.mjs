#!/usr/bin/env node
// Run the existing tools against an already running app. All user paths are relative to the caller.
import { spawnSync } from 'node:child_process';
import { rmSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ensureOutDir } from './lib/gitignore.mjs';

const usage = `Usage: node audit.mjs --url URL [--scenario file.mjs] [--out-dir DIR] [--baseline before.json]
  --scenario defaults to .render-doctor/scenario.mjs (must exist).
  Writes report.json, findings.json and report.html to DIR (default: .render-doctor/audit).
  With --baseline, writes after.json instead of report.json and includes the comparison (verdict.json).
  Keep these outputs private: they can contain visible page data.
  [--runs 5] [--cpu 4] [--chrome PATH] [--storage-state FILE] [--app-dir DIR]
  [--har FILE | --record-har FILE] [--profile] [--behavior-samples N]`;
const forwarded = ['runs', 'cpu', 'chrome', 'storage-state', 'app-dir', 'har', 'record-har', 'behavior-samples'];
const strings = ['url', 'scenario', 'out-dir', 'baseline', ...forwarded];

function run(script, args) {
  const file = fileURLToPath(new URL(script, import.meta.url));
  const { error, status, signal } = spawnSync(process.execPath, [file, ...args], { stdio: 'inherit' });
  if (error) throw error;
  if (signal) {
    console.error(`${script} stopped by ${signal}`);
    return 128 + constants.signals[signal];
  }
  return status;
}

// Check existing files by identity as well as spelling: an output could be a link to the baseline.
function fileKey(file) {
  const path = resolve(file);
  const stat = statSync(path, { throwIfNoEntry: false, bigint: true });
  return stat ? `${stat.dev}:${stat.ino}` : path;
}

function audit() {
  const { values: args } = parseArgs({ options: {
    ...Object.fromEntries(strings.map((key) => [key, { type: 'string' }])),
    profile: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (args.help) { console.log(usage); return 0; }
  for (const key of strings) {
    if (args[key] != null && !args[key].trim()) throw new Error(`--${key} needs a value.`);
  }
  if (!URL.canParse(args.url) || !['http:', 'https:'].includes(new URL(args.url).protocol))
    throw new Error('Provide --url for a running app, e.g. http://localhost:5173.');
  for (const key of ['runs', 'cpu', 'behavior-samples']) {
    const n = Number(args[key]);
    const minimum = key === 'behavior-samples' ? 2 : 1;
    if (args[key] && (!Number.isFinite(n) || n < minimum || (key !== 'cpu' && !Number.isSafeInteger(n))))
      throw new Error(`Invalid --${key} value: ${args[key]}`);
  }
  if (args.har && args['record-har']) throw new Error('Use --har or --record-har, not both.');

  const scenario = resolve(args.scenario ?? '.render-doctor/scenario.mjs');
  const baseline = args.baseline && resolve(args.baseline);
  for (const [key, file] of Object.entries({ scenario, baseline })) {
    if (file && !statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`--${key} requires an existing file: ${file}`);
  }
  const dir = resolve(args['out-dir'] ?? '.render-doctor/audit');
  const report = join(dir, baseline ? 'after.json' : 'report.json'), findings = join(dir, 'findings.json');
  const html = join(dir, 'report.html'), verdict = join(dir, 'verdict.json');
  const occupied = new Map();
  for (const [key, file] of Object.entries({ scenario, baseline, chrome: args.chrome, har: args.har, 'storage-state': args['storage-state'] })) {
    if (file) occupied.set(fileKey(file), `--${key}`);
  }
  for (const file of [report, findings, html, verdict, args['record-har']].filter(Boolean)) {
    const key = fileKey(file);
    if (occupied.has(key)) throw new Error(`Output ${file} conflicts with ${occupied.get(key)}. Choose a different --out-dir or file.`);
    occupied.set(key, file);
  }

  ensureOutDir(dir); // Make .render-doctor ignore its artifacts even when audit is the first command.
  ensureOutDir(report);
  const measure = ['--url', args.url, '--scenario', scenario, '--out', report];
  for (const key of forwarded) if (args[key]) measure.push(`--${key}`, args[key]);
  if (args.profile) measure.push('--profile');
  if (baseline) measure.push('--expect-diff', baseline);
  const diagnose = [report, '--out', findings];
  if (args['app-dir']) diagnose.push('--app-dir', args['app-dir']);

  // report.mjs reads the directory. Even a findings-only run must never pick up a stale verdict.
  for (const file of [verdict, html, findings]) rmSync(file, { force: true });
  const status = run('measure.mjs', measure) || run('diagnose.mjs', diagnose);
  if (status) return status;
  if (!statSync(findings, { throwIfNoEntry: false })?.isFile()) throw new Error(`diagnose.mjs did not write ${findings}.`);
  const gate = baseline ? run('compare.mjs', [baseline, report, '--out', verdict]) : 0;
  if (gate !== 0 && gate !== 1) return gate;
  // Exit 1 is a completed non-win only when the gate actually produced a verdict.
  if (baseline && !statSync(verdict, { throwIfNoEntry: false })?.isFile()) throw new Error(`compare.mjs did not write ${verdict}.`);
  return run('report.mjs', [dir, '--out', html]) || gate;
}

try { process.exitCode = audit(); }
catch (error) { console.error(`audit: ${error.message}\n${usage}`); process.exitCode = 2; }
