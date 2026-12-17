// The collector's "equal by value" rules decide F1, F2, F15 and F16: a value that is wrongly
// equal reports a needed render as waste, a value that is wrongly different hides real waste.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { valueEqual, valueKind, preview, depDiff, forcedUpdate, dataSignature, parseFrame, cleanUrl,
  record, compareValues, compareNow, unknownWhy, sameCode, frameFile, isHandlerName, shallowSame, keyTracks, MAX_KEYS, MAX_NODES }
  from '../skills/fix-rerenders/scripts/collector/values.js';

const ELEMENT = Symbol.for('react.transitional.element');
const el = (type, props, key = null) => ({ $$typeof: ELEMENT, type, key, props });

test('valueEqual: primitives follow Object.is', () => {
  assert.equal(valueEqual(1, 1), true);
  assert.equal(valueEqual(NaN, NaN), true);
  assert.equal(valueEqual(0, -0), false);
  assert.equal(valueEqual('a', 'b'), false);
  assert.equal(valueEqual(1, '1'), false);
  assert.equal(valueEqual(null, undefined), false);
  assert.equal(valueEqual(null, {}), false);
});

test('valueEqual: plain objects and arrays by content', () => {
  assert.equal(valueEqual({ padding: 2 }, { padding: 2 }), true);
  assert.equal(valueEqual({ padding: 2 }, { padding: 3 }), false);
  assert.equal(valueEqual({ a: 1 }, { a: 1, b: undefined }), false);
  assert.equal(valueEqual([1, 'x', { id: 1 }], [1, 'x', { id: 1 }]), true);
  assert.equal(valueEqual([1, 2], [2, 1]), false);
  assert.equal(valueEqual([], {}), false);
  assert.equal(valueEqual(Object.create(null), Object.create(null)), true);
});

test('valueEqual is bounded: deeper than 3 levels or more than 50 keys is never called equal', () => {
  const deep = () => ({ a: { b: { c: { d: { e: 1 } } } } });
  assert.equal(valueEqual(deep(), deep()), false);
  assert.equal(valueEqual({ a: { b: { c: { d: 1 } } } }, { a: { b: { c: { d: 1 } } } }), true);
  const wide = () => Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i]));
  assert.equal(valueEqual(wide(), wide()), false);
  assert.equal(valueEqual(Array(51).fill(0), Array(51).fill(0)), false);
  assert.equal(valueEqual(Array(50).fill(0), Array(50).fill(0)), true);
});

test('valueEqual: dates by time, Maps and Sets by entries', () => {
  assert.equal(valueEqual(new Date(5), new Date(5)), true);
  assert.equal(valueEqual(new Date(5), new Date(6)), false);
  assert.equal(valueEqual(new Map([['a', { x: 1 }]]), new Map([['a', { x: 1 }]])), true);
  assert.equal(valueEqual(new Map([['a', 1]]), new Map([['b', 1]])), false);
  assert.equal(valueEqual(new Set([1, 2]), new Set([2, 1])), false); // order now matters
  assert.equal(valueEqual(new Set([1]), new Set([2])), false);
  assert.equal(valueEqual(new Set([{ x: 1 }]), new Set([{ x: 1 }])), false); // set members by identity
});

test('valueEqual: class instances keep their content out of own keys, so they are never equal', () => {
  class Model { constructor(id) { this.id = id; } }
  assert.equal(valueEqual(new Model(1), new Model(1)), false);
  assert.equal(valueEqual(new URL('http://a/b'), new URL('http://a/b')), false);
  assert.equal(valueEqual(/x/, /x/), false);
  assert.equal(valueEqual(Promise.resolve(1), Promise.resolve(1)), false);
});

test('valueEqual: functions with the same name, arity and source are "the same function, new closure"', () => {
  const make = (n) => function onSelect(id) { return id + n; };
  assert.equal(valueEqual(make(1), make(1)), true);
  assert.equal(valueEqual(make(1), make(2)), true); // documented upper bound: closures over other values also match
  assert.equal(valueEqual((a) => a, (a, b) => a), false);
  assert.equal(valueEqual(function a() {}, function b() {}), false);
});

test('valueEqual: bound and native functions are never equal', () => {
  const f = function f() {};
  assert.equal(valueEqual(f.bind(null), f.bind(null)), false);
  assert.equal(valueEqual(Math.max, Math.min), false);
});

test('valueEqual: React elements by type, key and props', () => {
  const Icon = () => null;
  assert.equal(valueEqual(el(Icon, { size: 2 }), el(Icon, { size: 2 })), true);
  assert.equal(valueEqual(el(Icon, { size: 2 }), el(Icon, { size: 3 })), false);
  assert.equal(valueEqual(el(Icon, {}, 'a'), el(Icon, {}, 'b')), false);
  assert.equal(valueEqual(el('div', {}), el('span', {})), false);
  assert.equal(valueEqual(el(Icon, {}), { type: Icon, key: null, props: {} }), false);
});

test('valueKind names what an unstable value is, which decides its fix', () => {
  assert.equal(valueKind(() => {}), 'function');
  assert.equal(valueKind([]), 'array');
  assert.equal(valueKind(el('div', {})), 'element');
  assert.equal(valueKind(new Date()), 'date');
  assert.equal(valueKind({}), 'object');
});

test('preview is short and never includes whole values', () => {
  assert.equal(preview('hello'), 'string "hello"');
  assert.equal(preview('a very long string indeed'), 'string "a very long stri…"');
  assert.equal(preview(3), 'number 3');
  assert.equal(preview(true), 'boolean true');
  assert.equal(preview([1, 2, 3]), 'array(3)');
  assert.equal(preview({ inside: true }), 'object{inside}');
  assert.equal(preview({ a: 1, b: 2, c: 3, d: 4 }), 'object{a,b,c,d}');
  assert.equal(preview({ a: 1, b: 2, c: 3, d: 4, e: 5 }), 'object{a,b,c,d,…}');
  assert.equal(preview(new Map([[1, 2]])), 'Map(1)');
  assert.equal(preview(new Set([1, 2])), 'Set(2)');
  assert.equal(preview(null), 'null');
  assert.equal(preview(undefined), 'undefined');
});

// A previous dependency is compared as it was recorded when it rendered (see "as it was" below).
const seen = (v) => { record(v); return v; };
test('depDiff: which dependencies changed, and whether all of them are equal by value', () => {
  const items = [1];
  assert.deepEqual(depDiff([items, seen({ n: 1 })], [items, { n: 1 }]), { changed: [1], allEqual: true });
  assert.deepEqual(depDiff([items, seen({ n: 1 })], [items, { n: 2 }]), { changed: [1], allEqual: false });
  assert.deepEqual(depDiff([seen({ n: 1 }), 'a'], [{ n: 1 }, 'b']), { changed: [0, 1], allEqual: false });
  assert.deepEqual(depDiff([1, 2], [1, 2]), { changed: [], allEqual: true });
});

test('depDiff: a dependency whose content is unknown is not "equal", and every new dependency is recorded for the next render', () => {
  assert.deepEqual(depDiff([{ n: 1 }], [{ n: 1 }]), { changed: [0], allEqual: false }); // previous value never recorded
  class Model {}
  assert.deepEqual(depDiff([seen(new Model())], [new Model()]), { changed: [0], allEqual: false });
  // The second dependency is not compared once the first one differs, but it must be recorded:
  const next = [2, { n: 1 }];
  depDiff([1, seen({ n: 0 })], next);
  assert.deepEqual(depDiff(next, [2, { n: 1 }]), { changed: [1], allEqual: true });
  // The collector passes its own comparison (functions by where they come from).
  assert.deepEqual(depDiff([() => 1], [() => 1], () => 'equal'), { changed: [0], allEqual: true });
  assert.deepEqual(depDiff([() => 1], [() => 1], () => 'unknown'), { changed: [0], allEqual: false });
});

test('depDiff: a dependency list that changed length or is missing cannot be compared', () => {
  assert.equal(depDiff([1], [1, 2]), null);
  assert.equal(depDiff(null, [1]), null);
  assert.equal(depDiff([1], null), null);
});

test('forcedUpdate: only the two force-update idioms are exempt from equal-value waste', () => {
  assert.equal(forcedUpdate({}), true); // setTick({})
  assert.equal(forcedUpdate({ inst: { value: 1, getSnapshot() {} } }), true); // useSyncExternalStore shim
  assert.equal(forcedUpdate({ inside: true }), false);
  assert.equal(forcedUpdate({ user: {}, cart: {} }), false);
  assert.equal(forcedUpdate({ inst: {} }), false);
  assert.equal(forcedUpdate([]), false);
  assert.equal(forcedUpdate(new Map()), false);
});

test('dataSignature: primitive props, dates and small plain objects by value', () => {
  const a = dataSignature({ id: 7, label: 'x', on: true, when: new Date(5), style: { padding: 2 }, tags: ['a', 'b'] });
  const b = dataSignature({ id: 7, label: 'x', on: true, when: new Date(5), style: { padding: 2 }, tags: ['a', 'b'] });
  assert.equal(a, b);
  assert.notEqual(a, dataSignature({ id: 8, label: 'x', on: true, when: new Date(5), style: { padding: 2 }, tags: ['a', 'b'] }));
});

test('dataSignature: functions, elements and children say nothing about the data', () => {
  const base = dataSignature({ id: 1 });
  assert.equal(dataSignature({ id: 1, onClick: () => {}, icon: el('i', {}), children: 'text' }), base);
  assert.equal(dataSignature({ onClick: () => {} }), null); // no data props: cannot judge
  assert.equal(dataSignature({}), null);
  assert.equal(dataSignature(null), null);
});

test('dataSignature: large, nested or non-plain objects by identity', () => {
  const big = Array.from({ length: 9 }, (_, i) => i);
  assert.equal(dataSignature({ rows: big }), dataSignature({ rows: big }));
  assert.notEqual(dataSignature({ rows: big }), dataSignature({ rows: [...big] }));
  const item = { id: 1, nested: { a: 1 } };
  assert.equal(dataSignature({ item }), dataSignature({ item }));
  assert.notEqual(dataSignature({ item: { nested: { a: 1 } } }), dataSignature({ item: { nested: { a: 1 } } }));
  const map = new Map();
  assert.equal(dataSignature({ map }), dataSignature({ map }));
  assert.notEqual(dataSignature({ map }), dataSignature({ map: new Map() }));
});

test('dataSignature: long strings are the same data only when every character matches', () => {
  const long = 'a'.repeat(200);
  assert.equal(dataSignature({ text: long }), dataSignature({ text: 'a'.repeat(200) }));
  assert.notEqual(dataSignature({ text: long }), dataSignature({ text: 'a'.repeat(201) }));
  assert.notEqual(dataSignature({ text: long }), dataSignature({ text: 'a'.repeat(199) + 'b' }));
  // Same length, same start and end, one character in the middle: two different documents.
  assert.notEqual(dataSignature({ text: long }), dataSignature({ text: 'a'.repeat(100) + 'b' + 'a'.repeat(99) }));
  assert.ok(dataSignature({ text: long }).length < 200);
  // Too long to read on every mount: the component is not judged at all.
  assert.equal(dataSignature({ id: 1, text: 'a'.repeat(5000) }), null);
});

test('dataSignature: many props are hashed whole, never cut (a shared beginning is not the same data)', () => {
  const props = (last) => Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`property${i}`, i === 24 ? last : 'value-' + 'x'.repeat(30)]));
  assert.equal(dataSignature(props('a')), dataSignature(props('a')));
  assert.notEqual(dataSignature(props('a')), dataSignature(props('b')));
  assert.ok(dataSignature(props('a')).length < 64);
});

test('dataSignature: a throwing getter skips the component instead of breaking the commit', () => {
  const props = { id: 1, get bad() { throw new Error('boom'); } };
  assert.equal(dataSignature(props), null);
});

test('parseFrame keeps a webpack eval module id whole (webpack-internal:///…), so it is never taken for a served path', () => {
  assert.deepEqual(parseFrame('    at App (webpack-internal:///./src/App.jsx:25:90)'), { file: 'webpack-internal:///./src/App.jsx', line: 25, col: 90 });
  assert.deepEqual(parseFrame('    at Page (webpack-internal:///(app-pages-browser)/./src/app/page.tsx:12:5)'),
    { file: 'webpack-internal:///(app-pages-browser)/./src/app/page.tsx', line: 12, col: 5 });
  assert.deepEqual(parseFrame('    at webpack-internal:///./src/index.js?abc:3:1'), { file: 'webpack-internal:///./src/index.js', line: 3, col: 1 });
  // Hook call sites (React's hook inspection gives a file name, not a frame) are named the same way.
  assert.equal(frameFile('webpack-internal:///(app-pages-browser)/./src/hooks/useCart.ts'), 'webpack-internal:///(app-pages-browser)/./src/hooks/useCart.ts');
  assert.equal(frameFile('http://localhost:5173/src/hooks.js?t=1'), '/src/hooks.js');
});

test('creationFrame: React 19 with webpack eval devtool: the app frame, not React or node_modules', () => {
  const s = ['Error: react-stack-top-frame',
    '    at exports.jsxDEV (webpack-internal:///./node_modules/react/cjs/react-jsx-dev-runtime.development.js:335:14)',
    '    at List (webpack-internal:///./src/List.jsx:14:80)',
    '    at Object.react_stack_bottom_frame (webpack-internal:///./node_modules/react-dom/cjs/react-dom-client.development.js:25904:20)'].join('\n');
  assert.deepEqual(creationFrame(s), { file: 'webpack-internal:///./src/List.jsx', line: 14, col: 80 });
  const lib = ['Error: react-stack-top-frame', '    at Popper (webpack-internal:///./node_modules/@mui/material/Popper.js:40:7)',
    '    at Object.react_stack_bottom_frame (webpack-internal:///./node_modules/react-dom/cjs/react-dom-client.development.js:1:1)'].join('\n');
  assert.equal(creationFrame(lib).lib, true);
});

test('parseFrame reads Chrome, Firefox and anonymous stack frames, without the dev-server query', () => {
  assert.deepEqual(parseFrame('    at Row (http://localhost:5173/src/App.jsx?t=1796894619535:30:7)'), { file: '/src/App.jsx', line: 30, col: 7 });
  assert.deepEqual(parseFrame('Row@http://localhost:5173/src/App.jsx:30:7'), { file: '/src/App.jsx', line: 30, col: 7 });
  assert.deepEqual(parseFrame('    at http://localhost:5173/src/main.jsx:3:1'), { file: '/src/main.jsx', line: 3, col: 1 });
  assert.equal(parseFrame('    at new Promise (<anonymous>)'), null);
  // A frame inside eval names two places: it is skipped, never read as one file with a space in it.
  assert.equal(parseFrame('    at eval (eval at run (http://localhost:5173/src/a.js:1:1), <anonymous>:3:5)'), null);
  assert.equal(parseFrame('Error: x'), null);
});

test('cleanUrl keeps the path of a URL and drops the query of anything else', () => {
  assert.equal(cleanUrl('http://localhost:5173/src/App.jsx?t=1'), '/src/App.jsx');
  assert.equal(cleanUrl('/src/App.jsx?v=abc'), '/src/App.jsx');
});

// ---------- where an element is created (React 19 owner stacks) ----------
import { creationFrame } from '../skills/fix-rerenders/scripts/collector/values.js';
const D = 'http://localhost:5173/node_modules/.vite/deps';
const stack = (...frames) => ['Error: react-stack-top-frame', `    at exports.jsxDEV (${D}/react_jsx-dev-runtime.js?v=ef7cdcad:244:31)`, ...frames,
  `    at Object.react_stack_bottom_frame (${D}/react-dom_client.js?v=ef7cdcad:20257:20)`,
  `    at renderWithHooks (${D}/react-dom_client.js?v=ef7cdcad:5916:24)`].join('\n');

test('creationFrame: the component that wrote the JSX', () => {
  assert.deepEqual(creationFrame(stack('    at App (http://localhost:5173/src/App.jsx?t=1796903297889:135:26)')), { file: '/src/App.jsx', line: 135, col: 26 });
});

test('creationFrame: module-level JSX has no React frame below it', () => {
  const s = ['Error: react-stack-top-frame', `    at exports.jsxDEV (${D}/react_jsx-dev-runtime.js?v=ef7cdcad:244:31)`, '    at http://localhost:5173/src/main.jsx?t=1:4:68'].join('\n');
  assert.deepEqual(creationFrame(s), { file: '/src/main.jsx', line: 4, col: 68 });
});

test('creationFrame: an element a library helper makes for app code belongs to the app line', () => {
  const f = creationFrame(stack(`    at flexRender (${D}/@tanstack_react-table.js?v=1:60:10)`, '    at TasksTable (http://localhost:5180/src/features/tasks/tasks-table.tsx:172:20)'));
  assert.deepEqual(f, { file: '/src/features/tasks/tasks-table.tsx', line: 172, col: 20 });
});

test('creationFrame: an element a library makes for itself gets the library line, marked lib', () => {
  const f = creationFrame(stack(`    at MenuPortal (${D}/@radix-ui_react-dropdown-menu.js?v=1:823:9)`));
  assert.deepEqual(f, { file: '/node_modules/.vite/deps/@radix-ui_react-dropdown-menu.js', line: 823, col: 9, lib: true });
});

test('creationFrame: two library call sites are two different sites (not one shared "no location")', () => {
  const a = creationFrame(stack(`    at Menu (${D}/@radix-ui_react-menu.js?v=1:120:5)`));
  const b = creationFrame(stack(`    at Popper (${D}/chunk-ABC123.js?v=1:44:7)`));
  assert.notDeepEqual(a, b);
  assert.equal(b.lib, true);
});

test('creationFrame: React and its element factories are never the site, wherever the bundler put them', () => {
  const s = ['Error: react-stack-top-frame', `    at exports.createElement (${D}/chunk-REACT1.js?v=1:900:12)`,
    '    at Legacy (http://localhost:5173/src/Legacy.jsx:8:3)', `    at Object.react_stack_bottom_frame (${D}/react-dom_client.js:1:1)`].join('\n');
  assert.deepEqual(creationFrame(s), { file: '/src/Legacy.jsx', line: 8, col: 3 });
});

test('creationFrame: nothing below the bottom frame is used, and a throttled stack has no site', () => {
  // Above 10,000 elements a second React gives every element one shared stack with no caller in it.
  const throttled = ['Error: react-stack-top-frame', `    at Object.react_stack_bottom_frame (${D}/react-dom_client.js:1:1)`,
    '    at somethingOdd (http://localhost:5173/src/NotTheCreator.jsx:1:1)'].join('\n');
  assert.equal(creationFrame(throttled), null);
  assert.equal(creationFrame('Error: react-stack-top-frame'), null);
  assert.equal(creationFrame(undefined), null);
});

// ---------- the one cause of a render (the render report and its score) ----------
import { renderBucket } from '../skills/fix-rerenders/scripts/collector/values.js';
const P = (over = {}) => ({ changed: [], unstable: [], unknown: [], sameRef: false, ...over });

test('renderBucket: a real change decides first, whatever else is unstable', () => {
  const unstable = P({ unstable: ['style'] });
  assert.equal(renderBucket([{ eq: false }], unstable, [{ unstable: true }]), 'state');
  assert.equal(renderBucket(true, unstable, []), 'state'); // a class component's state object changed
  assert.equal(renderBucket(false, P({ changed: ['item'], unstable: ['style'] }), [{ unstable: true }]), 'props');
  assert.equal(renderBucket([{ eq: true }], P({ changed: ['item'] }), []), 'props'); // equal state, but a prop really changed
  assert.equal(renderBucket(false, unstable, [{ unstable: true }, { unstable: false }]), 'context');
  assert.equal(renderBucket([{ eq: true }, { eq: false }], P(), []), 'state'); // one of two state changes is real
});

test('renderBucket: only `children` changed is its own bucket, after real changes and before waste', () => {
  assert.equal(renderBucket(false, P({ changed: ['children'] }), []), 'children');
  assert.equal(renderBucket(false, P({ changed: ['children'], unstable: ['style'] }), [{ unstable: true }]), 'children');
  assert.equal(renderBucket(false, P({ changed: ['children', 'item'] }), []), 'props');
  assert.equal(renderBucket(false, P({ changed: ['children'] }), [{ unstable: false }]), 'context');
});

test('renderBucket: renders that produced the same output, by what was unstable', () => {
  assert.equal(renderBucket([{ eq: true }], P({ unstable: ['style'] }), [{ unstable: true }]), 'equal-state');
  assert.equal(renderBucket(false, P({ unstable: ['style'] }), [{ unstable: true }]), 'unstable-context');
  assert.equal(renderBucket(false, P({ unstable: ['style'] }), []), 'unstable-props');
  assert.equal(renderBucket(false, P(), []), 'parent');
});

test('renderBucket: the same props object means the component updated itself, which is not waste', () => {
  // No new element was created for it: useDeferredValue, a Suspense retry or forceUpdate, not a parent render.
  assert.equal(renderBucket(false, P({ sameRef: true }), []), 'self');
  assert.equal(renderBucket([{ eq: true }], P({ sameRef: true }), []), 'equal-state'); // its own equal-value setState still is
});

test('creationFrame: the bundler runtime is never where an element is created (Turbopack)', () => {
  // Elements with React's shared "unknown owner" stack resolved to Turbopack's module loader.
  const s = ['Error: react-stack-top-frame', '    at instantiateModule (http://localhost:3100/_next/static/chunks/turbopack-_0fchecvzksp84._.js:1663:9)',
    '    at getOrInstantiateModuleFromParent (http://localhost:3100/_next/static/chunks/turbopack-_0fchecvzksp84._.js:1700:12)'].join('\n');
  assert.equal(creationFrame(s), null);
});

test('renderBucket: what cannot be compared is not judged: after every real change, before every avoidable bucket', () => {
  assert.equal(renderBucket(false, P({ unknown: ['formState'] }), []), 'unknown-props');
  assert.equal(renderBucket(false, P({ unknown: ['formState'], unstable: ['style'] }), [{ unstable: true }]), 'unknown-props');
  assert.equal(renderBucket([{ eq: true }], P({ unknown: ['renderItem'] }), []), 'unknown-props'); // not equal-state
  assert.equal(renderBucket(false, P({ unknown: ['formState'], changed: ['item'] }), []), 'props');
  assert.equal(renderBucket([{ eq: false }], P({ unknown: ['formState'] }), []), 'state');
  assert.equal(renderBucket(false, P({ unstable: ['style'] }), [{ unstable: false, unknown: true }]), 'unknown-context');
  assert.equal(renderBucket(false, P(), [{ unstable: false, unknown: true }, { unstable: false }]), 'context');
  assert.equal(renderBucket(false, P({ changed: ['children'] }), [{ unknown: true }]), 'unknown-context');
  // Reports written before `unknown` existed have no such list.
  assert.equal(renderBucket(false, { changed: [], unstable: ['style'], sameRef: false }, []), 'unstable-props');
});

// ---------- a value as it was when React committed it (never the live previous object) ----------
// The collector records every object a component renders with (record) and compares the next
// value against that record (compareValues). Following "the same value again" must not break the app.
const verdict = (prev, next) => { const v = compareValues(prev, next); return v === 'unknown' ? `unknown (${unknownWhy()})` : v; };

test('as it was: a Set mutated in place and copied is a real change (sel.add(x); setSel(new Set(sel)))', () => {
  const sel = new Set(['a']);
  record(sel); // rendered with { a }
  sel.add('b');
  assert.equal(verdict(sel, new Set(sel)), 'different');
  assert.equal(valueEqual(sel, new Set(sel)), true); // the live objects ARE equal: that was the bug
});

test('as it was: an array pushed to and spread, a Map set and copied, an object assigned and spread', () => {
  const items = [1];
  record(items); items.push(2);
  assert.equal(verdict(items, [...items]), 'different');
  const byId = new Map([[1, 'a']]);
  record(byId); byId.set(2, 'b');
  assert.equal(verdict(byId, new Map(byId)), 'different');
  const user = { name: 'a' };
  record(user); user.name = 'b';
  assert.equal(verdict(user, { ...user }), 'different');
});

test('as it was: a nested object mutated under a shallow copy (form.errors.x = …; setForm({ ...form }))', () => {
  const form = { values: { name: '' }, errors: {} };
  record(form);
  form.errors.name = 'required';
  assert.equal(verdict(form, { ...form }), 'different');
});

test('as it was: an untouched value copied is still "equal", and so is the pair when asked again', () => {
  const style = { padding: 2, nested: { a: [1, 2] } };
  record(style);
  const next = { padding: 2, nested: { a: [1, 2] } };
  assert.equal(verdict(style, next), 'equal');
  assert.equal(verdict(style, next), 'equal'); // answered from the pair cache
  assert.equal(verdict(next, { padding: 2, nested: { a: [1, 2] } }), 'equal'); // comparing recorded `next`
  assert.equal(verdict(next, { padding: 3, nested: { a: [1, 2] } }), 'different');
});

test('as it was: the record is taken once; a later record() of the mutated object changes nothing', () => {
  const list = ['a'];
  record(list); list.push('b'); record(list);
  assert.equal(verdict(list, ['a', 'b']), 'different');
  assert.equal(verdict(list, ['a']), 'equal'); // what it rendered with
});

test('as it was: a previous value that was never recorded is unknown, never equal', () => {
  assert.equal(verdict({ padding: 2 }, { padding: 2 }), 'unknown (unseen)');
  assert.equal(verdict({ padding: 2 }, { padding: 3 }), 'unknown (unseen)');
});

test('compareValues: primitives, type changes and identical references need no record', () => {
  const o = {};
  assert.equal(verdict(o, o), 'equal');
  assert.equal(verdict(1, 1), 'equal');
  assert.equal(verdict(1, 2), 'different');
  assert.equal(verdict(null, {}), 'different');
  assert.equal(verdict({}, null), 'different');
  assert.equal(verdict('a', ['a']), 'different');
  assert.equal(verdict(() => 1, {}), 'different');
});

// ---------- unknown: content that cannot be read is never "equal" ----------
test('unknown: non-enumerable properties and getters (a react-hook-form formState is nothing else)', () => {
  let ran = 0;
  const formState = (dirty) => {
    const o = {};
    for (const k of ['isDirty', 'errors', 'touchedFields']) Object.defineProperty(o, k, { get() { ran++; return dirty; } });
    return o;
  };
  const a = formState(false);
  record(a);
  assert.equal(verdict(a, formState(true)), 'unknown (hidden-keys)');
  assert.equal(compareNow(formState(false), formState(true)), 'unknown');
  assert.equal(valueEqual(formState(false), formState(false)), false);
  assert.equal(ran, 0, 'a getter must never run: reading formState.isDirty subscribes the form to it');
});

test('unknown: enumerable getters are not run either, and symbol keys are content Object.keys cannot see', () => {
  let ran = 0;
  const lazy = () => ({ a: 1, get total() { ran++; return 1; } });
  assert.equal(compareNow(lazy(), lazy()), 'unknown');
  assert.equal(unknownWhy(), 'accessors');
  assert.equal(ran, 0);
  const tag = Symbol('tag');
  assert.equal(compareNow({ [tag]: 1 }, { [tag]: 2 }), 'unknown');
  assert.equal(unknownWhy(), 'hidden-keys');
  // Nested: the difference that can be seen still decides.
  assert.equal(compareNow({ id: 1, meta: lazy() }, { id: 2, meta: lazy() }), 'different');
  assert.equal(compareNow({ id: 1, meta: lazy() }, { id: 1, meta: lazy() }), 'unknown');
});

test('unknown: class instances, typed arrays, proxies that throw; the same instance inside a copy is equal', () => {
  class Model { constructor(id) { this.id = id; } }
  assert.equal(compareNow(new Model(1), new Model(1)), 'unknown');
  assert.equal(unknownWhy(), 'instance');
  assert.equal(compareNow(new Uint8Array(4), new Uint8Array(4)), 'unknown');
  const client = new Model(1);
  assert.equal(compareNow({ client, user: 'a' }, { client, user: 'a' }), 'equal'); // same instance: same thing
  assert.equal(compareNow({ client, user: 'a' }, { client: new Model(1), user: 'a' }), 'unknown');
  assert.equal(compareNow({ client, user: 'a' }, { client: new Model(1), user: 'b' }), 'different');
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(compareNow({ a: proxy }, { a: proxy }), 'unknown');
  assert.equal(unknownWhy(), 'throws');
});

test('unknown: React 18 element refs and portals are part of what an element renders', () => {
  const el18 = (props, ref) => ({ $$typeof: Symbol.for('react.element'), type: 'input', key: null, ref, props });
  const ref = { current: null };
  assert.equal(compareNow(el18({}, ref), el18({}, ref)), 'equal');
  assert.equal(compareNow(el18({}, ref), el18({}, { current: null })), 'unknown'); // another ref object: another place
  assert.equal(compareNow(el18({}, null), el18({}, ref)), 'different');
  // React 19 warns when element.ref is read: it is an accessor there, and must not be touched.
  let read = 0;
  const el19 = () => Object.defineProperty(el('input', {}), 'ref', { get() { read++; return null; }, enumerable: false });
  assert.equal(compareNow(el19(), el19()), 'equal');
  assert.equal(read, 0);
  const body = { nodeType: 1 }, other = { nodeType: 1 };
  const portal = (children, into) => ({ $$typeof: Symbol.for('react.portal'), key: null, children, containerInfo: into, implementation: null });
  assert.equal(compareNow(portal(el('b', { n: 1 }), body), portal(el('b', { n: 1 }), body)), 'equal');
  assert.equal(compareNow(portal(el('b', { n: 1 }), body), portal(el('b', { n: 2 }), body)), 'different'); // portals have no props: their children are the content
  assert.equal(compareNow(portal(el('b', { n: 1 }), body), portal(el('b', { n: 1 }), other)), 'different');
});

test('unknown: a function that may run during render (renderItem) is not "equal" by its code; a handler is', () => {
  const make = (q) => ({ onSelect: () => q, label: 'x' });
  assert.equal(compareNow(make(1), make(2)), 'equal'); // handlers do not run during render: same output
  const withRender = (q) => ({ renderItem: (i) => i + q });
  assert.equal(compareNow(withRender(1), withRender(2)), 'unknown');
  assert.equal(unknownWhy(), 'function');
  const fn = (i) => i;
  assert.equal(compareNow({ renderItem: fn }, { renderItem: fn }), 'equal'); // the same function is the same function
  assert.equal(compareNow([() => 1], [() => 1]), 'unknown'); // no name says it is a handler
  assert.equal(compareNow({ onSelect: () => 1 }, { onSelect: () => 2 }), 'different'); // other code
  // Elements: an inline handler on a child is the same output, a render prop is not known.
  assert.equal(compareNow(el('button', { onClick: () => 1 }), el('button', { onClick: () => 1 })), 'equal');
  assert.equal(compareNow(el('ul', { children: (x) => x }), el('ul', { children: (x) => x })), 'unknown');
});

test('isHandlerName: props React or the DOM call later, never during render', () => {
  for (const k of ['onClick', 'onSelect', 'onRendered', 'onGettingStarted', 'handleSubmit', 'setOpen', 'toggle', 'toggleMenu', 'dispatch', 'ref', 'inputRef', 'action', 'formAction', 'clickHandler', 'scrollListener', 'doneCallback'])
    assert.equal(isHandlerName(k), true, k);
  // onRenderCell, onShouldVirtualize, onGetErrorMessage (Fluent UI): asked while rendering, whatever the prefix says.
  for (const k of ['renderItem', 'children', 'getLabel', 'format', 'selector', 'once', 'online', 'settings', 'cell', 'component',
    'onRenderCell', 'onRender', 'onShouldVirtualize', 'onFormatDate', 'onGetErrorMessage', undefined, null, 3])
    assert.equal(isHandlerName(k), false, String(k));
});

test('sameCode: null when a function has no code to compare (bound, native)', () => {
  const f = function f() {};
  assert.equal(sameCode(f.bind(null), f.bind(null)), null);
  assert.equal(sameCode(Math.max, Math.max), null);
  assert.equal(sameCode((a) => a, (a) => a), true);
  assert.equal(sameCode((a) => a, (b) => b), false);
  assert.equal(compareNow(f.bind(null), f.bind(null)), 'unknown');
});

// ---------- cost: bounded before it is paid ----------
test('bounded: a huge array, Map or Set is never enumerated (size first), and stays unknown', () => {
  const trap = (target) => new Proxy(target, { ownKeys() { throw new Error('keys were enumerated'); }, get(t, k, r) { if (k !== 'length' && k !== '$$typeof' && typeof k !== 'symbol' && k !== 'constructor') throw new Error('element read: ' + String(k)); return Reflect.get(t, k, r); } });
  const big = trap(Array.from({ length: 100000 }, (_, i) => i));
  record(big);
  assert.equal(verdict(big, trap(Array.from({ length: 100000 }, (_, i) => i))), 'unknown (large)');
  assert.equal(compareNow(new Set(Array.from({ length: MAX_KEYS + 1 }, (_, i) => i)), new Set(Array.from({ length: MAX_KEYS + 1 }, (_, i) => i))), 'unknown');
  assert.equal(compareNow(new Map(Array.from({ length: MAX_KEYS + 1 }, (_, i) => [i, i])), new Map(Array.from({ length: MAX_KEYS + 1 }, (_, i) => [i, i]))), 'unknown');
});

test('bounded: an object is looked at once in its life, a pair once: 1000 consumers of one context value are one comparison', () => {
  let reads = 0;
  const counted = (o) => new Proxy(o, { ownKeys(t) { reads++; return Reflect.ownKeys(t); } });
  const prev = counted({ todos: Array.from({ length: 10000 }, (_, i) => ({ i })), filter: 'all' });
  record(prev);
  const next = counted({ todos: prev.todos, filter: 'all' });
  reads = 0;
  for (let i = 0; i < 1000; i++) assert.equal(compareValues(prev, next), 'equal');
  assert.ok(reads <= 4, `the new value was enumerated ${reads} times for 1000 comparisons`);
});

test('bounded: a snapshot stops at MAX_NODES values; a huge plain object costs its key count once, then nothing', () => {
  const wide = () => Array.from({ length: 40 }, (_, i) => Array.from({ length: 40 }, (_, j) => i * j)); // 1600 values
  assert.ok(40 * 40 > MAX_NODES);
  assert.equal(compareNow(wide(), wide()), 'unknown');
  assert.equal(unknownWhy(), 'large');
  const store = {};
  for (let i = 0; i < 100000; i++) store['k' + i] = i;
  record(store);
  const copy = { ...store };
  compareValues(store, copy);
  const t0 = performance.now();
  for (let i = 0; i < 2000; i++) compareValues(store, copy);
  const perCompare = (performance.now() - t0) / 2000;
  assert.ok(perCompare < 0.05, `a repeated compare of a 100k-key object took ${perCompare.toFixed(4)} ms`);
});

test('preview and forcedUpdate stop after the keys they need, whatever the size of the object', () => {
  const big = {};
  for (let i = 0; i < 100000; i++) big['k' + i] = i;
  assert.equal(preview(big), 'object{k0,k1,k2,k3,…}');
  assert.equal(forcedUpdate(big), false);
  assert.equal(preview(Object.create({ inherited: 1 })), 'object{}'); // own keys only
  assert.equal(forcedUpdate(Object.create({ inherited: 1 })), false); // not a plain object
});

test('preview of a recorded object asks for its keys no second time (listing the keys of a huge object costs the same every time)', () => {
  let listed = 0;
  const big = {};
  for (let i = 0; i < 1000; i++) big['k' + i] = i;
  const state = new Proxy(big, { ownKeys(t) { listed++; return Reflect.ownKeys(t); } });
  record(state); // what the collector does when the value is first rendered or compared
  assert.equal(listed, 1);
  assert.equal(preview(state), 'object{k0,k1,k2,k3,…}');
  assert.equal(preview(state), 'object{k0,k1,k2,k3,…}');
  assert.equal(listed, 1);
  const small = { a: 1, b: 2 };
  record(small);
  assert.equal(preview(small), 'object{a,b}');
});

test('shallowSame: a new state object with the same fields (getDerivedStateFromProps) is not a state change', () => {
  const rows = [];
  assert.equal(shallowSame({ rows, n: 1 }, { rows, n: 1 }), true);
  assert.equal(shallowSame({ rows, n: 1 }, { rows, n: 2 }), false);
  assert.equal(shallowSame({ rows }, { rows: [] }), false); // by reference: a new array is a change
  assert.equal(shallowSame({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(shallowSame({ a: 1, b: 2 }, { a: 1 }), false);
  assert.equal(shallowSame(null, {}), false);
});

test('keyTracks: a key that changed exactly as a value of its owner did is a deliberate reset', () => {
  assert.equal(keyTracks('3', '4', 3, 4), true); // <Form key={version} />
  assert.equal(keyTracks('form-3', 'form-4', 3, 4), true); // key={`form-${version}`}
  assert.equal(keyTracks('u1:edit', 'u2:edit', 'u1', 'u2'), true);
  assert.equal(keyTracks('0.4821', '0.9137', 3, 4), false); // Math.random()
  assert.equal(keyTracks('0.4821', '0.9137', 'hell', 'hello'), false);
  assert.equal(keyTracks('0.31', '0.41', 3, 4), true); // by construction: it does follow the value
  assert.equal(keyTracks('a', 'a', 1, 2), false);
  assert.equal(keyTracks('1', '2', {}, {}), false);
  assert.equal(keyTracks(null, '2', 1, 2), false);
});

// ---------- parts compared by identity are fingerprinted: an in-place mutation is a real change ----------
const copyOf = (s) => ({ ...s });

test('fingerprint: an array over 50 entries pushed to in place is a real change', () => {
  const rows = Array.from({ length: 60 }, (_, i) => i);
  const s = { rows, page: 1 };
  record(s);
  rows.push(99);
  assert.equal(compareValues(s, copyOf(s)), 'different');
});

test('fingerprint: a class instance whose nested array is mutated in place is a real change', () => {
  class Cart { constructor() { this.items = []; } }
  const cart = new Cart();
  const s = { cart };
  record(s);
  cart.items.push('x');
  assert.equal(compareValues(s, copyOf(s)), 'different');
});

test('fingerprint: a class instance whose primitive field is reassigned is a real change', () => {
  class Model { constructor() { this.name = 'a'; } }
  const m = new Model();
  const s = { m };
  record(s);
  m.name = 'b';
  assert.equal(compareValues(s, copyOf(s)), 'different');
});

test('fingerprint: an object mutated inside a Set is a real change', () => {
  const a = { done: false };
  const set1 = new Set([a]);
  record(set1);
  a.done = true;
  assert.equal(compareValues(set1, new Set(set1)), 'different');
});

test('fingerprint: an object of 51 keys, one value reassigned, is a real change', () => {
  const big = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i]));
  const s = { big };
  record(s);
  big.k0 = 'changed';
  assert.equal(compareValues(s, copyOf(s)), 'different');
});

test('fingerprint: a leaf deeper than MAX_DEPTH reassigned is a real change', () => {
  const leaf = { v: 1 };
  const d = { a: { b: { c: { leaf } } } };
  record(d);
  leaf.v = 2;
  assert.equal(compareValues(d, copyOf(d)), 'different');
});

test('fingerprint: the same six shapes WITHOUT a mutation stay equal (immutable updates keep F1/F2/F16 detection)', () => {
  const rows = Array.from({ length: 60 }, (_, i) => i);
  const s1 = { rows, page: 1 };
  record(s1);
  assert.equal(compareValues(s1, copyOf(s1)), 'equal');

  class Cart { constructor() { this.items = []; } }
  const s2 = { cart: new Cart() };
  record(s2);
  assert.equal(compareValues(s2, copyOf(s2)), 'equal');

  class Model { constructor() { this.name = 'a'; } }
  const s3 = { m: new Model() };
  record(s3);
  assert.equal(compareValues(s3, copyOf(s3)), 'equal');

  const set1 = new Set([{ done: false }]);
  record(set1);
  assert.equal(compareValues(set1, new Set(set1)), 'equal');

  const s5 = { big: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i])) };
  record(s5);
  assert.equal(compareValues(s5, copyOf(s5)), 'equal');

  const d = { a: { b: { c: { leaf: { v: 1 } } } } };
  record(d);
  assert.equal(compareValues(d, copyOf(d)), 'equal');
});

test('fingerprint: the same instance inside a fresh container is still equal by compareNow', () => {
  class Model { constructor(id) { this.id = id; } }
  const client = new Model(1);
  assert.equal(compareNow({ client, user: 'a' }, { client, user: 'a' }), 'equal');
});

// ---------- an object with accessors, shared by identity, cannot be verified unchanged ----------
test('accessors: an object with an own getter shared between two containers is unknown, and the getter never runs', () => {
  let ran = 0;
  const obj = {};
  Object.defineProperty(obj, 'total', { get() { ran++; throw new Error('getter called'); }, enumerable: true, configurable: true });
  const a = { x: obj };
  record(a);
  assert.equal(compareValues(a, { x: obj }), 'unknown');
  assert.equal(ran, 0, 'a getter must never run');
});

test('accessors: a non-enumerable getter object shared by identity is unknown too, frozen or not', () => {
  let ran = 0;
  const hidden = Object.defineProperty({}, 'isDirty', { get() { ran++; return true; } });
  const a = { x: hidden };
  record(a);
  assert.equal(compareValues(a, { x: hidden }), 'unknown');
  // A getter can return a changing value even on a frozen object.
  const frozen = Object.freeze(Object.defineProperty({}, 'isDirty', { get() { ran++; return true; } }));
  const b = { x: frozen };
  record(b);
  assert.equal(compareValues(b, { x: frozen }), 'unknown');
  const frozenEnumerable = Object.freeze({ a: 1, get total() { ran++; return 1; } });
  const c = { x: frozenEnumerable };
  record(c);
  assert.equal(compareValues(c, { x: frozenEnumerable }), 'unknown');
  assert.equal(ran, 0, 'a getter must never run');
});

test('hidden keys: an object with a non-enumerable own data key or a symbol key, shared by identity, is unknown (MobX-style admin symbol)', () => {
  const hiddenData = Object.defineProperty({ a: 1 }, 'secret', { value: 1, enumerable: false, writable: true });
  const a = { x: hiddenData };
  record(a);
  assert.equal(compareValues(a, { x: hiddenData }), 'unknown');
  const admin = Symbol('mobx administration');
  const observable = { a: 1, [admin]: { values: new Map() } };
  const b = { x: observable };
  record(b);
  assert.equal(compareValues(b, { x: observable }), 'unknown');
  const hiddenSymbol = Object.defineProperty({ a: 1 }, admin, { value: {}, enumerable: false });
  const c = { x: hiddenSymbol };
  record(c);
  assert.equal(compareValues(c, { x: hiddenSymbol }), 'unknown');
});

// ---------- order matters for Set, Map and plain-object keys ----------
test('order: Set entries in another order are different, in the same order equal', () => {
  const a = new Set(['a', 'b', 'c']);
  record(a);
  assert.equal(compareValues(a, new Set(['c', 'a', 'b'])), 'different');
  assert.equal(compareValues(a, new Set(['a', 'b', 'c'])), 'equal');
});

test('order: Map entries in another order are different, in the same order equal', () => {
  const a = new Map([['x', 1], ['y', 2]]);
  record(a);
  assert.equal(compareValues(a, new Map([['y', 2], ['x', 1]])), 'different');
  assert.equal(compareValues(a, new Map([['x', 1], ['y', 2]])), 'equal');
});

test('order: plain-object keys in another order are different, in the same order equal', () => {
  const a = { b: 1, a: 2 };
  record(a);
  assert.equal(compareValues(a, { a: 2, b: 1 }), 'different');
  assert.equal(compareValues(a, { b: 1, a: 2 }), 'equal');
});

// ---------- React development elements: key (and ref) are non-enumerable accessors on props ----------
function devProps(p) {
  const warn = () => { throw new Error('getter called'); };
  warn.isReactWarning = true;
  Object.defineProperty(p, 'key', { get: warn, configurable: true });
  return p;
}
const devEl = (key, props, symbol = 'react.element') => ({ $$typeof: Symbol.for(symbol), type: 'li', key, ref: null, props: devProps(props) });

for (const symbol of ['react.element', 'react.transitional.element']) {
  test(`dev elements (${symbol}): a keyed list with the same content is equal, getters never run`, () => {
    const prev = [devEl('1', { label: 'x' }, symbol)];
    assert.equal(compareNow(prev, [devEl('1', { label: 'x' }, symbol)]), 'equal');
    record(prev);
    assert.equal(compareValues(prev, [devEl('1', { label: 'x' }, symbol)]), 'equal');
  });

  test(`dev elements (${symbol}): a different label is different`, () => {
    const prev = [devEl('1', { label: 'x' }, symbol)];
    assert.equal(compareNow(prev, [devEl('1', { label: 'y' }, symbol)]), 'different');
    record(prev);
    assert.equal(compareValues(prev, [devEl('1', { label: 'y' }, symbol)]), 'different');
  });
}

test('dev elements: an accessor named key that is not React\'s warning getter is still unknown', () => {
  const withKey = (props) => Object.defineProperty(props, 'key', { get() { throw new Error('getter called'); }, configurable: true });
  const mk = () => ({ $$typeof: Symbol.for('react.element'), type: 'li', key: '1', ref: null, props: withKey({ label: 'x' }) });
  assert.equal(compareNow([mk()], [mk()]), 'unknown');
  const prev = [mk()];
  record(prev);
  assert.equal(compareValues(prev, [mk()]), 'unknown');
});
