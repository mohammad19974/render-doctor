// In-page React runtime collector. Bundled to an IIFE and injected with
// Playwright's addInitScript BEFORE react-dom loads.
// Built directly on bippy (the library under react-scan) so it does not
// depend on react-scan's unstable 0.x public API.
import {
  instrument,
  traverseRenderedFibers,
  getDisplayName,
  isCompositeFiber,
  hasMemoCache,
  detectReactBuildType,
} from 'bippy';
// Hook inspection (a port of React DevTools' react-debug-tools): re-runs a component with a shim
// dispatcher to learn each hook's type, custom-hook path and call site. Used once per component,
// after the measurement, never during commits.
import { getFiberHooks } from 'bippy/source';
import { cleanUrl, frameFile, creationFrame, compareValues, valueKind, preview, depDiff, forcedUpdate, dataSignature, renderBucket, AVOIDABLE, EQUAL, DIFFERENT, UNKNOWN } from './values.js';
// Everything read off a fiber to say why it rendered (unit-tested on its own).
import { MEMO_WRAPPER, unwrap, elementFiber, ownerFiber, fnVerdict, diffProps, stateChanged, contextChanged, recordMount, keyFollowsOwner,
  noteRunner, linked, untouched, underReset, reparented } from './fibers.js';

const MAX_COMMITS = 5000;
const MAX_GONE = 5000; // unmounted instances of one commit remembered for remount detection
const MAX_GONE_FIBERS = 50000; // unmounted fibers of one commit remembered to tell a move from a remount
const state = {
  startedAt: performance.now(),
  step: 'load',
  // Step changes with their timestamps (performance.now() time base). Observer entries
  // (Event Timing, LoAF, longtask) are delivered asynchronously, so they are assigned
  // to the step that was active at entry.startTime, not when the callback ran.
  stepMarks: [{ t: 0, step: 'load' }],
  commitIdx: 0,
  epoch: 1, // bumped by reset(): per-instance counters of an earlier epoch start again
  chainOpen: false, // true from a commit until the next task: a commit inside it is a cascade
  lastInputAt: -1, // timestamp of the last trusted user input event
  roots: new Set(), // mounted fiber roots (an unmounted root is dropped: apps make one per toast or modal)
  lastRoot: null, // the root of the last commit: the one whose passive effects run next
  prePassiveHook: false, // React tells us when passive effects start (profiling hooks, React 18.x)
  inputs: {}, // trusted user input events per step (proves the scenario drove the page)
  buildType: null,
  reactVersion: null,
  commits: [],
  components: new Map(), // key -> aggregate
  events: [], // event timing entries
  loafs: [],
  longtasks: [],
  reactCascades: [], // React 19.2+ DEV "Cascading Update" performance marks (cross-check)
  triggers: {}, // component key -> commits it scheduled (root.memoizedUpdaters, DEV/profiling builds)
  unsitedRenders: 0, // renders of components whose element has no creation site (reported under "?")
  recoveredRenders: 0, // renders whose site came from the same owner's other elements (see identify)
  errors: [],
  inspectErrors: [], // hook inspection failures (names fall back to positions; not a data loss)
};

// ---------- helpers ----------
const MEMO_TAGS = new Set([14, 15]); // MemoComponent, SimpleMemoComponent
const isObject = (v) => v !== null && typeof v === 'object';
const siteCache = new WeakMap();

function getCreationSite(fiber) {
  // Cached per _debugStack object (stable across renders of the same element).
  try {
    if (fiber._debugSource && fiber._debugSource.fileName) {
      const s = fiber._debugSource;
      // React 17/18: the JSX dev transform's position, already in the original source.
      return { file: s.fileName, line: s.lineNumber, col: s.columnNumber || 0, original: true };
    }
    const stack = fiber._debugStack && fiber._debugStack.stack;
    if (!stack) return null;
    const cached = siteCache.get(fiber._debugStack);
    if (cached !== undefined) return cached;
    const site = creationFrame(stack);
    siteCache.set(fiber._debugStack, site);
    return site;
  } catch {
    return null;
  }
}

function ownerName(fiber) {
  const el = elementFiber(fiber);
  const o = el._debugOwner || el.return;
  if (!o) return null;
  // A Server Component that created the element is not a fiber: React keeps its name only.
  if (typeof o.name === 'string' && !('tag' in o)) return o.name;
  try { return getDisplayName(unwrap(o).type) || getDisplayName(o.type) || null; } catch { return null; }
}
function bump(map, k, n = 1) { map[k] = (map[k] || 0) + n; }

function stepAt(t) {
  for (let i = state.stepMarks.length - 1; i >= 0; i--) if (state.stepMarks[i].t <= t) return state.stepMarks[i].step;
  return state.stepMarks[0].step;
}

// ---------- hook analysis ----------
// Every hook in fiber.memoizedState is classified by its shape, which is the same in React
// 17–19: effects hold {tag, create, deps} (tag bit 1 = the effect runs in this commit),
// useMemo/useCallback hold [value, deps] (a new array = the value was recomputed), state hooks
// have a queue (a useSyncExternalStore queue also has getSnapshot). On every update we record
// recomputes and effect runs whose changed dependencies are equal by value (wasted work), and
// state/store updates to a new object with equal content (wasted renders).
// Effect tag bits: React 18/19 HasEffect=1, Insertion=2, Layout=4, Passive=8; React 17 has no
// insertion effects and uses HasEffect=1, Layout=2, Passive=4.
const HOOK_HAS_EFFECT = 1;
const EFFECT_BITS_17 = { insertion: 0, layout: 2, passive: 4 }, EFFECT_BITS = { insertion: 2, layout: 4, passive: 8 };
let effectBitsFor = null; // [version, bits], computed once per React version
const effectBits = () => {
  if (!effectBitsFor || effectBitsFor[0] !== state.reactVersion) effectBitsFor = [state.reactVersion, /^17\./.test(state.reactVersion || '') ? EFFECT_BITS_17 : EFFECT_BITS];
  return effectBitsFor[1];
};
// Records a caught error with where it happened. `cap` lets end-of-run work (hook inspection)
// keep a few slots even when per-commit errors filled the usual 20.
function noteError(where, e, cap = 20) {
  state.errorCount = (state.errorCount || 0) + 1;
  if (state.errors.length < cap) state.errors.push((where ? where + ': ' : '') + String(e && e.message || e).slice(0, 160));
}
function hookKind(h) {
  const ms = h.memoizedState;
  if (h.queue && typeof h.queue === 'object') return typeof h.queue.getSnapshot === 'function' ? 'store' : 'state';
  if (ms && typeof ms === 'object' && typeof ms.tag === 'number' && typeof ms.create === 'function' && 'deps' in ms) {
    const bits = effectBits();
    return ms.tag & bits.passive ? 'effect' : ms.tag & bits.layout ? 'layout-effect' : ms.tag & bits.insertion ? 'insertion-effect' : 'effect';
  }
  if (Array.isArray(ms) && ms.length === 2 && (ms[1] === null || Array.isArray(ms[1]))) return 'memo';
  return null;
}
function noteDeps(h, d, deps) {
  h.unstable++;
  for (const j of d.changed) { h.deps[j] = (h.deps[j] || 0) + 1; h.depKinds[j] = valueKind(deps[j]); }
}
// A dependency compared for analyzeHooks: values as they were recorded, functions by where they
// come from. A function created during render (same code, new closure) counts as "the same
// value": the hook did re-run only because of it, and the finding says what it cannot see.
let depsOf = null; // the component whose hooks are being analyzed
const compareDep = (a, b) => {
  if (typeof a !== 'function' || typeof b !== 'function') return compareValues(a, b);
  const origin = fnVerdict(a, b, depsOf);
  return origin === 'equal' || origin === 'identity' ? EQUAL : origin === 'changed' ? DIFFERENT : UNKNOWN;
};
// Returns true when an effect of the component ran in this commit (or may have: see the
// unsited case), which is what a cascading update needs (see the commit handler).
function analyzeHooks(fiber, c) {
  const alt = fiber.alternate;
  if (!alt) return false;
  if (fiber.tag === 1) return !!(fiber.stateNode && typeof fiber.stateNode.componentDidUpdate === 'function'); // no hook list
  // For unsited "?" components (common in React 18 libraries), two distinct fiber.type
  // functions can share one name bucket (e.g. outer/inner Popper or two ButtonBases). Lock
  // hook tracking to one fiber.type so their hook lists never mix and fail alignment.
  if (!c.site) {
    if (!c.hookType) c.hookType = fiber.type;
    else if (c.hookType !== fiber.type) return true;
  }
  depsOf = fiber;
  let a = fiber.memoizedState, b = alt.memoizedState, i = 0;
  let signaled = false, ranEffect = false;
  while (a && b && i < 200) {
    const kind = hookKind(a);
    if (kind) {
      const h = (c.hooks[i] ||= { kind, updates: 0, recomputes: 0, runs: 0, unstable: 0, noDeps: 0, changes: 0, equalChanges: 0, deps: {}, depKinds: {}, last: null, byStep: {} });
      // The same counters per scenario step (diagnose.mjs --step).
      const hs = (h.byStep[state.step] ||= { updates: 0, recomputes: 0, runs: 0, unstable: 0, noDeps: 0, changes: 0, equalChanges: 0, deps: {} });
      const up = (f) => { h[f]++; hs[f]++; };
      const unstableDeps = (d, deps) => { noteDeps(h, d, deps); hs.unstable++; for (const j of d.changed) hs.deps[j] = (hs.deps[j] || 0) + 1; signaled = true; };
      up('updates');
      const next = a.memoizedState, prev = b.memoizedState;
      if (kind === 'memo') {
        if (next !== prev && Array.isArray(prev)) {
          up('recomputes');
          if (next[1] === null) { up('noDeps'); signaled = true; }
          else { const d = depDiff(prev[1], next[1], compareDep); if (d && d.changed.length && d.allEqual) unstableDeps(d, next[1]); }
        }
      } else if (kind === 'state' || kind === 'store') {
        if (!Object.is(next, prev)) {
          up('changes');
          signaled = true;
          // Compared once: stateChanged() asks about the same pair and is answered from the
          // snapshot's pair cache. (Before the preview, which reads the keys the snapshot kept.)
          if (isObject(next) && compareValues(prev, next) === EQUAL && !forcedUpdate(next)) up('equalChanges');
          h.last = preview(next);
        }
      } else if (next.tag & HOOK_HAS_EFFECT) {
        up('runs');
        ranEffect = true;
        if (next.deps === null) { up('noDeps'); signaled = true; }
        else { const d = depDiff(prev && prev.deps, next.deps, compareDep); if (d && d.changed.length && d.allEqual) unstableDeps(d, next.deps); }
      }
    }
    a = a.next; b = b.next; i++;
  }
  if (signaled) c.hookFiber = new WeakRef(fiber);
  return ranEffect;
}
// Does a component of this type run effects when it mounts? Asked once per type.
const typeEffects = new WeakMap();
function mountsWithEffects(fiber) {
  if (fiber.tag === 1) return !!(fiber.stateNode && typeof fiber.stateNode.componentDidMount === 'function');
  const type = fiber.type;
  if (!type || (typeof type !== 'object' && typeof type !== 'function')) return false;
  let has = typeEffects.get(type);
  if (has === undefined) {
    has = false;
    let i = 0;
    for (let h = fiber.memoizedState; h && typeof h === 'object' && i < 200 && !has; h = h.next, i++) has = /effect$/.test(hookKind(h) || '');
    typeEffects.set(type, has);
  }
  return has;
}
// Names and call sites for the hooks above, from bippy's hook inspection. Its tree lists
// primitive hooks in call order (custom hooks as parents); each primitive occupies a fixed number
// of entries in fiber.memoizedState, so the list index of every primitive can be computed. The
// mapping is only kept when every hook we classified has the shape its name implies.
const HOOK_SLOTS = { SyncExternalStore: 2, Transition: 2, FormState: 3, ActionState: 3 };
const HOOK_SHAPE = { Memo: 'memo', Callback: 'memo', Effect: 'effect', LayoutEffect: 'layout-effect', ImperativeHandle: 'layout-effect',
  InsertionEffect: 'insertion-effect', State: 'state', Reducer: 'state', Transition: 'state', Optimistic: 'state',
  ActionState: 'state', FormState: 'state', SyncExternalStore: 'store' };
const NON_TRACKED_HOOKS = new Set(['Ref', 'Id', 'DeferredValue', 'CacheRefresh', 'EffectEvent']);
function frameSite(src) {
  if (!src || !src.fileName || !src.lineNumber) return null;
  return { file: frameFile(src.fileName), line: src.lineNumber, col: src.columnNumber || 0 };
}
function nameHooks(c, fiber) {
  const tree = getFiberHooks(fiber);
  const named = {};
  let index = 0;
  const walk = (nodes, path, via) => {
    for (const n of nodes) {
      if (n.subHooks && n.subHooks.length) { walk(n.subHooks, [...path, n.name], via || frameSite(n.hookSource)); continue; }
      if (n.id === null) continue; // context reads, debug values: no hook-list entry
      const site = frameSite(n.hookSource);
      named[index] = { name: n.name, path, site, via };
      // Extra entries of one primitive, e.g. useSyncExternalStore's subscribe effect.
      for (let k = 1; k < (HOOK_SLOTS[n.name] || 1); k++) named[index + k] = { name: n.name, part: k, path, site, via };
      index += HOOK_SLOTS[n.name] || 1;
    }
  };
  walk(tree, [], null);
  // Every list entry must be accounted for: a primitive the inspection leaves out (e.g.
  // useEffectEvent in bippy 0.7) would shift every later name onto the wrong hook.
  let len = 0;
  for (let e = fiber.memoizedState; e && len < 1000; e = e.next) len++;
  if (len !== index) return `hook count mismatch (fiber=${len}, inspected=${index})`;
  for (const [i, h] of Object.entries(c.hooks)) {
    const n = named[i];
    if (!n) return `missing hook #${i}`;
    if (!n.part) {
      // Reject known React primitives whose shape disagrees (shifted list), but allow
      // bundler-renamed or collapsed single-hook wrapper names when the total length matched.
      if (NON_TRACKED_HOOKS.has(n.name) || (HOOK_SHAPE[n.name] && HOOK_SHAPE[n.name] !== h.kind))
        return `hook #${i} shape mismatch (${n.name} vs ${h.kind})`;
    }
  }
  for (const [i, h] of Object.entries(c.hooks)) Object.assign(h, named[i]);
  return null;
}

// ---------- component identity ----------
// One record per component instance, shared by a fiber and its alternate.
const instRecs = new WeakMap();
let nextInst = 1;
function instRec(f) {
  let r = instRecs.get(f) || (f.alternate && instRecs.get(f.alternate));
  if (!r) {
    r = { id: nextInst++, key: undefined, name: undefined, site: null, tries: 0, recovered: false, slot: null,
      seen: false, // rendered at least once: a "mount" of it is kept content shown again
      epoch: 0, last: 0, counted: false, // of the current epoch: the last commit it rendered in, counted as an instance
      n: 0, // renders so far
      owner: null, born: 0 }; // its owner's record, and how often that owner had rendered when it mounted
  }
  instRecs.set(f, r);
  if (f.alternate) instRecs.set(f.alternate, r);
  return r;
}
function ownerRec(fiber) {
  const o = ownerFiber(fiber);
  if (!o) return null; // null: no client owner
  try { return identify(o); } catch { return instRec(o); }
}
// Which component of the report a fiber belongs to: its name plus where its element is created
// (the key). It links a component to the one that creates it: two components can share a name,
// never a key. An instance keeps its element stack for life, so the answer is cached on the
// instance record. For a component inside a memo wrapper the element is the wrapper's.
// React 19 records no stack for elements created above 10,000 a second (its owner-stack
// throttle), so on a busy page many instances of one component would have no site and land in
// a separate "?" component. Such an instance takes the site of the same owner's other elements
// of that name, when at least two were seen and all come from one line (the usual case: one
// JSX expression). If a second line shows up later, the borrowed site is given back: from then
// on the instance is reported under "?" again instead of under a line that may not be its own.
const slotSites = new Map(); // "<owner key>\n<name>" -> { site, n }, or null when created on several lines
function identify(fiber) {
  fiber = unwrap(fiber);
  const rec = instRec(fiber);
  if (rec.key !== undefined && (rec.site || rec.tries >= 3)) {
    if (rec.recovered && !slotSites.get(rec.slot)) { rec.recovered = false; rec.site = null; rec.tries = 3; rec.key = rec.name + '|?'; }
    return rec;
  }
  rec.tries++;
  const el = elementFiber(fiber);
  if (rec.name === undefined) rec.name = getDisplayName(fiber.type) || getDisplayName(el.type) || 'Anonymous';
  let site = getCreationSite(el);
  const owner = ownerRec(fiber);
  const slot = owner && owner.key ? owner.key + '\n' + rec.name : null;
  if (site && slot) {
    const known = slotSites.get(slot);
    if (known === undefined) slotSites.set(slot, { site, n: 1 });
    else if (known) { if (known.site.file !== site.file || known.site.line !== site.line) slotSites.set(slot, null); else known.n++; }
  } else if (!site && slot) {
    const known = slotSites.get(slot);
    if (known && known.n >= 2) { site = known.site; rec.recovered = true; rec.slot = slot; }
  }
  rec.site = site;
  rec.key = rec.name + '|' + (site ? site.file + ':' + site.line : '?');
  return rec;
}

// ---------- remount detection ----------
// A mount is a "same data" remount when React, in the same commit, unmounted an instance of the
// same component (name + creation site) that the same owner INSTANCE had created with identical
// data: it threw an instance away and built it again although nothing about the data changed.
// That is the signature of an unstable key (key={Math.random()}) or a wrapper type switch.
// Legit mounts do not match: a panel that opens (nothing went away), a new list row, also one
// whose data equals a sibling's (the sibling is still there), rows that appear after filtering.
// A key changed on purpose does not count either: `<Form key={version} />` is how React resets
// a component, and "fixing" it removes the reset. It is told apart from a key made up during
// render by two things a random key never has: the old instance had survived a render of its
// owner, or the key changed exactly as a state or prop of the owner did. Everything mounted
// under such a reset is part of it.
// (The data signature itself is in values.js.)
let gone = null; // "<component key>\n<owner instance>|<data>" -> the instances this commit unmounted
let goneCount = 0;
// Every fiber this commit unmounted, host elements included: an item whose old parent is not
// among them was moved to another parent, not remounted (fibers.js: reparented). Past
// MAX_GONE_FIBERS it is not known, and a remount counts as before.
let goneFibers = null, goneFibersFull = false;
const NO_FIBERS = new Set(); // a commit that unmounted nothing (never added to)
let unmountMs = 0; // the unmount handler's time since the last commit (collector overhead)
// A component instance that unmounted during an interaction (onCommitFiberUnmount calls it for
// function, class, forwardRef and simple memo fibers only).
function onUnmount(fiber) {
  if (goneCount >= MAX_GONE) return;
  const rec = instRecs.get(fiber) || (fiber.alternate && instRecs.get(fiber.alternate));
  if (!rec || !rec.seen || rec.key === undefined) return;
  const sig = dataSignature(fiber.memoizedProps);
  if (sig === null) return;
  const k = rec.key + '\n' + (rec.owner ? rec.owner.id : 0) + '|' + sig;
  const list = (gone ||= new Map()).get(k);
  const el = elementFiber(fiber);
  const entry = { key: el.key, parent: el.return, survived: rec.owner ? rec.owner.n - rec.born : 0 };
  if (list) list.push(entry); else gone.set(k, [entry]);
  goneCount++;
}

// ---------- cascading-update detection ----------
// A commit is a cascade when the previous commit of the same root itself caused it, with no user
// input in between. Two signals:
//  1. same task: it starts while the previous commit's task is still running (setState in a
//     layout effect or ref callback, or in a passive effect flushed synchronously);
//  2. passive effects: after the previous commit's passive effects ran (onPostCommitFiberRoot),
//     the root has pending lanes it did not have before. In React 19 a setState inside
//     useEffect gets default priority and renders in a later task, so (1) alone misses it.
// "Before" is the moment the passive effects start where React says when that is (its
// profiling hooks, React 18.x development and profiling builds). Elsewhere it is the end of
// the commit, and a timer, fetch or ResizeObserver callback that calls setState between the
// commit and its passive effects looks the same. There the commit must also have been scheduled
// by a component with an effect that ran in the previous commit, in itself or below it (a child
// calling the setter it was given). A store written by an effect cannot be linked this way: its
// subscribers schedule the update, wherever they are. Such a commit stays a cascade when
// effects ran at all, the subscribers are blamed, and diagnose.mjs says what that is worth.
// Sync, input-continuous and default lanes (and their hydration twins). A setState in a layout
// effect or ref callback leaves one of them pending at commit time; work that was already queued
// in a transition lane does not, so it is not a cascade. React 19 has a SyncHydrationLane, so
// these are bits 0–5; in React 17/18 they are bits 0–4 (bit 5 is TransitionHydrationLane).
const urgentLanes = () => (/^1[78]\./.test(state.reactVersion || '') ? 0b11111 : 0b111111);
const lanesOf = (root) => (typeof root.pendingLanes === 'number' ? root.pendingLanes : 0);
// Per root: one root's pending work says nothing about another's.
const rootInfos = new WeakMap();
function rootInfo(root) {
  let r = rootInfos.get(root);
  if (!r) {
    r = { lanesAtCommit: 0, // pendingLanes right after its last commit (layout effects included)
      lanesAtInput: 0, // pendingLanes when the last input arrived (work the user already caused)
      lastCommitEnd: -1,
      prePassive: null, // pendingLanes when its passive effects started, where React says so
      passiveCascade: false, // its last commit's passive effects scheduled new work
      fx: null }; // the components whose effects ran in its last commit, with their ancestors
    rootInfos.set(root, r);
  }
  return r;
}
const chain = typeof MessageChannel === 'function' ? new MessageChannel() : null;
let clearPending = false;
if (chain) chain.port1.onmessage = () => { state.chainOpen = false; clearPending = false; };
function openChain() {
  state.chainOpen = true;
  if (chain && !clearPending) { clearPending = true; chain.port2.postMessage(0); }
}
// Continuous events (moves, hovers) count too: a setState in their handlers is a response to the
// user, not a cascade. scroll and focus are left out: code fires them too (el.focus(),
// scrollIntoView) and they are trusted, so they would hide cascades; a user's scroll or focus
// change always comes with a wheel, touch, pointer or key event that is in the list.
for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup', 'keypress', 'beforeinput', 'input',
  'wheel', 'touchstart', 'touchend', 'touchmove', 'pointermove', 'mousemove', 'pointerover', 'pointerout', 'mouseover', 'mouseout',
  'dragover', 'drop', 'compositionend']) {
  try {
    window.addEventListener(type, (e) => {
      if (!e.isTrusted) return;
      state.lastInputAt = performance.now();
      for (const r of state.roots) rootInfo(r).lanesAtInput = lanesOf(r);
      bump(state.inputs, state.step);
    }, { capture: true, passive: true });
  } catch {}
}
// React 18.x calls markPassiveEffectsStarted on the profiling hooks a DevTools hook injects
// (each call guarded by a typeof check, so one function is enough).
const watched = new WeakSet();
function watchPassiveEffects(renderer) {
  if (!renderer || typeof renderer !== 'object' || watched.has(renderer)) return;
  watched.add(renderer);
  try {
    if (typeof renderer.injectProfilingHooks !== 'function') return;
    renderer.injectProfilingHooks({
      markPassiveEffectsStarted() { const r = state.lastRoot; if (r) rootInfo(r).prePassive = lanesOf(r); },
    });
    state.prePassiveHook = true;
  } catch {}
}

// ---------- commit handler ----------
function onCommit(_rid, root) {
  const unmounted = gone, unmountedFibers = goneFibersFull ? null : goneFibers || NO_FIBERS, unmountCost = unmountMs;
  gone = null; goneCount = 0; goneFibers = null; goneFibersFull = false; unmountMs = 0;
  if (state.commits.length >= MAX_COMMITS) { state.droppedCommits = (state.droppedCommits || 0) + 1; return; }
  const t0 = performance.now();
  const idx = ++state.commitIdx;
  const rs = rootInfo(root);
  // Urgent work left pending by the last commit, minus work that was already pending when the
  // user last acted: an update a hover scheduled before a click, rendered right after the click's
  // commit (React 18 does this), is the user's update, not a cascade.
  const sameTask = state.chainOpen && (rs.lanesAtCommit & ~rs.lanesAtInput & urgentLanes()) !== 0;
  const afterPassive = rs.passiveCascade;
  let cascade = (sameTask || afterPassive) && state.lastInputAt < rs.lastCommitEnd;
  rs.passiveCascade = false;
  const prevFx = rs.fx;
  // avoidable / avoidableMs: the renders of this commit that produced the same output again.
  const commit = { t: +(t0 - state.startedAt).toFixed(1), step: state.step, renders: 0, selfMs: 0, avoidable: 0, avoidableMs: 0, cascade };
  // Which components scheduled this commit (setState / dispatch / store update). React fills
  // root.memoizedUpdaters in DEV and profiling builds while DevTools (our hook) is present, and
  // clears it right after this callback.
  // Every updater counts, by instance: a store update that 30 subscribers answer is charged to
  // each in proportion, not to whichever five React happened to list first.
  let scheduled = null; // component key -> instances of it that scheduled this commit
  let schedulers = 0;
  let updaters = null;
  try {
    const ups = root.memoizedUpdaters;
    if (ups && ups.size) {
      updaters = ups;
      scheduled = new Map();
      for (const f of ups) {
        if (!isCompositeFiber(f)) continue; // the root itself: root.render()
        const { key } = identify(f);
        scheduled.set(key, (scheduled.get(key) || 0) + 1);
        if (++schedulers >= 2000) break;
      }
      commit.updaters = [...scheduled.keys()].slice(0, 5); // a sample; the accounting below uses all
      for (const key of scheduled.keys()) {
        const t = (state.triggers[key] ||= { commits: 0, renders: 0, ms: 0, avoidable: 0, avoidableMs: 0, steps: {}, stepRenders: {}, stepMs: {}, stepAvoidable: {}, stepAvoidableMs: {} });
        t.commits++; bump(t.steps, state.step);
      }
    }
  } catch (e) { noteError('updater tracking', e); }
  // The effects that run in this commit, for the next one (see cascading-update detection):
  // only where React names who scheduled a commit and does not say when passive effects start.
  const fx = isObject(root.memoizedUpdaters) && !state.prePassiveHook ? { anc: new Set(), n: 0, over: false } : null;
  const setters = new Set();
  let ownState = false; // a component's own state changed (not only a store it reads)
  let resets = null; // components this commit re-created on purpose
  try {
    traverseRenderedFibers(root, (fiber, phase) => {
      // The memo wrapper is not a render: its inner component is visited next (see MEMO_WRAPPER).
      if (phase === 'unmount' || fiber.tag === MEMO_WRAPPER || !isCompositeFiber(fiber)) return;
      const rec = identify(fiber);
      if (rec.epoch !== state.epoch) { rec.epoch = state.epoch; rec.last = 0; rec.counted = false; }
      let mount = phase === 'mount';
      if (mount && rec.seen) {
        // Kept content shown again (Suspense): not a mount, and a render only if React rendered it now.
        if (!fiber.alternate || untouched(fiber)) return;
        mount = false;
      }
      rec.seen = true;
      const { name, site, key } = rec;
      if (!site) state.unsitedRenders++; else if (rec.recovered) state.recoveredRenders++;
      let c = state.components.get(key);
      if (!c) {
        c = {
          key, name, site, owner: ownerName(fiber), owners: new Set(),
          commitIdx: 0, inCommit: 0, maxPerCommit: 0,
          memo: MEMO_TAGS.has(fiber.tag) || elementFiber(fiber) !== fiber,
          compiler: false,
          mounts: 0, updates: 0, selfMs: 0, maxSelfMs: 0,
          reasons: {}, unstableProps: {}, changedProps: {}, unknownProps: {}, contexts: {}, unstableContexts: {}, stateHooks: {}, steps: {},
          byStep: {}, // step -> { mounts, updates, ms, reasons, why, whyMs }: the render report and `diagnose --step`
          instances: 0,
          types: new WeakSet(), typeCount: 0, interactionTypes: 0,
          unstablePropKinds: {}, unknownPropKinds: {}, hooks: {}, fibers: [],
          interactionMounts: 0, sameDataRemounts: 0, keyedResets: 0, sampleKeys: [], cascadeSets: 0, cascadeMs: 0, cascadeSteps: {}, cascadeStepMs: {},
        };
        state.components.set(key, c);
      }
      if (rec.last !== idx) { rec.last = idx; rec.n++; }
      // How many of this component render together: the size of a list, as opposed to
      // `instances`, which also counts every instance that was ever replaced.
      if (c.commitIdx !== idx) { c.commitIdx = idx; c.inCommit = 0; }
      if (++c.inCommit > c.maxPerCommit) c.maxPerCommit = c.inCommit;
      // Per step: every render lands in exactly ONE `why` bucket (values.js: renderBucket), with
      // its render time, next to the step's own counters.
      const st = (c.byStep[state.step] ||= { mounts: 0, updates: 0, ms: 0, maxMs: 0, maxPerCommit: 0, newTypes: 0, reasons: {}, why: {}, whyMs: {},
        unstableProps: {}, changedProps: {}, unknownProps: {}, contexts: {}, unstableContexts: {} });
      if (c.inCommit > st.maxPerCommit) st.maxPerCommit = c.inCommit;
      if (fiber.type && (typeof fiber.type === 'object' || typeof fiber.type === 'function') && !c.types.has(fiber.type)) {
        c.types.add(fiber.type); c.typeCount++; st.newTypes++;
        if (state.step !== 'load') c.interactionTypes++;
      }
      const orec = ownerRec(fiber);
      // Up to 8 owners: one component used in many places has one key per place.
      if (orec && orec.key && orec.key !== key && c.owners.size < 8) c.owners.add(orec.key);
      try { if (hasMemoCache(fiber)) c.compiler = true; } catch {}
      const self = typeof fiber.selfBaseDuration === 'number' ? fiber.selfBaseDuration : 0;
      c.selfMs += self;
      if (self > c.maxSelfMs) c.maxSelfMs = self;
      bump(c.steps, state.step);
      st.ms += self;
      if (self > st.maxMs) st.maxMs = self;
      const why = (bucket) => {
        bump(st.why, bucket); bump(st.whyMs, bucket, self);
        if (AVOIDABLE.has(bucket)) { commit.avoidable++; commit.avoidableMs += self; }
      };
      const reason = (r) => { bump(c.reasons, r); bump(st.reasons, r); };
      commit.renders++;
      commit.selfMs += self;
      if (!rec.counted) { rec.counted = true; c.instances++; }

      // A few of the latest instances, for hook inspection after the run (some may be deleted by
      // then). Weak: holding fibers strongly would keep unmounted trees alive (and in heapMB).
      // At most five per commit: a list of 10,000 rows must not make 10,000 WeakRefs each time.
      if (c.inCommit <= 5) {
        const lastFiber = c.fibers.length ? c.fibers[0].deref() : null;
        if (lastFiber === fiber.alternate) {
          c.fibers[0] = new WeakRef(fiber);
        } else if (lastFiber !== fiber) {
          c.fibers.unshift(new WeakRef(fiber));
          if (c.fibers.length > 5) c.fibers.pop();
        }
      }
      if (mount) {
        c.mounts++; st.mounts++;
        rec.owner = orec; rec.born = orec ? orec.n : 0;
        let remounted = false;
        if (state.step !== 'load') {
          c.interactionMounts++;
          // Did this commit unmount an instance of it that the same owner had given the same data?
          const sig = unmounted ? dataSignature(fiber.memoizedProps) : null;
          const list = sig === null ? null : unmounted.get(key + '\n' + (orec ? orec.id : 0) + '|' + sig);
          if (list && list.length) {
            const old = list.shift();
            const newKey = elementFiber(fiber).key;
            const rekeyed = newKey != null && old.key != null && newKey !== old.key;
            if (underReset(resets, fiber) || (rekeyed && (old.survived > 0 || keyFollowsOwner(fiber, old.key, newKey)))) {
              (resets ||= new Set()).add(fiber); c.keyedResets++;
            } else if (!reparented(old, fiber, unmountedFibers)) {
              c.sameDataRemounts++; remounted = true;
              if (c.sampleKeys.length < 3 && newKey != null && !c.sampleKeys.includes(newKey)) c.sampleKeys.push(newKey);
            }
          }
        }
        why(remounted ? 'remount' : 'mount');
        try { recordMount(fiber); } catch (e) { noteError('recording (' + c.name + ')', e); }
        if (fx && mountsWithEffects(fiber)) noteRunner(fx, fiber);
        return;
      }
      c.updates++; st.updates++;
      // Its own try: a throwing value must not end the traversal for the rest of the commit.
      let ranEffect = true;
      try { ranEffect = analyzeHooks(fiber, c); } catch (e) { noteError('hook analysis (' + c.name + ')', e); }
      if (fx && ranEffect) noteRunner(fx, fiber);
      // A value that throws when it is compared (a getter, a revoked proxy) must not end the
      // traversal or leave this render without a cause: it is counted as not judged.
      let p, s, ctx;
      try { p = diffProps(fiber); s = stateChanged(fiber, !!scheduled && scheduled.has(key)); ctx = contextChanged(fiber); } catch (e) {
        noteError('render cause (' + c.name + ')', e);
        reason('unknown-props'); why('unknown-props');
        return;
      }
      if (s) {
        setters.add(c);
        reason('state');
        if (s === true || s.some((h) => !h.store)) ownState = true;
        if (Array.isArray(s)) for (const h of s) {
          const k = 'hook#' + h.i;
          const e = (c.stateHooks[k] ||= { count: 0, last: null, steps: {} });
          e.count++; e.last = h.v; bump(e.steps, state.step);
        }
      }
      if (ctx.length) {
        // One real change makes it a real change; else one value that cannot be compared makes it
        // unknown; only when every changed value has the same content is it an unstable context.
        const real = ctx.some((x) => !x.unstable && !x.unknown), unknown = !real && ctx.some((x) => x.unknown);
        reason(real ? 'context' : unknown ? 'unknown-context' : 'unstable-context');
        for (const x of ctx) {
          if (real) { bump(c.contexts, x.name); bump(st.contexts, x.name); }
          else if (unknown) { if (x.unknown) { bump(c.unknownProps, x.name + ' (context)'); bump(st.unknownProps, x.name + ' (context)'); } }
          else { bump(c.unstableContexts, x.name); bump(st.unstableContexts, x.name); }
        }
      }
      if (p.changed.length) { reason('props'); p.changed.forEach((k) => { bump(c.changedProps, k); bump(st.changedProps, k); }); }
      if (p.unstable.length) {
        reason('unstable-props');
        p.unstable.forEach((k) => { bump(c.unstableProps, k); bump(st.unstableProps, k); c.unstablePropKinds[k] = p.kinds[k]; });
      }
      if (p.unknown.length) {
        reason('unknown-props');
        p.unknown.forEach((k) => { bump(c.unknownProps, k); bump(st.unknownProps, k); c.unknownPropKinds[k] = p.whys[k]; });
      }
      if (!s && !ctx.length && !p.changed.length && !p.unstable.length && !p.unknown.length) {
        // Parent re-rendered and passed shallow-equal props: a wasted render. With the very same
        // props object there was no parent render: the component updated itself (`self`).
        reason(p.sameRef ? 'self' : p.identical ? 'parent-equal-props' : 'parent');
      }
      why(renderBucket(s, p, ctx));
    });
  } catch (e) {
    noteError('commit traversal (commit counts incomplete)', e);
  }
  // Only the passive signal, and React did not say when the passive effects started: the commit
  // must come from a component linked to an effect of the previous commit, or from a store.
  let linkedKeys = null;
  if (cascade && afterPassive && !sameTask && updaters && !state.prePassiveHook) {
    try {
      const keys = new Set();
      let n = 0;
      for (const f of updaters) { if (++n > 2000) break; if (isCompositeFiber(f) && linked(prevFx, unwrap(f))) keys.add(identify(f).key); }
      if (keys.size) linkedKeys = keys;
      else if (!(setters.size && !ownState && prevFx && prevFx.n > 0)) cascade = false; // a timer, fetch or observer callback
    } catch (e) { noteError('cascade link', e); }
  }
  if (cascade && setters.size) {
    // The component that scheduled a cascading commit is the one whose effect called setState.
    // A component whose state also changed in that commit for another reason (a store it
    // reads) did not cause it. Without updater tracking, every component whose state changed.
    let blamed = scheduled ? [...setters].filter((c) => scheduled.has(c.key)) : [];
    if (linkedKeys) { const direct = blamed.filter((c) => linkedKeys.has(c.key)); if (direct.length) blamed = direct; }
    if (!blamed.length) blamed = [...setters];
    for (const c of blamed) { c.cascadeSets++; c.cascadeMs += commit.selfMs / blamed.length; bump(c.cascadeSteps, state.step); bump(c.cascadeStepMs, state.step, commit.selfMs / blamed.length); }
  } else cascade = false;
  commit.cascade = cascade;
  // The render work of this commit is charged to the components that scheduled it.
  if (scheduled && schedulers) for (const [k, n] of scheduled) {
    const t = state.triggers[k];
    t.renders += (commit.renders * n) / schedulers;
    t.ms += (commit.selfMs * n) / schedulers;
    bump(t.stepRenders, commit.step, (commit.renders * n) / schedulers);
    bump(t.stepMs, commit.step, (commit.selfMs * n) / schedulers);
    // What the commits a component scheduled wasted: the measure of a root cause.
    t.avoidable += (commit.avoidable * n) / schedulers; t.avoidableMs += (commit.avoidableMs * n) / schedulers;
    bump(t.stepAvoidable, commit.step, (commit.avoidable * n) / schedulers);
    bump(t.stepAvoidableMs, commit.step, (commit.avoidableMs * n) / schedulers);
  }
  // An unmounted root is let go: an app that creates a root per toast would otherwise keep them all.
  try {
    const cur = root.current;
    if (!cur || (!cur.child && (!cur.memoizedState || cur.memoizedState.element == null))) state.roots.delete(root); else state.roots.add(root);
  } catch { state.roots.add(root); }
  commit.selfMs = +commit.selfMs.toFixed(3);
  const end = performance.now();
  // The unmount handler's time (remount bookkeeping) is the collector's too.
  commit.overheadMs = +(end - t0 + unmountCost).toFixed(3);
  state.commits.push(commit);
  rs.lastCommitEnd = end;
  rs.lanesAtCommit = lanesOf(root);
  rs.prePassive = null;
  rs.fx = fx;
  state.lastRoot = root;
  openChain();
}

function onPostCommit(_rid, root) {
  const rs = rootInfo(root);
  const before = rs.prePassive !== null ? rs.prePassive : rs.lanesAtCommit;
  if ((lanesOf(root) & ~before) !== 0 && state.lastInputAt < rs.lastCommitEnd) rs.passiveCascade = true;
  rs.prePassive = null;
}

instrument({
  name: 'render-doctor',
  onActive() {},
  onCommitFiberRoot(rid, root) {
    try {
      const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
      const renderer = hook && hook.renderers && hook.renderers.get(rid);
      if (!state.buildType) {
        state.reactVersion = renderer && renderer.version || null;
        state.buildType = renderer ? detectReactBuildType(renderer) : null;
      }
      watchPassiveEffects(renderer);
    } catch {}
    onCommit(rid, root);
  },
  onCommitFiberUnmount(_rid, fiber) {
    if (state.step === 'load') return; // remounts are counted during interactions
    // Every unmounted fiber is remembered (a Set insert, untimed); a component's bookkeeping is
    // timed as collector overhead.
    if (!goneFibersFull) { (goneFibers ||= new Set()).add(fiber); if (goneFibers.size >= MAX_GONE_FIBERS) goneFibersFull = true; }
    const tag = fiber.tag;
    if (tag !== 0 && tag !== 1 && tag !== 11 && tag !== 15) return;
    const t = performance.now();
    try { onUnmount(fiber); } catch (e) { noteError('unmount', e); }
    unmountMs += performance.now() - t;
  },
  onPostCommitFiberRoot(rid, root) {
    try { onPostCommit(rid, root); } catch (e) { noteError('post-commit', e); }
  },
});

// ---------- browser-level observers ----------
function observe(type, opts, fn) {
  // A throw inside an observer callback would surface as a page error and void the verdict.
  const safe = (e) => { try { fn(e); } catch (err) { noteError(type + ' observer', err); } };
  try {
    const po = new PerformanceObserver((list) => list.getEntries().forEach(safe));
    po.observe({ type, buffered: true, ...opts });
  } catch {}
}
observe('event', { durationThreshold: 16 }, (e) => {
  if (state.events.length > 2000) return;
  state.events.push({
    name: e.name, id: e.interactionId || 0, dur: e.duration, step: stepAt(e.startTime),
    input: +(e.processingStart - e.startTime).toFixed(1),
    proc: +(e.processingEnd - e.processingStart).toFixed(1),
    present: +(e.startTime + e.duration - e.processingEnd).toFixed(1),
    target: e.target ? (e.target.tagName + (e.target.id ? '#' + e.target.id : '')) : null,
  });
});
observe('long-animation-frame', {}, (e) => {
  if (state.loafs.length > 1000) return;
  state.loafs.push({
    dur: e.duration, blocking: e.blockingDuration, step: stepAt(e.startTime),
    // entry.scripts is a FrozenArray: sorting it in place throws (copy first).
    scripts: [...(e.scripts || [])].sort((a, b) => b.duration - a.duration).slice(0, 3).map((s) => ({
      dur: s.duration, invoker: s.invoker ? String(s.invoker).replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/g, '$1') : s.invoker, fn: s.sourceFunctionName,
      url: s.sourceURL ? cleanUrl(s.sourceURL) : null, pos: s.sourceCharPosition,
    })),
  });
});
// React 19.2+ DEV builds annotate cascading updates on its Performance Tracks.
observe('measure', {}, (e) => {
  if (!/Cascading Update/i.test(e.name) || state.reactCascades.length > 500) return;
  let props = null;
  try { props = e.detail && e.detail.devtools && e.detail.devtools.properties; } catch {}
  state.reactCascades.push({ step: stepAt(e.startTime), props: Array.isArray(props) ? props.slice(0, 4) : null });
});
observe('longtask', {}, (e) => {
  if (state.longtasks.length < 1000) state.longtasks.push({ dur: e.duration, step: stepAt(e.startTime) });
});

// ---------- public API for the Node runner ----------
window.__RPA__ = {
  // How many commits React has made: measure.mjs waits for the page to stop committing after
  // the load (hydration, lazy chunks) before the scenario starts.
  commitCount() { return state.commitIdx; },
  // Step labels are keys of plain objects: one that names an Object.prototype member
  // ("constructor", "toString") gets a suffix instead of corrupting the counters.
  step(label) { const l = String(label); state.step = l in {} ? l + '_' : l; state.stepMarks.push({ t: performance.now(), step: state.step }); },
  // Start over: every counter, as on a fresh page. What is known about the live tree stays
  // (which instances exist, what their values were when they rendered): it is still true.
  reset() {
    state.commits.length = 0; state.components.clear();
    state.events.length = 0; state.loafs.length = 0; state.longtasks.length = 0; state.reactCascades.length = 0;
    state.triggers = {}; state.inputs = {};
    state.commitIdx = 0; state.epoch++;
    state.unsitedRenders = 0; state.recoveredRenders = 0; state.droppedCommits = 0;
    state.errors.length = 0; state.errorCount = 0; state.inspectErrors.length = 0;
    gone = null; goneCount = 0; goneFibers = null; goneFibersFull = false; unmountMs = 0;
  },
  dump() {
    const comps = [];
    // Hook inspection re-runs each component body once, outside React (render-phase side
    // effects run again), so it is limited to components with a hook signal, 120 of them and
    // 2 s in total (CPU throttling is already lifted before dump()). Components left out keep
    // their hook shapes without names. Waste signals (unstable deps, equal-value updates) are
    // named first, then highest-impact state/store owners.
    let inspected = 0;
    const budgetEnd = performance.now() + 2000;
    const score = (c) => Object.values(c.hooks).reduce((n, h) => Math.max(n, h.unstable || h.equalChanges ? 2 : h.noDeps || h.changes ? 1 : 0), 0);
    const weight = (c) => (state.triggers[c.key]?.ms || 0) + c.selfMs;
    const order = [...state.components.values()].map((c) => [score(c), weight(c), c]).filter(([n]) => n > 0)
      .sort((x, y) => y[0] - x[0] || y[1] - x[1]);
    for (const [, , c] of order) {
      if (inspected >= 120 || performance.now() > budgetEnd) break;
      // Prefer the fiber that recorded a hook signal, then try remaining live fibers
      // (components sharing an unsited "?" key like outer/inner Popper can have distinct types).
      const candidates = [];
      const seenF = new Set();
      for (const ref of [c.hookFiber, ...c.fibers]) {
        const f = ref && ref.deref();
        if (!f || !f.return || seenF.has(f)) continue;
        if (c.hookType && f.type !== c.hookType) continue;
        seenF.add(f);
        candidates.push(f);
      }
      if (!candidates.length) continue;
      inspected++;
      let lastErr = null;
      c.hooksNamed = false;
      for (const fiber of candidates) {
        try {
          const fail = nameHooks(c, fiber);
          if (!fail) { c.hooksNamed = true; lastErr = null; break; }
          lastErr = fail;
        } catch (e) {
          lastErr = String(e && e.message || e).slice(0, 120);
        }
      }
      if (!c.hooksNamed && lastErr && state.inspectErrors.length < 10) state.inspectErrors.push(c.name + ': ' + lastErr);
    }
    for (const c of state.components.values()) {
      comps.push({
        name: c.name, site: c.site, owner: c.owner, owners: [...c.owners], memo: c.memo, compiler: c.compiler,
        instances: c.instances,
        renders: c.mounts + c.updates, mounts: c.mounts, updates: c.updates,
        selfMs: +c.selfMs.toFixed(3), maxSelfMs: +c.maxSelfMs.toFixed(3),
        reasons: c.reasons, unstableProps: c.unstableProps, changedProps: c.changedProps, unknownProps: c.unknownProps,
        contexts: c.contexts, unstableContexts: c.unstableContexts, stateHooks: c.stateHooks, steps: c.steps, byStep: c.byStep,
        typeCount: c.typeCount, interactionTypes: c.interactionTypes, interactionMounts: c.interactionMounts, sameDataRemounts: c.sameDataRemounts,
        sampleKeys: c.sampleKeys, cascadeSets: c.cascadeSets, cascadeMs: +c.cascadeMs.toFixed(3), cascadeSteps: c.cascadeSteps, cascadeStepMs: c.cascadeStepMs,
        unstablePropKinds: c.unstablePropKinds, unknownPropKinds: c.unknownPropKinds, keyedResets: c.keyedResets, hooksNamed: c.hooksNamed || false,
        triggers: state.triggers[c.key] || null, maxPerCommit: c.maxPerCommit,
        hooks: Object.entries(c.hooks).map(([i, h]) => ({ i: +i, ...h })),
      });
    }
    return {
      buildType: state.buildType, reactVersion: state.reactVersion,
      commits: state.commits, components: comps,
      events: state.events, loafs: state.loafs, longtasks: state.longtasks, reactCascades: state.reactCascades, inputs: state.inputs,
      unsitedRenders: state.unsitedRenders, recoveredRenders: state.recoveredRenders, droppedCommits: state.droppedCommits || 0,
      errors: state.errors, errorCount: state.errorCount || 0, inspectErrors: state.inspectErrors,
    };
  },
};
