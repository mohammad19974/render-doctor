// The visible-behavior check (lib/behavior.mjs): compare.mjs must not approve a change that
// alters what the user sees, and must not cry wolf over content that changes by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareBehavior, diffItems, settle, settleTimeouts, describeDifference, MIN_SAMPLES } from '../skills/fix-rerenders/scripts/lib/behavior.mjs';

const DARK = 'rgb(238, 238, 238)|none|16px|400|normal|none|none|1';
const LIGHT = 'rgb(17, 17, 17)|none|16px|400|normal|none|none|1';
const PLAIN = 'rgb(0, 0, 0)|none|16px|400|normal|none|none|1';

// A snapshot of one step, in the shape measure.mjs writes. texts: [text, style] or text.
function snap(step, texts, over = {}) {
  const styles = [];
  const rows = texts.map((t) => {
    const [text, style = PLAIN] = Array.isArray(t) ? t : [t];
    if (!styles.includes(style)) styles.push(style);
    return `${styles.indexOf(style)}\t${text}`;
  });
  return { step, settled: true, url: '/', title: 'demo', focus: null, styles, texts: rows, controls: [], truncated: false, ...over };
}
// A report's `behavior` field: every sample runs the same steps.
const side = (...samples) => ({ version: 1, samples: samples.map((steps, i) => ({ run: `sample ${i + 1}`, steps })) });
const twice = (steps) => side(steps, steps);
const rows = (style, n = 5) => Array.from({ length: n }, (_, i) => [`Item ${i}`, style]);

test('the same visible output on both sides is "same"', () => {
  const steps = [snap('load', ['Perf demo', ...rows(LIGHT)]), snap('toggle-theme', ['Perf demo', ...rows(DARK)])];
  const r = compareBehavior(twice(steps), twice(steps));
  assert.equal(r.status, 'same');
  assert.equal(r.steps, 2);
  assert.equal(r.checkedSteps, 2);
  assert.deepEqual(r.differences, []);
  assert.deepEqual(r.samples, { before: 2, after: 2 });
});

test('a fix that stops the theme toggle from recoloring the rows is "changed", naming the step, the count and both colors', () => {
  const before = twice([snap('load', rows(LIGHT)), snap('toggle-theme', ['Perf demo', ...rows(DARK)])]);
  const after = twice([snap('load', rows(LIGHT)), snap('toggle-theme', ['Perf demo', ...rows(LIGHT)])]);
  const r = compareBehavior(before, after);
  assert.equal(r.status, 'changed');
  assert.equal(r.differences.length, 1);
  const d = r.differences[0];
  assert.deepEqual([d.step, d.kind, d.count], ['toggle-theme', 'style', 5]);
  assert.equal(describeDifference(d), 'after toggle-theme: 5 visible texts: color rgb(238, 238, 238) → rgb(17, 17, 17) (e.g. "Item 0", "Item 1", "Item 2")');
});

test('every style property that differs is reported on its own', () => {
  const struck = 'rgb(0, 0, 0)|none|16px|700|normal|line-through|none|1';
  const r = compareBehavior(twice([snap('done', [['Buy milk', struck]])]), twice([snap('done', [['Buy milk', PLAIN]])]));
  assert.deepEqual(r.differences.map((d) => d.message).sort(), [
    '1 visible text: font-weight 700 → 400 ("Buy milk")',
    '1 visible text: text-decoration line-through → none ("Buy milk")',
  ]);
});

test('a text that changed, one that vanished and a new one are told apart', () => {
  const before = twice([snap('select-row', ['Perf demo', 'selected: 5', 'Footer', 'Saved'])]);
  const after = twice([snap('select-row', ['Perf demo', 'selected: none', 'Footer', 'Undo', 'Redo'])]);
  const r = compareBehavior(before, after);
  assert.equal(r.status, 'changed');
  const byKind = Object.fromEntries(r.differences.map((d) => [d.kind, d.message]));
  assert.equal(byKind.text, 'text "selected: 5" → "selected: none"; text "Saved" → "Undo"');
  assert.equal(byKind.added, '1 new visible text: "Redo"');
  const gone = compareBehavior(before, twice([snap('select-row', ['Perf demo', 'selected: 5', 'Footer'])]));
  assert.equal(gone.differences[0].message, '1 text no longer visible: "Saved"');
});

test('a form value, a checked state and an aria state that differ are "changed"', () => {
  const controls = (value, checked, expanded) => ({ controls: [`input:text\tSearch\tvalue=${JSON.stringify(value)}`, `input:checkbox\tDone\t${checked}`, `role=tab\tDetails\taria-expanded=${expanded}`] });
  const before = twice([snap('type', ['x'], controls('hello', 'checked', 'true'))]);
  const after = twice([snap('type', ['x'], controls('', 'unchecked', 'true'))]);
  const r = compareBehavior(before, after);
  assert.equal(r.status, 'changed');
  assert.deepEqual(r.differences.map((d) => d.message), ['input:text "Search": value="hello" → value=""', 'input:checkbox "Done": checked → unchecked']);
});

test('focus that was lost, another URL and another title are "changed"', () => {
  const before = twice([snap('type', ['x'], { focus: 'input:text Search', url: '/items?q=a', title: 'Items' })]);
  const after = twice([snap('type', ['x'], { focus: null, url: '/items', title: 'Items (1)' })]);
  const r = compareBehavior(before, after);
  assert.deepEqual(r.differences.map((d) => d.kind).sort(), ['focus', 'title', 'url']);
  assert.match(r.differences.find((d) => d.kind === 'focus').message, /focus: input:text Search → nothing focused/);
  assert.match(r.differences.find((d) => d.kind === 'url').message, /URL: \/items\?q=a → \/items$/);
});

test('content that differs between runs of the same code (a random id) is left out, with a count and an example', () => {
  const steps = (id) => [snap('load', ['Order', `id: ${id}`, 'Total: 5'])];
  const r = compareBehavior(side(steps('a1'), steps('b2')), side(steps('c3'), steps('d4')));
  assert.equal(r.status, 'same');
  assert.equal(r.ignored.length, 1);
  assert.equal(r.ignored[0].what, 'text');
  assert.match(r.ignored[0].example, /"id: (a1|c3)" \/ "id: (b2|d4)"/);
});

test('a toast that comes and goes on both sides is noise; on just one side it needs a check', () => {
  const with_ = [snap('save', ['Form', 'Saved!', 'Footer'])], without = [snap('save', ['Form', 'Footer'])];
  assert.equal(compareBehavior(side(without, with_), side(with_, without)).status, 'same');
  for (const [before, after] of [[side(without, with_), twice(with_)], [twice(with_), side(with_, without)], [side(with_, without), twice(without)]])
    assert.equal(compareBehavior(before, after).status, 'uncertain');
});

test('only the new code intermittently fails: every sample counts regardless of order', () => {
  const saved = [snap('save', ['Saved'])], failed = [snap('save', ['Failed'])];
  for (const after of [side(saved, failed), side(failed, saved), side(saved, saved, failed)]) {
    const r = compareBehavior(twice(saved), after);
    assert.equal(r.status, 'uncertain');
    assert.equal(r.uncertain[0].step, 'save');
    assert.match(r.uncertain[0].message, /after.*Failed/);
    assert.deepEqual(r.differences, []);
  }
});

test('both sides vary, but the outcomes differ: transient failures are not noise', () => {
  const toast = (text) => [snap('save', ['Form', ...(text ? [text] : []), 'Footer'])];
  for (const [b, a] of [
    [['Saved', null], [null, 'Failed']],
    [['Saved', 'Pending'], ['Error: 500', 'Loading']],
    [['Saved', 'Pending'], ['Pending', 'Failed']],
    [['Pending', 'Saved'], ['Pending', 'Failed']],
    [['Request Saved1', 'Request Saved2'], ['Request Error1', 'Request Error2']],
    [['Saved 10:42', 'Saved 10:43'], ['Failed 10:44', 'Failed 10:45']],
    [['Meeting 10:00 • 12:11', 'Meeting 10:00 • 12:12'], ['Meeting 11:00 • 12:13', 'Meeting 11:00 • 12:14']],
  ]) {
    const r = compareBehavior(side(...b.map(toast)), side(...a.map(toast)));
    assert.equal(r.status, 'uncertain', JSON.stringify([b, a]));
    assert.match(r.uncertain[0].message, /both/);
  }
});

test('a changing label does not hide a stable change to another occurrence of the same label', () => {
  const steps = (toast, status) => [snap('save', [toast, 'Order status', status])];
  const r = compareBehavior(side(steps('Saved', 'Saved'), steps('Pending', 'Saved')),
    side(steps('Saved', 'Failed'), steps('Pending', 'Failed')));
  assert.equal(r.status, 'changed');
  assert.match(r.differences[0].message, /Saved.*Failed/);
});

test('one-sided flicker in focus, title, navigation, a control or a style is uncertain', () => {
  const base = [snap('edit', ['Draft'], { controls: ['input:checkbox\tDone\tchecked'] })];
  for (const change of [{ focus: 'button' }, { title: 'Error' }, { url: '/error' },
    { controls: ['input:checkbox\tDone\tunchecked'] }, { styles: [DARK] }]) {
    const other = [{ ...base[0], ...change }];
    assert.equal(compareBehavior(twice(base), side(base, other)).status, 'uncertain', JSON.stringify(change));
  }
});

test('a style that flickers on both sides is left out; a newly stable style is uncertain', () => {
  const faded = 'rgb(0, 0, 0)|none|16px|400|normal|none|none|0.4';
  const before = side([snap('load', [['Spinner', PLAIN], 'Body'])], [snap('load', [['Spinner', faded], 'Body'])]);
  const after = side([snap('load', [['Spinner', faded], 'Body'])], [snap('load', [['Spinner', faded], 'Body'])]);
  assert.equal(compareBehavior(before, before).status, 'same');
  assert.equal(compareBehavior(before, after).status, 'uncertain');
});

test('a real change next to self-changing content is still caught', () => {
  const steps = (id, total) => [snap('load', ['Order', `id: ${id}`, `Total: ${total}`])];
  const r = compareBehavior(side(steps('a1', 5), steps('b2', 5)), side(steps('c3', 0), steps('d4', 0)));
  assert.equal(r.status, 'changed');
  assert.deepEqual(r.differences.map((d) => d.message), ['text "Total: 5" → "Total: 0"']);
  assert.equal(r.ignored.length, 1);
});

test('a stable time is data, even when it looks like a clock; a clock ticking on both sides is noise', () => {
  const at = (t) => [snap('book', [t])];
  for (const [from, to] of [['Appointment 09:00', 'Appointment 10:00'], ['10:42 AM', '10:47 AM'], ['3 minutes ago', '8 minutes ago']]) {
    const r = compareBehavior(twice(at(from)), twice(at(to)));
    assert.equal(r.status, 'changed');
    assert.ok(r.differences[0].message.includes(to));
  }
  const clock = compareBehavior(side(at('10:42'), at('10:43')), side(at('10:44'), at('10:45')));
  assert.equal(clock.status, 'same');
  assert.equal(clock.ignored.length, 1);
});

test('changing text does not hide a consistent style change at that position', () => {
  const at = (text, style) => [snap('book', [[text, style]])];
  const r = compareBehavior(side(at('10:42', DARK), at('10:43', DARK)), side(at('10:44', LIGHT), at('10:45', LIGHT)));
  assert.equal(r.status, 'changed');
  assert.equal(r.differences[0].kind, 'style');
});

test('a URL that differs between runs of the same code is not compared', () => {
  const at = (url) => [snap('load', ['x'], { url })];
  const r = compareBehavior(side(at('/a?t=1'), at('/a?t=2')), side(at('/a?t=3'), at('/a?t=4')));
  assert.equal(r.status, 'same');
  assert.equal(r.ignored[0].what, 'URL');
});

test('reports without snapshots are skipped with the reason, never refused', () => {
  const steps = [snap('load', ['x'])];
  const none = compareBehavior(undefined, twice(steps));
  assert.equal(none.status, 'skipped');
  assert.match(none.reason, /before has no behavior snapshots \(measured with an older version\)/);
  assert.match(compareBehavior(undefined, undefined).reason, /before and after have no behavior snapshots/);
  const one = compareBehavior(twice(steps), side(steps));
  assert.equal(one.status, 'uncertain');
  assert.match(one.uncertain[0].message, new RegExp(`after has 1 usable behavior snapshot and the check needs ${MIN_SAMPLES}`));
  const other = compareBehavior(twice(steps), twice([snap('load', ['x']), snap('extra', ['y'])]));
  assert.equal(other.status, 'uncertain');
  assert.match(other.uncertain[0].message, /the scenario steps differ \(load vs load → extra\)/);
});

test('a step whose snapshot failed is not checked; the other steps still are', () => {
  const broken = { step: 'open', error: 'Execution context was destroyed' };
  const before = twice([snap('load', ['a']), snap('open', ['panel'])]);
  const after = side([snap('load', ['b']), broken], [snap('load', ['b']), snap('open', ['panel'])]);
  const r = compareBehavior(before, after);
  assert.equal(r.status, 'changed');
  assert.equal(r.checkedSteps, 1);
  assert.deepEqual(r.differences.map((d) => d.step), ['load']);
  assert.equal(r.uncertain[0].step, 'open');
  assert.match(r.uncertain[0].message, /Execution context was destroyed/);
  const nothing = compareBehavior(twice([broken]), twice([broken]));
  assert.equal(nothing.status, 'uncertain');
  assert.equal(nothing.checkedSteps, 0);
});

test('partial, truncated or unsettled evidence never confirms the page is the same', () => {
  const full = [snap('load', ['a']), snap('open', ['b'])];
  for (const reason of [{ error: 'No snapshot' }, { truncated: true }, { settled: false }]) {
    const partial = [full[0], { ...full[1], ...reason }];
    const r = compareBehavior(twice(full), side(full, partial));
    assert.equal(r.status, 'uncertain');
    assert.equal(r.uncertain[0].step, 'open');
  }
});

test('a difference captured while the page had not settled says so, and is still a difference', () => {
  const restless = snap('type', ['Results: 3'], { settled: false, unsettled: 'React still had work scheduled' });
  const r = compareBehavior(twice([snap('type', ['Results: 12'])]), twice([restless]));
  assert.equal(r.status, 'changed');
  assert.match(r.uncertain[0].message, /the page had not settled when it was captured \(React still had work scheduled\)/);
});

test('a sample that ran other steps than the first cannot be silently dropped', () => {
  const steps = [snap('load', ['x'])];
  const r = compareBehavior(side(steps, [snap('load', ['x']), snap('odd', ['y'])], steps), twice(steps));
  assert.equal(r.status, 'uncertain');
  assert.equal(r.samples.before, 2);
});

test('diffItems aligns repeated texts and pairs what took the place of what', () => {
  const items = (...keys) => keys.map((key) => ({ key, attr: '' }));
  const d = diffItems(items('Edit', 'A', 'Edit', 'B', 'Edit'), items('Edit', 'A', 'Edit', 'C', 'Edit', 'New'));
  assert.deepEqual(d.replaced.map((x) => [x.from.key, x.to.key]), [['B', 'C']]);
  assert.deepEqual(d.added.map((x) => x.item.key), ['New']);
  assert.deepEqual(d.removed, []);
  const moved = diffItems(items('a', 'b', 'c'), items('c', 'a', 'b'));
  assert.equal(moved.removed.length + moved.added.length + moved.replaced.length > 0, true, 'another order is a difference');
});

// ---------- settle(): when a snapshot may be taken ----------
// A page whose state is scripted per probe, and a clock that only moves when settle() waits.
function fakePage(states) {
  let t = 0, i = 0;
  return {
    page: { evaluate: async () => { const s = states[Math.min(i++, states.length - 1)]; if (s === 'navigating') throw new Error('Execution context was destroyed'); return s; }, waitForLoadState: async () => {} },
    wait: async (ms) => { t += ms; }, now: () => t, probes: () => i,
  };
}
const quiet = { commits: 3, mutations: 7, pending: false, animating: false };

test('settle: a quiet page is settled after the quiet window, not before', async () => {
  const f = fakePage([quiet]);
  const r = await settle(f.page, { quietMs: 400, timeoutMs: 5000, wait: f.wait, now: f.now });
  assert.equal(r.settled, true);
  assert.equal(r.waitedMs >= 400 && r.waitedMs < 600, true, `waited ${r.waitedMs} ms`);
});

test('settle: a transition still scheduled in React holds the snapshot back although no commit happens', async () => {
  const rendering = { ...quiet, pending: true };
  const f = fakePage([...Array(30).fill(rendering), { ...quiet, commits: 4, mutations: 9 }]);
  const r = await settle(f.page, { quietMs: 400, timeoutMs: 5000, wait: f.wait, now: f.now });
  assert.equal(r.settled, true);
  assert.equal(r.waitedMs >= 30 * 50 + 400, true, `settled only after the deferred render committed (waited ${r.waitedMs} ms)`);
});

test('settle: a running transition, an open request, new commits and DOM changes all restart the quiet window', async () => {
  for (const [busy, why] of [[{ ...quiet, animating: true }, /CSS transition or animation/], [{ ...quiet, pending: true }, /React still had work scheduled/]]) {
    const f = fakePage([busy]);
    const r = await settle(f.page, { quietMs: 400, timeoutMs: 1000, wait: f.wait, now: f.now });
    assert.equal(r.settled, false);
    assert.match(r.why, why);
  }
  let n = 0;
  const counting = { evaluate: async () => ({ ...quiet, commits: n++ }), waitForLoadState: async () => {} };
  const f = fakePage([]);
  assert.match((await settle(counting, { quietMs: 400, timeoutMs: 1000, wait: f.wait, now: f.now })).why, /React kept committing/);
  let m = 0;
  const mutating = { evaluate: async () => ({ ...quiet, mutations: m++ }), waitForLoadState: async () => {} };
  assert.match((await settle(mutating, { quietMs: 400, timeoutMs: 1000, wait: f.wait, now: f.now })).why, /the DOM kept changing/);
  const g = fakePage([quiet]);
  assert.match((await settle(g.page, { quietMs: 400, timeoutMs: 1000, inflight: () => 1, wait: g.wait, now: g.now })).why, /fetch\/XHR request was in flight/);
});

test('settle: a page that is navigating is waited for instead of failing', async () => {
  const f = fakePage(['navigating', 'navigating', quiet]);
  const r = await settle(f.page, { quietMs: 400, timeoutMs: 5000, wait: f.wait, now: f.now });
  assert.equal(r.settled, true);
});

test('settleTimeouts grow with the CPU throttle', () => {
  assert.equal(settleTimeouts(4).timeoutMs, 5000);
  assert.equal(settleTimeouts(1).timeoutMs, 5000);
  assert.equal(settleTimeouts(8).timeoutMs, 10000);
});
