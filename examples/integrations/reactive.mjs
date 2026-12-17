import assert from 'node:assert/strict';
import { component } from './native.mjs';

function reactive(name, label) {
  return {
    name, label, app: 'ReactiveApp', store: `ReactiveApp/${name}`,
    verify(report, diagnosis, fixed, notificationDiagnosis) {
      const reader = component(report, 'QuoteList');
      assert.equal(reader.byStep.notifications?.updates ?? 0, fixed ? 0 : 2, `${label} quote subscription`);
      assert.equal(reader.byStep.quantity?.updates, 1, `${label} must still react to quantity`);

      // Signals renders the unread value as a JSX child; the scenario checks both text updates.
      const inbox = component(report, 'Inbox');
      assert.equal(inbox.byStep.notifications?.updates ?? 0, name === 'signals' ? 0 : 2, `${label} unread reader`);
      assert.equal(inbox.byStep.quantity?.updates ?? 0, 0, `${label} unread is independent of quantity`);

      // The adapters use different React hooks. Assert the shared waste, not a particular root cause.
      for (const { findings } of [diagnosis, notificationDiagnosis]) {
        for (const child of ['QuoteRow', 'Total', 'Shipping']) {
          const waste = findings.filter((f) => f.component === child && f.symptom === 'wasted-parent-render');
          assert.deepEqual(waste.map((f) => f.fix), fixed ? [] : ['F4'], `${label} ${child} parent renders`);
        }
      }
    },
  };
}

export const reactiveCases = [
  reactive('jotai', 'Jotai'),
  reactive('mobx', 'MobX'),
  reactive('signals', 'Signals'),
];
