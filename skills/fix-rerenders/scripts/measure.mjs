#!/usr/bin/env node
// Measure a running React app with real runtime data.
//
//   node measure.mjs --url http://localhost:5173 --scenario scenarios/editor.mjs \
//        --runs 5 --cpu 4 --out .render-doctor/before.json
//
// Runs the scenario N times in fresh browser contexts, with the bippy-based
// collector injected before React loads, CPU throttling via CDP, and browser
// observers for INP (Event Timing) and Long Animation Frames. Prints a compact
// summary to stdout and writes the full aggregated report to --out.
//
// Runs that are not measured: the warm-up (it also fingerprints the served code, records the API
// with --record-har and takes the first behavior snapshots), one extra run for the second behavior
// snapshots (lib/behavior.mjs), and one each for --profile and --trace. Nothing that costs time
// in the page is ever added to a measured run.
import { chmodSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cpus, homedir, platform, release, tmpdir } from 'node:os';
import { median, mad, round } from './lib/stats.mjs';
import { ensureOutDir } from './lib/gitignore.mjs';
import { inferAppDir } from './lib/paths.mjs';
import { renderReport, scoreLine, runScore } from './lib/render-report.mjs';
import { COLLECTOR_URL, PROFILE_SAMPLING_US, profileFrames, summarizeProfiles, heaviestStep, formatProfile } from './lib/cpu-profile.mjs';
import { isApiRequest, harEntry, harLog, harHash, harReplayer, unrecordable } from './lib/har.mjs';
import { trackRequests, aggregateRequests } from './lib/state-activity.mjs';
import { hashScenario } from './lib/scenario-hash.mjs';
import { waitUntilReady, readyTimeouts } from './lib/ready.mjs';
import { behaviorRecorder, BEHAVIOR_VERSION, MIN_SAMPLES } from './lib/behavior.mjs';
import { makeCheck } from './lib/check.mjs';
import { codeState } from './lib/code-state.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// Dependencies are installed on first use; fail with the exact fix instead of a stack trace.
let chromium, symbolicateSite, findDefinition, describeHookCall, shortenLibPath, registerScripts, registerProjectDir, trackPage, servedCheck, loadAuth, restoreSession, checkLanded;
try {
  ({ chromium } = await import('playwright-core'));
  ({ symbolicateSite, findDefinition, describeHookCall, shortenLibPath, registerScripts, registerProjectDir } = await import('./lib/symbolicate.mjs'));
  ({ trackPage, servedCheck } = await import('./lib/served.mjs'));
  ({ loadAuth, restoreSession, checkLanded } = await import('./lib/auth.mjs'));
} catch (e) {
  if (e && e.code === 'ERR_MODULE_NOT_FOUND') {
    console.error(`Missing dependencies. Run once:\n  npm install --prefix "${here}"`);
    process.exit(2);
  }
  throw e;
}

// ---------- args ----------
function parseArgs(argv) {
  const a = { runs: 5, cpu: 4, out: '.render-doctor/report.json', warmup: 1, settle: 500, behaviorSamples: MIN_SAMPLES };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === '--url') a.url = v();
    else if (k === '--scenario') a.scenario = v();
    else if (k === '--runs') a.runs = +v();
    else if (k === '--cpu') a.cpu = +v();
    else if (k === '--out') a.out = v();
    else if (k === '--label') a.label = v();
    else if (k === '--warmup') a.warmup = +v();
    else if (k === '--behavior-samples') a.behaviorSamples = +v();
    else if (k === '--settle') a.settle = +v();
    else if (k === '--ready-timeout') a.readyTimeout = +v();
    else if (k === '--trace') a.trace = v();
    else if (k === '--profile') a.profile = true;
    else if (k === '--headed') a.headed = true;
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--storage-state') a.storageState = v();
    else if (k === '--har') a.har = v();
    else if (k === '--record-har') a.recordHar = v();
    else if (k === '--expect-diff') a.expectDiff = v();
    else if (k === '--app-dir') a.appDir = v();
    else if (k === '--chrome') a.chrome = v();
    else if (k === '--viewport') { const [w, h] = v().split('x').map(Number); a.viewport = { width: w, height: h }; }
    else if (k === '--help' || k === '-h') a.help = true;
  }
  return a;
}

const args = parseArgs(process.argv.slice(2));
const badArg = [
  ['--runs', args.runs, Number.isInteger(args.runs) && args.runs >= 1],
  ['--cpu', args.cpu, args.cpu >= 1],
  ['--warmup', args.warmup, Number.isInteger(args.warmup) && args.warmup >= 0],
  ['--behavior-samples', args.behaviorSamples, Number.isSafeInteger(args.behaviorSamples) && args.behaviorSamples >= MIN_SAMPLES],
  ['--settle', args.settle, args.settle >= 0],
  ['--ready-timeout', args.readyTimeout, args.readyTimeout === undefined || args.readyTimeout >= 0],
  ['--viewport', args.viewport && `${args.viewport.width}x${args.viewport.height}`, !args.viewport || (args.viewport.width > 0 && args.viewport.height > 0)],
].find(([, , ok]) => !ok);
if (badArg) { console.error(`Invalid ${badArg[0]} value: ${badArg[1]}`); process.exit(2); }
if (args.url) { try { new URL(args.url); } catch { console.error(`Invalid --url: ${args.url}`); process.exit(2); } }
if (args.help || !args.url) {
  console.log(`Usage: node measure.mjs --url <app url> [--scenario file.mjs] [--runs 5] [--cpu 4]
  [--out .render-doctor/report.json] [--label before] [--warmup 1] [--settle 500] [--dry-run]
  [--behavior-samples 2]                   minimum unmeasured snapshots per step (includes warm-ups; at least 2)
  [--record-har api.har | --har api.har]   freeze the app's API: record fetch/XHR responses once, replay them in every run
  [--expect-diff before.json]              stop after the warm-up when the page still runs the code of that report
  [--app-dir packages/apps/web]            the app's folder when running from a monorepo root
  [--profile]                              one extra run with a CPU profile per step: which functions take the time
  [--trace trace.json]                     one extra run recorded as a Chrome trace (not one of the measured runs)
  [--ready-timeout ms]                     how long to wait for React's first commit after the load (default: 5 s x --cpu, at least 10 s; 0 when the scenario mounts React)
  [--storage-state auth.json] [--chrome /path/to/chrome] [--viewport 1280x800] [--headed]`);
  process.exit(args.help ? 0 : 2);
}
const usage = (msg) => { console.error(msg); process.exit(2); };
if (args.har && args.recordHar) usage('Use --record-har for the first measurement and --har for the following ones, not both.');
if ((args.recordHar || args.expectDiff) && args.warmup < 1) usage(`${args.recordHar ? '--record-har' : '--expect-diff'} needs a warm-up run (--warmup 1 or more).`);
if (args.appDir && !existsSync(resolve(args.appDir))) usage(`--app-dir not found: ${resolve(args.appDir)}`);
// The saved login (probe.mjs --save-auth): cookies, localStorage and IndexedDB go to Playwright,
// sessionStorage is restored by an init script (lib/auth.mjs).
let auth = null;
if (args.storageState) { try { auth = loadAuth(args.storageState); } catch (e) { usage(e.message); } }
let loginWarning = null, loginChecked = false;
const pageScripts = new Set(); // every script URL any run loaded: lib/symbolicate.mjs maps webpack-internal:// frames through them
// The report an edit is expected to differ from (its code fingerprint). Reports written under
// the plugin's former name (react-perf-agent) have the same format and are still accepted.
const REPORT_TOOLS = new Set(['render-doctor', 'react-perf-agent']);
let expected = null;
if (args.expectDiff) {
  try { expected = JSON.parse(readFileSync(resolve(args.expectDiff), 'utf8')); } catch (e) { usage(`Cannot read --expect-diff report ${args.expectDiff}: ${e.message}`); }
  if (!expected || typeof expected !== 'object' || !REPORT_TOOLS.has(expected.tool) || !expected.config || !expected.metrics)
    usage(`--expect-diff ${args.expectDiff} is not a measure.mjs report (pass the baseline, e.g. .render-doctor/before.json).`);
}
// Frozen API responses (lib/har.mjs). With --record-har the last warm-up run fills `replay`.
let replay = null, harInfo = null;
if (args.har) {
  try {
    const har = JSON.parse(readFileSync(resolve(args.har), 'utf8'));
    replay = harReplayer(har);
    harInfo = { file: resolve(args.har), hash: harHash(har), entries: replay.entries };
  } catch (e) { usage(`Cannot use --har ${args.har}: ${e.message}`); }
}

const collectorPath = join(here, 'collector/collector.iife.js');
if (!existsSync(collectorPath)) {
  console.error('collector/collector.iife.js missing — run: node build-collector.mjs');
  process.exit(2);
}
const collector = readFileSync(collectorPath, 'utf8');

// ---------- scenario ----------
let scenario = async ({ page, step }) => {
  await step('idle');
  await page.waitForTimeout(2000);
};
let scenarioPath = null;
let scenarioHash = null;
let scenarioImports = [];
let dynamicText = [];
if (args.scenario) {
  scenarioPath = resolve(args.scenario);
  if (!existsSync(scenarioPath)) { console.error(`Scenario not found: ${scenarioPath}`); process.exit(2); }
  // Before/after must run the same journey: compare.mjs refuses a verdict if this hash changes.
  // It covers the scenario and the local files it imports (lib/scenario-hash.mjs).
  ({ hash: scenarioHash, files: scenarioImports } = hashScenario(scenarioPath));
  const mod = await import(pathToFileURL(scenarioPath).href);
  scenario = mod.default;
  if (typeof scenario !== 'function') {
    console.error('Scenario must `export default async function ({ page, step, check, url })`.');
    process.exit(2);
  }
  if (mod.path) args.path = mod.path;
  if (mod.dynamicText !== undefined) {
    if (!Array.isArray(mod.dynamicText) || !mod.dynamicText.every((s) => typeof s === 'string' && s.trim()))
      usage('Scenario dynamicText must be an array of non-empty CSS selector strings.');
    dynamicText = [...mod.dynamicText];
  }
}

async function validateDynamicText(page) {
  if (!dynamicText.length) return;
  const invalid = await page.evaluate((selectors) => selectors.find((selector) => {
    try { document.documentElement.matches(selector); return false; } catch { return true; }
  }), dynamicText);
  if (invalid) throw new Error(`Invalid dynamicText CSS selector: ${invalid}`);
}

// ---------- browser ----------
// React error-boundary reports (React 18/19 dev) and Vite / webpack error overlays.
const FATAL_CONSOLE = /The above error occurred in|An error occurred in the <|\[vite\] (?:Internal server error|Failed to reload)|\[HMR\] .*(?:failed|error)|Failed to compile/i;
async function launch() {
  const opts = { headless: !args.headed, args: ['--disable-component-update', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-domain-reliability', '--disable-sync', '--disable-client-side-phishing-detection', '--disable-features=OptimizationHints,MediaRouter,Translate'] };
  // An explicitly chosen browser never silently falls back to another one: before/after must
  // run in the same browser.
  const explicit = args.chrome || process.env.CHROME_PATH;
  if (explicit) {
    try { return await chromium.launch({ ...opts, executablePath: explicit }); } catch (e) {
      throw new Error(`Could not launch the browser at ${explicit} (${args.chrome ? '--chrome' : 'CHROME_PATH'}): ${e.message.split('\n')[0]}`);
    }
  }
  const failures = [];
  for (const [label, c] of [['Google Chrome (channel "chrome")', { ...opts, channel: 'chrome' }], ['Playwright Chromium', opts]]) {
    try {
      const browser = await chromium.launch(c);
      if (failures.length) process.stderr.write(`Using ${label}; ${failures.join('; ')}\n`);
      return browser;
    } catch (e) { failures.push(`${label} failed: ${e.message.split('\n')[0]}`); }
  }
  throw new Error('Could not launch Chrome. Pass --chrome <path> or set CHROME_PATH.\n' + failures.join('\n'));
}

// How fast the machine is right now: the time of a fixed piece of work, in a blank page under
// the same CPU throttle as the app. Before and after are measured minutes apart, and a machine
// that warmed up or got busy in between makes every timing move together. compare.mjs uses the
// change in this number to tell that from a change in the app.
async function calibrate(context) {
  const page = await context.newPage();
  try {
    if (args.cpu > 1) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: args.cpu });
    return await page.evaluate(() => {
      const once = () => {
        const t = performance.now();
        let x = 1;
        for (let i = 0; i < 3000000; i++) x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
        return performance.now() - t + (x & 0); // x is used, so the loop cannot be dropped
      };
      once(); // let the JIT settle
      return [once(), once(), once(), once()];
    });
  } finally {
    await page.close();
  }
}

// When the scenario may start: lib/ready.mjs. A whole run without a single commit means React
// does not render on this page under this scenario, and the following runs stop waiting for it.
const READY = readyTimeouts(args.cpu, args.readyTimeout);
let reactAbsent = false;

// The collector lives in the document: a full-page navigation (a form that posts, a plain <a>,
// page.goto) starts a new one, and everything recorded before it is gone while the renders after
// it count as page load. Allowed before the first step() (a login, a redirect: that is the load
// phase); after it the run fails with what to do instead of a report that silently lost a step.
function navigationError(step, from, to) {
  const e = new Error(`The page loaded a new document during step "${step}" (${from} → ${to}). `
    + 'The collector lives in each document, so the renders recorded before a full-page navigation are lost and the ones after it would count as page load. '
    + 'Move the navigation into the load phase: before the first step() call, and wait there for the new page (page.waitForURL, waitForSelector). Inside the journey navigate within the app (a client-side link, router.push) so the document stays.');
  e.navigation = true;
  return e;
}
// The document the journey started in carries a mark. True when the page now holds another one.
async function documentReplaced(page) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return !(await page.evaluate(() => window.__RD_DOCUMENT__ === true)); } catch {
      await page.waitForLoadState('domcontentloaded').catch(() => {}); // mid-navigation: ask the new document
    }
  }
  return true;
}
// Tells the collector the step; with `mark`, also marks the document. Returns whether the
// document already carried the mark (null: the page was navigating and could not be asked).
// One page call for both, and the last check rides on the dump: a measured run makes no round
// trip it did not make before.
const enterStep = (page, label, mark) => page.evaluate(([l, m]) => {
  const marked = window.__RD_DOCUMENT__ === true;
  if (m) window.__RD_DOCUMENT__ = true;
  if (window.__RPA__) window.__RPA__.step(l);
  return marked;
}, [label, mark]).catch((e) => { if (mark) return null; throw e; });
// Changes the step. `journey` ({ marked, url }) is null before the scenario runs; in it, the
// first call marks the document and every later one fails when the document is another.
async function changeStep(page, label, journey, from) {
  let same = await enterStep(page, label, !!journey);
  if (!journey) return;
  if (same === null && !journey.marked) {
    // The first step() while the page is still navigating (a login that was not waited for):
    // that navigation is the load phase, which ends when the page has loaded.
    await page.waitForLoadState('load').catch(() => {});
    same = await enterStep(page, label, true);
  }
  if (same === null) await page.waitForLoadState('domcontentloaded').catch(() => {});
  if (journey.marked ? !same : same === null) throw navigationError(from, journey.url || 'the page', page.url());
  if (!journey.marked) { journey.marked = true; journey.url = page.url(); }
}

function scenarioError(e, step, runLabel) {
  if (e && e.navigation) { e.message += ` (${runLabel})`; e.scenarioFailure = true; return e; }
  const msg = e && e.message ? e.message.split('\n').slice(0, 6).join('\n') : String(e);
  const tip = !e?.checkFailed && /strict mode violation|resolved to \d+ elements|not visible|Timeout \d+ms exceeded/i.test(msg)
    ? '\nTip: narrow the selector with { exact: true }, .filter({ visible: true }) / :visible, or inspect controls with probe.mjs and validate with --dry-run.'
    : '';
  // An assertion of the scenario (check, or any error it throws) says the app did not do what
  // the journey expects: the run is not a measurement of that journey.
  const err = new Error(`${e?.checkFailed ? 'Scenario check failed' : 'Scenario failed'} during step "${step}" (${runLabel}):\n${msg}${tip}`);
  err.scenarioFailure = true;
  return err;
}

// kind: 'warmup' and 'measured' return the run's data; 'behavior', 'profile' and 'trace' are
// extra runs that are never part of a metric and return only what they are for.
// snapshots: record what the user sees at the end of every step (unmeasured runs only).
async function runOnce(browser, runIndex, { kind = 'measured', fingerprint = false, recordApi = false, snapshots = false } = {}) {
  const profile = kind === 'profile', trace = kind === 'trace';
  const extra = kind !== 'measured' && kind !== 'warmup';
  const runLabel = kind === 'measured' ? `run ${runIndex + 1}/${args.runs}` : kind === 'warmup' ? 'warmup' : `${kind} run`;
  const runStart = Date.now();
  const context = await browser.newContext({
    viewport: args.viewport || { width: 1280, height: 800 },
    storageState: auth?.storageState,
    // Requests a service worker answers never reach page.route: with one, a replay would stay
    // live without a sign. Blocked in the recording run too, so both see the same app.
    ...(args.har || args.recordHar ? { serviceWorkers: 'block' } : {}),
  });
  // --profile: an extra run, not measured. The collector is named so its frames can be left out.
  const calibration = extra ? [] : await calibrate(context); // before the collector is installed: a plain page
  if (auth) await restoreSession(context, auth);
  await context.addInitScript({ content: profile ? `${collector}\n//# sourceURL=${COLLECTOR_URL}` : collector });
  const page = await context.newPage();
  const requests = kind === 'measured' ? trackRequests(page) : null;
  // Hash every document, script and stylesheet this run is served (lib/served.mjs). Reading the
  // bodies costs browser round trips, so it is done in a warm-up run, never in a measured one.
  const served = fingerprint ? trackPage(page) : null;
  page.on('response', (res) => { if (res.request().resourceType() === 'script') pageScripts.add(res.url()); });
  // API responses: recorded in a warm-up run, or replayed from the HAR (never both in one run).
  const api = recordApi ? { pending: [], failed: new Set(), answered: new Set() } : null;
  const session = !recordApi && replay ? replay.session() : null;
  if (api) {
    page.on('response', (res) => {
      const req = res.request();
      if (!isApiRequest(req.resourceType())) return;
      api.answered.add(req);
      const entry = { req, method: req.method(), url: req.url(), postData: req.postData() || null, status: res.status(), statusText: res.statusText(), headers: res.headers() };
      // A body that never ends (a stream, a long poll) must not hang the run: 10 s, like the code fingerprint.
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 10000); });
      api.pending.push(Promise.race([res.body(), timeout]).then((body) => ({ ...entry, body }), () => ({ ...entry, body: null })).finally(() => clearTimeout(timer)));
    });
    // Aborted, reset or refused: also after the headers arrived, when the body may be cut short.
    page.on('requestfailed', (req) => { if (isApiRequest(req.resourceType())) api.failed.add(req); });
  }
  if (session) {
    // Only URLs that are in the HAR are intercepted: everything else is untouched by routing.
    await page.route((url) => replay.hasUrl(url.href), async (route) => {
      try {
        const req = route.request();
        const hit = isApiRequest(req.resourceType()) ? session.find(req.method(), req.url(), req.postData() || null) : null;
        if (hit) await route.fulfill({ status: hit.status, headers: hit.headers, body: hit.body });
        else await route.fallback();
      } catch { /* the page closed while the request was in flight */ }
    });
    page.on('request', (req) => { if (isApiRequest(req.resourceType()) && !replay.hasUrl(req.url())) session.miss(req.method(), req.url()); });
  }
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  if (args.cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: args.cpu });
  const consoleErrors = [];
  const pageError = (msg) => consoleErrors.length < 10 && consoleErrors.push(msg);
  page.on('pageerror', (e) => pageError(String(e.stack || e.message).split('\n').slice(0, 4).join(' | ')));
  // Errors that React or the dev server only log are as fatal as thrown ones: an error boundary
  // fallback or an error overlay replaces the UI the scenario is supposed to measure.
  page.on('console', (m) => {
    if (m.type() === 'error' && FATAL_CONSOLE.test(m.text())) pageError('console.error: ' + m.text().split('\n').slice(0, 3).join(' | '));
  });

  // --trace: an extra run of its own. Tracing slows the page, so a traced run is never one of
  // the runs the medians come from.
  if (trace) {
    await browser.startTracing(page, { path: resolve(args.trace), screenshots: false,
      categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'blink.user_timing', 'v8.execute', 'loading'] });
  }

  const url = new URL(args.path || '', args.url).href;
  let currentStep = 'load';
  let inScenario = false;
  const journey = { marked: false, url: null }; // the document the first step() was called in
  // What the user sees at the end of each step (lib/behavior.mjs): in unmeasured runs only.
  const recorder = snapshots ? behaviorRecorder(page, { cpu: args.cpu, cdp, dynamicText }) : null;
  // One CPU profile per step: stopped and started again where the step changes.
  const segments = profile ? [] : null;
  const cut = async () => segments.push({ step: currentStep, profile: (await cdp.send('Profiler.stop')).profile });
  const step = async (label) => {
    const next = String(label);
    if (recorder && inScenario) {
      // Never a snapshot of the wrong document.
      if (journey.marked && await documentReplaced(page)) throw navigationError(currentStep, journey.url, page.url());
      // Before the step changes: what the step that ends here left on the screen.
      if (next !== currentStep) await recorder.take(currentStep);
    }
    if (segments && next !== currentStep) { await cut(); await cdp.send('Profiler.start'); }
    await changeStep(page, next, inScenario ? journey : null, currentStep);
    currentStep = next;
    requests?.step(next);
  };
  if (segments) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: PROFILE_SAMPLING_US });
    await cdp.send('Profiler.start');
  }
  const t0 = Date.now();
  const response = await page.goto(url, { waitUntil: 'load' });
  if (recorder) await validateDynamicText(page);
  if (response && response.status() >= 400) pageError(`HTTP ${response.status()} loading ${url}`);
  const hasCollector = await page.evaluate(() => !!window.__RPA__);
  if (!hasCollector) throw new Error('Collector did not load in the page (CSP? non-Chromium?).');
  await step('load');
  const ready = await waitUntilReady({
    commits: () => page.evaluate(() => window.__RPA__.commitCount()),
    ...READY, firstCommitMs: reactAbsent ? 0 : READY.firstCommitMs,
  });
  if (ready.state === 'no-commit' && !reactAbsent)
    process.stderr.write(`${runLabel}: React made no commit in the ${round(READY.firstCommitMs / 1000, 1)} s after the page loaded; starting the scenario anyway\n`);
  if (!loginChecked) {
    loginChecked = true;
    const login = await checkLanded(page, url, { hasAuth: Boolean(auth), file: args.storageState || '.render-doctor/auth.json' });
    if (login) { loginWarning = login.message; process.stderr.write(`! ${login.message}\n`); }
  }
  try {
    inScenario = true;
    await scenario({ page, step, check: makeCheck(page), url, run: runIndex });
  } catch (e) {
    throw scenarioError(e, currentStep, runLabel);
  }
  await page.waitForTimeout(args.settle);
  const scenarioMs = Date.now() - t0;
  // A navigation in the last step: asked here in the runs that are not measured, and together
  // with the dump below in the measured ones.
  const left = () => scenarioError(navigationError(currentStep, journey.url, page.url()), currentStep, runLabel);
  if ((recorder || extra) && journey.marked && await documentReplaced(page)) throw left();
  if (recorder) await recorder.take(currentStep);
  const behavior = recorder ? recorder.steps : null;
  if (trace) await browser.stopTracing();
  if (segments) await cut();
  if (extra) {
    await context.close();
    return { profiles: segments, behavior, wallMs: Date.now() - runStart };
  }

  // Stop before hook inspection or closing the page can create/cancel requests.
  const network = requests?.finish();
  // Browser metrics first: dump() inspects hooks by re-running components, and that work must
  // not count as the page's script time or heap. Lift CPU throttling before dump() so hook
  // inspection runs at full speed (calibrate() creates its own page with args.cpu).
  const { metrics } = await cdp.send('Performance.getMetrics');
  if (args.cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const { data, sameDocument } = await page.evaluate(() => ({ sameDocument: window.__RD_DOCUMENT__ === true, data: window.__RPA__.dump() }));
  if (journey.marked && !sameDocument) throw left();
  if (!data.commits.length) reactAbsent = true;
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
  const codeSeen = served ? await served.finish() : null; // before the page closes: bodies are read from it
  let recorded = null;
  if (api) {
    // Responses that arrive while earlier bodies are read are waited for too.
    let all;
    do { all = await Promise.all(api.pending); } while (all.length !== api.pending.length);
    recorded = { entries: [], dropped: [], unanswered: [...api.failed].filter((req) => !api.answered.has(req)).length };
    for (const e of all) {
      const why = unrecordable({ ...e, failed: api.failed.has(e.req) });
      if (why) recorded.dropped.push(`${e.method} ${e.url}: ${why}`); else recorded.entries.push(e);
    }
  }
  await page.close();
  calibration.push(...await calibrate(context)); // and once more after the scenario
  await context.close();
  return { data, cdp: m, scenarioMs, wallMs: Date.now() - runStart, consoleErrors, served: codeSeen, calibration, recorded, api: session ? session.stats : null, ready, behavior, network };
}

// ---------- per-run totals ----------
function inpOf(events) {
  const byId = new Map();
  for (const e of events) if (e.id) byId.set(e.id, Math.max(byId.get(e.id) || 0, e.dur));
  const durs = [...byId.values()].sort((a, b) => b - a);
  if (!durs.length) return 0;
  const idx = Math.min(durs.length - 1, Math.floor(durs.length / 50)); // p98 approx
  return durs[idx];
}

function totals(run) {
  const d = run.data;
  // "interaction*" metrics exclude the initial load/mount (step === 'load'),
  // so before/after reflects the user journey the scenario exercises.
  const ic = d.commits.filter((c) => c.step !== 'load');
  return {
    interactionRenders: ic.reduce((s, c) => s + c.renders, 0),
    interactionSelfMs: round(ic.reduce((s, c) => s + c.selfMs, 0)),
    interactionLoafMs: round(d.loafs.filter((l) => l.step !== 'load').reduce((s, l) => s + (l.blocking || 0), 0)),
    // Long frames that had blocking time. compare.mjs needs them to tell a real change in
    // blocking time from a small shift in frame time (blocking counts only the part above 50 ms).
    interactionBlockingFrames: d.loafs.filter((l) => l.step !== 'load' && l.blocking > 0).length,
    blockingFrames: d.loafs.filter((l) => l.blocking > 0).length,
    cascadeCommits: ic.filter((c) => c.cascade).length,
    reactCascadeMarks: (d.reactCascades || []).filter((x) => x.step !== 'load').length,
    interactionInputs: Object.entries(d.inputs || {}).reduce((s, [st, n]) => s + (st === 'load' ? 0 : n), 0),
    interactionMounts: d.components.reduce((s, c) => s + (c.interactionMounts || 0), 0),
    commits: d.commits.length,
    renders: d.commits.reduce((s, c) => s + c.renders, 0),
    reactSelfMs: round(d.commits.reduce((s, c) => s + c.selfMs, 0)),
    inpMs: round(inpOf(d.events)),
    loafCount: d.loafs.length,
    loafBlockingMs: round(d.loafs.reduce((s, l) => s + (l.blocking || 0), 0)),
    longTaskMs: round(d.longtasks.reduce((s, l) => s + l.dur, 0)),
    scriptMs: round((run.cdp.ScriptDuration || 0) * 1000),
    layoutMs: round(((run.cdp.LayoutDuration || 0) + (run.cdp.RecalcStyleDuration || 0)) * 1000),
    taskMs: round((run.cdp.TaskDuration || 0) * 1000),
    heapMB: round((run.cdp.JSHeapUsedSize || 0) / 1048576),
    collectorOverheadMs: round(d.commits.reduce((s, c) => s + (c.overheadMs || 0), 0)),
    // Not gated: machine speed during this run (see calibrate), and how many renders have no
    // source location / got one from a sibling element (collector: identify).
    calibrationMs: round(median(run.calibration), 2),
    // The render score of this run alone and its avoidable renders: their spread across runs is
    // the noise any score difference has to beat (compare.mjs). judgedRenders: the journey's
    // renders whose cause could be judged (needed or avoidable): compare.mjs lets a rise in renders
    // pass only when it is made of judged, needed ones.
    ...(() => { const r = runScore(d.components); return { renderScore: r.score, avoidableRenders: r.avoidable, judgedRenders: r.judged }; })(),
    unsitedRenders: d.unsitedRenders || 0,
    recoveredRenders: d.recoveredRenders || 0,
  };
}

function stepMetrics(runs, steps) {
  const out = Object.create(null);
  for (const st of steps) {
    const per = runs.map((r) => {
      const cs = r.data.commits.filter((c) => c.step === st);
      return {
        renders: cs.reduce((s, c) => s + c.renders, 0),
        selfMs: cs.reduce((s, c) => s + c.selfMs, 0),
        loafMs: r.data.loafs.filter((l) => l.step === st).reduce((s, l) => s + (l.blocking || 0), 0),
        inpMs: inpOf(r.data.events.filter((e) => e.step === st)),
      };
    });
    out[st] = Object.fromEntries(['renders', 'selfMs', 'loafMs', 'inpMs'].map((k) => [k, { median: round(median(per.map((x) => x[k]))), samples: per.map((x) => round(x[k])) }]));
  }
  return out;
}

const STEP_MAPS = ['reasons', 'why', 'whyMs', 'unstableProps', 'changedProps', 'unknownProps', 'contexts', 'unstableContexts'];
const HOOK_COUNTS = ['updates', 'recomputes', 'runs', 'unstable', 'noDeps', 'changes', 'equalChanges'];
function aggregateComponents(runs) {
  const map = new Map();
  // React fills root.memoizedUpdaters only in React 18+ development/profiling builds.
  const tracking = runs.some((r) => r.data.commits.some((cm) => cm.updaters));
  const n = runs.length;
  runs.forEach((run, ri) => {
    for (const c of run.data.components) {
      const key = c.name + '|' + (c.site ? c.site.file + ':' + c.site.line : '?');
      let a = map.get(key);
      if (!a) {
        a = { key, name: c.name, site: c.site, owner: c.owner, ownerKeys: new Set(), memo: c.memo, compiler: c.compiler,
          rendersS: Array(n).fill(0), selfMsS: Array(n).fill(0), maxSelfMs: 0, instancesS: Array(n).fill(0), maxPerCommit: 0, mounts: 0, updates: 0,
          reasons: {}, unstableProps: {}, changedProps: {}, unknownProps: {}, contexts: {}, unstableContexts: {}, steps: {}, stateHooks: {},
          byStep: {}, triggerByStep: {},
          typeCount: 0, interactionTypes: 0, interactionMounts: 0, sameDataRemounts: 0, sampleKeys: [], cascadeSets: 0, cascadeMs: 0, cascadeSteps: {},
          unstablePropKinds: {}, unknownPropKinds: {}, keyedResets: 0, hooks: new Map(), hooksNamed: false, triggers: 0, triggerRenders: 0, triggerMs: 0, triggerAvoidable: 0, triggerAvoidableMs: 0, triggerSteps: {} };
        map.set(key, a);
      }
      for (const k of c.owners || []) a.ownerKeys.add(k);
      // Indexed by run: a component missing from one run has 0 there, not at the end.
      a.rendersS[ri] += c.renders; a.selfMsS[ri] += c.selfMs; a.instancesS[ri] += c.instances;
      a.maxPerCommit = Math.max(a.maxPerCommit, c.maxPerCommit || 0);
      a.maxSelfMs = Math.max(a.maxSelfMs, c.maxSelfMs);
      a.mounts += c.mounts; a.updates += c.updates;
      a.compiler = a.compiler || c.compiler;
      a.typeCount = Math.max(a.typeCount, c.typeCount || 0);
      a.interactionTypes += c.interactionTypes || 0;
      a.interactionMounts += c.interactionMounts || 0; a.sameDataRemounts += c.sameDataRemounts || 0;
      a.cascadeSets += c.cascadeSets || 0; a.cascadeMs += c.cascadeMs || 0;
      for (const k of c.sampleKeys || []) if (a.sampleKeys.length < 3 && !a.sampleKeys.includes(k)) a.sampleKeys.push(k);
      Object.assign(a.unstablePropKinds, c.unstablePropKinds || {});
      Object.assign(a.unknownPropKinds, c.unknownPropKinds || {}); a.keyedResets += c.keyedResets || 0;
      a.hooksNamed = a.hooksNamed || !!c.hooksNamed;
      if (c.triggers) {
        a.triggers += c.triggers.commits;
        a.triggerRenders += c.triggers.renders || 0;
        a.triggerMs += c.triggers.ms || 0;
        a.triggerAvoidable += c.triggers.avoidable || 0; a.triggerAvoidableMs += c.triggers.avoidableMs || 0;
        for (const [st, k] of Object.entries(c.triggers.steps)) {
          a.triggerSteps[st] = (a.triggerSteps[st] || 0) + k;
          const t = (a.triggerByStep[st] ||= { commits: 0, renders: 0, ms: 0, avoidable: 0, avoidableMs: 0 });
          t.commits += k; t.renders += c.triggers.stepRenders?.[st] || 0; t.ms += c.triggers.stepMs?.[st] || 0;
          t.avoidable += c.triggers.stepAvoidable?.[st] || 0; t.avoidableMs += c.triggers.stepAvoidableMs?.[st] || 0;
        }
      }
      // Per step: mounts, updates, render time, reasons, and the one cause of every render.
      for (const [st, b] of Object.entries(c.byStep || {})) {
        const e = (a.byStep[st] ||= { mounts: 0, updates: 0, selfMs: 0, maxSelfMs: 0, maxPerCommit: 0, newTypes: 0, cascadeMs: 0, reasons: {}, why: {}, whyMs: {},
          unstableProps: {}, changedProps: {}, unknownProps: {}, contexts: {}, unstableContexts: {} });
        e.mounts += b.mounts; e.updates += b.updates; e.selfMs += b.ms; e.newTypes += b.newTypes || 0;
        e.maxSelfMs = Math.max(e.maxSelfMs, b.maxMs || 0); e.maxPerCommit = Math.max(e.maxPerCommit, b.maxPerCommit || 0);
        for (const f of STEP_MAPS) for (const [k, v] of Object.entries(b[f] || {})) e[f][k] = (e[f][k] || 0) + v;
      }
      for (const [st, ms] of Object.entries(c.cascadeStepMs || {})) if (a.byStep[st]) a.byStep[st].cascadeMs += ms;
      for (const h of c.hooks || []) {
        let e = a.hooks.get(h.i);
        if (!e) { e = { i: h.i, kind: h.kind, updates: 0, recomputes: 0, runs: 0, unstable: 0, noDeps: 0, changes: 0, equalChanges: 0, deps: {}, depKinds: {}, last: null, byStep: {} }; a.hooks.set(h.i, e); }
        for (const f of HOOK_COUNTS) e[f] += h[f] || 0;
        for (const [st, hs] of Object.entries(h.byStep || {})) {
          const es = (e.byStep[st] ||= { updates: 0, recomputes: 0, runs: 0, unstable: 0, noDeps: 0, changes: 0, equalChanges: 0, deps: {} });
          for (const f of HOOK_COUNTS) es[f] += hs[f] || 0;
          for (const [j, k] of Object.entries(hs.deps || {})) es.deps[j] = (es.deps[j] || 0) + k;
        }
        for (const [j, k] of Object.entries(h.deps || {})) e.deps[j] = (e.deps[j] || 0) + k;
        Object.assign(e.depKinds, h.depKinds || {});
        if (h.last) e.last = h.last;
        if (h.name && !e.name) Object.assign(e, { name: h.name, part: h.part || 0, path: h.path, site: h.site, via: h.via });
      }
      for (const [hk, hv] of Object.entries(c.stateHooks || {})) {
        const e = (a.stateHooks[hk] ||= { count: 0, last: hv.last, steps: {} });
        e.count += hv.count; e.last = hv.last;
        for (const [st, n] of Object.entries(hv.steps)) e.steps[st] = (e.steps[st] || 0) + n;
      }
      for (const f of ['reasons', 'unstableProps', 'changedProps', 'unknownProps', 'contexts', 'unstableContexts', 'steps', 'cascadeSteps'])
        for (const [k, v] of Object.entries(c[f] || {})) a[f][k] = (a[f][k] || 0) + v;
    }
  });
  return [...map.values()].map((a) => {
    const per = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round(v / n, 1)]));
    return {
      key: a.key, name: a.name, site: a.site, owner: a.owner, ownerKeys: [...a.ownerKeys], memo: a.memo, compiler: a.compiler,
      renders: median(a.rendersS), rendersSamples: a.rendersS,
      selfMs: round(median(a.selfMsS), 3), selfMsSamples: a.selfMsS.map((x) => round(x, 3)),
      maxSelfMs: round(a.maxSelfMs, 3), instances: median(a.instancesS), maxPerCommit: a.maxPerCommit,
      mountsPerRun: round(a.mounts / n, 1), updatesPerRun: round(a.updates / n, 1),
      reasonsPerRun: per(a.reasons), unstableProps: per(a.unstableProps),
      changedProps: per(a.changedProps), unknownProps: per(a.unknownProps), contexts: per(a.contexts), unstableContexts: per(a.unstableContexts), stepsPerRun: per(a.steps),
      stateHooks: Object.fromEntries(Object.entries(a.stateHooks).map(([k, v]) => [k, { perRun: round(v.count / n, 1), last: v.last, steps: per(v.steps) }])),
      typeCount: a.typeCount, interactionTypesPerRun: round(a.interactionTypes / n, 1), interactionMountsPerRun: round(a.interactionMounts / n, 1),
      sameDataRemountsPerRun: round(a.sameDataRemounts / n, 1), keyedResetsPerRun: round(a.keyedResets / n, 1), sampleKeys: a.sampleKeys,
      cascadeSetsPerRun: round(a.cascadeSets / n, 1), cascadeMsPerRun: round(a.cascadeMs / n, 2), cascadeSteps: per(a.cascadeSteps),
      unstablePropKinds: a.unstablePropKinds, unknownPropKinds: a.unknownPropKinds, hooksNamed: a.hooksNamed,
      // null, not 0, when React did not report updaters at all (React 17, production builds).
      triggersPerRun: tracking ? round(a.triggers / n, 1) : null, triggerRendersPerRun: tracking ? round(a.triggerRenders / n, 1) : null,
      triggerMsPerRun: tracking ? round(a.triggerMs / n, 2) : null, triggerSteps: tracking ? per(a.triggerSteps) : {},
      // Of those renders, the ones that produced the same output again (the render report's avoidable causes).
      triggerAvoidablePerRun: tracking ? round(a.triggerAvoidable / n, 1) : null, triggerAvoidableMsPerRun: tracking ? round(a.triggerAvoidableMs / n, 2) : null,
      triggerByStep: tracking ? Object.fromEntries(Object.entries(a.triggerByStep).map(([st, t]) => [st, { commits: round(t.commits / n, 1), renders: round(t.renders / n, 1), ms: round(t.ms / n, 2), avoidable: round(t.avoidable / n, 1), avoidableMs: round(t.avoidableMs / n, 2) }])) : {},
      byStep: Object.fromEntries(Object.entries(a.byStep).map(([st, b]) => [st, { mounts: round(b.mounts / n, 1), updates: round(b.updates / n, 1), selfMs: round(b.selfMs / n, 3),
        maxSelfMs: round(b.maxSelfMs, 3), maxPerCommit: b.maxPerCommit, newTypes: round(b.newTypes / n, 1), cascadeMs: round(b.cascadeMs / n, 2),
        reasons: per(b.reasons), why: per(b.why), whyMs: Object.fromEntries(Object.entries(b.whyMs).map(([k, v]) => [k, round(v / n, 3)])),
        unstableProps: per(b.unstableProps), changedProps: per(b.changedProps), unknownProps: per(b.unknownProps), contexts: per(b.contexts), unstableContexts: per(b.unstableContexts) }])),
      hooks: [...a.hooks.values()].sort((x, y) => x.i - y.i).map((h) => ({
        i: h.i, kind: h.kind, name: h.name || null, part: h.part || 0, path: h.path || [], site: h.site || null, via: h.via || null,
        updatesPerRun: round(h.updates / n, 1), recomputesPerRun: round(h.recomputes / n, 1), runsPerRun: round(h.runs / n, 1),
        unstablePerRun: round(h.unstable / n, 1), noDepsPerRun: round(h.noDeps / n, 1),
        changesPerRun: round(h.changes / n, 1), equalChangesPerRun: round(h.equalChanges / n, 1),
        unstableDeps: per(h.deps), depKinds: h.depKinds, last: h.last,
        // The same counters in each scenario step (diagnose.mjs --step).
        byStep: Object.fromEntries(Object.entries(h.byStep).map(([st, hs]) => [st, { updatesPerRun: round(hs.updates / n, 1), recomputesPerRun: round(hs.recomputes / n, 1),
          runsPerRun: round(hs.runs / n, 1), unstablePerRun: round(hs.unstable / n, 1), noDepsPerRun: round(hs.noDeps / n, 1),
          changesPerRun: round(hs.changes / n, 1), equalChangesPerRun: round(hs.equalChanges / n, 1), unstableDeps: per(hs.deps) }])),
      })),
    };
  }).sort((x, y) => y.selfMs - x.selfMs || y.renders - x.renders);
}

function topInteractions(runs) {
  const all = runs.flatMap((r, i) => r.data.events.filter((e) => e.id).map((e) => ({ ...e, run: i })));
  return all.sort((a, b) => b.dur - a.dur).slice(0, 10);
}

function topLoafScripts(runs) {
  const map = new Map();
  for (const r of runs) for (const l of r.data.loafs) for (const s of l.scripts) {
    const k = (s.fn || '?') + ' @ ' + (s.url || '?') + ' [' + (s.invoker || '') + ']';
    const v = map.get(k) || { script: k, totalMs: 0, count: 0, steps: {} };
    v.totalMs += s.dur; v.count++; v.steps[l.step] = (v.steps[l.step] || 0) + 1;
    map.set(k, v);
  }
  return [...map.values()].map((v) => ({ ...v, totalMs: round(v.totalMs / runs.length, 1) }))
    .sort((a, b) => b.totalMs - a.totalMs).slice(0, 10);
}

// ---------- dry-run (fast selector/step check, no measurement) ----------
async function runDry(browser) {
  const context = await browser.newContext({ viewport: args.viewport || { width: 1280, height: 800 }, storageState: auth?.storageState });
  if (auth) await restoreSession(context, auth);
  const page = await context.newPage();
  const url = new URL(args.path || '', args.url).href;
  const steps = ['load'];
  let currentStep = 'load';
  const t0 = Date.now();
  // The same rule as in a measured run: no full-page navigation after the first step().
  const journey = { marked: false, url: null };
  const step = async (label) => {
    await changeStep(page, String(label), journey, currentStep);
    currentStep = String(label);
    steps.push(currentStep);
    process.stderr.write(`  step "${currentStep}" (+${round((Date.now() - t0) / 1000, 1)}s)\n`);
  };
  try {
    const response = await page.goto(url, { waitUntil: 'load' });
    if (response && response.status() >= 400) throw new Error(`HTTP ${response.status()} loading ${url}`);
    await validateDynamicText(page);
    await scenario({ page, step, check: makeCheck(page), url, run: 0 });
    if (journey.marked && await documentReplaced(page)) throw navigationError(currentStep, journey.url, page.url());
    console.log(`DRY-RUN OK · ${url} · steps: ${steps.join(' → ')} · ${round((Date.now() - t0) / 1000, 1)}s`);
  } catch (e) {
    const msg = e && e.message ? e.message.split('\n').slice(0, 6).join('\n') : String(e);
    console.error(`DRY-RUN FAILED during step "${currentStep}"${e?.checkFailed ? ' (scenario check)' : ''}:\n${msg}`);
    if (!e?.checkFailed && !e?.navigation && /strict mode violation|resolved to \d+ elements|not visible|Timeout \d+ms exceeded/i.test(msg))
      console.error('Tip: narrow the selector with { exact: true }, .filter({ visible: true }) / :visible, or inspect visible controls with probe.mjs.');
    process.exitCode = 1;
  } finally {
    await context.close();
  }
}

// ---------- main ----------
const wallStart = Date.now();
const browser = await launch();
if (args.dryRun) {
  try { await runDry(browser); } finally { await browser.close(); }
  process.exit(process.exitCode || 0);
}
const chromeVersion = browser.version();
const runs = [];
let profileRun = null, profileError = null, traceError = null;
// What the user sees at the end of every step, from the runs that are not measured.
const behaviorSamples = [];
let servedCode = null; // null without a warm-up run (--warmup 0): compare.mjs then skips the same-code check
// The source code this measurement ran, taken before the first run: an edit made while it runs
// makes it stale (lib/code-state.mjs; the Stop hook compares it with the code at the end).
const measuredCode = codeState(args.appDir ? resolve(args.appDir) : process.cwd());
try {
  // The last warm-up run is fingerprinted: it is the one closest to the measured runs, so a
  // rebuild that lands during the warm-up is less likely to leave an old fingerprint.
  for (let i = 0; i < args.warmup; i++) {
    const last = i === args.warmup - 1;
    const warm = await runOnce(browser, -1, { kind: 'warmup', fingerprint: last, recordApi: last && !!args.recordHar, snapshots: true });
    if (last) servedCode = warm.served;
    behaviorSamples.push({ run: `warmup ${i + 1}`, steps: warm.behavior });
    process.stderr.write(`warmup ${i + 1}/${args.warmup} done (${round(warm.wallMs / 1000, 1)}s)\n`);
    if (last && args.recordHar) {
      const har = harLog(warm.recorded.entries.map(harEntry));
      // API responses of a logged-in user: readable by the owner only (mode applies to a new file, chmod to an old one).
      let chmodError = null;
      // A fresh file (owner-only from the start) renamed into place: rename replaces a planted
      // symlink instead of writing the session's API responses to wherever it points.
      const harTmp = `${resolve(args.recordHar)}.${process.pid}.tmp`;
      try { ensureOutDir(resolve(args.recordHar)); writeFileSync(harTmp, JSON.stringify(har), { mode: 0o600, flag: 'wx' }); renameSync(harTmp, resolve(args.recordHar)); } catch (e) {
        try { rmSync(harTmp, { force: true }); } catch { /* best effort */ }
        const err = new Error(`Cannot write --record-har ${args.recordHar}: ${e.message}. Nothing was measured.`);
        err.sameCode = true; // reported and exited the same way: a message, no stack
        throw err;
      }
      replay = harReplayer(har);
      try { chmodSync(resolve(args.recordHar), 0o600); } catch (e) { chmodError = e.code || e.message; }
      harInfo = { file: resolve(args.recordHar), hash: harHash(har), entries: replay.entries, recorded: true, dropped: warm.recorded.dropped, unanswered: warm.recorded.unanswered, chmodError };
      process.stderr.write(`recorded ${replay.entries} API response(s) → ${args.recordHar}; the measured runs replay them\n`);
    }
  }
  // The edit must have reached the browser before five runs are spent on it.
  if (expected) {
    const { check, message: checkMessage } = servedCheck(expected.served, servedCode);
    if (check === 'identical') {
      const err = new Error(`SAME CODE: the page still runs the code of ${args.expectDiff} (${checkMessage}). `
        + 'The edit did not reach the browser: check that the dev server picked up the change (its log shows the reload) and that this is the right server, then measure again. Nothing was measured.');
      err.sameCode = true;
      throw err;
    }
    process.stderr.write(check === 'different' ? `code differs from ${args.expectDiff}: measuring\n`
      : `--expect-diff could not be checked (${checkMessage}): measuring anyway\n`);
  }
  for (let i = 0; i < args.runs; i++) {
    const r = await runOnce(browser, i, { kind: 'measured' });
    runs.push(r);
    process.stderr.write(`run ${i + 1}/${args.runs} done (${round(r.wallMs / 1000, 1)}s)\n`);
  }
  // Always sample after the measured runs, even with multiple warm-ups. Extra behavior
  // samples never enter the measured medians, but their scenario checks must pass too.
  for (let i = 0, n = Math.max(1, args.behaviorSamples - behaviorSamples.length); i < n; i++) {
    const b = await runOnce(browser, -1, { kind: 'behavior', snapshots: true });
    behaviorSamples.push({ run: `after the measured runs${n > 1 ? ` ${i + 1}` : ''}`, steps: b.behavior });
    process.stderr.write(`behavior run done (${round(b.wallMs / 1000, 1)}s)\n`);
  }
  // After the measured runs, so it cannot disturb them. Its failure costs the profile only.
  if (args.profile) {
    try {
      profileRun = await runOnce(browser, -1, { kind: 'profile' });
      process.stderr.write(`profile run done (${round(profileRun.wallMs / 1000, 1)}s)\n`);
    } catch (e) {
      profileError = String(e?.message || e).split('\n').slice(0, 2).join(' ');
      process.stderr.write(`profile run failed: ${profileError}\n`);
    }
  }
  // Last, and like the profile not part of any metric: its failure costs the trace only.
  if (args.trace) {
    try {
      const t = await runOnce(browser, -1, { kind: 'trace' });
      process.stderr.write(`trace run done (${round(t.wallMs / 1000, 1)}s) → ${args.trace}\n`);
    } catch (e) {
      traceError = String(e?.message || e).split('\n').slice(0, 2).join(' ');
      process.stderr.write(`trace run failed: ${traceError}\n`);
    }
  }
} catch (e) {
  if (e && (e.scenarioFailure || e.sameCode)) { console.error(e.message); process.exitCode = 1; await browser.close(); process.exit(1); }
  throw e;
} finally {
  await browser.close();
}

const perRun = runs.map(totals);
const metrics = {};
for (const k of Object.keys(perRun[0])) {
  const s = perRun.map((t) => t[k]);
  metrics[k] = { median: round(median(s), 2), mad: round(mad(s), 2), samples: s };
}

const first = runs[0].data;
// bippy reports profiling builds as "production" (both have bundleType 0); a production
// build that still yields render durations is a react-dom/profiling build.
const buildType = first.buildType === 'production' && metrics.reactSelfMs.median > 0 ? 'profiling' : first.buildType;
const warnings = [];
if (!first.commits.length) warnings.push('No React commits observed. Is this a React app, and did the collector load before react-dom?');
if (buildType === 'production') warnings.push('Production React build: render durations are unavailable (0). Measure a development or profiling build for timings; counts and reasons still work.');
else if (metrics.reactSelfMs.median === 0 && first.commits.length) warnings.push('All render durations are 0 — timings need a dev build or react-dom/profiling.');
const journey = new Set(first.commits.map((c) => c.step)).size > 1 || (first.events || []).some((e) => e.step !== 'load');
if (journey && !runs.some((r) => r.data.events.some((e) => e.id)))
  warnings.push('No user interactions were recorded (INP = 0). Drive the page with real input (page.click, page.keyboard.type), not fill() or element.value assignments.');
{
  // Collector errors from every run, deduplicated with counts.
  const counts = new Map();
  for (const r of runs) for (const e of r.data.errors || []) counts.set(e, (counts.get(e) || 0) + 1);
  const total = runs.reduce((n, r) => n + (r.data.errorCount || (r.data.errors || []).length), 0);
  if (total) warnings.push(`Collector errors (${total} across ${runs.length} runs; affected counts may be low): ` +
    [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([e, n]) => `${e} (×${n})`).join(' | '));
}
// How each measured run started (lib/ready.mjs). A run whose React first committed after the
// wait for it ran out has that work (a late hydration) wherever the scenario was by then.
const lateRuns = runs.filter((r) => r.ready.state === 'no-commit' && r.data.commits.length);
const lateSteps = [...new Set(lateRuns.map((r) => r.data.commits[0].step))];
const readiness = {
  firstCommitTimeoutMs: READY.firstCommitMs, quietTimeoutMs: READY.quietTimeoutMs, quietMs: READY.quietMs,
  states: runs.map((r) => r.ready.state), firstCommitMs: runs.map((r) => r.ready.firstCommitMs),
  lateRuns: lateRuns.length, lateSteps,
};
if (lateRuns.length)
  warnings.push(`React had rendered nothing ${round(READY.firstCommitMs / 1000, 1)} s after the page loaded (in ${lateRuns.length} of ${runs.length} runs), so the scenario started without waiting for it, and React's first commit came during ${lateSteps.map((st) => `"${st}"`).join(', ')}. `
    + (lateSteps.some((st) => st !== 'load') ? 'If that is a slow hydration, its work is counted in that step: its render counts and INP are inflated. ' : 'The page was not waited for to go quiet, so the first step may include load work. ')
    + `Raise --ready-timeout (now ${READY.firstCommitMs} ms), or wait in the scenario, before the first step(), for an element that exists only once the page is interactive. If the scenario itself mounts React, pass --ready-timeout 0.`);
if (first.commits.length && runs.some((r) => r.ready.state === 'busy'))
  warnings.push(`The page never stopped rendering after it loaded (React kept committing for ${round(READY.quietTimeoutMs / 1000, 1)} s in ${runs.filter((r) => r.ready.state === 'busy').length} of ${runs.length} runs: an animation, a timer or a poll). The scenario started anyway, so its first step may include load work; wait in the scenario for the element that marks the page as ready.`);
// Behavior snapshots (lib/behavior.mjs): say when the check compare.mjs makes with them is weak.
const behavior = { version: BEHAVIOR_VERSION, samples: behaviorSamples };
{
  const snaps = behaviorSamples.flatMap((s) => s.steps);
  const failed = snaps.filter((s) => s.error), restless = snaps.filter((s) => s.settled === false);
  if (failed.length) warnings.push(`Behavior snapshots: ${failed.length} of ${snaps.length} could not be taken (after "${failed[0].step}": ${failed[0].error}). compare.mjs cannot check the visible output of those steps.`);
  if (restless.length) warnings.push(`Behavior snapshots: the page had not settled when ${restless.length} of ${snaps.length} were taken (after "${restless[0].step}": ${restless[0].unsettled}). This can block an IMPROVED verdict; wait for the result in the scenario (check.text, waitForSelector).`);
  if (dynamicText.length && !snaps.some((s) => s.masked)) warnings.push('The scenario declares dynamicText but no visible text matched. Check the CSS selectors.');
}
{
  const dropped = Math.max(...runs.map((r) => r.data.droppedCommits || 0));
  if (dropped) warnings.push(`The collector stops recording after 5000 React commits per run and ${dropped} more happened: render counts, the render report and the findings cover only the first 5000. Shorten the scenario.`);
}
const errs = [...new Set(runs.flatMap((r) => r.consoleErrors))];
if (errs.length) warnings.push(`PAGE ERRORS in ${runs.filter((r) => r.consoleErrors.length).length}/${runs.length} runs — compare.mjs will refuse a verdict. If they come from a just-saved edit (HMR race), wait 2s and re-measure; otherwise fix them: ` + errs.slice(0, 2).join(' || '));
{
  // Components are told apart by where their element is created. React records that per element
  // in development builds, but not always.
  const unsited = metrics.renders.median ? metrics.unsitedRenders.median / metrics.renders.median : 0;
  const recovered = metrics.renders.median ? metrics.recoveredRenders.median / metrics.renders.median : 0;
  const react19 = /^(19|[2-9]\d)\./.test(first.reactVersion || '');
  const pct = (x) => Math.round(x * 100) + '%';
  if (unsited > 0.05 && buildType !== 'production')
    warnings.push(`${pct(unsited)} of component renders have no source location, so their findings show "?": find those components by name. `
      + (react19 ? 'React 19 records no creation stack above 10,000 elements a second, and elements created inside a library without one cannot be recovered.'
        : 'React 17/18 only knows the location of elements compiled with the development JSX transform (libraries usually are not).'));
  if (react19 && unsited + recovered > 0.05 && buildType === 'development')
    warnings.push(`React stopped recording element stacks for ${pct(unsited + recovered)} of renders (more than 10,000 elements a second). Elements without a stack are cheaper to create, so React render time of busy commits varies between runs of the same code: trust render counts over React ms here.`);
}
if (replay) {
  // Requests the HAR could not answer went to the live backend: their timing is not frozen.
  // The worst run counts: a request that is live in two runs of five still adds noise.
  const missed = Math.max(...runs.map((r) => r.api?.missed || 0));
  const liveRuns = runs.filter((r) => r.api?.missed > 0).length;
  const sample = [...new Set(runs.flatMap((r) => r.api?.missedSample || []))].slice(0, 3);
  if (missed > 0) warnings.push(`Up to ${missed} API request(s) per run (in ${liveRuns} of ${runs.length} runs) were not in the HAR and went to the live backend (${sample.join(', ')}). If the scenario or the app's requests changed, record again with --record-har; a request with a changing URL or body (a timestamp, a random id) can never match.`);
  if (harInfo.chmodError) warnings.push(`Could not make ${args.recordHar} readable by its owner only (${harInfo.chmodError}): it holds API responses of this session.`);
  if (harInfo.recorded && !(() => { try { return realpathSync(harInfo.file); } catch { return harInfo.file; } })().split(sep).includes('.render-doctor'))
    warnings.push(`${args.recordHar} holds the API responses of this session (user data, tokens in response bodies) and is not inside .render-doctor/, which git ignores: do not commit it unless it was recorded against test data.`);
  if (harInfo.dropped?.length) warnings.push(`${harInfo.dropped.length} API response(s) were left out of the recording, so those requests go to the live backend: ${harInfo.dropped.slice(0, 3).join(' | ')}.`);
  if (harInfo.unanswered) warnings.push(`${harInfo.unanswered} API request(s) got no response while recording (backend down, CORS, aborted): they are not in the HAR.`);
  if (!replay.entries) warnings.push(harInfo.dropped?.length || harInfo.unanswered
    ? 'The HAR has no API responses: no fetch/XHR request of the warm-up run could be recorded (see above), so nothing is frozen.'
    : 'The HAR has no API responses: the page made no fetch/XHR request in the warm-up run, so nothing is frozen.');
  else if (!runs.some((r) => r.api?.served > 0)) warnings.push('No API request was answered from the HAR in any run: the measurement used the live backend. The requests may have new URLs or bodies, or come from somewhere routing does not reach.');
}
const noise = ['interactionSelfMs', 'inpMs', 'scriptMs'].filter((k) => metrics[k].median && metrics[k].mad / metrics[k].median > 0.15 && metrics[k].mad > 5);
{
  // Render counts are exact per run, but on real apps they still move between runs (timers,
  // network, React's batching). Say how much, so a score difference smaller than that is not read
  // as a change.
  const sc = metrics.renderScore?.samples || [], av = metrics.avoidableRenders?.samples || [];
  const spread = sc.length > 1 ? Math.max(...sc) - Math.min(...sc) : 0;
  if (spread >= 5) warnings.push(`The render score moved ${spread} points between runs of the same code (${Math.min(...sc)}–${Math.max(...sc)}; avoidable renders ${Math.min(...av)}–${Math.max(...av)}/run): something in the scenario renders a varying amount (timers, animations, network, debounce). A score difference smaller than this between two measurements is noise. Use --har to freeze API data and make the scenario wait for the UI to settle.`);
}
if (noise.length) warnings.push(`Noisy metrics (MAD > 15% of median): ${noise.join(', ')}. Increase --runs or reduce background load.`);

const components = aggregateComponents(runs);
const origin = new URL(args.url).origin;
registerScripts([...pageScripts]);
if (args.appDir) registerProjectDir(resolve(args.appDir));
for (const w of auth?.warnings || []) warnings.push(w);
if (loginWarning) warnings.push(loginWarning);
// Source mapping is best effort: a failure keeps the served (bundle) position, marked
// `mapped: false`, and is reported below instead of losing the whole measurement.
const mapErrors = [];
const guard = async (what, fn, onFail) => { try { await fn(); } catch (e) { mapErrors.push(`${what}: ${e.message}`); onFail?.(); } };
const unmapped = (s) => (s && s.file && !s.original ? { ...s, mapped: false } : s);
for (const c of components) {
  await guard(c.name, async () => {
    const { site, name } = await symbolicateSite(origin, c.site, c.name);
    c.site = site; c.name = name;
  }, () => { c.site = unmapped(c.site); });
}
// Hook call sites -> original file:line, the code, the variable it is assigned to and the
// source text of each dependency, so a finding can name `options` instead of "dep #1".
for (const c of components) {
  for (const h of c.hooks) {
    await guard(`${c.name} hook #${h.i}`, async () => {
      if (h.site) Object.assign(h, await describeHookCall(origin, h.site));
      if (h.via) h.via = (await symbolicateSite(origin, h.via, null)).site;
    }, () => { h.site = unmapped(h.site); h.via = unmapped(h.via); });
  }
}
// --profile: every sampled function mapped to its original file:line, then added up per step.
let cpuProfile = null;
// Best effort like the run itself: a failure here costs the profile, never the report.
if (profileRun) {
  try {
    const byStep = new Map();
    for (const sg of profileRun.profiles) byStep.set(sg.step, [...(byStep.get(sg.step) || []), sg.profile]);
    const mapped = new Map();
    let unmappedFrames = 0, mapError = null;
    const frames = profileFrames(profileRun.profiles.map((sg) => sg.profile));
    // A large app samples thousands of functions; past this many, a frame keeps its bundle position.
    const MAX_MAPPED = 4000;
    for (const f of frames.slice(0, MAX_MAPPED)) {
      try {
        const u = new URL(f.url, origin);
        const file = u.origin === origin ? u.pathname + u.search : f.url;
        const { site, name } = await symbolicateSite(origin, { file, line: f.line, col: f.col }, f.name);
        // A pre-bundled dependency's map names its sources relative to the bundle ("../../react-dom/…"
        // from /node_modules/.vite/deps/): resolved, they show the package they come from.
        const lib = site?.mapped && /^\.\.?\//.test(site.file) ? new URL(site.file, `http://x${u.pathname}`).pathname : '';
        if (site?.mapped) mapped.set(f.key, { file: lib.includes('/node_modules/') ? shortenLibPath(lib).replace(/^\//, '') : site.file, line: site.line, name: name || f.name, mapped: true });
        else unmappedFrames++;
      } catch (e) { unmappedFrames++; mapError ||= `${f.url}: ${e.message}`; }
    }
    unmappedFrames += Math.max(0, frames.length - MAX_MAPPED);
    cpuProfile = {
      cpu: args.cpu, samplingUs: PROFILE_SAMPLING_US, frames: frames.length, unmappedFrames,
      steps: Object.fromEntries([...byStep].map(([st, ps]) => [st, summarizeProfiles(ps, mapped)])),
    };
    if (!Object.values(cpuProfile.steps).some((x) => x.cpuMs > 0)) {
      warnings.push('CPU profile: the profiled run recorded no CPU samples, so it says nothing about where the time went. Measure again with --profile.');
      cpuProfile = null;
    } else if (frames.length && unmappedFrames > frames.length / 2) {
      warnings.push(`CPU profile: ${unmappedFrames} of ${frames.length} sampled functions could not be source-mapped, so they show their bundle position${mapError ? ` (first error: ${mapError})` : ''}.`);
    }
  } catch (e) {
    cpuProfile = null;
    warnings.push(`CPU profile: it could not be analyzed (${String(e?.message || e).split('\n')[0]}). The measurement itself is complete.`);
  }
} else if (profileError) warnings.push(`CPU profile: the extra profiled run failed (${profileError}). The measurement itself is complete.`);
if (traceError) warnings.push(`Chrome trace: the extra traced run failed (${traceError}), so ${args.trace} was not written. The measurement itself is complete.`);

// Detect the target app's path relative to the monorepo root (e.g. "packages/apps/product")
// so diagnose.mjs can separate app code from shared workspace packages.
function detectAppDir(appBase) {
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const fences = new Set([homedir(), tmpdir(), '/tmp', '/var/tmp'].map(real));
  const start = real(appBase);
  for (let d = dirname(start); d !== dirname(d) && !fences.has(d); d = dirname(d)) {
    const isMono = existsSync(join(d, 'pnpm-workspace.yaml'))
      || (() => { try { return Boolean(JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')).workspaces); } catch { return false; } })();
    if (isMono) return relative(d, start).split(sep).join('/');
    if (existsSync(join(d, '.git'))) break;
  }
  // Not a declared workspace, but measured from above the app (--app-dir or found below).
  const below = relative(real(process.cwd()), start).split(sep).join('/');
  return below && !below.startsWith('..') ? below : null;
}

// The folder of the app being measured. It is the working directory, unless measure.mjs runs
// from a monorepo root: then --app-dir, or the folder the located components come from.
// A dev server serves the app from its own root, so locations often read "src/App.tsx" even
// there: the app is then the one folder below that has that file.
function findBelow(base, relFile) {
  const SKIP = new Set(['node_modules', 'dist', 'build', 'coverage', 'out']);
  const hits = [];
  let level = [base], seen = 0;
  for (let depth = 0; depth < 4 && level.length && hits.length < 2; depth++) {
    const next = [];
    for (const dir of level) {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!(e.isDirectory() || e.isSymbolicLink()) || e.name.startsWith('.') || SKIP.has(e.name)) continue;
        if (++seen > 3000) return null; // too large to say "the only one": do not guess
        const d = join(dir, e.name);
        if (existsSync(join(d, relFile))) hits.push(d);
        next.push(d);
      }
    }
    level = next;
  }
  return hits.length === 1 ? hits[0] : null; // two apps with that file: do not guess
}
let appHow = 'the working directory'; // how the folder was chosen, for the summary
function resolveAppBase(comps) {
  const cwd = process.cwd();
  if (args.appDir) { appHow = '--app-dir'; return resolve(args.appDir); }
  if (existsSync(join(cwd, 'src'))) return cwd;
  const prefix = inferAppDir(comps);
  if (prefix && existsSync(join(cwd, prefix, 'src'))) { appHow = 'where the located components are'; return join(cwd, prefix); }
  const files = [...new Set(comps.map((c) => c.site?.file).filter((f) => f && /^src\//.test(f) && !isAbsolute(f)))].slice(0, 3);
  for (const f of files) { const hit = findBelow(cwd, f); if (hit) { appHow = `the only folder below with ${f}`; return hit; } }
  return cwd;
}

// Fast, bounded lookup of unique component declarations in local src/ for unsited React 18 components.
// A name appearing in more than one file is marked ambiguous (null) so we never point to the wrong file.
function buildSrcIndex(baseDir) {
  const srcDir = join(baseDir, 'src');
  if (!existsSync(srcDir)) return new Map();
  const hits = new Map(); // name -> { file, line, method: 'src-lookup' } | null (ambiguous)
  const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '__tests__', '__mocks__']);
  const EXT = /\.[cm]?[jt]sx?$/;
  const TEST = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$/;
  const DECL = /^\s*(?:export\s+(?:default\s+)?)?(?:(?:async\s+)?function\s+([A-Z][\w$]*)\b|(?:const|let|var)\s+([A-Z][\w$]*)\s*=|class\s+([A-Z][\w$]*)\b)/;
  let scanned = 0;
  const walk = (dir) => {
    if (scanned >= 2000) return;
    let entries;
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries) {
      if (scanned >= 2000) return;
      if (e.startsWith('.') || SKIP.has(e)) continue;
      const full = join(dir, e);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) { walk(full); continue; }
      if (!EXT.test(e) || TEST.test(e) || st.size > 512 * 1024) continue;
      scanned++;
      let lines;
      try { lines = readFileSync(full, 'utf8').split('\n'); } catch { continue; }
      const rel = relative(process.cwd(), full).split(sep).join('/'); // like every other location: from where measure.mjs runs
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(DECL);
        if (!m) continue;
        const name = m[1] || m[2] || m[3];
        if (!hits.has(name)) hits.set(name, { file: rel, line: i + 1, method: 'src-lookup' });
        else {
          const prev = hits.get(name);
          if (prev && prev.file !== rel) hits.set(name, null);
        }
      }
    }
  };
  walk(srcDir);
  return hits;
}

// After every source map above is loaded: findDefinition searches the original sources.
for (const c of components) {
  await guard(c.name + ' definition', async () => { c.definedAt = findDefinition(c.name); });
  if (!c.site && !c.definedAt && c.owner) {
    await guard(c.owner + ' owner definition', async () => { c.ownerDefinedAt = findDefinition(c.owner); });
  }
}
// For React 18 unsited components whose source maps were never loaded, fall back to a unique
// declaration match in local src/ (tagged method: 'src-lookup').
const appBase = resolveAppBase(components);
if (components.some((c) => !c.site && !c.definedAt)) {
  const srcIndex = buildSrcIndex(appBase);
  for (const c of components) {
    if (!c.site && !c.definedAt && srcIndex.get(c.name)) c.definedAt = srcIndex.get(c.name);
    if (!c.site && !c.definedAt && !c.ownerDefinedAt && c.owner && srcIndex.get(c.owner)) c.ownerDefinedAt = srcIndex.get(c.owner);
  }
}
{
  const sites = [...components.map((c) => c.site), ...components.flatMap((c) => c.hooks.map((h) => h.site))].filter((x) => x && x.file);
  const unmappedCount = sites.filter((x) => x.mapped === false).length;
  if (unmappedCount) warnings.push(`${unmappedCount} of ${sites.length} source locations could not be source-mapped; they show positions in the served bundle, marked "(bundle position)". Check that the dev server serves source maps.`);
  if (mapErrors.length) warnings.push(`Source mapping failed for ${mapErrors.length} item(s): ${mapErrors.slice(0, 2).join(' | ')}`);
  const hookSignal = (c) => c.hooks.some((h) => h.unstablePerRun || h.equalChangesPerRun || h.noDepsPerRun);
  const unnamed = [...new Set(components.filter((c) => hookSignal(c) && !c.hooksNamed).map((c) => c.name))];
  const unnamedSet = new Set(unnamed);
  // Deduplicate hook inspection failures to one entry per component that remained unnamed.
  const inspectByComp = new Map();
  for (const e of runs.flatMap((r) => r.data.inspectErrors || [])) {
    const compName = e.split(':')[0].trim();
    if (unnamedSet.has(compName) && !inspectByComp.has(compName)) inspectByComp.set(compName, e);
  }
  const inspectErrors = [...inspectByComp.values()];
  if (unnamed.length) warnings.push(`Hook names unavailable for ${unnamed.length} component(s) with hook findings (${unnamed.slice(0, 4).join(', ')}): React's hook inspection failed, did not line up, or hit its limit; those hooks are named by position.` + (inspectErrors.length ? ` Inspection errors: ${inspectErrors.slice(0, 3).join(' | ')}` : ''));
}

const elapsedMs = Date.now() - wallStart;
const runMedianMs = Math.round(median(runs.map((r) => r.wallMs)));
const scenarioMedianMs = Math.round(median(runs.map((r) => r.scenarioMs)));
const appDir = detectAppDir(appBase);

// Explicit steps include API-only and direct DOM updates with no React commit.
const steps = [...new Set(runs.flatMap((r) => [...r.network.keys(), ...r.data.commits.map((c) => c.step)]))];
const report = {
  tool: 'render-doctor', version: 1, label: args.label || null,
  createdAt: new Date().toISOString(),
  timing: { totalMs: elapsedMs, runMedianMs, scenarioMedianMs },
  config: { url: args.url, path: args.path || null, scenario: scenarioPath, scenarioHash,
    // The local files the scenario imports: part of scenarioHash (lib/scenario-hash.mjs).
    ...(scenarioImports.length ? { scenarioImports } : {}),
    runs: args.runs, cpu: args.cpu, warmup: args.warmup, behaviorSamples: args.behaviorSamples, dynamicText,
    viewport: args.viewport ? `${args.viewport.width}x${args.viewport.height}` : '1280x800', ...(appDir ? { appDir } : {}),
    // API responses replayed from a HAR (null: live backend). compare.mjs needs both sides alike.
    har: harInfo ? { file: harInfo.file, hash: harInfo.hash, entries: harInfo.entries } : null },
  environment: { chrome: chromeVersion, headless: !args.headed, node: process.version, os: `${platform()} ${release()}`, cpu: cpus()[0]?.model || null },
  react: { version: first.reactVersion, buildType },
  served: servedCode,
  // The source files this measurement ran (null outside git): lib/code-state.mjs.
  codeState: measuredCode,
  network: replay ? { replayed: median(runs.map((r) => r.api?.served || 0)), live: Math.max(...runs.map((r) => r.api?.missed || 0)), liveRuns: runs.filter((r) => r.api?.missed > 0).length } : null,
  networkByStep: aggregateRequests(runs.map((r) => r.network)),
  warnings, pageErrors: errs, metrics,
  components,
  interactions: topInteractions(runs),
  loafScripts: topLoafScripts(runs),
  steps,
  stepMetrics: stepMetrics(runs, steps),
  // --trace: recorded in an extra run after the measured ones (null when that run failed).
  trace: args.trace && !traceError ? resolve(args.trace) : null,
  // How each measured run started: 'ready', 'busy' (never went quiet) or 'no-commit' (lib/ready.mjs).
  readiness,
  // What the user sees at the end of every step, from the unmeasured runs: compare.mjs refuses
  // IMPROVED when it differs between before and after (lib/behavior.mjs).
  behavior,
  // --profile: where the CPU time of each step went, by function (lib/cpu-profile.mjs).
  cpuProfile,
};

ensureOutDir(resolve(args.out));
writeFileSync(resolve(args.out), JSON.stringify(report, null, 1));

// The CPU profile of the heaviest step, or when an interaction is slow without one, how to get it.
function profileLines() {
  if (cpuProfile) {
    const st = heaviestStep(cpuProfile);
    return st ? [...formatProfile(cpuProfile.steps[st], st, { top: 5, cpu: args.cpu }), '  (every step: diagnose.mjs --step <name>)'] : [];
  }
  const slow = metrics.inpMs.median >= 200 || metrics.interactionLoafMs.median >= 200;
  return slow && !profileError ? [`Slow interactions (INP ${metrics.inpMs.median} ms, long frames ${metrics.interactionLoafMs.median} ms/run): measure again with --profile to see which functions take that time.`] : [];
}

// Compact stdout summary for the agent (keeps context small).
const rr = renderReport(report);
const top = report.components.slice(0, 8).map((c) =>
  `  ${c.name.padEnd(24)} renders=${String(c.renders).padStart(5)} self=${String(c.selfMs).padStart(8)}ms  ${c.site ? shortenLibPath(c.site.file) + ':' + c.site.line : ''}`);
console.log([
  `render-doctor report → ${args.out}`,
  `React ${report.react.version || '?'} (${report.react.buildType || '?'}) · runs=${args.runs} cpu=${args.cpu}x · elapsed ${round(elapsedMs / 1000, 1)}s (${round(runMedianMs / 1000, 1)}s/run median)`,
  'Per-run medians (± MAD):', ...['interactionRenders', 'interactionSelfMs', 'inpMs', 'interactionLoafMs', 'cascadeCommits', 'renders', 'reactSelfMs', 'scriptMs'].map((k) => `  ${k.padEnd(18)} ${metrics[k].median} (±${metrics[k].mad})`),
  `  (of which collector overhead ${metrics.collectorOverheadMs.median} ms/run: inside scriptMs, inpMs and LoAF, not in React render time or counts)`,
  ...(rr ? [`Render score: ${scoreLine(rr)} — ${rr.avoidable} of ${rr.renders} ${rr.scope === 'load' ? 'page-load' : 'interaction'} renders/run were avoidable (causes and components: diagnose.mjs)`] : []),
  ...(harInfo ? [`API: ${report.network.replayed} response(s)/run replayed from ${args.har || args.recordHar}${harInfo.recorded ? ' (recorded in the warm-up run; use --har with this file for the next measurements)' : ''}${report.network.live ? `, up to ${report.network.live} went to the live backend` : ''}`] : []),
  ...(measuredCode ? [] : ['Source fingerprint: none (not a git repository, or git took over 10 s), so the Stop hook can only see edits made with the edit tools, not ones made through the shell.']),
  ...(appDir && appBase !== process.cwd() ? [`App folder: ${appDir} (chosen by: ${appHow}; locations starting with src/ are inside it)`]
    // Not the app's folder and no single app found below: say so instead of looking in the wrong place.
    : !args.appDir && !existsSync(join(process.cwd(), 'src')) ? ['App folder: not found from this directory (no src/ here, and no single app below it). Run from the app folder or pass --app-dir so components without a location can be looked up in its src/.'] : []),
  `Machine speed: ${metrics.calibrationMs.median} ms (±${metrics.calibrationMs.mad}) for a fixed workload — compare.mjs uses it to tell a slower or faster machine from a change`,
  // Not a warning: the measurement is fine, only compare.mjs's same-code check is off for it.
  `Behavior snapshots: ${behaviorSamples.length} samples of ${behaviorSamples[0].steps.length} step(s) from the unmeasured runs (visible text and its styles, form state, focus, URL) — compare.mjs refuses IMPROVED when a change alters them`,
  servedCode?.code ? `Code fingerprint: ${servedCode.code} (${servedCode.resources} documents, scripts and stylesheets${servedCode.payloads ? `, ${servedCode.payloads} server-rendered payload(s)` : ''}${servedCode.rest ? '' : '; server-rendered output could not be read'})`
    : `Code fingerprint: unavailable (${!servedCode ? 'no warm-up run' : servedCode.unread ? `${servedCode.unread} served file(s) could not be read` : 'no code seen'}) — compare.mjs cannot check that an edit reached the browser`,
  'Top components (renders and self ms are medians PER RUN; file:line = where the element is created):', ...top,
  ...profileLines(),
  ...(warnings.length ? ['WARNINGS:', ...warnings.map((w) => '  ! ' + w)] : []),
  `Next: node "${join(here, 'diagnose.mjs')}" ${args.out}`,
].join('\n'));
