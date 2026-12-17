// What the collector reads off React's fibers to say why a component rendered: pure functions
// over fiber-shaped objects (tag, type, memoizedProps, memoizedState, alternate, return, child,
// dependencies, _debugOwner, key). No React import, no DOM and no collector state, so they are
// unit-tested in Node with hand-made fibers (tests/collector-fibers.test.mjs). Bundled into
// collector.iife.js with src.js.
import { compareValues, unknownWhy, record, sameCode, isHandlerName, valueKind, preview, forcedUpdate, shallowSame, keyTracks,
  EQUAL, DIFFERENT, UNKNOWN } from './values.js';

export const isFiber = (o) => !!o && typeof o === 'object' && 'tag' in o;
const isObject = (v) => v !== null && typeof v === 'object';

// memo(forwardRef(…)), memo(C, compare), memo(Class) and memo with defaultProps are TWO fibers:
// the MemoComponent wrapper, which holds the element (key, creation site, owner), and under it
// the component that runs. React flags both as work done. The render is counted once, on the
// inner fiber (its body, its time, its hooks), under the wrapper's identity.
export const MEMO_WRAPPER = 14;
export const unwrap = (f) => { while (f.tag === MEMO_WRAPPER && f.child) f = f.child; return f; };
export const elementFiber = (f) => { while (f.return && f.return.tag === MEMO_WRAPPER) f = f.return; return f; };

// The component whose render created this component's element (null: none on the client).
export function ownerFiber(fiber) {
  const o = elementFiber(fiber)._debugOwner;
  return isFiber(o) ? unwrap(o) : null;
}

// ---------- where a function comes from ----------
// Two closures with the same code are the same function only if what they closed over is the
// same, and that cannot be read. What can be read is where the new one was made:
//   - it is the value of a useCallback/useMemo (in the component that created the element, or
//     further up when it was passed down as a prop): its dependencies say whether it changed.
//     A dependency that really changed makes it a real change (`changed`): the memo did its job.
//     Dependencies that are all new references with equal values make it `equal` (the F15 chain).
//   - otherwise it was created during render (`identity`): same code, new closure, captured
//     values unknown. The caller decides what that is worth: a handler (onClick) does not run
//     during render, so the output is the same; anything else is not judged.
//   - `unknown` when where it was made cannot be told: no owner (a production build, an element
//     a Server Component made), a component React Compiler compiled (its callbacks live in the
//     compiler's cache, which recreates one only when what it reads changed), or a function the
//     owner took from a context, a state or store hook or a ref (it changed where it is kept).
const fnVerdicts = new WeakMap(); // the new function -> verdict
const WORSE = { equal: 0, identity: 1, unknown: 2, changed: 3 };
// `v` is `fn`, or an array or object holding it as one of its first 50 own data values (getters
// never run). Listing an object's keys costs as much as it has keys (a store of 100k entries), so
// the functions a plain object holds are listed once per object; an array is read by index. Objects
// that change in place are read every time: a ref ({ current }) and a class instance (a store whose
// handler fields are reassigned).
const heldFns = new WeakMap(); // plain object -> the functions among its first 50 values
const firstFns = (v) => {
  const fns = new Set();
  let n = 0;
  for (const k in v) {
    if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
    if (++n > 50) break;
    const d = Object.getOwnPropertyDescriptor(v, k);
    if (d && typeof d.value === 'function') fns.add(d.value);
  }
  return fns;
};
function holds(v, fn) {
  if (v === fn) return true;
  if (!isObject(v) || typeof v === 'function') return false;
  if (Array.isArray(v)) {
    for (let i = 0, n = Math.min(v.length, 50); i < n; i++) { const d = Object.getOwnPropertyDescriptor(v, i); if (d && d.value === fn) return true; }
    return false;
  }
  const proto = Object.getPrototypeOf(v);
  if ((proto !== Object.prototype && proto !== null) || Object.getOwnPropertyDescriptor(v, 'current')) return firstFns(v).has(fn);
  let fns = heldFns.get(v);
  if (!fns) heldFns.set(v, (fns = firstFns(v)));
  return fns.has(fn);
}
// The hook of `f` (either version of the fiber) whose memoized value is `fn` (or an object that
// holds it: `useMemo(() => ({ onSave }), …)`), with the dependencies it had in the other version.
function memoHookOf(f, fn) {
  for (const x of [f, f.alternate]) {
    if (!x || x.tag === 1) continue;
    let i = 0;
    for (let h = x.memoizedState; h && typeof h === 'object' && i < 100; h = h.next, i++) {
      const ms = h.memoizedState;
      if (!Array.isArray(ms) || ms.length !== 2 || h.queue || !(ms[0] === fn || (isObject(ms[0]) && holds(ms[0], fn)))) continue;
      // A memo that lists `fn` among its dependencies uses it (`useMemo(() => ({ onSave }), [onSave])`):
      // the function was made before it, not by it.
      if (Array.isArray(ms[1]) && ms[1].includes(fn)) continue;
      const other = x === f ? f.alternate : f;
      let o = other && other.tag !== 1 ? other.memoizedState : null;
      for (let j = 0; o && typeof o === 'object' && j < i; j++) o = o.next;
      const before = o && typeof o === 'object' && Array.isArray(o.memoizedState) && o.memoizedState.length === 2 ? o.memoizedState[1] : undefined;
      return { deps: ms[1], before };
    }
  }
  return null;
}
// The function is kept somewhere `f` reads instead of made in its render: a compiled component's
// cache, a context value, a state, reducer or store hook, a ref.
function keptElsewhere(f, fn) {
  for (const x of [f, f.alternate]) {
    if (!x) continue;
    const q = x.updateQueue;
    if (q && typeof q === 'object' && q.memoCache) return true; // React Compiler
    let c = x.dependencies && x.dependencies.firstContext;
    for (let j = 0; c && typeof c === 'object' && j < 20; c = c.next, j++) if (holds(c.memoizedValue, fn)) return true;
    if (x.tag === 1) continue; // a class keeps its state in one object, not a hook list
    let i = 0;
    for (let h = x.memoizedState; h && typeof h === 'object' && i < 100; h = h.next, i++) {
      const ms = h.memoizedState;
      if (h.queue) { if (holds(ms, fn)) return true; continue; }
      // useRef: { current }
      if (isObject(ms) && !Array.isArray(ms) && 'current' in ms && typeof ms.tag !== 'number' && holds(ms, fn)) return true;
    }
  }
  return false;
}
function receivedAsProp(f, fn) {
  for (const x of [f, f.alternate]) {
    const props = x && x.memoizedProps;
    if (!isObject(props)) continue;
    let n = 0;
    for (const k in props) { if (++n > 60) break; if (props[k] === fn) return true; }
  }
  return false;
}
function depsVerdict(before, deps, f, depth) {
  if (!Array.isArray(deps)) return 'identity'; // no dependency array: a new function on every render
  if (!Array.isArray(before) || before.length !== deps.length) return 'unknown';
  let out = 'equal', any = false;
  for (let j = 0; j < deps.length && j < 50; j++) {
    const a = before[j], b = deps[j];
    if (Object.is(a, b)) continue;
    any = true;
    let r;
    if (typeof a === 'function' && typeof b === 'function') r = depth < 3 ? fnVerdict(a, b, f, depth + 1) : 'unknown';
    else { const v = compareValues(a, b); r = v === EQUAL ? 'equal' : v === DIFFERENT ? 'changed' : 'unknown'; }
    if (r === 'changed') return r;
    if (WORSE[r] > WORSE[out]) out = r;
  }
  // No dependency changed and still a new function: React dropped its cache (Fast Refresh, a retry).
  return any ? out : 'identity';
}
// `start`: the component in which the function was seen first on its way down (the owner of the
// element for a prop, the component itself for a hook dependency).
export function fnVerdict(prevFn, nextFn, start, depth = 0) {
  const same = sameCode(prevFn, nextFn);
  if (same === null) return 'unknown'; // bound or native: no code to compare
  if (!same) return 'changed';
  const known = fnVerdicts.get(nextFn);
  if (known) return known;
  // Stays unknown when the chain of owners ends (or is too long) before the function's origin.
  let out = 'unknown';
  for (let f = start, hops = 0; f && hops < 6; hops++) {
    const hook = memoHookOf(f, nextFn);
    if (hook) { out = depsVerdict(hook.before, hook.deps, f, depth); break; }
    if (!receivedAsProp(f, nextFn)) { out = keptElsewhere(f, nextFn) ? 'unknown' : 'identity'; break; } // created right here, during render
    f = ownerFiber(f);
  }
  fnVerdicts.set(nextFn, out);
  return out;
}

// ---------- reparenting (remount detection) ----------
// A same-data remount whose key did not change, under a parent that is still there, is an item
// moved to another parent (a card dragged to another column): React cannot move an instance
// between parents, and the key is already stable. A wrapper whose type switched
// (`cond ? <A>{x}</A> : <B>{x}</B>`) unmounts the old parent in the same commit, so it is not this.
// `old`: { key, parent } of the unmounted instance; `goneFibers`: every fiber this commit
// unmounted (null when not known: then it is not a move).
export function reparented(old, fiber, goneFibers) {
  if (!old || !goneFibers || old.key == null || !old.parent) return false;
  const el = elementFiber(fiber);
  if (el.key !== old.key) return false;
  const p = old.parent, pa = p.alternate || null;
  if (goneFibers.has(p) || (pa && goneFibers.has(pa))) return false;
  const np = el.return;
  // A parent created in this commit (no alternate) is a wrapper that appeared around the item
  // (`hl ? <Highlight key={id}><Row/></Highlight> : <Row key={id}/>`): a remount, not a move. The
  // column a card is dragged into existed and re-rendered for it.
  if (!np || np.alternate == null) return false;
  return np !== p && np !== pa;
}

export const MAX_PROPS = 100;
// One element or a short list of them: the only children worth comparing inside a commit.
export const smallChildren = (v) => v == null || typeof v !== 'object' || (Array.isArray(v) ? v.length <= 8 : true);
// `changed`: a prop whose value really differs; `unstable`: a new reference with the same value
// (as the previous one was when it rendered); `unknown`: a new reference whose content cannot be
// compared, with the reason in `whys`. Only `unstable` is ever reported as avoidable.
export function diffProps(fiber) {
  const prev = fiber.alternate && fiber.alternate.memoizedProps;
  const next = fiber.memoizedProps;
  // sameRef: the very same props object, so no new element was created for this component.
  const out = { changed: [], unstable: [], unknown: [], kinds: {}, whys: {}, identical: true, sameRef: !!prev && prev === next };
  if (!prev || !next || prev === next) return out;
  let n = 0;
  for (const k in next) {
    const a = prev[k], b = next[k];
    if (Object.is(a, b)) continue;
    if (++n > MAX_PROPS) { out.unknown.push(k); out.whys[k] = 'large'; out.identical = false; break; }
    if (k === 'children' && typeof b !== 'function') {
      // children elements are recreated on every parent render. Equal by value (same types, keys
      // and props, a few levels deep) means the same output: an unstable prop like any other.
      // Different, or too large or deep to compare, stays "children changed": not judged.
      if (smallChildren(b) && compareValues(a, b) === EQUAL) { out.unstable.push('children'); out.kinds.children = 'element'; out.identical = false; }
      else out.changed.push('children');
      continue;
    }
    out.identical = false;
    let v, why = null;
    if (typeof b === 'function' && typeof a === 'function') {
      const origin = fnVerdict(a, b, ownerFiber(fiber));
      // A new closure with the same code: the same output only when it cannot run during render.
      v = origin === 'equal' || (origin === 'identity' && isHandlerName(k)) ? EQUAL : origin === 'changed' ? DIFFERENT : UNKNOWN;
      if (v === UNKNOWN) why = origin === 'identity' ? 'function' : sameCode(a, b) === null ? 'bound-function' : 'function-deps';
    } else {
      v = compareValues(a, b);
      if (v === UNKNOWN) why = unknownWhy();
    }
    if (v === EQUAL) { out.unstable.push(k); out.kinds[k] = valueKind(b); }
    else if (v === DIFFERENT) out.changed.push(k);
    // A function passed as children that may have captured new values: "children changed", as above.
    else if (k === 'children') out.changed.push(k);
    else { out.unknown.push(k); out.whys[k] = why; }
  }
  for (const k in prev) if (!(k in next)) { out.changed.push(k); out.identical = false; }
  if (out.changed.includes('children')) out.identical = false;
  return out;
}

// `selfScheduled`: React named this component among those that scheduled the commit.
export function stateChanged(fiber, selfScheduled) {
  const alt = fiber.alternate;
  if (!alt) return false;
  if (fiber.tag === 1) { // class
    if (Object.is(fiber.memoizedState, alt.memoizedState)) return false;
    // getDerivedStateFromProps returning an object makes a new state object on every render:
    // that is the parent's render, not a state change, unless a field changed or it called setState.
    if (!selfScheduled && fiber.type && typeof fiber.type.getDerivedStateFromProps === 'function' && shallowSame(alt.memoizedState, fiber.memoizedState)) return false;
    return true;
  }
  let a = fiber.memoizedState, b = alt.memoizedState, i = 0;
  const changed = [];
  while (a && b && i < 200) {
    if (a.queue && !Object.is(a.memoizedState, b.memoizedState)) {
      const next = a.memoizedState;
      // eq: a new object with the same content the previous one had when it rendered (the F16
      // rule of analyzeHooks, force-update idioms excluded). Unknown content is a real change.
      const eq = isObject(next) && compareValues(b.memoizedState, next) === EQUAL && !forcedUpdate(next);
      changed.push({ i, v: preview(next), eq, store: typeof a.queue.getSnapshot === 'function' });
    }
    a = a.next; b = b.next; i++;
  }
  return changed.length ? changed : false;
}

// Context reads are matched by context object, not by position: React 19's use(Context) can be
// called conditionally, so the n-th read of this render need not be the n-th of the last one.
export function contextChanged(fiber) {
  const alt = fiber.alternate;
  const first = alt && alt.dependencies && alt.dependencies.firstContext;
  const out = [];
  let a = fiber.dependencies && fiber.dependencies.firstContext;
  for (let i = 0; a && i < 50; a = a.next, i++) {
    const ctx = a.context;
    let b = first;
    for (let j = 0; b && b.context !== ctx; b = j++ < 50 ? b.next : null);
    // Read for the first time in this render: nothing to compare with, but it is the previous
    // value of the next render.
    if (!b) { record(a.memoizedValue); continue; }
    const prev = b.memoizedValue, next = a.memoizedValue;
    if (Object.is(next, prev) || out.some((x) => x.ctx === ctx)) continue;
    // A function as a context value: same code, another closure, and consumers may call it
    // during render.
    const v = typeof next === 'function' ? (typeof prev === 'function' && sameCode(prev, next) === false ? DIFFERENT : UNKNOWN) : compareValues(prev, next);
    const c = ctx || {};
    out.push({
      ctx, name: c.displayName || (c.Provider && c.Provider.displayName) || 'Context',
      unstable: v === EQUAL, // new object, same content
      unknown: v === UNKNOWN, // content that cannot be compared: not judged
    });
  }
  return out;
}

// A mounted component's values are what its next render is compared with: every object it
// rendered with is recorded now, while it still holds what was rendered (values.js: record).
// Updates need no pass of their own: whatever changed is compared, and comparing records.
export function recordMount(fiber) {
  const props = fiber.memoizedProps;
  if (isObject(props)) {
    let n = 0;
    for (const k in props) {
      if (++n > MAX_PROPS) break;
      const v = props[k];
      if (isObject(v) && (k !== 'children' || smallChildren(v))) record(v);
    }
  }
  if (fiber.tag !== 1) {
    let i = 0;
    for (let h = fiber.memoizedState; h && typeof h === 'object' && i < 200; h = h.next, i++) {
      const ms = h.memoizedState;
      if (!isObject(ms)) continue;
      if (h.queue) { record(ms); continue; } // state, reducer, store snapshot
      // useMemo/useCallback hold [value, deps]; effects hold { deps }.
      const deps = Array.isArray(ms) ? (ms.length === 2 ? ms[1] : null) : ms.deps;
      if (Array.isArray(deps)) for (let j = 0; j < deps.length && j < 50; j++) if (isObject(deps[j])) record(deps[j]);
    }
  }
  let d = fiber.dependencies && fiber.dependencies.firstContext;
  for (let i = 0; d && i < 50; d = d.next, i++) if (isObject(d.memoizedValue)) record(d.memoizedValue);
}

// The key changed as a state hook or a prop of the owner did (values.js: keyTracks).
export function keyFollowsOwner(fiber, oldKey, newKey) {
  const a = ownerFiber(fiber), b = a && a.alternate;
  if (!b) return false;
  // Which of the two is the newer render is not known here: try both directions.
  const tracks = (x, y) => !Object.is(x, y) && (keyTracks(oldKey, newKey, x, y) || keyTracks(oldKey, newKey, y, x));
  const fields = (p, q) => {
    if (!isObject(p) || !isObject(q)) return false;
    let n = 0;
    for (const k in p) { if (++n > 60) break; if (tracks(p[k], q[k])) return true; }
    return false;
  };
  if (fields(a.memoizedProps, b.memoizedProps)) return true;
  if (a.tag === 1) return fields(a.memoizedState, b.memoizedState);
  let i = 0;
  for (let x = a.memoizedState, y = b.memoizedState; x && y && typeof x === 'object' && typeof y === 'object' && i < 100; x = x.next, y = y.next, i++) {
    if (x.queue && tracks(x.memoizedState, y.memoizedState)) return true;
  }
  return false;
}


// ---------- cascades: which components ran effects ----------
const MAX_RUNNERS = 300;
export function noteRunner(fx, fiber) {
  if (fx.n++ >= MAX_RUNNERS) { fx.over = true; return; } // a large mount: anything may be linked
  for (let p = fiber, d = 0; p && d < 1000 && !fx.anc.has(p); p = p.return, d++) fx.anc.add(p);
}
export const linked = (fx, f) => !!fx && (fx.over || fx.anc.has(f) || (!!f.alternate && fx.anc.has(f.alternate)));

// A fiber the mount walk reaches although React did not render it in this commit: when a
// Suspense boundary shows its kept content again, that subtree is walked as a mount, and the
// fibers React did not touch still carry the "performed work" flag and the render time of an
// earlier render. React re-uses a subtree it skips by pointing the new parent at the SAME child
// fibers, so an untouched fiber has an ancestor whose two versions share their child.
export function untouched(fiber) {
  for (let p = fiber.return, d = 0; p && d < 1000; p = p.return, d++) {
    const a = p.alternate;
    if (a && a.child === p.child) return true;
  }
  return false;
}
// An ancestor that this commit re-created on purpose (a keyed reset).
export function underReset(resets, fiber) {
  if (!resets) return false;
  for (let p = fiber.return, d = 0; p && d < 200; p = p.return, d++) if (resets.has(p)) return true;
  return false;
}

