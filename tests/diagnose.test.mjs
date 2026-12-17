import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { report, component, tmp, writeJson, runScript } from './helpers/report.mjs';

function diagnose(rep, extra = []) {
  const dir = tmp();
  const input = writeJson(dir, 'report.json', rep);
  const out = join(dir, 'findings.json');
  const r = runScript('diagnose.mjs', [input, '--out', out, ...extra]);
  assert.equal(r.code, 0, r.stderr);
  return { ...r, findings: JSON.parse(readFileSync(out, 'utf8')).findings };
}
const find = (fs, symptom, comp) => fs.find((f) => (f.symptom === symptom || (f.causes || []).some((c) => c.symptom === symptom)) && (!comp || f.component === comp));

// A small version of the demo app: App owns the typed state, List renders 400 memo(Row)s.
function demoReport(extraComps = [], over = {}) {
  return report({
    steps: ['load', 'type'],
    components: [
      component({ name: 'Row', line: 30, owner: 'List', memo: true, instances: 400, renders: 4800, selfMs: 120, maxSelfMs: 3,
        mountsPerRun: 400, updatesPerRun: 4400, reasonsPerRun: { 'unstable-props': 4400, 'unstable-context': 4400 },
        unstableProps: { style: 4400, onSelect: 4400 }, unstableContexts: { ThemeContext: 4400 }, stepsPerRun: { load: 400, type: 4400 } }),
      component({ name: 'List', line: 51, owner: 'App', instances: 1, renders: 12, selfMs: 90, maxSelfMs: 11, updatesPerRun: 11,
        reasonsPerRun: { 'unstable-props': 11 }, unstableProps: { onSelect: 11 } }),
      component({ name: 'Stats', line: 50, owner: 'App', instances: 1, renders: 13, selfMs: 14.9, maxSelfMs: 3.9, updatesPerRun: 12,
        reasonsPerRun: { 'parent-equal-props': 12 } }),
      component({ name: 'Header', line: 46, owner: 'App', instances: 1, renders: 13, selfMs: 0.5, maxSelfMs: 0.4, updatesPerRun: 12,
        reasonsPerRun: { 'parent-equal-props': 12 } }),
      component({ name: 'App', line: 3, owner: null, instances: 1, renders: 13, selfMs: 7, maxSelfMs: 2.7, updatesPerRun: 12,
        reasonsPerRun: { state: 12 }, stateHooks: { 'hook#0': { perRun: 11, last: 'string "hello"', steps: { type: 11 } } } }),
      ...extraComps,
    ],
    ...over,
  });
}

test('root cause: state-too-high is ranked first and children point to it', () => {
  const { findings } = diagnose(demoReport());
  assert.equal(findings[0].symptom, 'state-too-high');
  assert.equal(findings[0].component, 'App');
  assert.equal(find(findings, 'memo-defeated-unstable-props', 'Row').alsoFixedBy, findings[0].id);
});

test('memo defeated by unstable props AND unstable context value are one finding with both causes', () => {
  const f = find(diagnose(demoReport()).findings, 'memo-defeated-unstable-props', 'Row');
  assert.equal(f.fix, 'F1+F2');
  assert.deepEqual(f.causes.map((c) => c.symptom), ['memo-defeated-unstable-props', 'context-value-unstable']);
});

test('expensive render: ~1.1 ms per render is flagged (React docs: >= 1 ms is worth memoizing)', () => {
  assert.ok(find(diagnose(demoReport()).findings, 'expensive-render', 'Stats'));
});

test('--expensive-ms raises the expensive-render threshold', () => {
  assert.equal(find(diagnose(demoReport(), ['--expensive-ms', '2']).findings, 'expensive-render', 'Stats'), undefined);
});

test('wasted parent render and large list are detected', () => {
  const { findings } = diagnose(demoReport());
  assert.ok(find(findings, 'wasted-parent-render', 'Header'));
  assert.ok(find(findings, 'large-list', 'List'));
});

test('long scripts that only ran during page load are ranked as load-only, with cache-busting query removed', () => {
  const rep = demoReport([], { loafScripts: [{ script: '? @ /src/main.jsx [http://localhost:5173/src/main.jsx?t=1796894619535]', totalMs: 63, count: 1, steps: { load: 1 } }] });
  const f = find(diagnose(rep).findings, 'long-script');
  assert.equal(f.kind, 'load-only');
  assert.doesNotMatch(f.location, /\?t=/);
  assert.equal(f.location, '? @ /src/main.jsx [http://localhost:5173/src/main.jsx]');
});

test('remount with unstable key: same data remounted during interactions -> F12', () => {
  const tag = component({ name: 'Tag', line: 70, owner: 'TagList', instances: 360, renders: 360, selfMs: 6, maxSelfMs: 0.2,
    mountsPerRun: 360, updatesPerRun: 0, interactionMountsPerRun: 330, sameDataRemountsPerRun: 330, typeCount: 1,
    sampleKeys: ['0.6363', '0.118'], stepsPerRun: { load: 30, type: 330 } });
  const f = find(diagnose(demoReport([tag])).findings, 'remount-unstable-key', 'Tag');
  assert.ok(f, 'expected a remount-unstable-key finding');
  assert.equal(f.fix, 'F12');
  assert.match(f.evidence, /0\.6363/);
});

test('remounts of new data (e.g. paging) are not reported as key churn', () => {
  const row = component({ name: 'PageRow', line: 80, owner: 'Pager', instances: 120, renders: 120, mountsPerRun: 120, updatesPerRun: 0,
    interactionMountsPerRun: 100, sameDataRemountsPerRun: 0, typeCount: 1, stepsPerRun: { load: 20, type: 100 } });
  assert.equal(find(diagnose(demoReport([row])).findings, 'remount-unstable-key', 'PageRow'), undefined);
});

test('component defined inside another component: many function identities for one call site -> F13', () => {
  const badge = component({ name: 'Badge', line: 90, owner: 'App', instances: 13, renders: 13, selfMs: 1, mountsPerRun: 13, updatesPerRun: 0,
    interactionMountsPerRun: 12, sameDataRemountsPerRun: 12, typeCount: 13, interactionTypesPerRun: 12, stepsPerRun: { load: 1, type: 12 } });
  const f = find(diagnose(demoReport([badge])).findings, 'component-defined-in-render', 'Badge');
  assert.ok(f);
  assert.equal(f.fix, 'F13');
});

test('switching between a few registry components is not reported as defined-in-render', () => {
  const widget = component({ name: 'Widget', line: 95, owner: 'Dashboard', instances: 20, renders: 20, mountsPerRun: 20, updatesPerRun: 0,
    interactionMountsPerRun: 18, sameDataRemountsPerRun: 0, typeCount: 3, interactionTypesPerRun: 2, stepsPerRun: { load: 2, type: 18 } });
  assert.equal(find(diagnose(demoReport([widget])).findings, 'component-defined-in-render', 'Widget'), undefined);
});

test('cascading update (setState in an effect) -> F14', () => {
  const counter = component({ name: 'MatchCount', line: 60, owner: 'App', instances: 1, renders: 25, selfMs: 2, updatesPerRun: 24,
    reasonsPerRun: { state: 12, 'parent-equal-props': 12 }, cascadeSetsPerRun: 11, cascadeMsPerRun: 4.2,
    stateHooks: { 'hook#0': { perRun: 11, last: 'number 3', steps: { type: 11 } } } });
  const f = find(diagnose(demoReport([counter])).findings, 'cascading-update', 'MatchCount');
  assert.ok(f);
  assert.equal(f.fix, 'F14');
});

test('React Compiler components: actions do not tell the agent to hand-write memoization', () => {
  const comps = demoReport().components.map((c) => (c.name === 'Row' ? { ...c, compiler: true } : c));
  const f = find(diagnose(report({ components: comps })).findings, 'memo-defeated-unstable-props', 'Row');
  assert.match(f.action, /React Compiler/);
});

test('systemic F11 is proposed only when the compiler is not already in use', () => {
  const many = demoReport([
    component({ name: 'A', line: 101, memo: false, updatesPerRun: 50, selfMs: 30, renders: 51, reasonsPerRun: { 'parent-equal-props': 50 } }),
  ]);
  assert.ok(find(diagnose(many).findings, 'systemic-memoization'));
  const compiled = { ...many, components: many.components.map((c) => ({ ...c, compiler: c.name === 'Header' })) };
  assert.equal(find(diagnose(compiled).findings, 'systemic-memoization'), undefined);
});

test('slow interaction maps the dominant phase to F8/F9/F10', () => {
  const rep = demoReport([], { interactions: [{ name: 'keydown', id: 1, run: 0, dur: 180, input: 2, proc: 150, present: 28, target: 'INPUT#q', step: 'type' }] });
  const f = find(diagnose(rep).findings, 'slow-interaction');
  assert.equal(f.fix, 'F8');
});

test('without timings (production build) findings are still produced from counts', () => {
  const rep = demoReport();
  rep.metrics.reactSelfMs = { median: 0, mad: 0, samples: [0, 0, 0, 0, 0] };
  const { findings, stdout } = diagnose(rep);
  assert.ok(find(findings, 'memo-defeated-unstable-props', 'Row'));
  assert.match(stdout, /NO TIMINGS/);
});

// ---------- hook-level findings (F15, F16) ----------
const hook = (over) => ({ i: 0, kind: 'memo', name: null, part: 0, path: [], site: null, via: null, updatesPerRun: 12,
  recomputesPerRun: 0, runsPerRun: 0, unstablePerRun: 0, noDepsPerRun: 0, changesPerRun: 0, equalChangesPerRun: 0,
  unstableDeps: {}, depKinds: {}, last: null, ...over });

test('useMemo recomputed with value-equal deps -> F15 naming the dep, its kind and the call site', () => {
  const stats = component({ name: 'Chart', line: 140, owner: 'App', renders: 13, selfMs: 26, maxSelfMs: 2.4, updatesPerRun: 12,
    hooks: [hook({ name: 'Memo', site: { file: 'src/Chart.jsx', line: 21, mapped: true }, variable: 'points', deps: ['items', 'options'],
      recomputesPerRun: 12, unstablePerRun: 12, unstableDeps: { 1: 12 }, depKinds: { 1: 'object' } })] });
  const f = find(diagnose(demoReport([stats])).findings, 'unstable-hook-deps', 'Chart');
  assert.ok(f, 'expected an unstable-hook-deps finding');
  assert.equal(f.fix, 'F15');
  assert.equal(f.location, 'src/Chart.jsx:21');
  assert.match(f.evidence, /useMemo/);
  assert.match(f.evidence, /`options` \(object\)/);
  assert.ok(f.impactMs >= 20, 'a defeated memo costs the component render time');
});

test('effect re-run by an options object inside a custom hook -> F15 pointing at the hook and its caller', () => {
  const app = component({ name: 'Shell', line: 150, updatesPerRun: 12,
    hooks: [hook({ i: 4, kind: 'effect', name: 'Effect', path: ['WindowWidth'], site: { file: 'src/hooks.js', line: 7, mapped: true },
      via: { file: 'src/Shell.jsx', line: 9, mapped: true }, deps: ['options'], runsPerRun: 12, unstablePerRun: 12,
      unstableDeps: { 0: 12 }, depKinds: { 0: 'object' } })] });
  const f = find(diagnose(demoReport([app])).findings, 'unstable-hook-deps', 'Shell');
  assert.ok(f);
  assert.match(f.evidence, /useEffect inside useWindowWidth/);
  assert.match(f.evidence, /src\/Shell\.jsx:9/);
  assert.match(f.action, /primitive/);
});

test('memo and effect hooks whose deps really change are not reported', () => {
  const ok = component({ name: 'Fine', line: 160, updatesPerRun: 12,
    hooks: [hook({ recomputesPerRun: 12 }), hook({ i: 1, kind: 'effect', runsPerRun: 12 })] });
  assert.equal(find(diagnose(demoReport([ok])).findings, 'unstable-hook-deps', 'Fine'), undefined);
});

test('state set to a new object with equal content -> F16 replaces state-too-high as the root cause', () => {
  const comps = demoReport().components.map((c) => (c.name !== 'App' ? c : {
    ...c, triggersPerRun: 12, triggerRendersPerRun: 4812, triggerMsPerRun: 210,
    hooks: [hook({ kind: 'state', name: 'State', variable: '[pointer, setPointer]', site: { file: 'src/App.jsx', line: 38, mapped: true },
      changesPerRun: 12, equalChangesPerRun: 12, last: 'object{inside}' })],
  }));
  const { findings } = diagnose(report({ components: comps, steps: ['load', 'type'] }));
  assert.equal(findings[0].symptom, 'equal-value-update');
  assert.equal(findings[0].fix, 'F16');
  assert.equal(findings[0].kind, 'root-cause');
  assert.match(findings[0].evidence, /\[pointer, setPointer\]/);
  assert.equal(find(findings, 'state-too-high', 'App'), undefined);
  assert.equal(find(findings, 'memo-defeated-unstable-props', 'Row').alsoFixedBy, findings[0].id);
});

test('state-too-high names the changing hooks by variable and line when hook names are known', () => {
  const comps = demoReport().components.map((c) => (c.name !== 'App' ? c : {
    ...c, hooks: [hook({ kind: 'state', name: 'State', variable: '[query, setQuery]', site: { file: 'src/App.jsx', line: 83, mapped: true }, changesPerRun: 11 })],
  }));
  const f = find(diagnose(report({ components: comps })).findings, 'state-too-high', 'App');
  assert.match(f.evidence, /\[query, setQuery\] \(src\/App\.jsx:83\)/);
});

test('memo defeated by an unstable FUNCTION prop gets a useCallback-specific action', () => {
  const comps = demoReport().components.map((c) => (c.name !== 'List' ? c : { ...c, memo: true, unstablePropKinds: { onSelect: 'function' } }));
  const f = find(diagnose(report({ components: comps })).findings, 'memo-defeated-unstable-props', 'List');
  assert.match(f.causes[0].detail, /onSelect \(function\)/);
  assert.match(f.causes[0].detail, /useCallback/);
});

test('large list counts the rows: a cheap list body rendering 400 rows is still F6 (React 18 dev timings)', () => {
  const comps = demoReport().components.map((c) => (c.name === 'List' ? { ...c, renders: 28, selfMs: 22.6, maxSelfMs: 1.5 }
    : c.name === 'Row' ? { ...c, renders: 11200, selfMs: 36.5 } : c));
  const f = find(diagnose(report({ components: comps })).findings, 'large-list', 'List');
  assert.ok(f, 'expected large-list for List');
  assert.match(f.evidence, /~2\.11ms per render of the list and its rows/);
});

test('a location that could not be source-mapped is marked as a bundle position', () => {
  const stats = component({ name: 'Chart', line: 140, owner: 'App', renders: 13, selfMs: 26, maxSelfMs: 2.4, updatesPerRun: 12,
    hooks: [hook({ name: 'Memo', site: { file: '/assets/index-3f2a.js', line: 9, mapped: false }, deps: null,
      recomputesPerRun: 12, unstablePerRun: 12, unstableDeps: { 1: 12 }, depKinds: { 1: 'object' } })] });
  const f = find(diagnose(demoReport([stats])).findings, 'unstable-hook-deps', 'Chart');
  assert.equal(f.location, '/assets/index-3f2a.js:9 (bundle position)');
  assert.doesNotMatch(f.componentAt, /bundle position/, 'mapped component sites are unchanged');
});

test('without updater tracking (React 17, production) root causes fall back to subtree cost, not 0', () => {
  const base = demoReport();
  for (const c of base.components) Object.assign(c, { triggersPerRun: null, triggerRendersPerRun: null, triggerMsPerRun: null, triggerSteps: {} });
  const f = find(diagnose(base).findings, 'state-too-high', 'App');
  assert.ok(f.impactMs > 0, 'impact must come from the subtree');
  assert.doesNotMatch(f.evidence, /~0ms\/run/);
});

test('several defeated memos in one component share its render cost instead of each claiming it', () => {
  const memo = (i, line) => hook({ i, name: 'Memo', site: { file: 'src/Chart.jsx', line, mapped: true }, deps: ['options'],
    recomputesPerRun: 12, unstablePerRun: 12, unstableDeps: { 0: 12 }, depKinds: { 0: 'object' } });
  const chart = component({ name: 'Chart', line: 140, owner: 'App', renders: 13, selfMs: 26, maxSelfMs: 2.4, updatesPerRun: 12,
    hooks: [memo(0, 21), memo(1, 22)] });
  const f15 = diagnose(demoReport([chart])).findings.filter((f) => f.fix === 'F15' && f.component === 'Chart');
  assert.equal(f15.length, 2);
  assert.ok(f15.reduce((n, f) => n + f.impactMs, 0) <= 26.01, 'together they claim at most the component cost');
});

// ---------- owners are matched by component key, not by name ----------
// Two different components can share a name (two `Item`s in different files, or every
// unnamed component, which is 'Anonymous'). `ownerKeys` says which one created an element.
function twoItems(withKeys) {
  const owned = (key) => (withKeys ? { ownerKeys: [key] } : {});
  const state = { reasonsPerRun: { state: 11 }, stateHooks: { 'hook#0': { perRun: 11, last: 'string "a"', steps: { type: 11 } } } };
  return report({
    steps: ['load', 'type'],
    components: [
      component({ name: 'Cell', line: 40, owner: 'Item', ...owned('Item|src/App.jsx:5'), instances: 30, renders: 360, selfMs: 60, maxSelfMs: 0.4,
        mountsPerRun: 30, updatesPerRun: 330, reasonsPerRun: { 'parent-equal-props': 330 }, stepsPerRun: { load: 30, type: 330 } }),
      component({ name: 'Item', line: 5, owner: 'App', ...owned('App|src/App.jsx:1'), renders: 12, selfMs: 2, updatesPerRun: 11, ...state }),
      component({ name: 'Item', line: 9, owner: 'App', ...owned('App|src/App.jsx:1'), renders: 12, selfMs: 2, updatesPerRun: 11, ...state }),
      component({ name: 'App', line: 1, owner: null, ...(withKeys ? { ownerKeys: [] } : {}), renders: 1, selfMs: 1, mountsPerRun: 1, updatesPerRun: 0, stepsPerRun: { load: 1 } }),
    ],
  });
}

test('two components with the same name do not share a subtree: only the real owner is a root cause', () => {
  const roots = diagnose(twoItems(true)).findings.filter((f) => f.symptom === 'state-too-high');
  assert.equal(roots.length, 1, roots.map((f) => f.location).join(', '));
  assert.equal(roots[0].location, 'src/App.jsx:5');
});

test('reports without ownerKeys still build the tree by owner name', () => {
  const roots = diagnose(twoItems(false)).findings.filter((f) => f.symptom === 'state-too-high');
  assert.equal(roots.length, 2);
});

test('a large list is charged to the component that creates the rows, not to a namesake', () => {
  const rep = report({
    steps: ['load', 'type'],
    components: [
      component({ name: 'Row', line: 30, owner: 'List', ownerKeys: ['List|src/App.jsx:20'], instances: 400, renders: 4800, selfMs: 120, maxSelfMs: 3,
        mountsPerRun: 400, updatesPerRun: 4400, reasonsPerRun: { props: 4400 }, stepsPerRun: { load: 400, type: 4400 } }),
      component({ name: 'List', line: 20, owner: 'App', ownerKeys: ['App|src/App.jsx:1'], renders: 12, selfMs: 12, maxSelfMs: 2, updatesPerRun: 11, reasonsPerRun: { props: 11 } }),
      component({ name: 'List', line: 25, owner: 'App', ownerKeys: ['App|src/App.jsx:1'], renders: 12, selfMs: 12, maxSelfMs: 2, updatesPerRun: 11, reasonsPerRun: { props: 11 } }),
      component({ name: 'App', line: 1, owner: null, ownerKeys: [], renders: 12, selfMs: 1, updatesPerRun: 11, reasonsPerRun: { props: 11 } }),
    ],
  });
  const lists = diagnose(rep).findings.filter((f) => f.symptom === 'large-list' && f.component === 'List');
  assert.deepEqual(lists.map((f) => f.location), ['src/App.jsx:20']);
});

// ---------- defects found on a real app (shadcn-admin: TanStack Router/Table, Radix) ----------
const stateChange = (n = 30) => ({ reasonsPerRun: { state: n }, stateHooks: { 'hook#0': { perRun: n, last: 'object{a}', steps: { type: n } } } });
const bigChild = (owner, line, over = {}) => component({ name: 'Leaf', line, owner: owner.name, ownerKeys: [owner.key], instances: 40, renders: 1240,
  selfMs: 200, mountsPerRun: 40, updatesPerRun: 1200, reasonsPerRun: { props: 1200 }, stepsPerRun: { load: 40, type: 1200 }, ...over });
// React reported updaters in this report: a component that scheduled commits has trigger numbers.
const trigger = (commits, ms, renders) => ({ triggersPerRun: commits, triggerMsPerRun: ms, triggerRendersPerRun: renders, triggerSteps: commits ? { type: commits } : {} });

test('a component that scheduled no commit is not a root cause when React reports who did', () => {
  // Its "state" (a store it reads) changed because something else rendered it. The old fallback
  // charged it with every update below it and 170 of 240 findings deferred to it.
  const router = component({ name: 'MatchInner', line: 5, owner: null, ownerKeys: [], updatesPerRun: 30, ...stateChange(), ...trigger(0, 0, 0) });
  const real = component({ name: 'Table', line: 9, owner: null, ownerKeys: [], updatesPerRun: 30, ...stateChange(), ...trigger(30, 400, 1200) });
  const { findings } = diagnose(report({ steps: ['load', 'type'], components: [router, bigChild(router, 20), real, bigChild(real, 30)] }));
  const roots = findings.filter((f) => f.kind === 'root-cause');
  assert.deepEqual(roots.map((f) => f.component), ['Table']);
  assert.equal(roots[0].impactMs, 400);
});

test('a component whose updates are costly elsewhere is a root cause even with nothing below it', () => {
  // A store owner: what it re-renders are subscribers all over the tree, not its own children.
  const owner = component({ name: 'Transitioner', line: 5, owner: null, ownerKeys: [], updatesPerRun: 36, ...stateChange(36), ...trigger(36, 320, 2800) });
  const f = diagnose(report({ steps: ['load', 'type'], components: [owner] })).findings.find((x) => x.kind === 'root-cause');
  assert.ok(f, 'expected a root cause');
  assert.equal(f.component, 'Transitioner');
  assert.equal(f.impactMs, 320);
});

test('without updater tracking (React 17, production) the subtree estimate is still used', () => {
  const owner = component({ name: 'Page', line: 5, owner: null, ownerKeys: [], updatesPerRun: 30, ...stateChange() });
  const { findings } = diagnose(report({ steps: ['load', 'type'], components: [owner, bigChild(owner, 20)] }));
  assert.equal(findings[0].symptom, 'state-too-high');
  assert.equal(findings[0].component, 'Page');
});

test('a store subscription is named by the hook the app calls, and is not told to move state down', () => {
  const nav = component({ name: 'NavGroup', line: 29, owner: null, ownerKeys: [], updatesPerRun: 12, ...stateChange(12), ...trigger(12, 100, 1000),
    hooks: [{ i: 0, kind: 'store', name: 'SyncExternalStore', part: 0, path: ['Location', 'RouterState', 'Store'], changesPerRun: 12, equalChangesPerRun: 0,
      site: { file: 'node_modules/use-sync-external-store/with-selector.js', line: 82 }, via: { file: 'src/nav-group.tsx', line: 38 } }] });
  const f = diagnose(report({ steps: ['load', 'type'], components: [nav, bigChild(nav, 40)] })).findings[0];
  assert.equal(f.kind, 'root-cause');
  assert.match(f.evidence, /useLocation\(\) \(src\/nav-group\.tsx:38\)/);
  assert.doesNotMatch(f.evidence, /with-selector/);
  assert.match(f.action, /store/i);
  assert.match(f.action, /select|narrow/i);
  assert.doesNotMatch(f.action, /colocate/);
});

test('list size is how many render together, not every instance that was ever mounted', () => {
  const table = component({ name: 'Table', line: 9, owner: null, ownerKeys: [], renders: 12, selfMs: 24, updatesPerRun: 11, reasonsPerRun: { props: 11 } });
  // 10 rows on screen, replaced nine times by filtering: 92 instances, never more than 10 at once.
  const paged = bigChild(table, 20, { name: 'Cell', instances: 92, maxPerCommit: 10 });
  assert.equal(find(diagnose(report({ steps: ['load', 'type'], components: [table, paged] })).findings, 'large-list'), undefined);
  const long = bigChild(table, 20, { name: 'Cell', instances: 400, maxPerCommit: 400 });
  const f = find(diagnose(report({ steps: ['load', 'type'], components: [table, long] })).findings, 'large-list', 'Table');
  assert.match(f.evidence, /400 × Cell/);
});

test('findings inside library code rank after app findings of the same kind and say so', () => {
  const wasted = { memo: false, renders: 51, updatesPerRun: 50, reasonsPerRun: { 'parent-equal-props': 50 } };
  const app = component({ name: 'Toolbar', line: 12, selfMs: 10, ...wasted });
  const lib = component({ name: 'Primitive.div', line: 71, selfMs: 80, ...wasted,
    site: { file: 'node_modules/@radix-ui/react-primitive/dist/index.mjs', line: 71, col: 3, mapped: true, lib: true } });
  const fs = diagnose(report({ steps: ['load', 'type'], components: [lib, app] })).findings.filter((f) => f.symptom === 'wasted-parent-render');
  assert.deepEqual(fs.map((f) => f.component), ['Toolbar', 'Primitive.div']);
  assert.equal(fs[1].thirdParty, true);
  assert.equal(fs[0].thirdParty, undefined);
  assert.match(fs[1].action, /library/);
});

test('a root cause that only acts during page load is load-only', () => {
  const drawer = component({ name: 'Drawer', line: 5, owner: null, ownerKeys: [], updatesPerRun: 1, stepsPerRun: { load: 2 },
    reasonsPerRun: { state: 1 }, stateHooks: { 'hook#0': { perRun: 1, last: 'boolean false', steps: { load: 1 } } }, ...trigger(1, 8, 30) });
  const f = diagnose(report({ steps: ['load', 'type'], components: [drawer] })).findings.find((x) => x.component === 'Drawer');
  assert.equal(f.kind, 'load-only');
});

test('a wasted render warns that identical props do not prove identical output', () => {
  const f = find(diagnose(demoReport()).findings, 'wasted-parent-render', 'Header');
  assert.match(f.evidence, /mutable|not a prop/i);
});

test('third-party root causes (MUI/Blueprint defined in node_modules/.pnpm) are marked thirdParty, shortened, and ranked after app findings', () => {
  const pnpmMui = '../../../../node_modules/.pnpm/@mui+material@5.15.14_react@18.3.1/node_modules/@mui/material/ButtonBase/ButtonBase.js';
  const pnpmBp = '../../../../node_modules/.pnpm/@blueprintjs+core@5.0.0_react@18.3.1/node_modules/@blueprintjs/core/lib/esm/tooltip.js';
  const muiButton = component({
    name: 'ButtonBase', site: null, owner: 'Toolbar', definedAt: { file: pnpmMui, line: 88 },
    updatesPerRun: 25, ...stateChange(25), ...trigger(25, 300, 1500),
    hooks: [{ i: 0, kind: 'state', name: 'State', variable: '[focusVisible, setFocusVisible]', path: [],
      site: { file: pnpmMui, line: 112, mapped: true }, changesPerRun: 25, equalChangesPerRun: 0 }],
  });
  const bpTooltip = component({
    name: 'Tooltip', site: { file: 'src/Toolbar.tsx', line: 42, col: 1, mapped: true }, owner: 'Toolbar', definedAt: { file: pnpmBp, line: 40 },
    updatesPerRun: 20, ...stateChange(20), ...trigger(20, 250, 1200),
  });
  const appRoot = component({
    name: 'BuilderCanvas', line: 15, file: 'src/BuilderCanvas.tsx', owner: null, ownerKeys: [],
    updatesPerRun: 15, ...stateChange(15), ...trigger(15, 80, 400),
  });
  const appAvoid = component({
    name: 'SidebarRow', line: 30, file: 'src/Sidebar.tsx', owner: 'Sidebar', memo: false,
    renders: 41, updatesPerRun: 40, selfMs: 12, reasonsPerRun: { 'parent-equal-props': 40 },
  });
  const { findings, stdout } = diagnose(report({ steps: ['load', 'edit'], components: [muiButton, bpTooltip, appRoot, appAvoid] }));
  const names = findings.map((f) => f.component);
  assert.equal(names[0], 'BuilderCanvas', 'app root-cause must rank first');
  assert.equal(names[1], 'SidebarRow', 'app avoidable-renders must rank before third-party root causes');
  const muiF = findings.find((f) => f.component === 'ButtonBase');
  const bpF = findings.find((f) => f.component === 'Tooltip');
  assert.equal(muiF.thirdParty, true);
  assert.equal(bpF.thirdParty, true);
  assert.match(muiF.action, /Inside library code: do not edit node_modules/);
  assert.match(bpF.action, /Inside library code: do not edit node_modules.*src\/Toolbar\.tsx:42/);
  assert.doesNotMatch(stdout, /\.pnpm/, 'pnpm virtual store prefixes must be shortened');
  assert.match(muiF.definedAt, /^node_modules\/@mui\/material\/ButtonBase\/ButtonBase\.js:88$/);
  assert.match(stdout, /\[third-party — not directly editable in app code\]/);
});

test('--app-only hides third-party findings from stdout while keeping all findings in findings.json', () => {
  const pnpmMui = '../../../../node_modules/.pnpm/@mui+material@5.15.14/node_modules/@mui/material/Popper.js';
  const popper = component({ name: 'Popper', site: null, definedAt: { file: pnpmMui, line: 10 }, updatesPerRun: 20, ...stateChange(20), ...trigger(20, 200, 900) });
  const app = component({ name: 'Canvas', line: 10, file: 'src/Canvas.tsx', updatesPerRun: 10, ...stateChange(10), ...trigger(10, 50, 200) });
  const { findings, stdout } = diagnose(report({ steps: ['load', 'edit'], components: [popper, app] }), ['--app-only']);
  assert.equal(findings.filter((f) => f.thirdParty).length, 1);
  assert.match(stdout, /Canvas/);
  assert.doesNotMatch(stdout, /Popper/);
});

test('unstable props passed by app code to a memoized library component remain an app finding', () => {
  const pnpmMui = '../../../../node_modules/.pnpm/@mui+material@5.15.14/node_modules/@mui/material/Button.js';
  const btn = component({
    name: 'MuiButton', line: 42, file: 'src/Toolbar.tsx', owner: 'Toolbar', memo: true,
    definedAt: { file: pnpmMui, line: 20 }, instances: 10, renders: 110, updatesPerRun: 100, selfMs: 15,
    reasonsPerRun: { 'unstable-props': 100 }, unstableProps: { onClick: 100 }, unstablePropKinds: { onClick: 'function' },
  });
  const f = find(diagnose(report({ steps: ['load', 'edit'], components: [btn] })).findings, 'memo-defeated-unstable-props', 'MuiButton');
  assert.ok(f);
  assert.equal(f.thirdParty, undefined, 'fixing inline props at src/Toolbar.tsx:42 is in app code');
});

test('writing output into a .render-doctor directory creates a self-ignoring .gitignore', async () => {
  const { existsSync } = await import('node:fs');
  const dir = tmp();
  const rp = join(dir, '.render-doctor');
  const input = writeJson(dir, 'report.json', demoReport());
  const out = join(rp, 'findings.json');
  const r = runScript('diagnose.mjs', [input, '--out', out]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(existsSync(join(rp, '.gitignore')), true);
  assert.match(readFileSync(join(rp, '.gitignore'), 'utf8'), /^\*$/m);
});

test('state-too-high caps hook list in evidence to 5 hooks while preserving full stateHooks', () => {
  const stateHooks = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`hook#${i}`, { perRun: 10 - i, last: `number ${i}`, steps: { edit: 10 - i } }]));
  const big = component({ name: 'BigForm', line: 5, owner: null, ownerKeys: [], updatesPerRun: 50, reasonsPerRun: { state: 50 }, stateHooks, ...trigger(50, 120, 600) });
  const f = find(diagnose(report({ steps: ['load', 'edit'], components: [big] })).findings, 'state-too-high', 'BigForm');
  assert.match(f.evidence, /\(\+3 more in findings\.json\)/);
  assert.equal(Object.keys(f.stateHooks).length, 8);
});

test('framework-internal Transition/TransitionGroup with no site/def are marked thirdParty, while app Transition is kept', () => {
  const libTrans = component({ name: 'Transition', site: null, definedAt: null, updatesPerRun: 20, ...stateChange(20), ...trigger(20, 150, 800) });
  const libGroup = component({ name: 'TransitionGroup', site: null, definedAt: null, updatesPerRun: 20, ...stateChange(20), ...trigger(20, 140, 700) });
  const appTrans = component({ name: 'Transition', site: { file: 'src/Transition.tsx', line: 10, col: 1, mapped: true }, updatesPerRun: 10, ...stateChange(10), ...trigger(10, 40, 200) });
  const { findings, stdout } = diagnose(report({ steps: ['load', 'edit'], components: [libTrans, libGroup, appTrans] }));
  assert.equal(findings[0].location, 'src/Transition.tsx:10', 'app Transition must rank first');
  assert.equal(findings[0].thirdParty, undefined);
  assert.equal(findings[1].thirdParty, true);
  assert.equal(findings[2].thirdParty, true);
  assert.match(stdout, /\[third-party — not directly editable in app code\]/);
  assert.match(findings[1].action, /not directly actionable in app code/);
});

test('--compact prints a 1-line table, ownerHint populates unsited components, and long-script shortens pnpm paths', () => {
  const owner = component({ name: 'Sidebar', site: { file: 'src/Sidebar.tsx', line: 12, col: 1, mapped: true }, renders: 10, updatesPerRun: 9, selfMs: 1 });
  const unsited = component({ name: 'PanelItem', site: null, definedAt: null, owner: 'Sidebar', ownerKeys: [owner.key], renders: 40, updatesPerRun: 39, selfMs: 14, reasonsPerRun: { 'parent-equal-props': 39 } });
  const rep = report({
    steps: ['load', 'edit'],
    components: [owner, unsited],
    loafScripts: [{ script: 'fn @ /@fs/repo/node_modules/.pnpm/@mui+material@5.18.0_react@18.3.1/node_modules/@mui/material/index.js [http://localhost:3000/@fs/repo/node_modules/.pnpm/@mui+material@5.18.0_react@18.3.1/node_modules/@mui/material/index.js?v=123]', totalMs: 90, count: 2, steps: { edit: 2 } }],
  });
  const { findings, stdout } = diagnose(rep, ['--compact']);
  const panelF = findings.find((f) => f.component === 'PanelItem');
  assert.equal(panelF.ownerHint, 'Sidebar @ src/Sidebar.tsx:12');
  const scriptF = findings.find((f) => f.symptom === 'long-script');
  assert.doesNotMatch(scriptF.location, /\.pnpm/);
  assert.match(stdout, /ID\s+KIND\s+FIX\s+MS\/RUN/);
  assert.match(stdout, /via Sidebar @ src\/Sidebar\.tsx:12/);
});

test('shared workspace packages (e.g. packages/craftkit) are classified as shared-package, ranked after app and before third-party', () => {
  const appComp = component({
    name: 'BuilderCanvas', site: { file: 'packages/apps/product/src/BuilderCanvas.tsx', line: 10, col: 1, mapped: true },
    renders: 30, updatesPerRun: 29, selfMs: 8, reasonsPerRun: { 'parent-equal-props': 29 },
  });
  const sharedComp = component({
    name: 'Field', site: { file: 'packages/craftkit/src/Form/FieldV2/SelectField/index.jsx', line: 28, col: 1, mapped: true },
    renders: 60, updatesPerRun: 59, selfMs: 40, reasonsPerRun: { 'parent-equal-props': 59 },
  });
  const libComp = component({
    name: 'ButtonBase', site: null, definedAt: { file: 'node_modules/@mui/material/ButtonBase.js', line: 10 },
    renders: 80, updatesPerRun: 79, selfMs: 90, reasonsPerRun: { 'parent-equal-props': 79 },
  });
  const rep = report({ steps: ['load', 'edit'], components: [libComp, sharedComp, appComp] });
  const { findings, stdout } = diagnose(rep, ['--compact']);
  const compFindings = findings.filter((f) => f.symptom === 'wasted-parent-render');
  assert.deepEqual(compFindings.map((f) => [f.component, f.scope]), [
    ['BuilderCanvas', 'app'],
    ['Field', 'shared-package'],
    ['ButtonBase', 'third-party'],
  ]);
  assert.equal(compFindings[1].package, 'packages/craftkit');
  assert.match(compFindings[1].action, /shared workspace package packages\/craftkit/);
  assert.match(stdout, /shared-package/);
  const appOnly = diagnose(rep, ['--app-only']).stdout;
  assert.match(appOnly, /BuilderCanvas/);
  assert.doesNotMatch(appOnly, /Field/);
  assert.doesNotMatch(appOnly, /ButtonBase/);
});

test('unsited component walks up ancestor chain for ownerHint and notes src-lookup method', () => {
  const topOwner = component({ name: 'BuilderPage', site: null, definedAt: { file: 'src/BuilderPage.tsx', line: 14, method: 'src-lookup' }, renders: 5, updatesPerRun: 4, selfMs: 1 });
  const mid = component({ name: 'InnerWrapper', site: null, definedAt: null, owner: 'BuilderPage', ownerKeys: [topOwner.key], renders: 5, updatesPerRun: 4, selfMs: 1 });
  const leaf = component({ name: 'Badge', site: null, definedAt: null, owner: 'InnerWrapper', ownerKeys: [mid.key], renders: 30, updatesPerRun: 29, selfMs: 10, reasonsPerRun: { 'parent-equal-props': 29 } });
  const { findings } = diagnose(report({ steps: ['load', 'edit'], components: [topOwner, mid, leaf] }));
  const badgeF = findings.find((f) => f.component === 'Badge');
  assert.equal(badgeF.ownerHint, 'BuilderPage @ src/BuilderPage.tsx:14 (via src lookup)');
});

test('an element created by a compiled component re-renders for unstable props: reported as F1 without hand-written memo advice', () => {
  // Measured on a Next.js app with React Compiler: the cause was recorded and never reported.
  const owner = component({ name: 'Users', line: 25, owner: null, ownerKeys: [], compiler: true, renders: 22, selfMs: 40, updatesPerRun: 21, reasonsPerRun: { state: 21 } });
  const select = component({ name: 'Select', line: 114, owner: 'Users', ownerKeys: [owner.key], memo: false, renders: 22, selfMs: 30, updatesPerRun: 21,
    reasonsPerRun: { 'unstable-props': 21 }, unstableProps: { onValueChange: 21 }, unstablePropKinds: { onValueChange: 'function' } });
  const f = find(diagnose(report({ steps: ['load', 'type'], components: [owner, select] })).findings, 'memo-defeated-unstable-props', 'Select');
  assert.ok(f, 'expected an F1 finding');
  assert.match(f.evidence, /onValueChange \(function\)/);
  assert.match(f.evidence, /React Compiler in Users cannot reuse this element/);
  assert.match(f.evidence, /Do NOT add useMemo/);
  // Without a compiled owner a non-memo component with unstable props is not a defeated memo.
  const plain = { ...owner, compiler: false };
  assert.equal(find(diagnose(report({ steps: ['load', 'type'], components: [plain, select] })).findings, 'memo-defeated-unstable-props', 'Select'), undefined);
});

test('React\'s scheduler is not reported as a non-React long script, whatever the bundler calls its chunk', () => {
  const rep = demoReport([], { loafScripts: [{ script: 'performWorkUntilDeadline @ /_next/static/chunks/node_modules_next_dist_compiled_0b8pxyeiy7d15._.js []', totalMs: 734.9, count: 9, steps: { type: 9 } }] });
  assert.equal(find(diagnose(rep).findings, 'long-script'), undefined);
});

// ---------- a root cause must have wasted something ----------
test('state whose updates re-render only what needed to is not a root cause (typing into a search box)', () => {
  // Measured on apps written to the authoring rules: the search input, the count and the list
  // were reported as root causes although not one render in their commits was avoidable.
  const input = component({ name: 'SearchInput', line: 5, owner: null, ownerKeys: [], updatesPerRun: 12, ...stateChange(12), ...trigger(12, 9.7, 47), triggerAvoidablePerRun: 0, triggerAvoidableMsPerRun: 0 });
  const { findings } = diagnose(report({ steps: ['load', 'type'], components: [input, bigChild(input, 20)] }));
  assert.equal(findings.some((f) => f.kind === 'root-cause'), false);
});

test('a root cause is charged with what its commits wasted, and the evidence says how much', () => {
  const app = component({ name: 'App', line: 3, owner: null, ownerKeys: [], updatesPerRun: 12, ...stateChange(12), ...trigger(12, 250, 5028), triggerAvoidablePerRun: 4990, triggerAvoidableMsPerRun: 236 });
  const f = diagnose(report({ steps: ['load', 'type'], components: [app, bigChild(app, 20)] })).findings.find((x) => x.kind === 'root-cause');
  assert.equal(f.component, 'App');
  assert.equal(f.impactMs, 236);
  assert.match(f.evidence, /rendering 5028 components and costing ~250ms\/run; 4990 of those renders \(~236ms\) produced the same output again/);
});

test('a few wasted renders do not make a root cause; reports without the count keep the old rule', () => {
  const few = component({ name: 'Panel', line: 3, owner: null, ownerKeys: [], updatesPerRun: 30, ...stateChange(), ...trigger(30, 40, 300), triggerAvoidablePerRun: 4, triggerAvoidableMsPerRun: 1 });
  assert.equal(diagnose(report({ steps: ['load', 'type'], components: [few] })).findings.some((f) => f.kind === 'root-cause'), false);
  const old = component({ name: 'Panel', line: 3, owner: null, ownerKeys: [], updatesPerRun: 30, ...stateChange(), ...trigger(30, 40, 300) });
  assert.equal(diagnose(report({ steps: ['load', 'type'], components: [old] })).findings.some((f) => f.kind === 'root-cause'), true);
});

test('a click that only waited for the next keystroke is not the slow interaction: the keystroke that ran is', () => {
  // Measured: "click ... took 504ms (processing 0.1 / presentation 495.9)" -> F9, while a keypress in the same step processed for 580 ms.
  const rep = demoReport([], { interactions: [
    { name: 'click', id: 1, run: 0, dur: 640, input: 7, proc: 0.9, present: 632.1, target: 'INPUT', step: 'type' },
    { name: 'keypress', id: 2, run: 0, dur: 632, input: 2, proc: 580.6, present: 49.4, target: 'INPUT', step: 'type' },
    { name: 'keydown', id: 3, run: 0, dur: 200, input: 2, proc: 190, present: 8, target: 'INPUT', step: 'type' },
  ] });
  const f = find(diagnose(rep).findings, 'slow-interaction');
  assert.equal(f.fix, 'F8');
  assert.match(f.evidence, /keypress on INPUT during "type" took 632ms \(input 2 \/ processing 580\.6/);
});

test('a slow interaction that really is presentation stays F9', () => {
  const rep = demoReport([], { interactions: [{ name: 'click', id: 1, run: 0, dur: 300, input: 4, proc: 20, present: 276, target: 'BUTTON', step: 'type' }] });
  assert.equal(find(diagnose(rep).findings, 'slow-interaction').fix, 'F9');
});

test('with --profile data, the slowest interaction is followed by the CPU profile of its step', () => {
  const summary = (fn) => ({ cpuMs: 400, measurementMs: 12,
    categories: [{ category: 'app', label: 'your code', ms: 300, pct: 75 }, { category: 'react', label: 'React (rendering and committing)', ms: 100, pct: 25 }],
    functions: [{ name: fn, category: 'app', pkg: null, location: 'src/List.jsx:9', selfMs: 280, totalMs: 300, pct: 70, via: null }],
    app: [{ name: fn, category: 'app', location: 'src/List.jsx:9', selfMs: 280, totalMs: 300 }], packages: [] });
  const rep = demoReport([], { interactions: [{ name: 'keydown', id: 1, run: 0, dur: 456, input: 2, proc: 428, present: 26, target: 'INPUT#q', step: 'type' }] });
  rep.cpuProfile = { cpu: 4, samplingUs: 200, frames: 50, unmappedFrames: 0, steps: { load: summary('bootstrap'), type: summary('filterRows') } };
  rep.cpuProfile.steps.load.cpuMs = 900; // heavier, but not the step of the slowest interaction
  const r = diagnose(rep);
  assert.match(r.stdout, /SLOWEST INTERACTION[^\n]*\nCPU PROFILE — step "type": 400 ms of main-thread time in one extra run at cpu 4x/);
  assert.match(r.stdout, / 1\. filterRows  280 ms self \(70%\), 300 ms total  src\/List\.jsx:9/);
  assert.match(r.stdout, /other profiled steps: load — diagnose\.mjs --step <name>/);
  assert.match(find(r.findings, 'slow-interaction').action, /the CPU PROFILE below names the functions/);
  const out = JSON.parse(readFileSync(join(dirname(r.stdout.match(/Findings → (\S+)/)[1]), 'findings.json'), 'utf8'));
  assert.equal(out.cpuProfile.step, 'type');
  // --step picks that step's profile (the step needs per-step render data to be chosen).
  const b = { mounts: 1, updates: 0, selfMs: 0.1, reasons: {}, why: { mount: 1 }, whyMs: {}, unstableProps: {}, changedProps: {}, contexts: {}, unstableContexts: {} };
  const stepped = { ...rep, components: rep.components.map((c) => ({ ...c, byStep: { load: b, type: b } })) };
  assert.match(diagnose(stepped, ['--step', 'load']).stdout, /CPU PROFILE — step "load": 900 ms/);
  // Without --profile data the finding says how to get one.
  delete rep.cpuProfile;
  assert.match(find(diagnose(rep).findings, 'slow-interaction').action, /measure with --profile to see which functions/);
});
