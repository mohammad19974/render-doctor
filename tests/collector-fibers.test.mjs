// Why a component rendered, read off React's fibers (collector/fibers.js). The fibers here are
// made by hand with the fields React 17–19 use: tag, type, memoizedProps, memoizedState (the
// hook list), alternate, return, child, dependencies, _debugOwner, key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffProps, stateChanged, contextChanged, recordMount, fnVerdict, ownerFiber, elementFiber, unwrap, untouched, underReset,
  keyFollowsOwner, noteRunner, linked, MEMO_WRAPPER } from '../skills/fix-rerenders/scripts/collector/fibers.js';
import { renderBucket } from '../skills/fix-rerenders/scripts/collector/values.js';

// ---------- hand-made fibers ----------
const FUNCTION = 0, CLASS = 1, FORWARD_REF = 11, SIMPLE_MEMO = 15;
const useState = (value) => ({ memoizedState: value, queue: { dispatch() {} } });
const useStore = (value) => ({ memoizedState: value, queue: { value, getSnapshot() {} } });
const useMemo = (value, deps) => ({ memoizedState: [value, deps], queue: null });
const useCallback = useMemo;
const useEffect = (deps) => ({ memoizedState: { tag: 9, create() {}, deps }, queue: null });
const hookList = (hooks) => { hooks.forEach((h, i) => { h.next = hooks[i + 1] || null; }); return hooks[0] || null; };
const contexts = (reads) => { const list = reads.map(([context, memoizedValue]) => ({ context, memoizedValue })); list.forEach((d, i) => { d.next = list[i + 1] || null; }); return list.length ? { firstContext: list[0] } : null; };

// A fiber as it is after its first render.
function mount({ tag = FUNCTION, type = function Component() {}, props = {}, hooks = [], reads = [], owner = null, parent = null, key = null, state } = {}) {
  const f = { tag, type, key, memoizedProps: props, memoizedState: tag === CLASS ? state : hookList(hooks), dependencies: contexts(reads),
    alternate: null, return: parent, child: null, _debugOwner: owner };
  if (parent && !parent.child) parent.child = f;
  recordMount(f); // what the collector does for every mounted component
  return f;
}
// The same instance after another render: a new fiber, alternate of the previous one.
function update(prev, { props = prev.memoizedProps, hooks, reads, state, parent = prev.return, owner = prev._debugOwner } = {}) {
  const f = { ...prev, memoizedProps: props, alternate: prev, return: parent, _debugOwner: owner,
    memoizedState: prev.tag === CLASS ? (state === undefined ? prev.memoizedState : state) : hooks ? hookList(hooks) : prev.memoizedState,
    dependencies: reads ? contexts(reads) : prev.dependencies };
  prev.alternate = f;
  return f;
}
const cause = (fiber, scheduled = false) => { const p = diffProps(fiber), s = stateChanged(fiber, scheduled), c = contextChanged(fiber); return { p, s, c, bucket: renderBucket(s, p, c) }; };

// ---------- B1: values as they were when they rendered ----------
test('state mutated in place and stored as a copy is a real state change, and a real prop change below', () => {
  const sel = new Set(['a']);
  const owner = mount({ hooks: [useState(sel)] });
  const view = mount({ tag: SIMPLE_MEMO, props: { sel }, owner });
  sel.add('b'); // the click handler: sel.add(x); setSel(new Set(sel))
  const next = new Set(sel);
  const { s, bucket } = cause(update(owner, { hooks: [useState(next)] }));
  assert.equal(s[0].eq, false);
  assert.equal(bucket, 'state');
  const child = cause(update(view, { props: { sel: next } }));
  assert.deepEqual(child.p.changed, ['sel']);
  assert.equal(child.bucket, 'props');
});

test('state set to a new object with the same content is equal-state; the force-update idiom is not', () => {
  const pointer = { inside: true }, tick0 = {};
  const list = mount({ hooks: [useState(pointer), useState(tick0)] });
  const hover = cause(update(list, { hooks: [useState({ inside: true }), useState(tick0)] }));
  assert.deepEqual(hover.s.map((h) => [h.i, h.eq]), [[0, true]]);
  assert.equal(hover.bucket, 'equal-state');
  const tick = cause(update(list, { hooks: [useState(pointer), useState({})] }));
  assert.deepEqual(tick.s.map((h) => [h.i, h.eq]), [[1, false]]); // setTick({}) wants its render
  assert.equal(tick.bucket, 'state');
});

test('a store snapshot is marked as a store (a cascade through it has no named writer)', () => {
  const reader = mount({ hooks: [useStore({ v: 1 })] });
  const { s } = cause(update(reader, { hooks: [useStore({ v: 2 })] }));
  assert.equal(s[0].store, true);
  assert.equal(cause(update(mount({ hooks: [useState(1)] }), { hooks: [useState(2)] })).s[0].store, false);
});

test('recordMount: props, state, hook dependencies and context values are all compared as they were at mount', () => {
  const Ctx = { displayName: 'ThemeContext' };
  const style = { padding: 2 }, options = { passive: true }, theme = { mode: 'dark' }, cfg = { a: 1 };
  const c = mount({ props: { style }, hooks: [useState(cfg), useEffect([options])], reads: [[Ctx, theme]] });
  style.padding = 3; options.passive = false; theme.mode = 'light'; cfg.a = 2; // all mutated after the render
  const next = update(c, { props: { style: { padding: 3 } }, hooks: [useState({ a: 2 }), useEffect([{ passive: false }])], reads: [[Ctx, { mode: 'light' }]] });
  const { p, s, c: ctx } = cause(next);
  assert.deepEqual(p.changed, ['style']);
  assert.equal(s[0].eq, false);
  assert.deepEqual(ctx.map((x) => [x.name, x.unstable, x.unknown]), [['ThemeContext', false, false]]);
});

// ---------- B3: what cannot be read is unknown ----------
test('a prop of getters (react-hook-form formState) is unknown: the render is not judged, never avoidable', () => {
  const formState = () => Object.defineProperty({}, 'isDirty', { get() { return true; } });
  const view = mount({ tag: SIMPLE_MEMO, props: { formState: formState(), id: 1 } });
  const { p, bucket } = cause(update(view, { props: { formState: formState(), id: 1 } }));
  assert.deepEqual(p.unknown, ['formState']);
  assert.equal(p.whys.formState, 'hidden-keys');
  assert.deepEqual(p.unstable, []);
  assert.equal(bucket, 'unknown-props');
  // With a prop that really changed, the render is simply needed.
  assert.equal(cause(update(view, { props: { formState: formState(), id: 2 } })).bucket, 'props');
});

test('children: equal small elements are unstable, anything else is "children changed" (not judged)', () => {
  const el = (type, props) => ({ $$typeof: Symbol.for('react.transitional.element'), type, key: null, props });
  const box = mount({ props: { children: el('b', { n: 1 }) } });
  assert.equal(cause(update(box, { props: { children: el('b', { n: 1 }) } })).bucket, 'unstable-props');
  assert.equal(cause(update(box, { props: { children: el('b', { n: 2 }) } })).bucket, 'children');
  const fn = mount({ props: { children: (x) => x } });
  assert.equal(cause(update(fn, { props: { children: (x) => x } })).bucket, 'children'); // a render prop: closure unknown
});

test('a prop that disappeared is a real change; the same props object is "self"', () => {
  const c = mount({ props: { a: 1, b: 2 } });
  assert.deepEqual(cause(update(c, { props: { a: 1 } })).p.changed, ['b']);
  assert.equal(cause(update(c)).bucket, 'self');
  assert.equal(cause(update(c, { props: { a: 1, b: 2 } })).bucket, 'parent');
});

// ---------- B2: functions by where they come from ----------
const make = (query) => (i) => `${i}:${query}`; // the same code, another closure
test('a useCallback whose dependency really changed is a real prop change: the memo works, nothing to fix', () => {
  const before = make('a'), after = make('ab');
  const owner = mount({ hooks: [useState('a'), useCallback(before, ['a'])] });
  const list = mount({ tag: SIMPLE_MEMO, props: { renderItem: before }, owner });
  const ownerNow = update(owner, { hooks: [useState('ab'), useCallback(after, ['ab'])] });
  const { p, bucket } = cause(update(list, { props: { renderItem: after }, owner: ownerNow }));
  assert.deepEqual(p.changed, ['renderItem']);
  assert.equal(bucket, 'props');
  assert.equal(fnVerdict(before, after, ownerNow), 'changed');
});

test('a useCallback re-made only because a dependency is a new-but-equal object is unstable (the F15 chain)', () => {
  const before = make(1), after = make(1);
  const owner = mount({ hooks: [useCallback(before, [{ passive: true }])] });
  const row = mount({ tag: SIMPLE_MEMO, props: { renderItem: before }, owner });
  const ownerNow = update(owner, { hooks: [useCallback(after, [{ passive: true }])] });
  const { p, bucket } = cause(update(row, { props: { renderItem: after }, owner: ownerNow }));
  assert.deepEqual(p.unstable, ['renderItem']); // also for a function that runs during render: its inputs are equal
  assert.equal(p.kinds.renderItem, 'function');
  assert.equal(bucket, 'unstable-props');
});

test('a function created during render: a handler is unstable (it cannot change the output), a render prop is unknown', () => {
  const owner = mount({ hooks: [useState(0)] });
  const row = mount({ tag: SIMPLE_MEMO, props: { onSelect: make(1), renderItem: make(1) }, owner });
  const ownerNow = update(owner, { hooks: [useState(1)] });
  const handler = cause(update(row, { props: { onSelect: make(2), renderItem: row.memoizedProps.renderItem }, owner: ownerNow }));
  assert.deepEqual(handler.p.unstable, ['onSelect']);
  assert.equal(handler.bucket, 'unstable-props');
  const render = cause(update(row, { props: { onSelect: row.memoizedProps.onSelect, renderItem: make(2) }, owner: ownerNow }));
  assert.deepEqual(render.p.unknown, ['renderItem']);
  assert.equal(render.p.whys.renderItem, 'function');
  assert.equal(render.bucket, 'unknown-props');
});

test('a function passed down through a component is traced to the useCallback above it', () => {
  const before = make('a'), after = make('b');
  const app = mount({ hooks: [useState('a'), useCallback(before, ['a'])] });
  const list = mount({ props: { onSelect: before }, owner: app });
  const row = mount({ tag: SIMPLE_MEMO, props: { onSelect: before }, owner: list });
  const appNow = update(app, { hooks: [useState('b'), useCallback(after, ['b'])] });
  const listNow = update(list, { props: { onSelect: after }, owner: appNow });
  // `onSelect` is a handler name, and still a real change: its dependency changed.
  assert.deepEqual(cause(update(row, { props: { onSelect: after }, owner: listNow })).p.changed, ['onSelect']);
});

test('function verdicts: other code is a change; bound functions and unreadable dependencies are unknown; no dependency array is a new function every render', () => {
  const owner = mount({});
  assert.equal(fnVerdict((a) => a, (b) => b, owner), 'changed');
  const f = function f() {};
  assert.equal(fnVerdict(f.bind(null), f.bind(null), owner), 'unknown');
  const row = mount({ tag: SIMPLE_MEMO, props: { onPick: f.bind(null) }, owner });
  const bound = cause(update(row, { props: { onPick: f.bind(null) } }));
  assert.deepEqual(bound.p.unknown, ['onPick']);
  assert.equal(bound.p.whys.onPick, 'bound-function');
  class Model {}
  const a = make(1), b = make(1);
  const withModel = mount({ hooks: [useCallback(a, [new Model()])] });
  assert.equal(fnVerdict(a, b, update(withModel, { hooks: [useCallback(b, [new Model()])] })), 'unknown');
  const c = make(1), d = make(1);
  const noDeps = mount({ hooks: [useCallback(c, null)] });
  assert.equal(fnVerdict(c, d, update(noDeps, { hooks: [useCallback(d, null)] })), 'identity');
});

test('a useCallback that depends on another function follows that function: changed above means changed below', () => {
  const load1 = make('q1'), load2 = make('q2'), run1 = make('x'), run2 = make('x');
  const owner = mount({ hooks: [useState('q1'), useCallback(load1, ['q1']), useCallback(run1, [load1])] });
  const now = update(owner, { hooks: [useState('q2'), useCallback(load2, ['q2']), useCallback(run2, [load2])] });
  assert.equal(fnVerdict(run1, run2, now), 'changed');
  // The inner function is created during render: all that is known of the outer one is its identity.
  const inline1 = make(1), inline2 = make(1), outer1 = make('y'), outer2 = make('y');
  const o2 = mount({ hooks: [useCallback(outer1, [inline1])] });
  assert.equal(fnVerdict(outer1, outer2, update(o2, { hooks: [useCallback(outer2, [inline2])] })), 'identity');
});

// ---------- B5: memo(forwardRef), memo(C, compare), memo(Class): one component, two fibers ----------
test('the component inside a memo wrapper takes the element identity of the wrapper', () => {
  const app = mount({});
  const wrapper = { tag: MEMO_WRAPPER, type: { $$typeof: Symbol.for('react.memo') }, key: 'row-1', memoizedProps: {}, memoizedState: null, alternate: null, return: app, child: null, _debugOwner: app, _debugStack: { stack: 'Error\n at App (http://x/src/App.jsx:9:3)' } };
  const inner = mount({ tag: FORWARD_REF, parent: wrapper, owner: wrapper }); // React makes the wrapper the inner fiber's owner
  wrapper.child = inner;
  assert.equal(elementFiber(inner), wrapper); // key, creation site
  assert.equal(elementFiber(inner).key, 'row-1');
  assert.equal(unwrap(wrapper), inner); // the fiber that renders, has hooks and takes the time
  assert.equal(ownerFiber(inner), app); // not the wrapper
  assert.equal(elementFiber(app), app);
  // A child created by the inner component is owned by the inner fiber, whichever fiber React names.
  assert.equal(ownerFiber(mount({ owner: wrapper })), inner);
  // memo(memo(forwardRef())): two wrappers.
  const outer = { ...wrapper, child: wrapper, return: app };
  wrapper.return = outer;
  assert.equal(elementFiber(inner), outer);
  assert.equal(unwrap(outer), inner);
});

// ---------- B6: kept content shown again ----------
test('untouched: a fiber under a parent whose two versions share their child was not rendered in this commit', () => {
  const boundary = mount({});
  const shellOld = mount({ parent: boundary });
  const leaf = mount({ parent: shellOld });
  // React re-used Shell's subtree: the new Shell points at the SAME Leaf fiber.
  const shellNew = update(shellOld);
  shellNew.child = leaf; shellOld.child = leaf;
  assert.equal(untouched(leaf), true);
  // Shell rendered: its child is a new fiber (the alternate of the old one).
  const leafNew = update(leaf, { parent: shellNew });
  shellNew.child = leafNew;
  assert.equal(untouched(leafNew), false);
  // A fresh mount has parents without an alternate.
  assert.equal(untouched(mount({ parent: mount({}) })), false);
});

// ---------- B7: a key changed on purpose ----------
test('keyFollowsOwner: the key changed as a state hook, a prop or a class field of the owner did', () => {
  const owner = mount({ hooks: [useState('x'), useState(3)] });
  const form = mount({ owner: update(owner, { hooks: [useState('x'), useState(4)] }), key: '4' });
  assert.equal(keyFollowsOwner(form, '3', '4'), true);
  assert.equal(keyFollowsOwner(form, 'form-3', 'form-4'), true);
  assert.equal(keyFollowsOwner(form, '0.4821', '0.9137'), false); // Math.random()
  const byProp = mount({ props: { userId: 'u1' } });
  assert.equal(keyFollowsOwner(mount({ owner: update(byProp, { props: { userId: 'u2' } }) }), 'u1', 'u2'), true);
  const cls = mount({ tag: CLASS, state: { step: 1 } });
  assert.equal(keyFollowsOwner(mount({ owner: update(cls, { state: { step: 2 } }) }), 'step-1', 'step-2'), true);
  assert.equal(keyFollowsOwner(mount({ owner: mount({}) }), '1', '2'), false); // the owner did not re-render
  assert.equal(keyFollowsOwner(mount({}), '1', '2'), false); // no owner
});

test('underReset: everything mounted below a deliberate reset is part of it', () => {
  const form = mount({}), field = mount({ parent: mount({ parent: form }) });
  assert.equal(underReset(new Set([form]), field), true);
  assert.equal(underReset(new Set([mount({})]), field), false);
  assert.equal(underReset(null, field), false);
});

// ---------- B8: which component's effect could have scheduled the next commit ----------
test('linked: a commit is linked to an effect of the previous one when its scheduler ran that effect or sits above it', () => {
  const app = mount({}), parent = mount({ parent: app }), child = mount({ parent }), sibling = mount({ parent: app });
  const fx = { anc: new Set(), n: 0, over: false };
  noteRunner(fx, child); // child's effect ran
  assert.equal(linked(fx, child), true);
  assert.equal(linked(fx, parent), true); // the child called a setter its parent passed down
  assert.equal(linked(fx, update(parent)), true); // either version of the fiber
  assert.equal(linked(fx, sibling), false); // a timer's setState in an unrelated component
  assert.equal(linked(null, child), false);
  // A large mount is not tracked fiber by fiber: anything may be linked.
  const big = { anc: new Set(), n: 0, over: false };
  for (let i = 0; i < 400; i++) noteRunner(big, mount({ parent: app }));
  assert.equal(big.over, true);
  assert.equal(linked(big, sibling), true);
  assert.ok(big.anc.size <= 302);
});

// ---------- B9: context reads by context, not by position ----------
test('a context read conditionally (use) shifts positions: only a context whose own value changed is reported', () => {
  const User = { displayName: 'UserContext' }, Theme = { displayName: 'ThemeContext' };
  const theme = { mode: 'dark' };
  const c = mount({ reads: [[Theme, theme]] });
  // Next render reads User first, then Theme: by position, "Theme changed" from the theme to the user.
  const next = update(c, { reads: [[User, { name: 'ann' }], [Theme, theme]] });
  assert.deepEqual(contextChanged(next), []);
  // And back, with Theme really changed.
  const back = update(next, { reads: [[Theme, { mode: 'light' }]] });
  assert.deepEqual(contextChanged(back).map((x) => [x.name, x.unstable, x.unknown]), [['ThemeContext', false, false]]);
});

test('context values: a new object with the same content is unstable, unreadable content is unknown, one context read twice counts once', () => {
  const Theme = { displayName: 'ThemeContext' }, Form = { Provider: { displayName: 'FormContext' } }, Fn = {};
  class Client {}
  const c = mount({ reads: [[Theme, { mode: 'dark' }], [Theme, { mode: 'dark' }], [Form, new Client()], [Fn, () => 1]] });
  const dark = { mode: 'dark' };
  const next = update(c, { reads: [[Theme, dark], [Theme, dark], [Form, new Client()], [Fn, () => 1]] });
  assert.deepEqual(contextChanged(next).map((x) => [x.name, x.unstable, x.unknown]),
    [['ThemeContext', true, false], ['FormContext', false, true], ['Context', false, true]]);
  assert.equal(renderBucket(false, diffProps(next), contextChanged(next)), 'unknown-context');
});

// ---------- B12: getDerivedStateFromProps ----------
test('a class with getDerivedStateFromProps gets a new state object every render: a state change only when a field changed or it called setState', () => {
  class Derived { static getDerivedStateFromProps() { return {}; } }
  const c = mount({ tag: CLASS, type: Derived, props: { n: 1 }, state: { doubled: 2 } });
  const sameFields = update(c, { props: { n: 1 }, state: { doubled: 2 } });
  assert.equal(stateChanged(sameFields, false), false);
  assert.equal(cause(sameFields).bucket, 'parent'); // the parent re-rendered with equal props
  assert.equal(stateChanged(sameFields, true), true); // React says it scheduled this commit: its own setState
  assert.equal(stateChanged(update(c, { state: { doubled: 4 } }), false), true);
  class Plain {}
  const p = mount({ tag: CLASS, type: Plain, state: { open: false } });
  assert.equal(stateChanged(update(p, { state: { open: false } }), false), true); // setState({ open: false }): its own update
});

// ---------- B2b: a same-code closure is "identity" only when it is known to be made during render ----------
// Verdicts are cached per function, so every test makes its own pair.
const closures = () => { const mk = () => () => 1; return [mk(), mk()]; };

test('fnVerdict: a function created during render in an owner that does not hold it is identity (baseline)', () => {
  const [a, b] = closures();
  assert.equal(fnVerdict(a, b, mount({ hooks: [useState(0)] })), 'identity');
});

test('fnVerdict: an owner with React Compiler\'s memo cache cannot be judged: unknown', () => {
  const [a, b] = closures();
  const owner = mount({ hooks: [useState(0)] });
  owner.updateQueue = { memoCache: { data: [], index: 0 } };
  assert.equal(fnVerdict(a, b, owner), 'unknown');
});

test('fnVerdict: no owner to look at is unknown', () => {
  const [a, b] = closures();
  assert.equal(fnVerdict(a, b, null), 'unknown');
});

test('fnVerdict: a function received as a prop by a component with no owner is unknown', () => {
  const [a, b] = closures();
  const start = mount({ tag: SIMPLE_MEMO, props: { onSave: b } });
  assert.equal(start._debugOwner, null);
  assert.equal(fnVerdict(a, b, start), 'unknown');
});

test('fnVerdict: a function that is the owner\'s context value, or a property of it, is unknown', () => {
  const Ctx = { displayName: 'Ctx' };
  const [a, b] = closures();
  const owner = mount({ hooks: [useState(0)] });
  owner.dependencies = { firstContext: { context: Ctx, memoizedValue: { onSave: b }, next: null } };
  assert.equal(fnVerdict(a, b, owner), 'unknown');
  const [c, d] = closures();
  const direct = mount({ hooks: [useState(0)] });
  direct.dependencies = { firstContext: { context: Ctx, memoizedValue: d, next: null } };
  assert.equal(fnVerdict(c, d, direct), 'unknown');
});

test('fnVerdict: a function held by a state hook of the owner, directly or as a property, is unknown', () => {
  const [a, b] = closures();
  const direct = mount({ hooks: [{ memoizedState: b, queue: {} }] });
  assert.equal(fnVerdict(a, b, direct), 'unknown');
  const [c, d] = closures();
  const nested = mount({ hooks: [{ memoizedState: { onSave: d }, queue: {} }] });
  assert.equal(fnVerdict(c, d, nested), 'unknown');
});

test('diffProps: a new same-code handler on an element with no owner is unknown, not unstable', () => {
  const [a, b] = closures();
  const row = mount({ tag: SIMPLE_MEMO, props: { onClick: a, id: 1 } });
  assert.equal(row._debugOwner, null);
  const { p, bucket } = cause(update(row, { props: { onClick: b, id: 1 } }));
  assert.ok(p.unknown.includes('onClick'), `unknown: ${JSON.stringify(p.unknown)}`);
  assert.ok(!p.unstable.includes('onClick'), `unstable: ${JSON.stringify(p.unstable)}`);
  assert.equal(bucket, 'unknown-props');
});

// ---------- a same-data remount that is a move to another parent is not an unstable key ----------
import * as fibersModule from '../skills/fix-rerenders/scripts/collector/fibers.js';
const reparented = (...args) => {
  assert.equal(typeof fibersModule.reparented, 'function', 'fibers.js must export reparented');
  return fibersModule.reparented(...args);
};

test('reparented: a card moved between two surviving columns is a move', () => {
  const board = mount({});
  const col1 = mount({ parent: board }), col2Then = mount({ parent: board });
  const col2 = update(col2Then); // the column the card lands in re-rendered for it
  const card = mount({ key: 'c1', parent: col2 });
  assert.equal(reparented({ key: 'c1', parent: col1 }, card, new Set()), true);
});

test('reparented: a parent created in this commit is a wrapper that appeared, not a move (a remount)', () => {
  const list = mount({});
  const row = mount({ key: 'r1', parent: list });
  const highlight = mount({ key: 'r1', parent: list }); // new: no alternate
  const rowNow = mount({ key: 'r1', parent: highlight });
  assert.equal(reparented({ key: 'r1', parent: list }, rowNow, new Set([row])), false);
});

test('reparented: an old parent that unmounted in the same commit is not a move (a wrapper whose type switched)', () => {
  const board = mount({});
  const col1 = mount({ parent: board }), col2 = mount({ parent: board });
  const card = mount({ key: 'c1', parent: col2 });
  assert.equal(reparented({ key: 'c1', parent: col1 }, card, new Set([col1])), false);
  const col1Now = update(col1); // col1 is its alternate
  assert.equal(reparented({ key: 'c1', parent: col1Now }, card, new Set([col1])), false);
  assert.equal(reparented({ key: 'c1', parent: col1 }, card, new Set([col1Now])), false);
});

test('reparented: a different key, or no old key, is not a move', () => {
  const board = mount({});
  const col1 = mount({ parent: board }), col2 = mount({ parent: board });
  const card = mount({ key: 'c1', parent: col2 });
  assert.equal(reparented({ key: 'c2', parent: col1 }, card, new Set()), false);
  assert.equal(reparented({ key: null, parent: col1 }, card, new Set()), false);
  assert.equal(reparented({ key: null, parent: col1 }, mount({ key: null, parent: col2 }), new Set()), false);
  assert.equal(reparented({ key: 'c1', parent: null }, card, new Set()), false);
});

test('reparented: the same parent (or its alternate) is a remount in place, not a move', () => {
  const board = mount({});
  const col1 = mount({ parent: board });
  const col1Now = update(col1);
  assert.equal(reparented({ key: 'c1', parent: col1 }, mount({ key: 'c1', parent: col1 }), new Set()), false);
  assert.equal(reparented({ key: 'c1', parent: col1 }, mount({ key: 'c1', parent: col1Now }), new Set()), false);
  assert.equal(reparented({ key: 'c1', parent: col1Now }, mount({ key: 'c1', parent: col1 }), new Set()), false);
});

test('reparented: when the unmounted fibers are unknown (null) it is never a move', () => {
  const board = mount({});
  const col1 = mount({ parent: board }), col2 = mount({ parent: board });
  const card = mount({ key: 'c1', parent: col2 });
  assert.equal(reparented({ key: 'c1', parent: col1 }, card, null), false);
});

test('reparented: for the inner fiber of a memo wrapper the key and the parent are the wrapper\'s', () => {
  const board = mount({});
  const col1 = mount({ parent: board }), col2 = update(mount({ parent: board }));
  const wrapper = { tag: MEMO_WRAPPER, type: { $$typeof: Symbol.for('react.memo') }, key: 'c1', memoizedProps: {}, memoizedState: null, alternate: null, return: col2, child: null, _debugOwner: null };
  const inner = mount({ tag: FORWARD_REF, key: null, parent: wrapper });
  wrapper.child = inner;
  assert.equal(reparented({ key: 'c1', parent: col1 }, inner, new Set()), true);
  assert.equal(reparented({ key: 'c2', parent: col1 }, inner, new Set()), false); // the inner fiber's own key (null) is not used
  assert.equal(reparented({ key: 'c1', parent: col2 }, inner, new Set()), false); // the wrapper's parent is the new parent
  assert.equal(reparented({ key: null, parent: col1 }, inner, new Set()), false);
});
