// Pure value helpers of the collector: what counts as "equal by value", how a value is
// previewed, the data signature used for remount detection, and stack-frame parsing.
// No React, no DOM and no collector state, so they are unit-tested in Node
// (tests/collector-values.test.mjs). Bundled into collector.iife.js with src.js.

export function cleanUrl(u) {
  try {
    const url = new URL(u);
    return url.pathname;
  } catch {
    return u.split('?')[0];
  }
}

// webpack's eval devtools (`eval`, `eval-source-map`, the Next.js default) run every module
// through eval() with `//# sourceURL=webpack-internal:///<module id>`: that id is all a stack
// frame carries. It is kept whole, scheme included, so that it is never mistaken for a path the
// dev server serves (lib/symbolicate.mjs maps it; line and column are of the evaluated module).
const WEBPACK_INTERNAL = /^webpack-internal:\/\//;
// The file of a stack frame or of a hook call site, as the report names it.
export const frameFile = (u) => (WEBPACK_INTERNAL.test(u) ? u.split('?')[0] : cleanUrl(u));

export function parseFrame(line) {
  // "at Foo (http://x/src/A.tsx?t=1:10:5)" | "Foo@http://x/src/A.tsx:10:5" | "at http://x/a.js:1:2"
  // | "at Foo (webpack-internal:///./src/A.tsx:10:5)" | "at Foo (webpack-internal:///(app-pages-browser)/./src/A.tsx:10:5)"
  // (a webpack module id may contain parentheses, a served URL never does)
  const m = line.match(/\(?((?:(?:https?|file):\/\/[^\s)]+?|webpack-internal:\/\/\/\S+?)):(\d+):(\d+)\)?\s*$/);
  if (!m) return null;
  return { file: frameFile(m[1]), line: Number(m[2]), col: Number(m[3]) };
}

// React itself and bundler runtime: never where an element is created. The second part matches
// the element factories by name, wherever the bundler put them (Vite moves React into chunks).
const REACT_FRAME = /react-dom|react\.development|jsx-dev-runtime|jsx-runtime|scheduler|webpack\/bootstrap|next\/dist|\/turbopack-[\w.-]*\.js|\[turbopack\]|__rpa_collector|\bat (?:[\w$]+\.)*(?:jsxDEV|jsxs?|createElement|cloneElement) \(/;
// Code the app does not own.
const LIBRARY_FRAME = /node_modules|\/\.vite\/deps\/|chunk-/;
// React 19 marks where its own frames start: everything below this line is React rendering the
// component that created the element.
const BOTTOM_FRAME = /react[-_]stack[-_]bottom[-_]frame/;

// Where an element was created, from the owner stack React 19 records for it
// ("Error: react-stack-top-frame / at jsxDEV / at Component (file:line:col) / at react_stack_bottom_frame …").
// The first frame in app code wins: that is the line to edit, also when a library helper made
// the element. An element made by a library for itself has no app frame; it gets the library
// frame, marked `lib`, so that each library call site is its own component instead of all of
// them sharing "no location". Null when React recorded no usable frame (its owner-stack
// throttle: above 10,000 elements a second every element shares one empty stack).
export function creationFrame(stack) {
  let library = null;
  for (const line of String(stack).split('\n').slice(1)) {
    if (BOTTOM_FRAME.test(line)) break;
    if (REACT_FRAME.test(line)) continue;
    const frame = parseFrame(line);
    if (!frame) continue;
    if (!LIBRARY_FRAME.test(line)) return frame;
    if (!library) library = { ...frame, lib: true };
  }
  return library;
}

// ---------- equality by value ----------
// "The same value again" is the verdict behind F1, F2, F15 and F16, and following it must never
// break the app. So it has three answers, and two rules:
//   equal      every part that can be read is the same;
//   different  a part that can be read differs;
//   unknown    the content cannot be read or compared: a class instance, accessors,
//              non-enumerable or symbol keys (a react-hook-form formState is nothing else), a
//              proxy that throws, a function that may run during render, more than the limits
//              below. Unknown is never reported as avoidable.
// 1. A value is compared AS IT WAS WHEN REACT COMMITTED IT. `sel.add(x); setSel(new Set(sel))`
//    leaves the previous Set equal to its copy, and the same holds for `items.push(x);
//    setItems([...items])` and for a nested object mutated under a shallow copy. The previous
//    value is therefore never read again: the collector takes a bounded snapshot of every object
//    when it first renders (`record`), and `compareValues` compares that snapshot with the new
//    value. A previous value that was never recorded is unknown.
// 2. Every cost is bounded before it is paid: the size of an array, Map or Set is read before any
//    element, the keys of a plain object are counted with an early exit, a snapshot stops at
//    MAX_NODES values, and each object is looked at once in its life (the snapshot is cached by
//    identity; so is the verdict of the last pair it was compared in, which is what makes a
//    context value read by a thousand consumers one comparison).
// 3. A part that is not read by content (beyond the limits below, a class instance, an object
//    inside a Set) is compared by identity AND by a cheap fingerprint taken with the snapshot: its
//    length or size and its first MAX_KEYS own data values, one level deep (nested objects by
//    kind, size and identity). The same object whose fingerprint moved was mutated in place
//    (`rows.push(r); setTable({ ...table })`): that is a real change, not an equal value. A part
//    whose content cannot be verified at all (own accessors, hidden or symbol keys: reactive
//    objects such as MobX's) is unknown even when it is the same object.
// 4. Order is content: Set members, Map entries and object keys are compared in iteration order,
//    which is the order a list renders them in.
export const EQUAL = 'equal', DIFFERENT = 'different', UNKNOWN = 'unknown';
// Limits. What is beyond them is compared by identity and fingerprint (rule 3); a mutation the
// fingerprint cannot see (inside a large array's middle, two levels below an instance) is the
// blind spot that remains.
export const MAX_DEPTH = 3; // levels of nesting that are read
export const MAX_KEYS = 50; // per object, array, Map or Set
export const MAX_NODES = 300; // values in one snapshot
const MAX_FINGERPRINT = 1000; // values in the fingerprints of one snapshot
// Built-in readers: a subclass (an Immer draft, a model extending Map) may define its own `size`
// getter or iterator, and no code of the app runs while a value is read.
const SET_SIZE = Object.getOwnPropertyDescriptor(Set.prototype, 'size').get;
const MAP_SIZE = Object.getOwnPropertyDescriptor(Map.prototype, 'size').get;
const SET_VALUES = Set.prototype.values, MAP_ENTRIES = Map.prototype.entries, MAP_KEYS = Map.prototype.keys, MAP_GET = Map.prototype.get;
const DATE_TIME = Date.prototype.getTime;
const TYPED_LENGTH = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Int8Array.prototype), 'length').get;
const BUFFER_BYTES = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const DATAVIEW_BYTES = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get;

const hasOwn = Object.prototype.hasOwnProperty;
const ELEMENT_OLD = Symbol.for('react.element'), ELEMENT_NEW = Symbol.for('react.transitional.element'), PORTAL = Symbol.for('react.portal');
const T = (name) => Object.freeze({ token: name });
// Structure markers of a snapshot. They are objects, so no value of the page can equal one.
const T_OBJ = T('object'), T_NULL_OBJ = T('null-prototype object'), T_ARR = T('array'), T_SET = T('set'), T_MAP = T('map'), T_DATE = T('date'),
  T_ELEMENT = T('element'), T_PORTAL = T('portal'), T_REF = T('ref'), T_FN = T('function'), T_NATIVE = T('native function'), T_OPAQUE = T('opaque'),
  T_MEMBER = T('object member'), T_FP = T('fingerprint'), T_ACC = T('accessor');

// Identity of objects and functions as a number: a snapshot must not keep what it describes alive.
const ids = new WeakMap();
let nextId = 1;
function objId(o) { let id = ids.get(o); if (!id) { id = nextId++; ids.set(o, id); } return id; }

// "The same function, new closure": same name, arity and source text. Bound and native
// functions all print "[native code]" and have no code to compare.
const fnCodes = new WeakMap(); // function -> its code token, or null
let codeTokens = new Map(); // "name\narity\nsource" -> token
const MAX_CODES = 5000;
function fnCode(fn) {
  let code = fnCodes.get(fn);
  if (code !== undefined) return code;
  code = null;
  try {
    const src = Function.prototype.toString.call(fn);
    if (!src.includes('[native code]')) {
      const id = fn.name + '\n' + fn.length + '\n' + src;
      code = codeTokens.get(id);
      if (!code) {
        // Tokens of dropped sources stop matching: such a function reads as changed, never as equal.
        if (codeTokens.size >= MAX_CODES) codeTokens = new Map();
        code = { code: codeTokens.size + 1 };
        codeTokens.set(id, code);
      }
    }
  } catch { /* a proxy around a function: no code */ }
  fnCodes.set(fn, code);
  return code;
}
// null: one of them has no code that can be compared (bound, native).
export function sameCode(a, b) {
  const ca = fnCode(a), cb = fnCode(b);
  return ca === null || cb === null ? null : ca === cb;
}
// A function prop that React or the DOM calls later, never while the component renders: a new
// closure with the same code cannot change what is rendered. Anything else (renderItem,
// children, getLabel, a selector, a formatter) may run during render and read values the
// closure captured, which cannot be seen from outside.
const HANDLER_NAME = /^(?:on|handle|set|toggle|dispatch)(?:[A-Z_]|$)|^ref$|^(?:form)?[aA]ction$|(?:Ref|Handler|Callback|Listener)$/;
// …except the "on" props some libraries call WHILE rendering to ask for output or a decision
// (Fluent UI's onRenderCell, onShouldVirtualize, onFormatDate, onGetErrorMessage).
const ASKED_DURING_RENDER = /^on(?:Render|Should|Format|Get|Is|Has|Can|Compute|Calculate|Resolve|Measure|Estimate)(?:[A-Z_]|$)/;
export const isHandlerName = (name) => typeof name === 'string' && HANDLER_NAME.test(name) && !ASKED_DURING_RENDER.test(name);

const primitive = (v) => v === null || (typeof v !== 'object' && typeof v !== 'function');
// React development builds put a non-enumerable `key` (React 17/18: also `ref`) getter on the
// props of every keyed element, which warns when read. It is not content.
function reactWarningKey(v, k) {
  if (k !== 'key' && k !== 'ref') return false;
  const d = Object.getOwnPropertyDescriptor(v, k);
  return !!d && !d.enumerable && typeof d.get === 'function' && d.get.isReactWarning === true;
}
// DOM nodes and windows are places: React compares them by identity, and their own keys are
// React's bookkeeping (__reactFiber$…), which changes on every render.
const isPlace = (v) => (typeof Node === 'function' && v instanceof Node) || (typeof Window === 'function' && v instanceof Window);

class TooLarge extends Error {}
// Appends the tokens of `v` to st.t. Whatever cannot be read becomes T_OPAQUE with its identity
// in st.o: two snapshots that differ only there are "unknown", not "different".
function build(v, depth, st, key) {
  if (--st.n < 0) throw new TooLarge();
  const t = typeof v;
  if (v === null || (t !== 'object' && t !== 'function')) { st.t.push(v); return; }
  if (t === 'function') {
    const code = fnCode(v);
    if (!code) { opaque(v, st, 'bound-function'); return; }
    st.t.push(T_FN, code);
    // Not a handler: the same code with another closure may render something else.
    if (!isHandlerName(key)) { (st.o ||= []).push(objId(v)); st.why ||= 'function'; }
    return;
  }
  // A ref object ({ current }) is a place, not a value.
  if (key === 'ref') { opaque(v, st, 'ref'); return; }
  if (depth > MAX_DEPTH) { opaque(v, st, 'deep', true); return; }
  const tag = v.$$typeof;
  if (tag !== undefined) {
    if (tag === ELEMENT_NEW || tag === ELEMENT_OLD) {
      // Equal elements render the same thing: same type, key, ref and props.
      const type = v.type;
      st.t.push(T_ELEMENT, typeof type === 'string' || typeof type === 'symbol' ? type : type !== null && (typeof type === 'object' || typeof type === 'function') ? objId(type) : null, v.key);
      // React 17/18 keep `ref` on the element (React 19: a prop, and reading element.ref warns).
      const ref = Object.getOwnPropertyDescriptor(v, 'ref');
      if (ref && 'value' in ref && ref.value != null) { st.t.push(T_REF); build(ref.value, depth + 1, st, 'ref'); }
      build(v.props, depth + 1, st, null);
      return;
    }
    if (tag === PORTAL) {
      const into = v.containerInfo;
      st.t.push(T_PORTAL, v.key, into !== null && typeof into === 'object' ? objId(into) : null);
      build(v.children, depth + 1, st, 'children');
      return;
    }
    opaque(v, st, 'react-type'); // lazy, memo, forwardRef and context objects
    return;
  }
  if (Array.isArray(v)) {
    const n = v.length;
    if (n > MAX_KEYS) { opaque(v, st, 'large', true); return; }
    st.t.push(T_ARR, n);
    for (let i = 0; i < n; i++) build(v[i], depth + 1, st, null);
    return;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto === Object.prototype || proto === null) {
    // The own keys, listed once (listing a huge object's keys costs the same every time): their
    // number first, then every key through its descriptor, so that a getter never runs (it may
    // subscribe the component to something) and hidden content is seen.
    const all = Reflect.ownKeys(v);
    if (depth === 0) { // for preview(): the first five string keys, without copying the rest
      st.head = [];
      for (let i = 0; i < all.length && st.head.length < 5; i++) if (typeof all[i] === 'string') st.head.push(all[i]);
    }
    if (all.length > MAX_KEYS) { opaque(v, st, 'large'); fpKeys(v, st, all); return; }
    // React's own warning getters on element props (key, ref) are not content.
    const keys = all.filter((k) => !reactWarningKey(v, k));
    // In iteration order (rule 4): `Object.entries(groups).map(…)` renders in this order.
    const at = st.t.length;
    st.t.push(proto === null ? T_NULL_OBJ : T_OBJ, keys.length);
    for (const k of keys) {
      const d = Object.getOwnPropertyDescriptor(v, k);
      // Symbol or non-enumerable keys: content the comparison does not read (MobX's admin symbol,
      // defineProperty state). Its fingerprint is kept, and the object stays unverified.
      if (!d || typeof k === 'symbol' || !d.enumerable) { st.t.length = at; opaque(v, st, 'hidden-keys'); fpKeys(v, st, all); unverified(st, 'hidden-keys'); return; }
      if (!('value' in d)) { st.t.length = at; opaque(v, st, 'accessors'); fpKeys(v, st, all); return; }
      st.t.push(k);
      build(d.value, depth + 1, st, k);
    }
    return;
  }
  if (v instanceof Date) { st.t.push(T_DATE, DATE_TIME.call(v)); return; }
  if (v instanceof Set) {
    const size = SET_SIZE.call(v);
    if (size > MAX_KEYS) { opaque(v, st, 'large', true); return; }
    // Members in iteration order; objects by identity, as a Set compares them, plus their
    // fingerprint (rule 3): `item.done = true; setSel(new Set(sel))` is a real change.
    st.n -= size;
    st.t.push(T_SET, size);
    for (const x of SET_VALUES.call(v)) {
      if (primitive(x)) { st.t.push(x); continue; }
      st.t.push(T_MEMBER);
      (st.o ||= []).push(objId(x));
      st.why ||= 'set-of-objects';
      fingerprint(x, st);
    }
    return;
  }
  if (v instanceof Map) {
    if (MAP_SIZE.call(v) > MAX_KEYS) { opaque(v, st, 'large', true); return; }
    const keys = [...MAP_KEYS.call(v)];
    if (!keys.every(primitive)) { opaque(v, st, 'map-of-objects', true); return; }
    st.t.push(T_MAP, keys.length);
    for (const k of keys) { st.t.push(k); build(MAP_GET.call(v, k), depth + 1, st, null); }
    return;
  }
  // Other class instances (models, clients, URL, RegExp, Promise, typed arrays, DOM nodes).
  opaque(v, st, 'instance', true);
}
// `withFingerprint`: a value that may hold content (rule 3). Never for functions, refs and React's
// own type objects, which are compared by identity alone.
function opaque(v, st, why, withFingerprint = false) {
  st.t.push(T_OPAQUE);
  (st.o ||= []).push(objId(v));
  st.why ||= why;
  if (withFingerprint) fingerprint(v, st);
}

// Content that cannot be verified unchanged: an identity no other snapshot holds, so the same
// object compares as unknown instead of equal.
let unverifiedSeq = 0;
function unverified(st, why) {
  (st.o ||= []).push(-(++unverifiedSeq));
  st.why ||= why;
}
// One value of a fingerprint: primitives by value; objects and functions by kind and size, with
// their identity in st.o. False when the fingerprint budget of the snapshot is spent.
function fpValue(x, st) {
  if (--st.f < 0) return false;
  if (primitive(x)) { st.t.push(x); return true; }
  (st.o ||= []).push(objId(x));
  if (typeof x === 'function') st.t.push(T_FN);
  else if (Array.isArray(x)) st.t.push(T_ARR, x.length);
  else if (x instanceof Set) st.t.push(T_SET, SET_SIZE.call(x));
  else if (x instanceof Map) st.t.push(T_MAP, MAP_SIZE.call(x));
  else if (x instanceof Date) st.t.push(T_DATE, DATE_TIME.call(x));
  else st.t.push(T_OPAQUE);
  return true;
}
// The fingerprint of an object from its own keys (listed once by the caller, Reflect.ownKeys):
// their exact number, then the first MAX_KEYS data values, non-enumerable ones included. A getter
// is never run and makes the object unverifiable; so do symbol keys (MobX keeps an observable's
// values behind its admin symbol, whose identity does not change). Private fields (#x) cannot be
// seen at all.
function fpKeys(v, st, keys, count = keys.length) {
  st.t.push(T_FP, count);
  // Symbols come last in an own-key listing: one past the first MAX_KEYS keys still counts.
  if (keys.length > MAX_KEYS && typeof keys[keys.length - 1] === 'symbol') unverified(st, 'hidden-keys');
  const n = Math.min(keys.length, MAX_KEYS);
  for (let i = 0; i < n; i++) {
    if (st.f <= 0) { unverified(st, 'large'); return; }
    const k = keys[i];
    if (typeof k === 'symbol') { unverified(st, 'hidden-keys'); continue; }
    const d = Object.getOwnPropertyDescriptor(v, k);
    if (!d) continue;
    if (!('value' in d)) { if (reactWarningKey(v, k)) continue; st.t.push(k, T_ACC); unverified(st, 'accessors'); continue; }
    st.t.push(k);
    if (!fpValue(d.value, st)) { unverified(st, 'large'); return; }
  }
}
// A shallow, bounded description of an object that is not read by content (rule 3): sizes are
// read first, a large array or typed array is described by its length alone, getters never run,
// and React's own objects (elements, context, lazy) keep their identity alone.
function fingerprint(v, st) {
  if (isPlace(v) || hasOwn.call(v, '$$typeof')) return;
  if (st.f <= 0) { st.t.push(T_FP); unverified(st, 'large'); return; } // the budget is spent: no more work
  if (Array.isArray(v)) { st.t.push(T_FP, v.length); return; } // push, pop and splice change it
  if (ArrayBuffer.isView(v)) { st.t.push(T_FP, v instanceof DataView ? DATAVIEW_BYTES.call(v) : TYPED_LENGTH.call(v)); return; }
  if (v instanceof ArrayBuffer) { st.t.push(T_FP, BUFFER_BYTES.call(v)); return; }
  if (v instanceof Date) { st.t.push(T_FP, DATE_TIME.call(v)); return; }
  if (v instanceof Set || v instanceof Map) {
    const isMap = v instanceof Map, size = isMap ? MAP_SIZE.call(v) : SET_SIZE.call(v);
    st.t.push(T_FP, size);
    if (size > MAX_KEYS) return; // its size is all a large one is worth
    for (const e of isMap ? MAP_ENTRIES.call(v) : SET_VALUES.call(v)) {
      if (isMap ? !(fpValue(e[0], st) && fpValue(e[1], st)) : !fpValue(e, st)) { unverified(st, 'large'); return; }
    }
    return;
  }
  // A class instance, or a plain object too deep to read: its own keys. Listing them costs as
  // much as there are keys, and such a value (a store, a cache) may sit unchanged in every render:
  // past HUGE_KEYS they are listed once per object, and a key added to it in place is not seen.
  const known = hugeKeys.get(v);
  if (known) { fpKeys(v, st, known.first, known.count); if (known.symbol) unverified(st, 'hidden-keys'); return; }
  const keys = Reflect.ownKeys(v);
  if (keys.length > HUGE_KEYS) hugeKeys.set(v, { first: keys.slice(0, MAX_KEYS), count: keys.length, symbol: typeof keys[keys.length - 1] === 'symbol' });
  fpKeys(v, st, keys);
}
const HUGE_KEYS = 1000;
const hugeKeys = new WeakMap(); // object -> { first keys, count }, for objects over HUGE_KEYS keys

// { t: tokens, o: identities of what could not be read (or null), why: the first reason,
//   head: the first own keys of a plain object }.
function snapshotOf(v) {
  const st = { t: [], o: null, n: MAX_NODES, f: MAX_FINGERPRINT, why: null, head: null };
  try {
    build(v, 0, st, null);
  } catch (e) {
    // More than MAX_NODES values, a throwing getter trap or a revoked proxy: all of it is unknown.
    return { t: null, o: null, why: e instanceof TooLarge ? 'large' : 'throws', head: st.head, pair: null, verdict: null };
  }
  // The value itself could not be read: there is nothing to compare.
  if (st.t.length === 1 && st.t[0] === T_OPAQUE) return { t: null, o: null, why: st.why, head: st.head, pair: null, verdict: null };
  return { t: st.t, o: st.o, why: st.why, head: st.head, pair: null, verdict: null };
}

const snaps = new WeakMap(); // object -> its snapshot when it was first rendered
const isObject = (v) => v !== null && typeof v === 'object';
// Call for every object a component renders with (props, state, context values, hook
// dependencies), in the commit that renders it: what it holds now is what was rendered.
export function record(v) {
  if (!isObject(v)) return;
  if (!snaps.has(v)) snaps.set(v, snapshotOf(v));
}
function recorded(v) {
  let s = snaps.get(v);
  if (!s) { s = snapshotOf(v); snaps.set(v, s); }
  return s;
}

let why = null;
// Why the last compareValues() answered "unknown": function (may run during render),
// bound-function, instance, hidden-keys, accessors, large, deep, ref, react-type, set-of-objects,
// map-of-objects, throws, or unseen (the previous value was never recorded).
export const unknownWhy = () => why;
const unknown = (reason) => { why = reason || 'unreadable'; return UNKNOWN; };

function compareSnapshots(a, b) {
  if (!a.t || !b.t) return unknown(a.t ? b.why : a.why);
  const x = a.t, y = b.t;
  if (x.length !== y.length) return DIFFERENT;
  for (let i = 0; i < x.length; i++) if (!Object.is(x[i], y[i])) return DIFFERENT;
  const p = a.o, q = b.o;
  if (p === null && q === null) return EQUAL;
  if (p === null || q === null || p.length !== q.length) return unknown(a.why || b.why);
  for (let i = 0; i < p.length; i++) if (p[i] !== q[i]) return unknown(a.why || b.why);
  return EQUAL;
}

// `prev`: a value of the previous render, compared as it was recorded then; `next`: the value of
// this render (recorded now, if it is new). Top-level functions are compared by code alone; the
// collector asks more of them (src.js: fnVerdict).
export function compareValues(prev, next) {
  if (Object.is(prev, next)) return EQUAL;
  const t = typeof next;
  if (t !== 'object' || next === null) {
    if (t === 'function' && typeof prev === 'function') {
      const same = sameCode(prev, next);
      return same === null ? unknown('bound-function') : same ? EQUAL : DIFFERENT;
    }
    return DIFFERENT;
  }
  const b = recorded(next);
  if (!isObject(prev)) return DIFFERENT;
  const a = snaps.get(prev);
  if (!a) return unknown('unseen');
  if (b.pair === a) { if (b.verdict === UNKNOWN) why = b.pairWhy; return b.verdict; }
  const verdict = compareSnapshots(a, b);
  b.pair = a; b.verdict = verdict; b.pairWhy = verdict === UNKNOWN ? why : null;
  return verdict;
}

// Two values as they are right now (no recording): unit tests, and values that cannot have
// changed since they were made. true only for "equal".
export function compareNow(a, b) {
  if (Object.is(a, b)) return EQUAL;
  if (typeof a !== typeof b) return DIFFERENT;
  if (typeof a === 'function') { const same = sameCode(a, b); return same === null ? unknown('bound-function') : same ? EQUAL : DIFFERENT; }
  if (!isObject(a) || !isObject(b)) return DIFFERENT;
  return compareSnapshots(snapshotOf(a), snapshotOf(b));
}
export const valueEqual = (a, b) => compareNow(a, b) === EQUAL;

// What kind of value an unstable prop is decides its fix: a function needs useCallback or
// hoisting, an object/array useMemo or a module constant, an element hoisting or children.
export function valueKind(v) {
  if (typeof v === 'function') return 'function';
  if (Array.isArray(v)) return 'array';
  if (v && v.$$typeof) return 'element';
  if (v instanceof Date) return 'date';
  return 'object';
}

// Never more than four keys of an object, whatever its size.
export function preview(v) {
  const t = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
  if (t === 'string') return 'string "' + v.slice(0, 16) + (v.length > 16 ? '…' : '') + '"';
  if (t === 'number' || t === 'boolean') return t + ' ' + v;
  if (t === 'array') return 'array(' + v.length + ')';
  if (t === 'object') {
    if (v instanceof Map) return 'Map(' + v.size + ')';
    if (v instanceof Set) return 'Set(' + v.size + ')';
    // A recorded plain object has its first keys at hand (see build).
    const seen = snaps.get(v);
    let keys = seen && seen.head;
    if (!keys) { keys = []; for (const k in v) { if (hasOwn.call(v, k) && keys.push(k) === 5) break; } }
    return 'object{' + (keys.length > 4 ? keys.slice(0, 4).join(',') + ',…' : keys.join(',')) + '}';
  }
  return t;
}

// The ONE cause of an update, for the render report. `s`: false, true (a class component's state
// object changed) or the changed state hooks, each with `eq` (set to an equal new object);
// `p`: diffProps() — `changed`, `unstable` (new reference, equal value) and `unknown` (new
// reference, content not comparable); `ctx`: the context values that changed, each with
// `unstable` (equal) or `unknown`.
// A real change decides first: the render was needed whatever else was unstable. Then what
// could not be compared: such a render is not judged, and never counted as avoidable.
// `children` alone is a new element whose content may or may not differ: its own bucket, not
// judged either. The rest produced the same output again. With the same props OBJECT the parent
// did not create a new element: the component updated itself for a reason that leaves no trace
// in its state hooks (useDeferredValue, a Suspense retry, forceUpdate), which is needed too.
// The buckets of renders that produced the same output again.
export const AVOIDABLE = new Set(['parent', 'unstable-props', 'unstable-context', 'equal-state', 'remount']);
export function renderBucket(s, p, ctx) {
  if (s === true || (Array.isArray(s) && s.some((h) => !h.eq))) return 'state';
  if (p.changed.some((k) => k !== 'children')) return 'props';
  if (ctx.some((x) => !x.unstable && !x.unknown)) return 'context';
  if (p.unknown && p.unknown.length) return 'unknown-props';
  if (ctx.some((x) => x.unknown)) return 'unknown-context';
  if (p.changed.length) return 'children';
  if (s) return 'equal-state';
  if (ctx.length) return 'unstable-context';
  if (p.unstable.length) return 'unstable-props';
  return p.sameRef ? 'self' : 'parent';
}

// Changed dependency indexes, and whether every change is a new reference with equal content.
// `compare(prev, next)` answers equal | different | unknown (the collector passes one that also
// knows where a function dependency comes from). Every changed dependency is recorded, also
// after the answer is known: it is the previous value of the next render.
export function depDiff(prev, next, compare = compareValues) {
  if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length) return null;
  const changed = [];
  let allEqual = true;
  for (let j = 0; j < next.length; j++) {
    if (Object.is(prev[j], next[j])) continue;
    changed.push(j);
    if (allEqual) { if (compare(prev[j], next[j]) !== EQUAL) allEqual = false; } else record(next[j]);
  }
  return { changed, allEqual };
}

// Force-update idioms are equal by value, but the render is wanted: a new empty plain object
// (setTick({})) and the useSyncExternalStore shim's forceUpdate({ inst }). Only these exact shapes
// are exempt: a selector returning a new { user, cart } is the waste F16 is for.
export function forcedUpdate(v) {
  if (Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) return false;
  let n = 0, only = null;
  for (const k in v) { if (!hasOwn.call(v, k)) continue; if (++n > 1) return false; only = k; }
  return n === 0 || (only === 'inst' && !!v.inst && typeof v.inst.getSnapshot === 'function');
}

// A class component whose getDerivedStateFromProps returns an object gets a new state object on
// every render. Its state changed only when a field did.
export function shallowSame(a, b) {
  if (Object.is(a, b)) return true;
  if (!isObject(a) || !isObject(b)) return false;
  let n = 0;
  for (const k in a) { if (!hasOwn.call(a, k)) continue; if (++n > 200 || !hasOwn.call(b, k) || !Object.is(a[k], b[k])) return false; }
  let m = 0;
  for (const k in b) if (hasOwn.call(b, k) && ++m > n) return false;
  return m === n;
}

// ---------- keys (remount detection) ----------
// A key that follows a value: `key={version}`, `key={userId}`, `key={`form-${step}`}`. When a
// component is re-created under a key that changed exactly as a state or prop of its owner did,
// the owner asked for a fresh instance (the reset pattern of the React docs), which a key from
// Math.random() never does.
export function keyTracks(oldKey, newKey, oldValue, newValue) {
  const ok = (v) => (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean' || (typeof v === 'string' && v.length > 0 && v.length <= 64));
  if (typeof oldKey !== 'string' || typeof newKey !== 'string' || oldKey === newKey || !ok(oldValue) || !ok(newValue)) return false;
  const a = String(oldValue), b = String(newValue);
  if (a === b) return false;
  for (let i = newKey.indexOf(b), tries = 0; i >= 0 && tries < 4; i = newKey.indexOf(b, i + 1), tries++) {
    if (oldKey === newKey.slice(0, i) + a + newKey.slice(i + b.length)) return true;
  }
  return false;
}

// ---------- data signature (remount detection) ----------
// Only small plain objects and arrays are compared by value. The size is checked before any
// key is read, so a huge array or typed array costs nothing on the page being measured.
function smallPlain(v) {
  if (Array.isArray(v)) return v.length <= 8;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false; // Map, Set, URL, class instances
  let n = 0;
  for (const _ in v) if (++n > 12) return false;
  return true;
}
const MAX_SIGNATURE_STRING = 4096;
class Unjudged extends Error {}
// FNV-1a over every character: two long strings are the same data only when all of it matches.
function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}
function token(v, depth) {
  if (v === null || v === undefined) return String(v);
  const t = typeof v;
  if (t === 'function' || t === 'symbol') return null; // callbacks are recreated anyway
  if (t === 'string') {
    if (v.length <= 96) return 's:' + v;
    // Too long to read on every mount: this component's data cannot be told apart cheaply.
    if (v.length > MAX_SIGNATURE_STRING) throw new Unjudged();
    return 's' + v.length + ':' + hashString(v);
  }
  if (t !== 'object') return t[0] + ':' + String(v);
  if (v.$$typeof) return null; // React elements
  if (v instanceof Date) return 'd:' + v.getTime();
  if (depth === 0 && smallPlain(v)) {
    const parts = [];
    for (const k of Object.keys(v)) { const x = token(v[k], 1); if (x !== null) parts.push(k + '=' + x); }
    return '{' + parts.join(',') + '}';
  }
  return '#' + objId(v); // large, nested or non-plain objects: by identity
}
export function dataSignature(props) {
  if (!props || typeof props !== 'object') return null;
  try {
    const parts = [];
    let n = 0;
    for (const k in props) {
      if (!hasOwn.call(props, k)) continue;
      if (++n > 30) break;
      if (k === 'children') continue;
      const x = token(props[k], 0);
      if (x !== null) parts.push(k + '=' + x);
    }
    if (!parts.length) return null; // no data props: cannot judge
    const sig = parts.join('|');
    // Never cut: two signatures with the same beginning are not the same data.
    return sig.length > 512 ? 'h' + sig.length + ':' + hashString(sig) : sig;
  } catch {
    return null; // a throwing getter, a revoked proxy or a very long string: skip this fiber, keep the commit
  }
}
