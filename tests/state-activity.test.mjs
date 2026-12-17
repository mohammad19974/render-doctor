import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { component, report, runScript, stepBuckets, tmp, writeJson } from './helpers/report.mjs';

const tracking = () => import('../skills/fix-rerenders/scripts/lib/state-activity.mjs');
const request = (type = 'fetch', method = 'GET') => ({
  resourceType: () => type, method: () => method,
  url() { throw new Error('never inspect URLs'); },
  postData() { throw new Error('never inspect payloads'); },
});

test('fetch/XHR outcomes belong to the initiating step, before teardown and without payloads', async () => {
  const { trackRequests, aggregateRequests } = await tracking();
  const page = new EventEmitter();
  const recorder = trackRequests(page);
  const slow = request(), broken = request('xhr', 'POST'), aborted = request(), open = request();
  page.emit('request', request('script'));
  page.emit('request', slow);
  recorder.step('save');
  page.emit('request', broken);
  page.emit('response', { request: () => broken, status: () => 409 });
  page.emit('requestfinished', broken);
  page.emit('requestfinished', slow);
  page.emit('request', aborted);
  page.emit('requestfailed', aborted);
  page.emit('request', open);
  recorder.step('idle');
  const counts = recorder.finish();
  page.emit('requestfailed', open);
  assert.deepEqual(page.eventNames(), []);
  const data = aggregateRequests([counts]);
  assert.equal(data.load.requests, 1);
  assert.equal(data.load.crossStep, 1);
  assert.equal(data.idle.requests, 0);
  assert.deepEqual(data.save, { requests: 3, gets: 2, httpErrors: 1, failed: 1, pending: 1, crossStep: 0,
    peakRequests: 3, runsWithErrors: 1 });
});

test('quiet runs contribute zeros; a rare HTTP failure remains visible', async () => {
  const { trackRequests, aggregateRequests } = await tracking();
  const runs = [true, false, false, false, false].map((busy) => {
    const page = new EventEmitter();
    const recorder = trackRequests(page);
    if (busy) {
      recorder.step('__proto__');
      const req = request();
      page.emit('request', req);
      page.emit('response', { request: () => req, status: () => 500 });
      page.emit('requestfailed', req);
    }
    return recorder.finish();
  });
  const result = aggregateRequests(runs).__proto__;
  assert.equal(result.requests, 0.2);
  assert.equal(result.peakRequests, 1);
  assert.equal(result.runsWithErrors, 1);
  assert.equal(result.httpErrors, 0.2);
  assert.equal(result.failed, 0.2);
});

function orderReport() {
  const c = component({ name: 'Checkout', byStep: {
    save: stepBuckets({ state: 2 }), notify: stepBuckets({ context: 1 }, {}, { contexts: { Cart: 1 } }),
  }, hooks: [
    { kind: 'store', path: ['Cart'], last: 'secret-value', byStep: { save: { changesPerRun: 2, equalChangesPerRun: 1 } } },
    { kind: 'state', name: 'Reducer', byStep: { save: { changesPerRun: 1 } } },
  ] });
  const api = { requests: 2, gets: 1, httpErrors: 1, failed: 0, crossStep: 0, pending: 0, peakRequests: 2, runsWithErrors: 5 };
  return { ...report({ steps: ['load', 'save', 'notify', 'refresh'], components: [c] }),
    networkByStep: { save: api, refresh: { ...api, requests: 1, gets: 1, httpErrors: 0, runsWithErrors: 0 } } };
}

test('missing counters do not resolve to inherited properties on an old report', async () => {
  const { stateActivity } = await tracking();
  const r = orderReport();
  r.steps = ['constructor', 'save'];
  assert.equal(stateActivity(r)[0].api, null);
});

test('diagnose scopes state readers to the requested step, including a request with no React commit', () => {
  const dir = tmp(), file = writeJson(dir, 'order.json', orderReport());
  for (const step of ['save', 'refresh', 'notify']) {
    const r = runScript('diagnose.mjs', [file, '--step', step]);
    assert.equal(r.code, 0, r.stderr);
    const data = JSON.parse(readFileSync(join(dir, 'findings.json'), 'utf8')).stateActivity;
    assert.deepEqual(data.map((x) => x.step), [step]);
    assert.doesNotMatch(JSON.stringify(data), /secret-value/);
    if (step === 'save') {
      assert.match(r.stdout, /2 requests.*HTTP errors: 1/);
      assert.equal(data[0].readers.find((x) => x.kind === 'store').equal, 1);
      assert.match(r.stdout, /useCart/);
      assert.match(r.stdout, /useReducer/);
    } else if (step === 'refresh') {
      assert.deepEqual(data[0].readers, []);
      assert.equal(data[0].api.requests, 1);
    } else {
      assert.equal(data[0].readers[0].kind, 'context');
      assert.equal(data[0].api, null);
    }
  }
});

test('API traffic is diagnostic evidence only, never a verdict or proof of who wrote state', () => {
  const dir = tmp(), before = orderReport(), after = orderReport();
  after.networkByStep.save.requests = 20;
  after.components[0].name = '<Unsafe>';
  const html = join(dir, 'report.html');
  const r = runScript('compare.mjs', [writeJson(dir, 'a.json', before), writeJson(dir, 'b.json', after), '--html', html]);
  assert.equal(r.code, 1, r.stderr);
  const v = JSON.parse(readFileSync(join(dir, 'verdict.json'), 'utf8'));
  assert.equal(v.verdict, 'no-change');
  assert.equal(v.stateActivity.after.find((x) => x.step === 'save').api.requests, 20);
  const page = readFileSync(html, 'utf8');
  assert.match(page, /State &amp; API/);
  assert.match(page, /2 → 20/);
  assert.match(page, /useCart/);
  assert.match(page, /&lt;Unsafe&gt;/);
  assert.doesNotMatch(page, /secret-value|<Unsafe>/);
});
