import assert from 'node:assert/strict';
import { component } from './native.mjs';

function verifyRequests(report, diagnosis, fixed) {
  // These mutations return authoritative data; revalidation is a separate user action.
  const expected = {
    open: [2, 2], notifications: fixed ? [1, 1] : [2, 2],
    success: [1, 0], rollback: [1, 0], reset: [0, 0], refresh: [1, 1],
  };
  for (const [step, [requests, gets]] of Object.entries(expected)) {
    const api = report.networkByStep[step];
    assert.deepEqual([api.requests, api.gets, api.peakRequests], [requests, gets, requests], `request totals in ${step}`);
    assert.equal(api.httpErrors, step === 'rollback' ? 1 : 0, `HTTP outcome in ${step}`);
    assert.deepEqual([api.failed, api.pending, api.crossStep], [0, 0, 0], `request lifecycle in ${step}`);
    assert.deepEqual(diagnosis.stateActivity.find((row) => row.step === step)?.api, api);
  }
}

function server(name, label) {
  return {
    name, label, app: 'ServerApp', store: `ServerApp/${name}`, scenario: 'server-scenario.mjs',
    steps: ['load', 'open', 'notifications', 'success', 'rollback', 'reset', 'refresh'],
    verify(report, diagnosis, fixed) {
      verifyRequests(report, diagnosis, fixed);
      const rows = component(report, 'QuoteRow').byStep;
      assert.equal(rows.open.mounts, 24, 'initial quotes');
      // Broad invalidation toggles the order's fetching flag even with cached prices.
      assert.deepEqual(rows.notifications?.why ?? {}, fixed ? {} : { parent: 48 });
      for (const child of ['Quotes', 'QuoteRow', 'Total', 'Shipping']) {
        const { byStep } = component(report, child);
        assert.equal(byStep.notifications?.updates ?? 0, fixed ? 0 : child === 'Quotes' ? 2 : 48,
          `${child} during unread refresh`);
      }
      assert.equal(rows.success.changedProps.quantity, 24, 'optimistic quantity reaches all quotes');
      assert.equal(rows.rollback.changedProps.quantity, 48, 'optimistic change and rollback both reach all quotes');
      assert.equal(rows.refresh.changedProps.quantity, 24, 'refresh applies the server revision to every quote');
    },
  };
}

export const serverCases = [server('query', 'TanStack Query'), server('swr', 'SWR')];
