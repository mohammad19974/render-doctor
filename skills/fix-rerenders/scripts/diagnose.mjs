#!/usr/bin/env node
// Turn a measure.mjs report into ranked, evidence-backed findings.
//   node diagnose.mjs .render-doctor/before.json [--out .render-doctor/findings.json] [--top 10] [--expensive-ms 1]
//        [--step <name>]   only one scenario step: the render report and the findings of that step
//
// Output starts with the RENDER REPORT (lib/render-report.mjs): a 0–100 render score, how many
// renders were avoidable, why, in which step, who scheduled them and which components
// re-rendered for nothing. The findings below it say how to fix each cause.
//
// Ranking model (each ms counted once):
//  1. ROOT CAUSES first: a state owner whose updates fan out to a large subtree
//     (state-too-high) gets the cost of that subtree. Findings inside the subtree
//     are marked `alsoFixedBy` so the agent fixes the root first and re-measures.
//  2. One finding per component for AVOIDABLE re-renders, listing every cause that
//     must be removed together (e.g. unstable props + unstable context value).
//  3. Remaining NECESSARY cost: expensive render bodies, large lists.
//  4. Lifecycle waste: remounts (unstable keys, components defined in render) and
//     cascading updates (setState in an effect forcing an extra render pass).
//  5. Hook waste: useMemo/useCallback/effects re-run by dependencies that are new references
//     with equal values, and state/store updates to a new object with equal content (the
//     latter replaces state-too-high as the root cause when it explains most state changes).
//  6. Browser-level: slow interactions (INP breakdown), long non-React scripts.
// Fix ids (F1…F16) map to references/fix-catalog.md.
//
// What is ranked: the interactions. The gate (compare.mjs) judges the steps after the page load,
// so every component finding is computed from the numbers of those steps alone (lib/steps.mjs);
// a fix for waste that only happens while the page loads would be measured as NO-CHANGE. A
// component that renders only during the load keeps its load numbers and its findings are marked
// load-only. Reports without per-step data, or without a step, are ranked on the whole run.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { round } from './lib/stats.mjs';
import { ensureOutDir } from './lib/gitignore.mjs';
import { inLibrary, shortenLibPath, sharedPackageOf } from './lib/paths.mjs';
import { renderReport, formatRenderReport } from './lib/render-report.mjs';
import { heaviestStep, formatProfile } from './lib/cpu-profile.mjs';
import { stepReport, hasStepData, interactionComponents } from './lib/steps.mjs';
import { stateActivity, formatActivity } from './lib/state-activity.mjs';

const argv = process.argv.slice(2);
const FLAGS = new Set(['--app-only', '--compact']);
const input = argv.find((a, i) => !a.startsWith('--') && !(argv[i - 1]?.startsWith('--') && !FLAGS.has(argv[i - 1])));
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
if (!input) { console.error('Usage: node diagnose.mjs <report.json> [--out findings.json] [--top 10] [--expensive-ms 1] [--step <name>] [--app-dir <dir>] [--app-only] [--compact]'); process.exit(2); }
const fullReport = JSON.parse(readFileSync(input, 'utf8'));
// --step: everything below sees only that step of the journey (lib/steps.mjs).
const STEP = opt('--step', null);
if (STEP !== null) {
  const steps = fullReport.steps || [];
  if (!STEP || STEP.startsWith('--') || !steps.includes(STEP)) { console.error(`--step ${STEP || ''}: no such step in this report. Steps: ${steps.join(', ') || '(none)'}`); process.exit(2); }
  if (!hasStepData(fullReport)) { console.error('This report has no per-step data (it was written by an older measure.mjs). Measure again, then use --step.'); process.exit(2); }
}
const report = STEP ? stepReport(fullReport, STEP) : fullReport;
const outPath = opt('--out', resolve(dirname(input), 'findings.json'));
const TOP = +opt('--top', 10);
const APP_DIR = opt('--app-dir', report.config?.appDir || null);
const APP_ONLY = argv.includes('--app-only');
const COMPACT = argv.includes('--compact');
// A render body costing >= 1 ms is worth optimizing: the threshold react.dev gives for
// useMemo ("if the overall logged time adds up to a significant amount (say, 1ms or more)").
const EXPENSIVE_MS = +opt('--expensive-ms', 1);
// Same-data remounts per run during interactions before we call it churn.
const REMOUNT_MIN = 10;
if (!(TOP > 0) || !(EXPENSIVE_MS > 0)) { console.error('--top and --expensive-ms must be positive numbers.'); process.exit(2); }

const hasTimings = report.metrics.reactSelfMs.median > 0;
// Without --step: each component by what it did during the interactions (see the header).
const INTERACTIONS_ONLY = !STEP && (fullReport.steps || []).some((s) => s !== 'load') && hasStepData(fullReport);
const comps = INTERACTIONS_ONLY ? interactionComponents(report.components, fullReport.steps) : report.components;
// A location that could not be source-mapped is a position in the served bundle: say so, so
// the agent does not open the wrong line of the source file.
const bundle = (s) => (s.mapped === false ? ' (bundle position)' : '');
const fmtSite = (s) => `${shortenLibPath(s.file)}:${s.line}${bundle(s)}`;
const loc = (c) => (c.site ? fmtSite(c.site) : '?');
const def = (c) => (c.definedAt ? `${shortenLibPath(c.definedAt.file)}:${c.definedAt.line}${c.definedAt.method === 'src-lookup' ? ' (via src lookup)' : ''}` : null);
const top = (o, n = 5) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
const unit = (c) => (hasTimings ? c.selfMs / Math.max(1, c.renders) : 0.05); // ms per render
const updateCost = (c) => unit(c) * (c.updatesPerRun || 0);
// React Compiler already memoizes compiled components, so hand-written memo/useMemo/useCallback
// there is clutter. Point the agent at why the compiled output does not bail out instead.
// ---------- hook labels ----------
// Hooks are named from React's own hook inspection when available (`name`, custom-hook `path`,
// call `site`, the `variable` it is assigned to and its dependency source text `deps`);
// otherwise only their shape (`kind`) and list index are known.
const at = (s) => (s ? fmtSite(s) : null);
// Where to look for a hook: its own call, or, when that call is inside a library (the primitive
// under useStore, useSelector, useLocation…), the line where the component calls the custom hook.
const hookAt = (h) => at(h.via && h.site && inLibrary(h.site.file) ? h.via : h.site);
const HOOK_API = { Memo: 'useMemo', Callback: 'useCallback', Effect: 'useEffect', LayoutEffect: 'useLayoutEffect',
  InsertionEffect: 'useInsertionEffect', ImperativeHandle: 'useImperativeHandle', State: 'useState', Reducer: 'useReducer',
  SyncExternalStore: 'useSyncExternalStore', Transition: 'useTransition', ActionState: 'useActionState',
  FormState: 'useFormState', Optimistic: 'useOptimistic' };
const KIND_API = { memo: 'useMemo/useCallback', effect: 'useEffect', 'layout-effect': 'useLayoutEffect',
  'insertion-effect': 'useInsertionEffect', state: 'useState/useReducer', store: 'useSyncExternalStore' };
const asHook = (n) => (n.startsWith('use') ? n : 'use' + n); // inspection strips the `use` prefix of custom hooks
const hookApi = (h) => (h.name ? (HOOK_API[h.name] || asHook(h.name)) + (h.name === 'SyncExternalStore' && h.part ? ' subscription' : '') : KIND_API[h.kind]);
function hookLabel(c, h) {
  if (h.path && h.path.length)
    return `${hookApi(h)} inside ${h.path.map(asHook).join(' → ')}${h.site ? ` (${at(h.site)})` : ''}, called from ${c.name}${h.via ? ` at ${at(h.via)}` : ''}`;
  return `${hookApi(h)}${h.variable ? ` \`${h.variable}\`` : ''} in ${c.name}${h.site ? ` at ${at(h.site)}` : ` (hook #${h.i} in call order)`}`;
}
const depText = (h) => Object.keys(h.unstableDeps || {})
  .map((j) => `${h.deps && h.deps[j] ? '`' + h.deps[j] + '`' : 'dep #' + j} (${(h.depKinds || {})[j] || 'value'})`).join(', ');
// Unstable props with what they are, and the fix that kind needs.
const propList = (c) => top(c.unstableProps).map((k) => (c.unstablePropKinds?.[k] ? `${k} (${c.unstablePropKinds[k]})` : k));
function propFixes(c) {
  const kinds = new Set(top(c.unstableProps).map((k) => c.unstablePropKinds?.[k]).filter(Boolean));
  const out = [];
  if (kinds.has('function')) out.push('functions: useCallback in the owner with EVERY value the function reads in its dependency array (react-hooks/exhaustive-deps must stay clean; a function whose dependencies change on every render has to change, and then this render is needed), or pass the state setter/dispatch itself');
  if (kinds.has('object') || kinds.has('array') || kinds.has('date')) out.push('objects/arrays: a module constant, or useMemo in the owner');
  if (kinds.has('element')) out.push('JSX elements: hoist them to module scope or pass them as children');
  return out.length ? `; ${out.join('; ')}` : '';
}

const compilerNote = (c) => (c.compiler
  ? ' React Compiler is active in this component: do NOT hand-write memo/useMemo/useCallback here. Find why compiled memoization misses (values created in non-compiled code above it, mutation, or a compiler bail-out reported by eslint-plugin-react-hooks) and fix that.'
  : '');

// ---------- owner tree ----------
// A component's children are the components whose elements it creates. They are linked by
// component key (name + creation site, `ownerKeys`): two different components can share a name
// (two `Item`s in different files, every unnamed component is 'Anonymous'), and by name they
// would be charged with each other's subtree. Reports without ownerKeys (older collectors,
// production builds, where React keeps no owner) fall back to the owner's name.
const byKey = new Map(comps.map((c) => [c.key, c]));
const created = new Map(); // owner key -> components it creates
const owners = new Map(); // component key -> the components that create it
const push = (map, key, value) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
const link = (owner, c) => { push(created, owner.key, c); push(owners, c.key, owner); };
for (const c of comps) {
  const keyed = (c.ownerKeys || []).filter((k) => k !== c.key && byKey.has(k));
  if (keyed.length) for (const k of keyed) link(byKey.get(k), c);
  // By name only when the report has no owner keys at all: a keyed owner that is not in this
  // report (it did not render in the step looked at) must not be replaced by a namesake.
  else if (!(c.ownerKeys && c.ownerKeys.length) && c.owner && c.owner !== c.name) for (const o of comps) if (o.name === c.owner) link(o, c);
}
const childrenOf = (c) => created.get(c.key) || [];
const ownersOf = (c) => owners.get(c.key) || [];
// How many of a component render together: the size of a list. `instances` also counts every
// instance that was replaced (a table re-filtered nine times is 90 instances and 10 rows).
const listSize = (c) => (c.maxPerCommit > 0 ? c.maxPerCommit : c.instances);
// Created inside a library, or defined inside one (component body or its own hooks in node_modules).
const libraryMade = (c) => !!c.site && (c.site.lib === true || inLibrary(c.site.file));
const libraryDefined = (c) => inLibrary(c.definedAt?.file)
  || (c.hooks || []).some((h) => (h.via ? inLibrary(h.via.file) : !(h.path && h.path.length) && inLibrary(h.site?.file)));
// Well-known third-party animation/focus/portal primitives (e.g. react-transition-group,
// MUI/Blueprint/Radix internals) that often ship pre-compiled as class components without
// _debugSource or source maps on React 18. Only checked when no app site or definition exists.
const KNOWN_LIB_COMPONENTS = new Set([
  'Transition', 'TransitionGroup', 'CSSTransition', 'SwitchTransition',
  'TrapFocus', 'FocusTrap', 'ClickAwayListener', 'Portal', 'NoSsr',
  'PresenceChild', 'AnimatePresence', 'FocusScope', 'DismissableLayer',
  'ResizeSensor', 'TouchRipple', 'Ripple', 'EmotionCssPropInternal',
]);
const isFrameworkInternal = (c) => !c.site && !c.definedAt && (
  KNOWN_LIB_COMPONENTS.has(c.name)
  || (ownersOf(c).length > 0 && ownersOf(c).every((o) => libraryMade(o) || libraryDefined(o)))
);
// Symptoms that require changing the component's own implementation (not props/keys passed by its caller).
const INTERNAL_SYMPTOMS = new Set([
  'state-too-high', 'store-subscription-broad', 'equal-value-update',
  'cascading-update', 'unstable-hook-deps', 'expensive-render',
  'large-list', 'context-broad-consumers', 'wasted-parent-render',
]);
// Fallback hint for unsited React 18 components: walk up the owner chain to find the nearest
// ancestor with a known file, or use the owner's definition found in source maps / src lookup.
function ownerLocationHint(c) {
  if (c.site || c.definedAt) return null;
  const seen = new Set([c.key]);
  for (let level = ownersOf(c); level.length;) {
    const hit = level.find((x) => (x.site && !libraryMade(x)) || (x.definedAt && !inLibrary(x.definedAt.file)))
      || level.find((x) => x.site || x.definedAt);
    if (hit) return `${hit.name} @ ${hit.site ? fmtSite(hit.site) : def(hit)}`;
    const next = [];
    for (const o of level) for (const p of ownersOf(o)) if (!seen.has(p.key)) { seen.add(p.key); next.push(p); }
    level = next;
  }
  if (c.owner && c.ownerDefinedAt) {
    const via = c.ownerDefinedAt.method === 'src-lookup' ? ' via src lookup' : '';
    return `${c.owner} @ ${shortenLibPath(c.ownerDefinedAt.file)}:${c.ownerDefinedAt.line}${via}`;
  }
  return null;
}
// The nearest component above it that app code creates.
function appOwnerOf(c) {
  const seen = new Set([c.key]);
  for (let level = ownersOf(c); level.length;) {
    const hit = level.find((o) => o.site && !libraryMade(o) && !libraryDefined(o))
      || level.find((o) => o.site && !libraryMade(o));
    if (hit) return hit;
    const next = [];
    for (const o of level) for (const p of ownersOf(o)) if (!seen.has(p.key)) { seen.add(p.key); next.push(p); }
    level = next;
  }
  return null;
}
// Everything below a component, each component once (a child can have several owners).
const descendants = (c) => {
  const seen = new Set([c.key]), out = [];
  const walk = (p) => { for (const k of childrenOf(p)) if (!seen.has(k.key)) { seen.add(k.key); out.push(k); walk(k); } };
  walk(c);
  return out;
};

// The steps this diagnosis covers, and what a component wasted in them: its renders that
// produced the same output again (the render report's avoidable causes), from the per-step data.
const SCOPE = STEP ? [STEP] : (() => { const s = (fullReport.steps || []).filter((x) => x !== 'load'); return s.length ? s : fullReport.steps || []; })();
const WASTE = new Set(['parent', 'unstable-props', 'unstable-context', 'equal-state', 'remount']);
function wasteOf(c) {
  if (!c.byStep) return null; // report without per-step causes
  let renders = 0, ms = 0;
  for (const s of SCOPE) for (const [k, n] of Object.entries(c.byStep[s]?.why || {})) if (WASTE.has(k)) { renders += n; ms += c.byStep[s].whyMs?.[k] || 0; }
  return { renders, ms };
}
// ... of everything below a component, with the component itself.
function subtreeWaste(c, sub) {
  const all = [c, ...sub].map(wasteOf);
  if (all.some((w) => w === null)) return null;
  return { renders: all.reduce((t, w) => t + w.renders, 0), ms: all.reduce((t, w) => t + w.ms, 0) };
}

const findings = [];
const add = (f) => { const x = { ...f, impactMs: round(f.impactMs, 2) }; findings.push(x); return x; };

// ---------- 1. root causes: state too high ----------
const roots = [];
const equalHandled = new Set();
// Commits a component scheduled (setState/dispatch) and the render work they caused. Measured
// from React's own updater tracking in development builds; absent in production builds.
// Only trusted when React reported updaters for this component and render timings exist.
const tracked = (c) => hasTimings && c.triggerMsPerRun != null && c.triggersPerRun > 0;
// A root cause needs this many avoidable renders per run in the commits it scheduled.
const ROOT_MIN_AVOIDABLE = 10;
const wasted = (c) => (c.triggerAvoidablePerRun != null ? `; ${round(c.triggerAvoidablePerRun)} of those renders (~${round(c.triggerAvoidableMsPerRun)}ms) produced the same output again` : '');
// What a root cause costs: the render time its commits wasted, when the report has it.
const rootCost = (c) => (c.triggerAvoidableMsPerRun != null ? c.triggerAvoidableMsPerRun : c.triggerMsPerRun);
const scheduled = (c, steps = Object.keys(c.triggerSteps || {})) => (tracked(c)
  ? ` Updates scheduled by ${c.name}: ${round(c.triggersPerRun)} commits/run rendering ${round(c.triggerRendersPerRun)} components and costing ~${round(c.triggerMsPerRun)}ms/run${wasted(c)}${steps.length ? ` (steps: ${steps.join(', ')})` : ''}.`
  : '');
// F16: a state/store update that stored a new object equal to the previous one. React cannot
// bail out (it compares with Object.is), so the component and everything below it re-render.
const MAX_HOOKS_IN_EVIDENCE = 5;
function equalValueFinding(c, hooks, kind, impactMs, extra = '') {
  const steps = Object.keys(c.triggerSteps || {});
  const store = hooks.some((h) => h.kind === 'store');
  const shown = hooks.slice(0, MAX_HOOKS_IN_EVIDENCE);
  const more = hooks.length > shown.length ? ` (+${hooks.length - shown.length} more in findings.json)` : '';
  return {
    kind, symptom: 'equal-value-update', fix: 'F16', component: c.name, location: hookAt(hooks[0]) || loc(c), componentAt: loc(c), definedAt: def(c),
    hooks: hooks.map((h) => ({ i: h.i, label: hookLabel(c, h), equalChangesPerRun: h.equalChangesPerRun, changesPerRun: h.changesPerRun, last: h.last })),
    evidence: shown.map((h) => `${hookLabel(c, h)} was set to a NEW object with the SAME content ${round(h.equalChangesPerRun)} of ${round(h.changesPerRun)} times/run (value ${h.last})`).join('; ') + more
      + '. React compares state with Object.is, so it cannot skip these renders.' + extra + scheduled(c, steps),
    impactMs,
    action: store
      ? `Make the store snapshot stable: select primitives or use a shallow-equal selector (useShallow, useSelector(fn, shallowEqual)), and have getSnapshot return the cached object when nothing changed. See F16.`
      : `Do not store a new object when nothing changed: keep a primitive (a boolean instead of {inside: true}), or use the updater form and return the previous state when equal — set(prev => (prev.x === next.x ? prev : next)). For values that change on every pointer/scroll event, store only the derived value the UI shows. (The previous value is compared as it was when it rendered, so a value that is mutated in place and then copied is not reported here.) See F16.` + compilerNote(c),
  };
}
// Did React report who scheduled each commit (development and profiling builds of React 18+)?
const updatersKnown = comps.some((c) => c.triggersPerRun != null);
for (const c of comps) {
  const stateUpdates = c.reasonsPerRun?.state || 0;
  if (!stateUpdates) continue;
  const sub = descendants(c);
  const subUpdates = sub.reduce((s, k) => s + (k.updatesPerRun || 0), 0);
  const subCost = sub.reduce((s, k) => s + updateCost(k), 0);
  if (updatersKnown) {
    // A component that scheduled no commit re-rendered because something else did (a store it
    // reads changed, its parent rendered): a consumer, not a cause. One that did is judged by
    // what its commits cost, wherever in the tree they rendered (a store owner's subscribers
    // are not below it).
    if (!(c.triggersPerRun > 0) || ((c.triggerRendersPerRun || 0) < 20 && (c.triggerMsPerRun || 0) < 5)) continue;
    // State is too high, or a subscription too broad, when its updates re-render components that
    // did not need to: renders that produced the same output again. Commits in which every
    // render was needed are the app working (typing into a search box re-renders its results).
    if (c.triggerAvoidablePerRun != null && c.triggerAvoidablePerRun < ROOT_MIN_AVOIDABLE) continue;
  } else if (subUpdates < 20 && subCost < 5) continue; // no updater tracking: estimate from the subtree
  const stateful = (c.hooks || []).filter((h) => h.kind === 'state' || h.kind === 'store');
  const equalSets = stateful.reduce((n, h) => n + (h.equalChangesPerRun || 0), 0);
  const allSets = stateful.reduce((n, h) => n + (h.changesPerRun || 0), 0);
  // A store has many readers. A commit after a store change is scheduled by all of them, and
  // narrowing ONE reader removes only what that reader re-rendered: itself and what is below it.
  // Its share of the whole commit (measured: 126 ms for a progress bar with one child, whose fix
  // then removed 118 renders of 19,552) is not what fixing it saves.
  const readsStore = stateful.some((h) => h.kind === 'store' && (h.changesPerRun || 0) > 0) && !stateful.some((h) => h.kind === 'state' && (h.changesPerRun || 0) > 0);
  const below = readsStore ? subtreeWaste(c, sub) : null;
  if (below && below.renders < ROOT_MIN_AVOIDABLE) continue;
  const capped = (cost) => (below ? Math.min(cost, below.ms) : cost);
  if (allSets > 0 && equalSets >= 2 && equalSets >= 0.5 * allSets) {
    // Most state changes stored a new object with the same content: the fix is to not update,
    // not to move the state.
    const share = equalSets / allSets;
    const cost = capped(tracked(c) ? rootCost(c) * share : (subCost + updateCost(c)) * share);
    const f = add(equalValueFinding(c, stateful.filter((h) => h.equalChangesPerRun > 0), 'root-cause', cost,
      tracked(c) ? '' : ` Each one re-rendered ${c.name} and its subtree (${sub.length} component types below it).`));
    equalHandled.add(c.key);
    roots.push({ f, members: new Set(sub.map((k) => k.key)) });
    continue;
  }
  const named = (k) => {
    const h = (c.hooks || []).find((x) => 'hook#' + x.i === k && (x.variable || x.site || x.via || (x.path && x.path.length)));
    if (!h) return k.replace('hook#', 'hook #');
    // A hook inside a custom hook is named by the call the component makes (`useLocation()` at
    // its line in the app), not by the primitive deep inside a library.
    if (h.path && h.path.length) return `${asHook(h.path[0])}()${h.via ? ` (${at(h.via)})` : ''}`;
    return `${h.variable || hookApi(h)}${h.site ? ` (${at(h.site)})` : ''}`;
  };
  const hooks = Object.entries(c.stateHooks || {}).sort((a, b) => b[1].perRun - a[1].perRun);
  const shownHooks = hooks.slice(0, MAX_HOOKS_IN_EVIDENCE);
  const moreHooks = hooks.length > shownHooks.length ? `; (+${hooks.length - shownHooks.length} more in findings.json)` : '';
  const allNamed = shownHooks.every(([k]) => !/^hook #/.test(named(k)));
  const hookText = shownHooks.map(([k, h]) => `${named(k)} changed ${h.perRun}×/run in [${Object.keys(h.steps).join(', ')}] (last value: ${h.last})`).join('; ') + moreHooks;
  // Every hook that changed is a store subscription (useSyncExternalStore, directly or inside
  // useStore / useSelector / useLocation…): the state is not this component's to move.
  const changing = stateful.filter((h) => (h.changesPerRun || 0) > 0);
  const storeDriven = changing.length > 0 && changing.every((h) => h.kind === 'store');
  const belowText = sub.length ? `${sub.length} component types are below it` : 'what it re-renders is not below it (other readers of the same state)';
  const wasteText = below ? ` ${round(below.renders)} renders of ${c.name} and what is below it (~${round(below.ms)}ms) produced the same output again: that is what narrowing this subscription can save.` : '';
  const f = add({
    kind: 'root-cause', symptom: storeDriven ? 'store-subscription-broad' : 'state-too-high', fix: storeDriven ? 'F3' : 'F7',
    component: c.name, location: loc(c), definedAt: def(c), stateHooks: c.stateHooks,
    evidence: (tracked(c)
      ? `${c.name} ${storeDriven ? 'reads a store that' : 'state'} changed ${stateUpdates}×/run; ${belowText}.${scheduled(c)}${wasteText}`
      : `${c.name} state changed ${stateUpdates}×/run and each change re-rendered its subtree: ${round(subUpdates)} renders/run costing ~${round(subCost)}ms/run (${sub.length} component types).`) + `${hookText ? (allNamed ? (storeDriven ? ' Store hooks: ' : ' State hooks: ') : ' State hooks (index = position in ' + c.name + '\'s hook list, counting every hook call): ') + hookText + '.' : ''}`,
    impactMs: capped(tracked(c) ? rootCost(c) : subCost + updateCost(c)),
    action: storeDriven
      ? `Narrow ${c.name}'s store subscription to the primitive or slice it renders (selector / \`select\` / useShallow), or move the subscription lower (see F3, F16).`
      : `Colocate the changing state in ${c.name} into the smallest child that needs it, or pass the expensive subtree as {children} (see F7).`,
  });
  roots.push({ f, members: new Set(sub.map((k) => k.key)) });
}
const rootFor = (c) => roots.filter((r) => r.members.has(c.key)).sort((a, b) => b.f.impactMs - a.f.impactMs)[0];

// ---------- 2. avoidable re-renders, one finding per component ----------
// The renders of a component that these causes explain: its renders in the avoidable buckets
// `parent`, `unstable-props` and `unstable-context` (every render is in exactly one bucket).
// Equal-state updates and remounts have findings of their own; a render whose props could not
// be compared is not counted. Reports without buckets: what is left after the needed renders.
function avoidableUpdates(c) {
  const r = c.reasonsPerRun || {};
  const why = c.whyPerRun || (c.byStep && Object.values(c.byStep).some((b) => b && b.why)
    ? Object.values(c.byStep).reduce((sum, b) => { for (const [k, n] of Object.entries(b?.why || {})) sum[k] = (sum[k] || 0) + n; return sum; }, {}) : null);
  if (why) return (why.parent || 0) + (why['unstable-props'] || 0) + (why['unstable-context'] || 0);
  // `self`: the component updated itself (a deferred value, a Suspense retry): not a parent's doing.
  return Math.max(0, (c.updatesPerRun || 0) - (r.state || 0) - (r.props || 0) - (r.context || 0) - (r.self || 0) - (r['unknown-props'] || 0) - (r['unknown-context'] || 0));
}
for (const c of comps) {
  const r = c.reasonsPerRun || {};
  const updates = c.updatesPerRun || 0;
  if (!updates) continue;
  const unstable = r['unstable-props'] || 0;
  const causes = [];
  if (c.memo && unstable > 0)
    causes.push({ symptom: 'memo-defeated-unstable-props', fix: 'F1', detail: `props [${propList(c).join(', ')}] are new references with equal values on each render — stabilize them at ${loc(c)} (inside ${c.owner || 'the owner'})${propFixes(c)}` });
  // Not memo itself, but created by a component React Compiler compiles: the compiler reuses the
  // element (and skips this render) only while every prop is the same reference.
  const compiledOwner = !c.memo && unstable > 0 ? ownersOf(c).find((o) => o.compiler) : null;
  if (compiledOwner)
    causes.push({ symptom: 'memo-defeated-unstable-props', fix: 'F1', detail: `props [${propList(c).join(', ')}] are new references with equal values on each render, so React Compiler in ${compiledOwner.name} cannot reuse this element — at ${loc(c)} find what makes them new (a value from a hook that returns a new object every render, such as a table or form instance, or a mutation the compiler rejects) and depend on its stable parts. Do NOT add useMemo/useCallback by hand` });
  // Context value replaced by a new object with the SAME content → avoidable (F2).
  for (const name of top(c.unstableContexts, 3))
    causes.push({ symptom: 'context-value-unstable', fix: 'F2', context: name, detail: `${name} Provider passes a new object with identical content (${round(c.unstableContexts[name])}×/run) — useMemo the value (or split state/dispatch contexts)` });
  // A component that is not memoized re-renders whenever its owner does. memo stops that only
  // while every prop is the same reference: when some of these renders got new-but-equal props,
  // memo alone would be defeated by them, so both causes are listed and fixed in one change.
  const identical = r['parent-equal-props'] || 0;
  const needsStableProps = !c.memo && !compiledOwner && unstable > 0;
  if (!c.memo && (identical > 0 || needsStableProps)) {
    causes.push({ symptom: 'wasted-parent-render', fix: 'F4', detail: `re-rendered ${identical > 0 ? 'with props identical to last time' : 'with no prop that really changed'} because ${c.owner || 'its parent'} re-rendered — memo it${needsStableProps ? ' AND apply the F1 fix below in the same change (memo alone is defeated by the new-but-equal props)' : ''}, or pass it as {children}. Identical props do not prove identical output: if it reads something that is not a prop, state or context (a mutable object such as a table or row instance, a ref, a module variable), memo would freeze it — check what it reads first` });
    if (needsStableProps)
      causes.push({ symptom: 'unstable-props', fix: 'F1', detail: `props [${propList(c).join(', ')}] were new references with equal values in ${round(unstable)} of these renders/run: memo compares props by reference, so stabilize them at ${loc(c)} (inside ${c.owner || 'the owner'})${propFixes(c)}` });
  }
  if (!causes.length) continue;

  const avoidable = avoidableUpdates(c);
  const impact = avoidable * unit(c);
  if (impact < 0.2 && avoidable < 10) continue;
  const root = rootFor(c);
  const multi = causes.length > 1;
  add({
    kind: 'avoidable-renders', symptom: causes[0].symptom, fix: [...new Set(causes.map((x) => x.fix))].join('+'),
    causes, component: c.name, location: loc(c), definedAt: def(c), owner: c.owner, instances: c.instances,
    props: top(c.unstableProps), context: causes.find((x) => x.context)?.context,
    evidence: `${c.instances} × ${c.name}: ${round(avoidable)} avoidable re-renders/run (~${round(unit(c), 3)}ms each).` + (multi ? ' Causes must be fixed TOGETHER — the render is only skipped when all are gone:' : ' Cause:') + causes.map((x) => `\n     • [${x.fix}] ${x.detail}`).join(''),
    impactMs: impact,
    alsoFixedBy: root ? root.f : null,
    action: (root ? `First try the root cause (${root.f.component} ${root.f.symptom}); if this persists after re-measuring: ` : '') + (multi ? 'apply all listed fixes in one change, then re-measure.' : 'apply the fix, then re-measure.') + (impact < 1 ? ' Low cost — only worth it as part of a bigger cascade.' : '') + compilerNote(c),
  });
}

// ---------- 2b. real context changes reaching many consumers (F3) ----------
for (const c of comps) {
  const real = c.reasonsPerRun?.context || 0;
  const impact = real * unit(c);
  if (!real || (impact < 1 && c.instances < 20)) continue;
  const names = top(c.contexts, 3);
  add({ kind: 'cost', symptom: 'context-broad-consumers', fix: 'F3', component: c.name, location: loc(c), definedAt: def(c),
    context: names[0], instances: c.instances, alsoFixedBy: rootFor(c)?.f || null,
    evidence: `${c.instances} × ${c.name} re-render ${round(real)}×/run because ${names.join(', ')} really changes (new content, not just a new object) — useMemo on the value will NOT help.`,
    impactMs: impact,
    action: `Stop ${c.name} from subscribing to the changing part: split the context by update frequency, read it in a selector store, or — for purely visual values like theme/colors — use CSS variables set once on a wrapper so consumers don't re-render at all.` });
}

// ---------- 3. necessary cost: expensive bodies, large lists ----------
for (const c of comps) {
  const avg = unit(c);
  if (!hasTimings) break;
  const bigChild = childrenOf(c).find((x) => listSize(x) >= 50);
  // A list costs its own render plus one render of each row (rows that re-render on their own,
  // e.g. through context, are not charged to the list).
  const listCost = bigChild ? avg + unit(bigChild) * listSize(bigChild) : 0;
  if (bigChild && listCost >= EXPENSIVE_MS) {
    add({ kind: 'cost', symptom: 'large-list', fix: 'F6', component: c.name, location: loc(c), definedAt: def(c),
      evidence: `${c.name} creates ${listSize(bigChild)} × ${bigChild.name} per render: ~${round(listCost)}ms per render of the list and its rows (${round(avg)}ms in ${c.name} itself), ${c.renders} renders/run.`,
      impactMs: c.selfMs, alsoFixedBy: rootFor(c)?.f || null,
      action: `If ${c.name} must re-render, virtualize (TanStack Virtual / react-window); otherwise stop it re-rendering first (root cause / memo).` });
  } else if (listSize(c) < 50 && (avg >= EXPENSIVE_MS || (c.renders <= 2 && c.maxSelfMs > 8))) {
    add({ kind: 'cost', symptom: 'expensive-render', fix: 'F5', component: c.name, location: loc(c), definedAt: def(c),
      evidence: `${c.name}: ${round(avg)}ms per render (max ${c.maxSelfMs}ms), ${c.renders} renders/run.`,
      impactMs: c.selfMs, alsoFixedBy: rootFor(c)?.f || null,
      action: `Move heavy work out of the render body (useMemo with real deps, precompute, or useDeferredValue). Body is at ${def(c) || 'its definition'}.` + compilerNote(c) });
  } else if (listSize(c) >= 50 && avg > 0.5) {
    add({ kind: 'cost', symptom: 'large-list', fix: 'F6', component: c.name, location: loc(c), definedAt: def(c),
      evidence: `${listSize(c)} × ${c.name} at ${round(avg)}ms each.`, impactMs: c.selfMs, alsoFixedBy: rootFor(c)?.f || null,
      action: 'Virtualize the list and keep row props stable.' });
  }
}

// ---------- 4. lifecycle waste: remounts and cascading updates ----------
// F13 needs a NEW component type on most interaction mounts. A component chosen from a fixed
// registry (`const W = widgets[kind]`) switches between a few types and then reuses them.
const definedInRender = (c, im) => (c.interactionTypesPerRun === undefined
  ? (c.typeCount || 1) > 1 && im > 0 // reports from collector < 1.1
  : c.interactionTypesPerRun >= 3 && c.interactionTypesPerRun >= 0.5 * im);
const remountByKey = {};
for (const c of comps) {
  const im = c.interactionMountsPerRun || 0;
  const sameData = c.sameDataRemountsPerRun || 0;
  const nested = definedInRender(c, im);
  if (!nested && sameData < REMOUNT_MIN) continue;
  // A mount costs at least one render of the component and rebuilds its DOM, state and effects.
  const impact = unit(c) * (nested ? im : sameData);
  const keys = (c.sampleKeys || []).filter((k) => k != null);
  const finding = add(nested
    ? { kind: 'avoidable-renders', symptom: 'component-defined-in-render', fix: 'F13', component: c.name, location: loc(c), definedAt: def(c), owner: c.owner,
      evidence: `${c.name} got ${round(c.interactionTypesPerRun ?? c.typeCount)} new function identities per run at one call site and was re-mounted ${round(im)}×/run during interactions: it is defined inside ${c.owner || 'another component'}'s render, so every parent render creates a NEW component type and React throws away its state, DOM and effects.`,
      impactMs: impact,
      action: `Move ${c.name}'s definition to module scope (pass what it closed over as props). Never create components (or call memo()/lazy()/HOCs) inside render.` }
    : { kind: 'avoidable-renders', symptom: 'remount-unstable-key', fix: 'F12', component: c.name, location: loc(c), definedAt: def(c), owner: c.owner,
      evidence: `${c.name} was re-mounted ${round(sameData)}×/run during interactions: in one commit React unmounted an instance and mounted a new one that the same owner gave the SAME data (same object references or values): its identity changed, not its data.${keys.length ? ` Sample keys: ${keys.map((k) => JSON.stringify(k)).join(', ')}.` : ''} Typical causes: key={Math.random()}/Date.now()/uuid() in render, or a wrapper whose element type or key switches. A key changed on purpose to reset a component is not counted (the key followed a state or prop of the owner, or the instance had survived a render of its owner)${c.keyedResetsPerRun ? `: ${round(c.keyedResetsPerRun)} such resets/run were left out` : ''}.`,
      impactMs: impact,
      action: `At ${loc(c)} give each element a key that is stable for the same item (its id). If keys are already stable, check whether a parent element type or wrapper changes between renders. If the key is changed on purpose to reset ${c.name} (the \`key={version}\` pattern), that remount is the feature: leave it.` });
  remountByKey[c.key] = finding;
}
// A child that remounts because its owner remounts is fixed by the owner's finding (the
// costliest one when several owners create it).
for (const c of comps) {
  const f = remountByKey[c.key];
  if (!f) continue;
  const parent = ownersOf(c).map((o) => remountByKey[o.key]).filter((x) => x && x !== f).sort((a, b) => b.impactMs - a.impactMs)[0];
  if (parent) f.alsoFixedBy = parent;
}
for (const c of comps) {
  const sets = c.cascadeSetsPerRun || 0;
  if (!sets) continue;
  const ms = c.cascadeMsPerRun || 0;
  if (ms < 0.5 && sets < 5) continue;
  // Who called setState is known for a component's own state: React names it. A store is written
  // from anywhere and its readers schedule the update, so for a component that only re-rendered
  // because a store it reads changed, the writer is a guess. Without React's updater tracking
  // (React 17, production builds) a timer or network callback that lands right after a commit
  // looks like an effect too.
  const changing = (c.hooks || []).filter((h) => (h.kind === 'state' || h.kind === 'store') && (h.changesPerRun || 0) > 0);
  const viaStore = changing.length > 0 && changing.every((h) => h.kind === 'store');
  const confidence = viaStore || !updatersKnown ? 'low' : 'high';
  const storeHook = viaStore ? hookLabel(c, changing[0]) : null;
  add({ kind: 'avoidable-renders', symptom: 'cascading-update', fix: 'F14', component: c.name, location: loc(c), definedAt: def(c), owner: c.owner, confidence,
    evidence: (viaStore
      ? `${c.name} re-rendered ${round(sets)}×/run right after a commit with no user input in between, because a store it reads changed (${storeHook}): something wrote to that store while or right after React committed, most likely an effect, layout effect or ref callback — possibly in ANOTHER component (a store's readers schedule the update, so the writer is not named). The extra render pass cost ~${round(ms)}ms/run. Low confidence: a timer or network callback that writes to the store at that moment looks the same.`
      : `${c.name} state changed ${round(sets)}×/run right after a commit with no user input in between: an effect, layout effect or ref callback called setState and forced an extra render pass costing ~${round(ms)}ms/run.`)
      + (!viaStore && !updatersKnown ? ' Low confidence: this React build does not report who scheduled an update, so a timer or network callback that calls setState right after a commit looks the same.' : ''),
    impactMs: ms, alsoFixedBy: rootFor(c)?.f || null,
    action: (viaStore
      ? `Find the effect that writes to the store ${c.name} reads (search for the store's setter in useEffect/useLayoutEffect bodies; it need not be in ${c.name}). Compute the value during render, or write to the store in the event handler that caused the change. If the write comes from a timer, a subscription or a network callback, it is not a cascade: leave it. See F14.`
      : `Find the useEffect/useLayoutEffect in ${c.name} (or in a child it passes its setter to) that sets state derived from props/state. Compute the value during render instead (useMemo if it is expensive); to reset state when a prop changes, use a key. See F14.`) + compilerNote(c) });
}

// ---------- 5. hook waste: unstable dependencies (F15), equal-value updates (F16) ----------
for (const c of comps) {
  const flagged = (c.hooks || []).flatMap((h) => {
    const memo = h.kind === 'memo';
    if (!memo && !/effect$/.test(h.kind)) return [];
    const ran = memo ? h.recomputesPerRun || 0 : h.runsPerRun || 0;
    const noDeps = memo ? h.noDepsPerRun || 0 : 0; // an effect without deps is usually deliberate
    const wasted = (h.unstablePerRun || 0) + noDeps;
    return wasted < 2 || wasted < 0.5 * ran ? [] : [{ h, memo, ran, noDeps, wasted }];
  });
  // The same milliseconds are split, not claimed once per hook: several defeated memos share the
  // component's render cost, several callbacks share their memoized children's cost.
  const memos = flagged.filter((x) => x.memo && x.h.name !== 'Callback').length;
  const callbacks = flagged.filter((x) => x.h.name === 'Callback').length;
  for (const { h, memo, ran, noDeps, wasted } of flagged) {
    const callback = h.name === 'Callback';
    // A recomputed useMemo costs (up to) the component's render; a recreated useCallback costs
    // the memoized children that receive it; effect bodies run outside render and are not timed.
    const kids = childrenOf(c).filter((k) => k.memo && Object.values(k.unstablePropKinds || {}).includes('function'));
    // Only the children's renders caused by unstable props (the ones a stable callback removes).
    const kidCost = kids.reduce((n, k) => n + (k.reasonsPerRun?.['unstable-props'] || 0) * unit(k), 0);
    const impact = memo ? (callback ? kidCost / callbacks : (wasted * unit(c)) / memos) : 0;
    const fnDeps = Object.values(h.depKinds || {}).includes('function');
    const kinds = new Set(Object.values(h.depKinds || {}));
    const fixes = [];
    if (h.path && h.path.length) fixes.push(`fix it inside ${asHook(h.path[h.path.length - 1])} so every caller benefits: destructure the primitive values it reads from its argument and list those as deps`);
    if (kinds.has('object') || kinds.has('array') || kinds.has('date')) fixes.push('object/array deps: create them once (a module constant if they never change, useMemo in the component that creates them) or depend on the primitive fields actually read (`options.passive`, not `options`)');
    if (kinds.has('function')) fixes.push(memo ? 'function deps: wrap them in useCallback listing every value they read, or move them inside the memo' : 'function deps: move the function inside the effect, wrap it in useCallback listing every value it reads, or read it through useEffectEvent (React 19.2+)');
    if (kinds.has('element')) fixes.push('JSX deps: depend on the data the element renders, not the element');
    if (noDeps) fixes.push(`add the dependency array: ${hookApi(h)} without one recomputes on every render`);
    add({
      kind: 'wasted-work', symptom: 'unstable-hook-deps', fix: 'F15', component: c.name, location: hookAt(h) || loc(c), componentAt: loc(c), definedAt: def(c),
      hook: { i: h.i, kind: h.kind, name: h.name || null, label: hookLabel(c, h), deps: h.deps || null, unstableDeps: h.unstableDeps, depKinds: h.depKinds },
      evidence: `${hookLabel(c, h)} ${memo ? 'recomputed' : 'ran'} ${round(ran)}×/run; ${round(wasted)} of those only because ` + (noDeps && !h.unstablePerRun
        ? 'it has no dependency array.'
        : `${depText(h)} ${Object.keys(h.unstableDeps || {}).length > 1 ? 'were new references' : 'was a new reference'} with the SAME value.`)
        + (fnDeps ? ' A function dependency is "the same" when it has the same code: one that comes from useCallback/useMemo is counted only when its own dependencies were equal by value, one created during render is always counted, and what that one closes over cannot be seen — check what it reads before calling these runs wasted.' : '')
        + (callback && kids.length ? ` It feeds memoized children that re-render with an equal-but-new function: ${kids.map((k) => k.name).join(', ')}.` : '')
        + (!memo ? ' The effect cleaned up and re-ran each time (listeners, subscriptions, timers or fetches torn down and recreated); its cost is not in render timings.' : ''),
      impactMs: impact, alsoFixedBy: rootFor(c)?.f || null,
      action: `Make the dependencies stable at the source — ${fixes.join('; ')}. Never remove or shorten a dependency array to silence this: every value the code reads stays listed (eslint react-hooks/exhaustive-deps must stay clean), or the hook keeps a stale value. See F15.` + compilerNote(c),
    });
  }
}
// An expensive body that is already inside a useMemo defeated by its deps: the F15 finding is
// the fix, not "add useMemo".
for (const f15 of findings.filter((f) => f.fix === 'F15' && f.hook.kind === 'memo' && f.hook.name !== 'Callback')) {
  const f5 = findings.find((f) => f.fix === 'F5' && f.component === f15.component && f.location === f15.componentAt);
  if (!f5) continue;
  f5.evidence += ` Its heavy work is already inside ${f15.hook.label}, which recomputes on every render.`;
  f5.action = `Fix the memo's dependencies first (finding F15 at ${f15.location}); the memo then skips this work. ` + f5.action;
  f5.alsoFixedBy = f5.alsoFixedBy || f15;
}
for (const c of comps) {
  if (equalHandled.has(c.key)) continue;
  const stateful = (c.hooks || []).filter((h) => h.kind === 'state' || h.kind === 'store');
  const allSets = stateful.reduce((n, h) => n + (h.changesPerRun || 0), 0);
  const equal = stateful.filter((h) => (h.equalChangesPerRun || 0) >= 2 && h.equalChangesPerRun >= 0.5 * h.changesPerRun);
  if (!equal.length) continue;
  const share = equal.reduce((n, h) => n + h.equalChangesPerRun, 0) / Math.max(1, allSets);
  const sub = descendants(c);
  const perUpdate = (sub.reduce((n, k) => n + updateCost(k), 0) + updateCost(c)) / Math.max(1, c.reasonsPerRun?.state || 0);
  const impact = tracked(c) ? c.triggerMsPerRun * share : perUpdate * equal.reduce((n, h) => n + h.equalChangesPerRun, 0);
  // The same component may also be a state-too-high root: this is part of that cost, fixed separately.
  const own = roots.find((r) => r.f.component === c.name && r.f.location === loc(c));
  add({ ...equalValueFinding(c, equal, 'avoidable-renders', impact,
    own ? ` These updates are part of the cost of ${c.name}'s state-too-high root cause; skipping them helps even before the state is moved.` : ''),
  alsoFixedBy: rootFor(c)?.f || null });
}

// ---------- 6. browser-level ----------
const seenI = new Map();
for (const e of report.interactions || []) {
  const k = e.run + ':' + e.id; const cur = seenI.get(k);
  if (!cur || e.proc > cur.proc) seenI.set(k, { ...e, dur: Math.max(e.dur, cur?.dur || 0) });
}
// The slowest interaction, by its duration. A click that focuses an input just before typing
// ends when the first keystroke's frame is painted: it is as long as that keystroke, with all of
// it as "presentation" and none as processing. Among the interactions about as slow as the
// slowest in the same step, the one whose own handlers ran longest says where the time went.
const byDur = [...seenI.values()].sort((a, b) => b.dur - a.dur);
const worst = byDur.length ? byDur.filter((e) => e.step === byDur[0].step && e.dur >= 0.8 * byDur[0].dur).sort((a, b) => b.proc - a.proc)[0] : null;
if (worst && worst.dur >= 100) {
  const e = worst;
  const phase = e.proc >= e.present && e.proc >= e.input ? 'processing' : e.present >= e.input ? 'presentation' : 'input-delay';
  add({ kind: 'interaction', symptom: 'slow-interaction', fix: phase === 'processing' ? 'F8' : phase === 'presentation' ? 'F9' : 'F10',
    component: null, location: e.target, step: e.step,
    evidence: `Worst interaction: ${e.name} on ${e.target} during "${e.step}" took ${e.dur}ms (input ${e.input} / processing ${e.proc} / presentation ${e.present}). INP p98 = ${report.metrics.inpMs.median}ms.`,
    impactMs: 0,
    action: 'This is the symptom the user feels; the component findings in the same step are its causes. ' + (phase === 'processing'
      ? `If still slow after them, ${fullReport.cpuProfile?.steps?.[e.step] ? 'the CPU PROFILE below names the functions that take the time; ' : 'measure with --profile to see which functions take the time; '}mark non-urgent updates with startTransition/useDeferredValue.`
      : phase === 'presentation' ? 'Large commit/layout after the handler (note: headless keyboard events often attribute render to presentation): shrink DOM, avoid layout thrash.'
        : 'Main thread busy before the event: break up long tasks.') });
}
const hasJourney = (report.steps || []).some((s) => s !== 'load');
for (const s of report.loafScripts || []) {
  // React's own work, however the bundler named the chunk (Turbopack: node_modules_next_dist_compiled_…).
  if (/react-dom|react\.|scheduler|\.vite\/deps|performWorkUntilDeadline|next_dist_compiled|next\/dist\/compiled/.test(s.script) || s.totalMs < 50) continue;
  const script = shortenLibPath(s.script.replace(/((?:https?:\/\/|\/)[^\s?#\]]*)[?#][^\s\]]*/g, '$1')); // drop cache-busting queries & shorten pnpm paths
  const steps = Object.keys(s.steps || {});
  const loadOnly = hasJourney && steps.length > 0 && steps.every((st) => st === 'load');
  add({ kind: loadOnly ? 'load-only' : 'cost', symptom: 'long-script', fix: 'F10', component: null, location: script,
    evidence: `Script ${script} spent ${s.totalMs}ms/run in long animation frames${steps.length ? ` (steps: ${steps.join(', ')})` : ''}.`, impactMs: s.totalMs,
    action: (loadOnly ? '(Load/mount only — not part of the interactions measured.) ' : '') + 'Profile it (--trace + DevTools Performance panel); split, defer, or move off the main thread.' });
}

// Only prop/context/parent memoization problems are what the compiler solves.
const MEMO_SYMPTOMS = new Set(['memo-defeated-unstable-props', 'context-value-unstable', 'wasted-parent-render', 'unstable-hook-deps']);
const memoIssues = new Set(findings.filter((f) => (f.kind === 'avoidable-renders' || f.kind === 'wasted-work') && MEMO_SYMPTOMS.has(f.symptom)).map((f) => f.component + '@' + (f.componentAt || f.location))).size;
if (memoIssues >= 3 && !comps.some((c) => c.compiler)) {
  add({ kind: 'systemic', symptom: 'systemic-memoization', fix: 'F11', component: null, location: 'build config',
    evidence: `${memoIssues} components with avoidable re-renders and React Compiler not detected.`, impactMs: 0,
    action: 'Propose React Compiler to the user as a project-level option (do not enable silently).' });
}

// ---------- load-only findings rank after interaction findings ----------
const byName = Object.fromEntries(comps.map((c) => [c.name + '@' + loc(c), c]));
for (const f of findings) {
  const c = f.component && byName[f.component + '@' + (f.componentAt || f.location)];
  // Root causes too: state that only changes while the page loads is not what makes an interaction slow.
  if (hasJourney && c && Object.keys(c.stepsPerRun || {}).every((s) => s === 'load')) {
    f.kind = 'load-only';
    f.action = '(Load/mount only — not part of the interactions measured.) ' + f.action;
  }
}

// ---------- classify scope: app | shared-package | third-party ----------
// Check whether the report contains app-rooted files (src/ or apps/) so monorepo paths like
// packages/craftkit/... can be recognized as shared-package even when --app-dir is unset.
const hasAppFiles = comps.some((c) => {
  const f = c.site?.file || c.definedAt?.file || '';
  return /^(?:src\/|app\/|pages\/|(?:packages\/)?apps\/)/.test(f);
});
const stripLoc = (s) => String(s || '').replace(/:\d+(?: \(.*\))?$/, '');

// A component created or implemented inside node_modules (MUI, Blueprint, Radix, router or
// transition internals) cannot be edited where it is reported. Shared monorepo packages
// (e.g. packages/craftkit) are separated from target app code so teams escalate before editing.
for (const f of findings) {
  const c = f.component && byName[f.component + '@' + (f.componentAt || f.location)];
  if (!c) { f.scope = 'app'; continue; }
  const hint = ownerLocationHint(c);
  if (hint) f.ownerHint = hint;
  const isLib = libraryMade(c) || inLibrary(f.location) || isFrameworkInternal(c)
    || (libraryDefined(c) && INTERNAL_SYMPTOMS.has(f.symptom));
  if (isLib) {
    const renderedInApp = c.site && !libraryMade(c);
    const app = renderedInApp ? { name: c.owner || 'app code', site: c.site } : appOwnerOf(c);
    f.thirdParty = true;
    f.scope = 'third-party';
    f.appOwner = app ? { component: app.name, location: app.site ? fmtSite(app.site) : loc(app) } : null;
    const where = renderedInApp
      ? `It is rendered at ${loc(c)}${c.owner ? ` (inside ${c.owner})` : ''}: change what that app component passes or how often it renders.`
      : app
        ? `It is rendered under ${app.name} (${loc(app)}): change what that component passes or how often it renders.`
        : 'Find the app component that renders it and change what it passes or how often it renders.';
    if (f.kind === 'root-cause') {
      f.action = `(Inside library code: do not edit node_modules — not directly actionable in app code. ${where}) Fix app-owned findings first, or reduce how often the app triggers ${c.name}.`;
    } else {
      f.action = `(Inside library code: do not edit node_modules. ${where}) ` + f.action;
    }
    continue;
  }
  const pkg = sharedPackageOf(stripLoc(f.location), APP_DIR, hasAppFiles)
    || (INTERNAL_SYMPTOMS.has(f.symptom) ? sharedPackageOf(c.definedAt?.file, APP_DIR, hasAppFiles) : null);
  if (pkg) {
    f.scope = 'shared-package';
    f.sharedPackage = true;
    f.package = pkg;
    f.action = `(In shared workspace package ${pkg} — confirm/escalate before editing shared code.) ` + f.action;
  } else {
    f.scope = 'app';
  }
}

// ---------- order: app first, then shared-package, interaction, third-party, load-only, systemic ----------
const rank = (f) => {
  if (f.kind === 'interaction') return 4;
  if (f.kind === 'load-only') return 7;
  if (f.kind === 'systemic') return 8;
  if (f.thirdParty) return f.kind === 'root-cause' ? 5 : 6;
  if (f.sharedPackage) return f.kind === 'root-cause' ? 2 : 3;
  return f.kind === 'root-cause' ? 0 : 1;
};
findings.sort((a, b) => rank(a) - rank(b) || b.impactMs - a.impactMs);
findings.forEach((f, i) => (f.id = `P${i + 1}`));
for (const f of findings) {
  if (!f.alsoFixedBy) continue;
  // Never tell an app finding to defer to an uneditable third-party library finding.
  f.alsoFixedBy = f.scope === 'app' && f.alsoFixedBy.thirdParty ? null : f.alsoFixedBy.id;
}

// The same finding at several creation sites of one component is printed once
// (both stay in findings.json, the copy marked `duplicateOf`).
const printed = new Map();
for (const f of findings) {
  const key = [f.kind, f.symptom, f.fix, f.component, f.location, f.impactMs].join('|');
  const first = printed.get(key);
  if (first && f.component) { f.duplicateOf = first.id; (first.alsoAt ||= []).push(f.componentAt || f.location); } else printed.set(key, f);
}
// Render counts and causes, from the unfiltered report (it narrows to the step itself).
const rr = renderReport(fullReport, { step: STEP });
const stepHead = STEP && fullReport.stepMetrics?.[STEP];
// CPU profile (measure.mjs --profile): of the step asked for, else of the slowest interaction's
// step, else of the step with the most CPU time.
const profiled = fullReport.cpuProfile?.steps || null;
const feltStep = findings.find((f) => f.kind === 'interaction')?.step;
const profileStep = !profiled ? null : STEP ?? (feltStep && profiled[feltStep] ? feltStep : heaviestStep(fullReport.cpuProfile));
const out = {
  source: resolve(input), hasTimings, react: report.react, warnings: report.warnings, step: STEP,
  // What the component findings count: one step, the interactions (the page load left out), or the whole run.
  scope: STEP ? 'step' : INTERACTIONS_ONLY ? 'interactions' : 'run',
  headline: stepHead
    ? { step: STEP, renders: stepHead.renders.median, selfMs: stepHead.selfMs.median, inpMs: stepHead.inpMs.median, loafMs: stepHead.loafMs.median }
    : Object.fromEntries(['interactionRenders', 'interactionSelfMs', 'inpMs', 'interactionLoafMs', 'renders', 'reactSelfMs']
      .filter((k) => report.metrics[k]).map((k) => [k, report.metrics[k].median])),
  renderReport: rr,
  stateActivity: stateActivity(fullReport, STEP),
  cpuProfile: profileStep && profiled[profileStep] ? { step: profileStep, cpu: fullReport.cpuProfile.cpu, ...profiled[profileStep] } : null,
  findings,
};
ensureOutDir(resolve(outPath));
writeFileSync(outPath, JSON.stringify(out, null, 1));

const libCount = findings.filter((f) => f.thirdParty).length;
const sharedCount = findings.filter((f) => f.sharedPackage).length;
const appCount = findings.length - libCount - sharedCount;
const shown = (APP_ONLY ? findings.filter((f) => f.scope === 'app') : findings).slice(0, TOP);
const counts = [`${appCount} app`, ...(sharedCount ? [`${sharedCount} shared-package`] : []), `${libCount} third-party`].join(', ');
if (rr) console.log(formatRenderReport(rr, { compact: COMPACT }).join('\n') + '\n');
else console.log('RENDER REPORT unavailable: this report was written by an older measure.mjs (no per-step render causes). Measure again to get it.\n');
if (!COMPACT && out.stateActivity.length) console.log(formatActivity(out.stateActivity) + '\n');
if (STEP) console.log(`Only step "${STEP}"${stepHead ? ` (${stepHead.renders.median} renders, ${stepHead.selfMs.median} ms React, INP ${stepHead.inpMs.median} ms per run)` : ''}. Every count below is of this step alone.`);
console.log(`Findings → ${outPath}  (${findings.length} total: ${counts}${hasTimings ? '' : ', NO TIMINGS: ranked by render counts'})`);
console.log('Order: app root causes first (fix one hook/finding at a time, then re-measure), then app avoidable re-renders / costs, then shared-package, then interaction, then third-party, then load-only. All numbers are per run.'
  + (INTERACTIONS_ONLY ? ' Component findings count the interactions only, as the gate does: the page load is left out (a load-only finding has the numbers of the load).' : ''));
// The symptom the user feels is printed whatever --top is: with many root causes it would
// otherwise never be seen, and it says where the time goes once renders are gone.
const felt = findings.find((f) => f.kind === 'interaction');
if (felt) console.log(`SLOWEST INTERACTION [${felt.id}] → ${felt.fix}: ${felt.evidence}`);
if (profileStep && !COMPACT) {
  console.log(formatProfile(profiled[profileStep], profileStep, { top: 10, cpu: fullReport.cpuProfile.cpu }).join('\n'));
  const others = Object.keys(profiled).filter((st) => st !== profileStep);
  if (others.length) console.log(`  (other profiled steps: ${others.join(', ')} — diagnose.mjs --step <name>)`);
}
const visible = (APP_ONLY ? findings.filter((f) => f.scope === 'app') : findings).filter((f) => !f.duplicateOf).slice(0, TOP);
if (COMPACT) {
  console.log('  ID    KIND               FIX    MS/RUN  SCOPE           COMPONENT                LOCATION');
  for (const f of visible) {
    const scope = f.scope || (f.thirdParty ? 'third-party' : 'app');
    const where = f.location !== '?' ? f.location : f.definedAt ? `def:${f.definedAt}` : f.ownerHint ? `via ${f.ownerHint}` : '?';
    console.log(`  ${f.id.padEnd(5)} ${f.kind.padEnd(18)} ${f.fix.padEnd(6)} ${String(f.impactMs).padStart(6)}  ${scope.padEnd(15)} ${(f.component || '-').slice(0, 24).padEnd(24)} ${where}`);
  }
} else {
  for (const f of visible) {
    const tag = f.thirdParty
      ? (f.kind === 'root-cause' ? ' [third-party — not directly editable in app code]' : ' [third-party]')
      : f.sharedPackage ? ` [shared-package: ${f.package}]` : '';
    const extraLoc = f.definedAt ? ` (defined ${f.definedAt})` : f.ownerHint ? ` (via ${f.ownerHint})` : '';
    console.log(`\n[${f.id}] ${f.kind}: ${f.symptom} → ${f.fix}  ~${f.impactMs}ms/run  ${f.component || ''} @ ${f.location}${extraLoc}${tag}${f.alsoFixedBy ? `  [may be fixed by ${f.alsoFixedBy}]` : ''}`);
    console.log('   ' + f.evidence + (f.alsoAt ? ` (The same finding at ${f.alsoAt.length} more place(s) where ${f.component} is created: ${[...new Set(f.alsoAt)].slice(0, 3).join(', ')}.)` : ''));
    console.log('   → ' + f.action);
  }
}
if (report.warnings?.length) console.log('\nWARNINGS:\n' + report.warnings.map((w) => '  ! ' + w).join('\n'));
