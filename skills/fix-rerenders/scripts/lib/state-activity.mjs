import { isApiRequest } from './har.mjs';
import { round } from './stats.mjs';

const empty = () => ({ requests: 0, gets: 0, httpErrors: 0, failed: 0, pending: 0, crossStep: 0 });
const atStep = (map, step) => map && Object.hasOwn(map, step) ? map[step] : null;

// Observe existing Playwright events on the driver side, without intercepting requests,
// reading payloads, or retaining request identities in the report. An HTTP error can
// still finish normally; conversely a connection can fail after sending headers.
export function trackRequests(page) {
  const steps = new Map();
  const open = new WeakMap();
  let current;
  function step(label) {
    if (!steps.has(label)) steps.set(label, empty());
    current = steps.get(label);
  }
  step('load');
  function complete(req, failed) {
    const row = open.get(req);
    if (!row) return;
    open.delete(req);
    row.pending--;
    if (row !== current) row.crossStep++;
    if (failed) row.failed++;
  }
  const listeners = {
    request(req) {
      if (!isApiRequest(req.resourceType())) return;
      open.set(req, current);
      current.requests++;
      current.pending++;
      if (req.method() === 'GET') current.gets++;
    },
    response(res) {
      const row = open.get(res.request());
      if (row && res.status() >= 400) row.httpErrors++;
    },
    requestfinished: (req) => complete(req, false),
    requestfailed: (req) => complete(req, true),
  };
  for (const [event, listener] of Object.entries(listeners)) page.on(event, listener);
  return {
    step,
    finish() {
      for (const [event, listener] of Object.entries(listeners)) page.off(event, listener);
      return steps;
    },
  };
}

export function aggregateRequests(runs) {
  const labels = new Set(runs.flatMap((run) => [...run.keys()]));
  return Object.fromEntries([...labels].map((label) => {
    const rows = runs.map((run) => run.get(label) ?? empty());
    const counts = empty();
    for (const key of Object.keys(counts)) counts[key] = round(rows.reduce((n, row) => n + row[key], 0) / runs.length);
    counts.peakRequests = Math.max(...rows.map((r) => r.requests));
    counts.runsWithErrors = rows.filter((r) => r.httpErrors || r.failed).length;
    return [label, counts];
  }));
}

// Count changes, not invocations. These are readers, not necessarily the code that
// wrote a value. Do not expose the value previews recorded for the detailed diagnosis.
export function stateActivity(report, only = null) {
  const labels = only ? [only] : report.steps || [];
  const rows = labels.map((step) => {
    const readers = [];
    for (const c of report.components || []) {
      for (const hook of c.hooks || []) {
        if (hook.kind !== 'store' && hook.kind !== 'state') continue;
        const value = atStep(hook.byStep, step);
        if (!(value?.changesPerRun > 0)) continue;
        const name = hook.path?.[0] || hook.name || (hook.kind === 'store' ? 'SyncExternalStore' : null);
        readers.push({ component: c.name, kind: hook.kind,
          hook: name ? `use${String(name).replace(/^use/, '')}` : `hook #${hook.i}`,
          changes: value.changesPerRun, equal: value.equalChangesPerRun || 0 });
      }
      const bucket = atStep(c.byStep, step);
      const unstable = bucket?.why?.['unstable-context'] || 0;
      const changes = (bucket?.why?.context || 0) + unstable;
      if (changes) readers.push({ component: c.name, kind: 'context', hook: 'Context renders', changes, equal: unstable });
    }
    readers.sort((a, b) => b.changes - a.changes);
    return { step, api: atStep(report.networkByStep, step), readerCount: readers.length, readers: readers.slice(0, 10) };
  });
  return rows.some((r) => r.readerCount || r.api) ? rows : [];
}

export function formatActivity(rows) {
  const active = rows.filter((r) => r.readerCount || r.api?.peakRequests);
  if (!active.length) return '';
  const lines = ['STATE & API — per run, grouped by step. A reader is not necessarily the writer; timing does not prove causation.'];
  for (const { step, api, readers, readerCount } of active) {
    const counts = api ? `${api.requests} requests (${api.gets} GET, peak ${api.peakRequests}); HTTP errors: ${api.httpErrors}, failed: ${api.failed}, pending: ${api.pending}, finished in another step: ${api.crossStep}` : 'request counts unavailable';
    const names = readers.slice(0, 3).map((r) => `${r.component} ${r.hook} ×${r.changes}${r.equal ? ` (${r.equal} equal)` : ''}`);
    lines.push(`  ${step}: ${counts}. ${names.join(', ') || 'No observed state changes'}${readerCount > 3 ? ` +${readerCount - 3} more` : ''}`);
  }
  return lines.join('\n');
}
