---
name: write-fast-react
description: Writes and reviews React code that renders efficiently from the first draft. It applies a ranked, React-Compiler-aware rule set (component identity, state placement, derived state, keys, equal-value updates, context, stable references, hook dependencies, lists, transitions, store selectors), runs the project's React Hooks lint on the result, and reviews diffs against a checklist. Use when writing, generating or refactoring React or Next.js components, custom hooks, context providers or store subscriptions, or when reviewing a React diff for render performance before it ships. For an app that is already slow, or to prove a speedup, use fix-rerenders, which measures in a real browser.
license: MIT
compatibility: Node 20+ for the optional checks. Applies to React 17–19, with or without React Compiler.
metadata:
  version: "1.5.0"
---

# Writing performant React

Most React slowness is designed in, not coded in: where state lives, what identity a
component or value has, and which renders a change triggers. This skill makes those decisions
right while the code is written, so there is nothing to profile later.

Two kinds of rules, treated differently:

- **Structural rules (1–6)** cost nothing and make code simpler. Apply them always (the one
  memoization step inside rule 6, memoizing a Provider value, is the compiler's job when it is on).
- **Memoization rules (7–9)** trade memory and complexity for skipped work. Apply them only
  where a consumer depends on reference identity (a `memo` child, an effect or memo dependency,
  a context value) or where the work is measured at ≥ 1 ms. **With React Compiler enabled, do
  not add `memo`, `useMemo` or `useCallback` by default**: write compiler-friendly code instead.
  Keep existing ones (removing them can change the compiled output), and add one only as an escape
  hatch for exact identity control, such as a value an effect depends on.

`SCRIPTS` below is the `scripts/` folder of the sibling `fix-rerenders` skill:
`${CLAUDE_SKILL_DIR}/../fix-rerenders/scripts` in Claude Code, otherwise
`skills/fix-rerenders/scripts` in this plugin. Write the absolute path into every command.

## Before writing

1. Know the project: `node "$SCRIPTS/detect-env.mjs"` reports the React version, framework and
   whether React Compiler is enabled. React 19.2+ has `useEffectEvent`; 18+ has
   `useDeferredValue`, `startTransition` and `useSyncExternalStore`.
2. Name the **hot updates** of the feature: what changes often (each keystroke, pointer move,
   scroll, timer tick, socket message) and what renders when it does. Design so a hot update
   re-renders only the components that show it.

## The rules, by impact

Each rule names the runtime finding (F-id in fix-rerenders) that catches its violation.
Code for every rule is in [references/rules.md](references/rules.md).

| # | Rule | Violation costs | Caught as |
|---|---|---|---|
| 1 | Define components at module scope. Never declare a component, or call `memo()`, `lazy()` or an HOC, inside render. | Remount of the subtree on every render: state, DOM and effects thrown away | F13 |
| 2 | Keep state in the lowest component that needs it. Pass expensive subtrees as `children`, so the state owner re-renders without them. | Every update re-renders the whole tree below the owner | F7 |
| 3 | Derive, don't sync. Compute values from props and state during render. No `useState` + `useEffect` that mirrors them; reset with `key`; put event logic in handlers. | An extra render pass per change, and a frame of stale UI | F14 |
| 4 | Keys come from data identity (`item.id`). Never `Math.random()`, `Date.now()` or a fresh `uuid()` in render; no index keys for lists that reorder, insert or filter. | Remount of every row, every render | F12 |
| 5 | Update state only when it changes. Store primitives for high-frequency events (`inside: true` as a boolean, not `{ inside: true }`), or return `prev` from the updater when equal. | A full render for nothing, at event frequency | F16 |
| 6 | Split context by update frequency. Memoize the Provider value; put setters or dispatch in their own context; use CSS variables for purely visual values like theme colors. | Every consumer re-renders on every change | F2, F3 |
| 7 | Keep references stable only where identity matters: module constants for static objects and arrays, `useCallback` for callbacks passed to `memo` children, the state setter itself instead of a wrapper. Never memoize primitives. | A defeated `memo`: the child renders anyway | F1, F4 |
| 8 | Hook dependencies are primitives or stable references. Create objects and functions inside the effect; in custom hooks, destructure options and depend on the fields; for a callback called only inside an effect that must read the latest props or state, use `useEffectEvent` (React 19.2+; never pass it as a prop or list it in deps). | Memos recompute and effects re-subscribe every render | F15 |
| 9 | Memoize expensive work with its real dependencies (only when ≥ 1 ms); hoist pure constants to module scope; use lazy initial state `useState(() => build())`. | The cost of the body on every render | F5 |
| 10 | Window long lists (a few hundred rows or more): render only the visible rows, with a virtualization library or, when none may be added, by hand with a fixed row height (code in rules.md). CSS `content-visibility: auto` is not a substitute: every row is still mounted and rendered, on every filter or sort. | Render, layout and memory that scale with the row count | F6 |
| 11 | Mark heavy non-urgent updates as transitions (`useDeferredValue` for a filtered list driven by typed text, with the heavy child wrapped in `memo` or compiled, otherwise it gains nothing; `startTransition` for tab switches). | Input lag (INP) while a big tree renders | F8 |
| 12 | Store subscriptions select the smallest value: primitives, a memoized selector (`createSelector`), or a shallow-equal one (`useShallow`, `useSelector(fn, shallowEqual)`); `getSnapshot` returns a cached value and `subscribe` is stable. | Every store change re-renders every subscriber; in zustand v5 a new object per call can loop | F16, F3 |
| 13 | Every effect cleans up: listeners, timers, observers, subscriptions, `AbortController` for fetches. | Leaks and duplicate handlers that grow with use | — |

### With React Compiler enabled

The compiler memoizes components, values and callbacks automatically, so rules 7–9 (and the
Provider-value part of rule 6) are its job. Your job is to keep code inside the Rules of React, or
the compiler skips the component:

- Render is pure: no mutation of props, state or values created in a previous render; no
  `Math.random()`/`Date.now()` for output; no reading or writing `ref.current` during render.
- Rules 1–6 and 10–13 still apply: the compiler cannot move state, fix keys, remove a sync
  effect, or stop equal-value updates.
- Keep the React Hooks lint clean (`react-hooks/*`, including its compiler rules): a violation
  there means that component is not compiled.

## Writing workflow

1. Sketch the component tree and mark the hot updates. Place each piece of state (rule 2) and
   decide what is derived (rule 3) before writing JSX.
2. Write the code applying rules 1–6, 10–13. Add rule 7–9 memoization only where the table says
   identity matters or work is expensive (with the compiler on, only as an identity escape hatch).
3. Run the project's React Hooks lint on the files you touched:
   ```bash
   node "$SCRIPTS/static-check.mjs" <changed files...> --cwd <project root>
   ```
   Fix every `exhaustive-deps`, `set-state-in-effect`, `static-components`, `purity` and `refs`
   report. Do not silence `exhaustive-deps` by removing a dependency the code reads; make the
   dependency stable instead (rule 8).
4. Review the diff with the checklist below.
5. If the code sits on a hot path and the app can run, prove it: hand over to **fix-rerenders**
   (measure a scenario that exercises the hot update; expect no F-findings on the new code).

## Review checklist

Answer each for the diff. Any "yes" needs a fix or a written reason.

- [ ] A function component, `memo()`, `lazy()` or HOC is created inside another component's body (1)
- [ ] State that changes often lives above components that do not use it (2)
- [ ] `useEffect` sets state from props/state, or `useState` copies a prop (3)
- [ ] A `key` is random, time-based, or an index in a list that can reorder or filter (4)
- [ ] An event handler for move/scroll/resize/input sets a new object or array each time (5)
- [ ] A Provider `value` is an inline object/array/function; one context mixes fast and slow values (6)
- [ ] A `memo` child receives an inline object, array, function or JSX prop (7)
- [ ] A `useEffect`/`useMemo`/`useCallback` dependency is an object or function created in render (8)
- [ ] New hand-written memoization while React Compiler is enabled (other than an identity escape hatch), or on cheap primitives (7–9)
- [ ] A list can grow past a few hundred rows and all of them are rendered (`content-visibility` alone does not count) (10)
- [ ] A keystroke drives a heavy re-render without `useDeferredValue`/`startTransition` (11)
- [ ] A store hook selects the whole store or returns a new object without shallow equality (12)
- [ ] An effect adds a listener, timer, observer or request without cleanup (13)

## What not to do

- Do not wrap every component in `memo` or every value in `useMemo`/`useCallback`. Without a
  memoized consumer or measured cost, it adds work and hides the real design problem.
- Do not "fix" a lint dependency warning by removing the dependency or disabling the rule.
- Do not claim a performance gain from these rules alone. A gain is proven only by a measured
  before/after comparison (fix-rerenders).
