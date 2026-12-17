# Fix catalog

Each `diagnose.mjs` finding points at one of these. Apply the smallest variant that removes the
measured cause, then prove it with `compare.mjs`.

**What "equal value" means in a finding.** A value is called equal only when all of it could be read
and it matches what the previous value held *when it rendered* (not what that object holds now: code
that mutates an object and then stores a copy made a real change, and is not reported). A value whose
content cannot be read is `unknown`, never "equal": an object of getters or non-enumerable keys (a
react-hook-form `formState`, a MobX observable), a function that may run during render. A class
instance or an object beyond 50 keys or 3 levels is compared by identity plus a cheap fingerprint
(key count, its first 50 own values, array length, Set or Map size): the same object whose fingerprint
moved was mutated in place, which is a change, and one whose fingerprint did not is equal as far as
it can be seen. What a fingerprint cannot see stays "equal" if the object is the same: a value past
its first 50 entries, a typed array's contents, a change one level below it, `#private` fields, and
keys added in place to an object of more than 1000 keys. Order is content: a Set, Map or object with the same entries in another order is a
change. Such renders are in the render report's `unknown-props` / `unknown-context`
rows ("Not judged"), outside the score, with the prop names: read the code before changing anything
there, and do not treat them as waste.

## Contents
- F1 memo defeated by unstable props
- F2 Context value recreated every render
- F3 Context too broad
- F4 Wasted render from parent (equal props)
- F5 Expensive render body
- F6 Large list
- F7 State lives too high
- F8 Slow interaction — processing
- F9 Slow interaction — presentation
- F10 Long tasks / input delay / non-React scripts
- F11 Systemic: enable React Compiler
- F12 Remount churn: unstable key
- F13 Component defined inside another component
- F14 Cascading update: setState in an effect
- F15 Hook re-run by unstable dependencies
- F16 Equal-value state or store update

---

## F1 — memo defeated by unstable props
**Evidence:** `memo-defeated-unstable-props`, `props: [style, onSelect]`. The prop values are equal
but are new references every render, so `React.memo` compares false. On a component that is not
memoized the same cause is listed as `unstable-props` next to F4 (`fix: "F4+F1"`): memo it and
stabilize the props in one change, because either one alone changes nothing.

**Where:** the `location` (element creation site) inside the owner component.

```jsx
// before
<Row style={{ padding: 2 }} onSelect={(id) => setSelected(id)} item={item} />
// after
const ROW_STYLE = { padding: 2 };                       // constant → module scope
const onSelect = useCallback((id) => setSelected(id), []);
<Row style={ROW_STYLE} onSelect={onSelect} item={item} />
```
- Objects/arrays derived from props/state → `useMemo` with exact deps.
- Callbacks → `useCallback` whose dependency array lists **every** value the function reads
  (`react-hooks/exhaustive-deps` must stay clean). The example above may use `[]` only because it reads
  nothing but a state setter. Never shorten the array to keep the function stable: the callback would
  see stale values and the UI breaks. If the function has to read a value that changes on every
  render, it has to change too, and the child's render is needed: use a functional `setState`
  (`setCount((c) => c + 1)` reads nothing) or, for effect-only use, `useEffectEvent` (React 19.2+).
- `children` elements are always new: a memo component that takes JSX children rarely benefits from memo; pass data instead, or memo the children's producer.

**How a function prop is judged** (its closure cannot be read, so the rule is strict):
- It is the value of a `useCallback`/`useMemo` (in the owner, or further up when it is passed down):
  its dependencies decide. One that really changed makes it a real prop change — the memo works, nothing
  to fix. Dependencies that are new references with equal values make it unstable: fix that dependency (F15).
- Its origin cannot be told, so it is `unknown`, not a finding: there is no owner chain (a production
  build, an element a Server Component made), the component is compiled by React Compiler, or the owner
  took the function from a context value, a state, reducer or store hook, or a ref. A `useMemo` that
  returns an object holding the function (`useMemo(() => ({ handlers }), [...])`) is followed to its
  dependencies like a `useCallback`, unless it lists the function among them
  (`useMemo(() => ({ onSave }), [onSave])` uses it; it was made before).
- It is created during render (inline arrow, function declared in the component): it counts as
  unstable when its name says React or the DOM calls it later (`onX`, `handleX`, `setX`, `ref`,
  `action`, `…Handler`, `…Callback`), because such a function cannot change what is rendered. Any
  other function (`renderItem`, a function as `children`, `getLabel`, a selector) may run during render
  with values it closed over: it is `unknown`, not a finding. If you can see that it reads nothing that
  changes, stabilizing it is safe and worth trying; let the gate decide.

## F2 — Context value recreated every render
**Evidence:** `context-value-unstable`: consumers re-render on almost every commit.

```jsx
// before
<ThemeContext.Provider value={{ theme, setTheme }}>
// after
const value = useMemo(() => ({ theme, setTheme }), [theme]);
<ThemeContext.Provider value={value}>
```
If consumers only need setters, split into `StateContext` + `DispatchContext` (dispatch is stable).

Only applies when the evidence says the new value has **identical content**. If the content really
changed (finding F3), `useMemo` on the value measures NO-CHANGE — don't try it.

## F3 — Context too broad (real changes reach many consumers)
**Evidence:** `context-broad-consumers`: the value really changed, and many consumers re-render.
- **Visual values (theme, colors, density):** don't put them through React at all. Set CSS variables
  once on a wrapper and let consumers use `var(--x)` — a theme toggle then re-renders only the provider:
  ```jsx
  function ThemeProvider({ children }) {
    const [theme, setTheme] = useState('light');
    const vars = theme === 'dark' ? { '--row-color': '#eee' } : { '--row-color': '#111' };
    return <ToggleContext.Provider value={setTheme}>
      <div style={{ display: 'contents', ...vars }}>{children}</div>
    </ToggleContext.Provider>;
  }
  // Row: <li style={{ color: 'var(--row-color)' }}>  — no useContext
  ```
- Split the context by update frequency (e.g. `SelectionContext` separate from `DocumentContext`).
- Or move hot state to a store with selectors (`useSyncExternalStore`, zustand, jotai) so components subscribe to slices.
- Wrap expensive consumer subtrees: read context in a thin wrapper, pass primitives into a memoized child.

**Also:** `store-subscription-broad` (a root cause): a component re-renders, with everything it renders,
each time a store it subscribes to changes (`useSyncExternalStore`, directly or inside `useStore`,
`useSelector`, a router's `useLocation`). The evidence names the hook by the call the component makes
and its line. The state is not the component's, so moving it down (F7) does not apply:
```jsx
// before: the whole sidebar re-renders on every URL change, query string included
const href = useLocation({ select: (location) => location.href });
// after: each item selects the one primitive it shows; only items whose flag flips re-render
const active = useLocation({ select: (location) => location.pathname === item.url });
```
- Select the primitive or the slice the component shows (a selector or `select` option).
  Keep the app's own predicate inside the selector (`select: (l) => isActive(l.href, item)`), so the
  behavior does not change.
- Items rendered in a `.map()` cannot call a hook: extract the item into a module-scope component
  that takes the item as a prop and subscribes there.
- Or move the subscription into the smallest component that needs the value.

**Test the subscription, not the library name.** Write two steps: change something the reader
doesn't display (e.g. an unread count), then change something it does (order quantity). Check the
visible result of **both** writes, including the other subscriber, and diagnose each step separately.
A real quantity change can legitimately reach every price row. An F3 cost on that step alone
does not prove a subscription is too broad.

- If the selected value really changed, narrow what is read (F3). If it is a **new reference with
  the same content**, fix the snapshot, selector or reducer identity (F16). Shallow equality
  cannot hide a real field change. The same distinction separates broad Context (F3) from F2.
- For local state, identify the owner (F7) and any second write in an effect (F14). For an
  external store, a query cache, an atom or a router, trace the subscription back to its writer.
  Preserve loading, error and pending states the reader displays. Do not infer store ownership
  from a hook's name or treat an unobservable value as equal.
- With React Compiler, check the reader and its descendants separately: the compiler can reuse
  all the children while the reader still runs. A render that saves no measurable work is not
  a reason to rewrite a subscription.
- `STATE & API` in the diagnosis groups fetch/XHR traffic and changed React readers by step.
  It does not identify the writer or a cache key. For an unrelated refetch, inspect the
  invalidation predicate and any loading flags the component reads. Check the old data while
  refreshing, the new data on success and rollback on rejection. Never hide a required request
  or a pending/error state to cut counts. For derived atoms, observables and signals, test the
  actual fields the component reads; the absence of a parent render does not prove stale UI.

## F4 — Wasted render from parent (equal props)
**Evidence:** `wasted-parent-render`: re-rendered only because the parent did.
Prefer, in order:
1. **Move state down** (F7) so the parent stops re-rendering.
2. **Lift as children**: `<Layout><Expensive/></Layout>` — elements passed as children are not re-created when Layout's state changes.
3. `React.memo(Component)` — only if its props are stable (or made stable with F1).
Ignore when `impactMs < 1`.

When the finding is `F4+F1`, some of the counted renders got new-but-equal props (the `unstable-props`
cause names them). `memo` compares by reference and would be defeated by exactly those props: apply
memo and the F1 fix together, then measure once. The avoidable count is the component's renders in the
`parent` and `unstable-props` buckets; renders whose props could not be compared are not in it.

**When not to apply:** identical props do not prove identical output. A component that reads something
that is not a prop, state or context still needs its render: a mutable object passed as a stable prop
(a TanStack Table `table`, `row` or `column`), a ref, a module variable, a store read without a hook.
`memo` would freeze it on stale output (a toolbar that never appears, a cell that never updates). Open
the component and check what it reads before memoizing; if it reads a mutable object, leave it, or
pass the values it shows as props.

## F5 — Expensive render body
**Evidence:** `expensive-render`: high ms per render.
- Wrap pure heavy computations in `useMemo` keyed on their real inputs; or compute once at module scope / on data load.
- Non-urgent derived UI: `const deferred = useDeferredValue(query)` and render the heavy part from `deferred`.
- Avoid creating big structures in render (`new Intl.*`, regexes, sorting/filtering large arrays, JSON parse).
- Check `definedAt` for the component body; the cost is self-time (children excluded).

## F6 — Large list
**Evidence:** `large-list`: one component renders 50+ children each time, or 50+ instances re-render.
- Virtualize: `@tanstack/react-virtual` or `react-window` (render only visible rows).
- Memo the row with stable props (F1) and a stable `key` (never index for reorderable data).
- CSS `content-visibility: auto` on offscreen sections as a cheap first step.
- Paginate / incremental rendering for non-scrolling lists.

## F7 — State lives too high
**Evidence:** `state-too-high`: one state change fans out to a large subtree.
```jsx
// before: App owns `query`, everything re-renders on each keystroke
// after: colocate
function SearchBox({ onSearch }) {
  const [query, setQuery] = useState('');
  ...
}
```
Or keep state high but isolate consumers via children-as-props / context selectors.

## F8 — Slow interaction: processing
**Evidence:** `slow-interaction` with dominant `processing` (event handler + synchronous render).
- First fix the component findings that occur in the same `step`.
- Mark non-urgent updates as transitions: `startTransition(() => setFilter(v))`; keep the input's own state urgent.
- Debounce expensive side-effects (not the input value itself).

## F9 — Slow interaction: presentation
**Evidence:** dominant `presentation` delay (style/layout/paint after the handler).
- Large DOM → virtualize (F6), `content-visibility`.
- Layout thrashing: avoid reading layout (`offsetHeight`, `getBoundingClientRect`) after writes in the same frame; batch reads first.
- Expensive CSS (big box-shadows/filters on many nodes), forced sync layout in `useLayoutEffect`.

## F10 — Long tasks, input delay, non-React scripts
**Evidence:** `slow-interaction` dominated by `input-delay`, or `long-script` from a non-React file.
- Break long work into chunks (`await scheduler.yield()` where available, else `setTimeout`), move to a Web Worker.
- Defer third-party scripts and non-critical init until idle.
- Use `--trace` and the Chrome Performance panel (or Chrome DevTools MCP insights) to find the function.

## F11 — Systemic: enable React Compiler
**Evidence:** several F1/F4 findings and no compiler-memoized components detected.
- React 19: `babel-plugin-react-compiler` (Vite: `@vitejs/plugin-react` babel option; Next.js: `reactCompiler: true`).
- Fix `eslint-plugin-react-hooks` compiler diagnostics first; the compiler skips components that break the Rules of React.
- This is a project-level change: propose it to the user, do not enable silently. Measure before/after like any fix.

## F12 — Remount churn: unstable key
**Evidence:** `remount-unstable-key`: the component was re-mounted during interactions with the same
props it had just rendered (`sameDataRemountsPerRun`), often with random-looking `sampleKeys`.
A remount is far more expensive than a re-render: React discards state, DOM nodes and effects, then
rebuilds them (and every child).

```jsx
// before
{tags.map((tag) => <Tag key={Math.random()} tag={tag} />)}
// after: a key that is stable for the same item
{tags.map((tag) => <Tag key={tag.id} tag={tag} />)}
```
- Never generate keys during render (`Math.random()`, `Date.now()`, `crypto.randomUUID()`, `nanoid()`).
- `key={index}` is only safe for lists that never reorder, insert or delete in the middle.
- If keys are stable, look for a parent whose element type switches (`cond ? <A>{x}</A> : <B>{x}</B>`)
  or a `key` on a wrapper that changes; both remount the whole subtree.
- Static lint: `react-hooks/purity` flags impure calls such as `Math.random()` in render.

**When not to apply:** a key that is changed on purpose to reset a component — `<Form key={version} />`,
`<Profile key={userId} />`, the pattern react.dev recommends instead of an effect — is a remount the app
asks for. The collector leaves these out when it can tell: the key followed a state or prop of the
owner, or the instance had survived a render of its owner (a key from `Math.random()` never does), and
everything mounted under such a reset is left out with it (`keyedResetsPerRun`). If a finding still
points at a key that changes on purpose (one computed from an object field, for example), leave it.
A remount is only counted when React unmounted an instance with the same data in the same commit, so
a new list item whose data equals a sibling's is not one. Nor is an item moved to another parent
(a kanban card dragged to another column): React cannot move an instance between parents, so it
remounts it, but the key is unchanged and the old parent is still mounted, which is not a key to fix.
A wrapper that appeared around an item (`hl ? <Highlight key={id}><Row/></Highlight> : <Row key={id}/>`)
is a new parent, created in the same commit: that remount is counted.

## F13 — Component defined inside another component
**Evidence:** `component-defined-in-render`: one call site produced many different function identities
(`interactionTypesPerRun`: a new type on most interaction mounts), and the component re-mounts on
every parent render.

```jsx
// before: a new Footer type every time App renders → always remounts, loses state
function App() {
  const [selected] = useState(null);
  function Footer() { return <footer>{selected}</footer>; }
  return <Footer />;
}
// after: module scope, closure values become props
function Footer({ selected }) { return <footer>{selected}</footer>; }
function App() { const [selected] = useState(null); return <Footer selected={selected} />; }
```
- Same for `memo()`, `lazy()`, `styled()` and HOC calls inside render: hoist them to module scope.
- Static lint: `react-hooks/static-components`.

## F14 — Cascading update: setState in an effect
**Evidence:** `cascading-update`: the component's state changed right after a commit with no user input
in between (`cascadeSetsPerRun`), forcing a second render pass. React 19.2+ marks the same events as
"Cascading Update" on its Performance Tracks; the report's `reactCascadeMarks` metric cross-checks it.

```jsx
// before: derived value synced through state → render, commit, effect, render again
const [info, setInfo] = useState('');
useEffect(() => { setInfo(`${query.length} chars`); }, [query]);
// after: derive during render (useMemo only if it is expensive)
const info = `${query.length} chars`;
```
- Reset state when a prop changes: give the component a `key` instead of an effect.
- Notify-the-parent effects (`useEffect(() => onChange(value), [value])`): call `onChange` in the event
  handler that changed the value.
- Data needed before paint (measuring layout) may legitimately use `useLayoutEffect` + setState; keep it
  only if the finding's cost is small.
- Static lint: `react-hooks/set-state-in-effect`, `react-hooks/no-deriving-state-in-effects`.

**`confidence`** (on the finding). `high`: the component's own state changed and React named it as the
one that scheduled the update. `low` in two cases, both said in the evidence:
- *A store it reads changed.* An effect that writes to a store (Zustand, Redux, a `useSyncExternalStore`
  source) makes the store's **readers** schedule the update, so the component named is a reader, and
  the effect may be in another component: search for the store's setter inside `useEffect` /
  `useLayoutEffect` bodies. Derive the value during render, or write to the store in the event handler.
  A write from a timer, a subscription or a network callback is not a cascade: leave it.
- *React did not report who scheduled the update* (React 17, production builds): a timer or network
  callback whose `setState` lands right after a commit cannot be told from an effect.

Where React does report it, a commit that follows passive effects counts as a cascade only when the
component that scheduled it had an effect run in the previous commit, in itself or below it; React
18.x development builds also tell the collector the moment passive effects start, which is exact.

## F15 — Hook re-run by unstable dependencies
**Evidence:** `unstable-hook-deps`, with `hook.label` (for example "useMemo `stats` in Chart at
src/Chart.jsx:21" or "useEffect inside useWindowWidth (src/hooks.js:7), called from App at src/App.jsx:86"),
the dependency source text (`hook.deps`), which of them were new references with equal values
(`hook.unstableDeps`) and what they were (`hook.depKinds`: object, array, function, element, date).
A useMemo recomputed, a useCallback returned a new function, or an effect cleaned up and re-ran,
only because a dependency was recreated during render.

```jsx
// before: `options` is a new object on every render → the memo recomputes every time
const options = { iterations: 1e6 };
const stats = useMemo(() => summarize(items, options), [items, options]);
// after: what never changes lives at module scope; the memo depends on real inputs only
const OPTIONS = { iterations: 1e6 };
const stats = useMemo(() => summarize(items, OPTIONS), [items]);

// before: a custom hook depends on its options object → every caller re-subscribes each render
function useWindowWidth(options) { useEffect(() => subscribe(options.passive), [options]); }
// after: destructure and depend on the primitives (fixes every caller at once)
function useWindowWidth({ passive }) { useEffect(() => subscribe(passive), [passive]); }
```
- Function dependencies: move the function into the effect or memo, `useCallback` it with its real
  deps, or read it through `useEffectEvent` (React 19.2+) when the effect must not re-run for it.
- Never delete a dependency the code reads to stop the re-run; `react-hooks/exhaustive-deps` must stay clean.
- With React Compiler on, find what keeps the dependency unstable (a value created in non-compiled
  code, or a mutation the compiler rejects) instead of adding `useMemo`.
- An expensive-render (F5) finding on the same component that names this hook is fixed by this one.
- **Function dependencies** are judged like function props (F1): one that comes from `useCallback` /
  `useMemo` counts only when its own dependencies were equal by value — a `useCallback(fn, [query])`
  whose `query` changed is a real change and is not reported. One created during render (same code, new
  closure) always counts, and what it closes over cannot be seen: before calling those runs wasted,
  check what the function reads. If it reads a value that changed, the re-run is needed.
- **Never fix this by shortening a dependency array** (`[]` to make an effect run once, dropping the
  function from the list). The hook then keeps the values of its first render. Stabilize the
  dependency itself instead, as above.

## F16 — Equal-value state or store update
**Evidence:** `equal-value-update`, with `hooks[].label` (the `useState` variable and line), how often
it was set to a NEW object with the SAME content (`equalChangesPerRun` of `changesPerRun`), and the
commits the component scheduled (`Updates scheduled by …`). React compares state with `Object.is`, so a
new-but-equal object always re-renders the component and its subtree. When most of a component's
state changes are equal-value, this finding replaces state-too-high (F7) as the root cause.

```jsx
// before: every mouse move stores a new object → List and all rows re-render per event
const [hover, setHover] = useState({ inside: false });
<ul onMouseMove={() => setHover({ inside: true })} />
// after: a primitive that changes only on enter/leave
const [inside, setInside] = useState(false);
<ul onMouseEnter={() => setInside(true)} onMouseLeave={() => setInside(false)} />
```
- Keeping the object: return the previous state when equal, `set(prev => (same(prev, next) ? prev : next))`.
- High-frequency values (pointer position, scroll offset): store only what the UI shows, or write the
  style through a ref.
- Store hooks (`useSyncExternalStore`, Redux, Zustand): select primitives or use a shallow-equal selector
  (`useShallow`, `useSelector(fn, shallowEqual)`); `getSnapshot` must return a cached value.
- **Not reported:** code that mutates the previous value in place and then stores a copy
  (`selected.add(id); setSelected(new Set(selected))`, `items.push(x); setItems([...items])`, a nested
  object changed under `{ ...form }`). The previous value is compared as it was when it rendered, so
  this is a real change. (The mutation is still worth fixing: a memoized child that kept the old object
  has already seen its content change.) Also not reported: the two force-update idioms, a new empty
  object (`setTick({})`) and the `useSyncExternalStore` shim's `forceUpdate({ inst })`; and a value
  whose content cannot be read (see "What equal value means" at the top).
