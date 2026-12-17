import assert from 'node:assert/strict';

export function component(report, name) {
  const matches = report.components.filter((c) => c.name === name);
  assert.equal(matches.length, 1, `expected one ${name} creation site`);
  return matches[0];
}

function local(name, label) {
  const reducer = name === 'reducer';
  return {
    name, label, app: 'LocalApp',
    verify(report, diagnosis, fixed, notificationDiagnosis) {
      const owner = reducer || fixed ? 'Inbox' : 'StateCart';
      const inbox = component(report, owner);
      assert.equal(inbox.hooks[0].name, 'State');
      assert.equal(inbox.byStep.notifications.why.state, 2, `${owner} owns both unread changes`);
      const pricing = component(report, 'Pricing');
      assert.equal(pricing.byStep.quantity.why.state, 1, 'quantity must really change');
      if (reducer) {
        const [hook] = pricing.hooks;
        assert.equal(hook.name, 'Reducer');
        assert.equal(hook.equalChangesPerRun, fixed ? 0 : 2);
        assert.equal(hook.changesPerRun, fixed ? 1 : 3);
        assert.equal(pricing.byStep.notifications?.why['equal-state'] ?? 0, fixed ? 0 : 2);
      }

      // Inbox and Pricing can schedule the same commit. Classify the pricing update itself.
      const target = reducer ? 'Pricing' : owner;
      const expected = reducer ? ['equal-value-update', 'F16'] : ['state-too-high', 'F7'];
      for (const { findings } of [diagnosis, notificationDiagnosis]) {
        const causes = findings.filter((f) => f.component === target &&
          ['state-too-high', 'equal-value-update', 'store-subscription-broad'].includes(f.symptom));
        assert.deepEqual(causes.map((f) => [f.kind, f.symptom, f.fix]),
          fixed ? [] : [['root-cause', ...expected]], `${target} state diagnosis`);
      }
    },
  };
}

function context(name, label) {
  const wide = name === 'context-wide';
  return {
    name, label, app: 'ContextApp',
    verify(report, diagnosis, fixed, notificationDiagnosis) {
      const consumer = component(report, 'PriceConsumer');
      assert.equal(consumer.instances, 24);
      assert.deepEqual(consumer.byStep.notifications?.why ?? {},
        fixed ? {} : { [wide ? 'context' : 'unstable-context']: 48 });
      assert.deepEqual(consumer.byStep.quantity.why, { context: 24 });
      assert.deepEqual(consumer.byStep.quantity.contexts, { [wide && !fixed ? 'CartContext' : 'QuantityContext']: 24 });
      assert.equal(component(report, 'Quotes').updatesPerRun, 0, 'only context should reach the rows');

      // The legitimate quantity change reaches 24 consumers, so even a fixed run has F3
      // in the full diagnosis. Only the notifications step isolates the unrelated change.
      const consumerFindings = ({ findings }) => findings.filter((f) => f.component === 'PriceConsumer');
      const full = consumerFindings(diagnosis);
      assert.ok(full.some((f) => f.symptom === 'context-broad-consumers' && f.fix === 'F3'));
      assert.equal(full.some((f) => f.symptom === 'context-value-unstable'), !fixed && !wide);
      const scoped = consumerFindings(notificationDiagnosis).filter((f) =>
        ['context-value-unstable', 'context-broad-consumers'].includes(f.symptom));
      const expected = wide ? ['cost', 'context-broad-consumers', 'F3']
        : ['avoidable-renders', 'context-value-unstable', 'F2'];
      assert.deepEqual(scoped.map((f) => [f.kind, f.symptom, f.fix]), fixed ? [] : [expected]);
    },
  };
}

export const nativeCases = [
  local('state', 'useState'),
  local('reducer', 'useReducer'),
  context('context-wide', 'Context · broad value'),
  context('context-unstable', 'Context · unstable value'),
];
