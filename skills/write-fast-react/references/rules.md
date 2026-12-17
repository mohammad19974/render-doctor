# Rules with code

Each rule: why it matters (the React mechanism), the pattern to avoid, the pattern to write,
and the fix-rerenders finding that measures a violation. With React Compiler enabled, the
compiler does the memoization in rules 6–9: do not add it by default, keep what exists, and use
`useMemo`/`useCallback` only as an escape hatch when an exact identity matters (an effect dependency).

## Contents
1. Components at module scope (F13)
2. State in the lowest owner; subtrees as children (F7)
3. Derive, don't sync (F14)
4. Keys from data identity (F12)
5. Update only when the value changes (F16)
6. Context split by update frequency (F2, F3)
7. Stable references where identity matters (F1, F4)
8. Primitive or stable hook dependencies (F15)
9. Memoize measured work; hoist constants; lazy state (F5)
10. Window long lists (F6)
11. Transitions for heavy non-urgent updates (F8)
12. Narrow store subscriptions (F16, F3)
13. Clean up every effect

---

## 1. Components at module scope (F13)

React matches elements by type. A component declared inside another is a new function on every
render, so React sees a new type, unmounts the old subtree (state, DOM, effects) and mounts a
new one.

```jsx
// Avoid
function Page({ user }) {
  function Avatar() { return <img src={user.photo} />; }  // new type every render
  return <Avatar />;
}
// Write
function Avatar({ photo }) { return <img src={photo} />; }
function Page({ user }) { return <Avatar photo={user.photo} />; }
```
The same holds for `memo(...)`, `lazy(...)`, `styled(...)` and any HOC called in render: call
them once at module scope.

## 2. State in the lowest owner; subtrees as children (F7)

A state change re-renders the component that owns the state and everything it renders. Put
state in the smallest component that reads it. When a wrapper must own state, take the rest of
the tree as `children`: elements created by the parent are the same objects on the wrapper's
re-render, so React skips them.

```jsx
// Avoid: every keystroke re-renders the whole page
function Page() {
  const [query, setQuery] = useState('');
  return (<><input value={query} onChange={(e) => setQuery(e.target.value)} /><HeavyGrid /><Results query={query} /></>);
}
// Write: only the search box and its results re-render
function Search() {
  const [query, setQuery] = useState('');
  return (<><input value={query} onChange={(e) => setQuery(e.target.value)} /><Results query={query} /></>);
}
function Page() { return (<><Search /><HeavyGrid /></>); }

// Wrapper that owns state, with children it does not re-render
function Collapsible({ children }) {
  const [open, setOpen] = useState(true);
  return (<section><button onClick={() => setOpen((o) => !o)}>toggle</button>{open && children}</section>);
}
```
The `children` elements are skipped only while the wrapper's own parent does not re-render (they
are the same objects only then). `{open && children}` unmounts the children and loses their state;
when it must survive, hide them instead (`hidden`, or `<Activity>` in React 19.2+).

## 3. Derive, don't sync (F14)

`setState` inside an effect runs after the commit and forces a second render pass with a
frame of stale UI. A value computable from props and state is computed during render.

```jsx
// Avoid
const [fullName, setFullName] = useState('');
useEffect(() => { setFullName(first + ' ' + last); }, [first, last]);
// Write
const fullName = first + ' ' + last;
const visible = useMemo(() => filterTodos(todos, tab), [todos, tab]); // only if measured expensive (rule 9)
```
- Reset all state when an identity prop changes: `<Profile key={userId} />`.
- Logic caused by a user action belongs in the event handler, not in an effect watching state.
- Effects are for synchronizing with things outside React (DOM APIs, subscriptions, network).

## 4. Keys from data identity (F12)

A key tells React which element is which across renders. A new key means a different element:
the old one unmounts and a new one mounts.

```jsx
// Avoid
{items.map((it) => <Row key={Math.random()} item={it} />)}   // remounts every row, every render
{items.map((it, i) => <Row key={i} item={it} />)}            // wrong state after reorder/insert/filter
// Write
{items.map((it) => <Row key={it.id} item={it} />)}
```
Create ids when the data is created (on load or on add), never during render.

## 5. Update only when the value changes (F16)

React skips a state update only when the new value is `Object.is`-equal to the old one. A new
object with the same content always re-renders the component and its subtree. At pointer, scroll
or resize frequency this is a render per event for nothing.

```jsx
// Avoid: a new object on every mouse move
const [hover, setHover] = useState({ inside: false });
<ul onMouseMove={() => setHover({ inside: true })} />
// Write: a primitive changes only on enter and leave
const [inside, setInside] = useState(false);
<ul onMouseEnter={() => setInside(true)} onMouseLeave={() => setInside(false)} />
// Or keep the object and return the previous state when equal
setPos((prev) => (prev.x === x && prev.y === y ? prev : { x, y }));
```
For continuous values (pointer position, scroll offset) store only what the UI shows (a row
index, a boolean "past the header"), or update a DOM style through a ref instead of state.

## 6. Context split by update frequency (F2, F3)

Every consumer of a context re-renders when the Provider value changes by `Object.is`. An
inline object is a new value on every render of the Provider's owner.

```jsx
// Avoid
<ThemeContext.Provider value={{ theme, setTheme }}>
// Write: memoized value (skip with React Compiler), setter in its own context
const value = useMemo(() => ({ theme }), [theme]);
<ThemeContext.Provider value={value}>
  <SetThemeContext.Provider value={setTheme}>{children}</SetThemeContext.Provider>
</ThemeContext.Provider>
```
- A context that changes often (selection, hover, input) is not a store. Split it from stable
  values, or use a store with selectors (rule 12).
- Visual values (colors, spacing, theme) can be CSS variables set on one wrapper element:
  consumers read them in CSS and never re-render.
- With React Compiler on, the Provider value is memoized for you; splitting by update frequency
  still matters.

## 7. Stable references where identity matters (F1, F4)

`memo(Child)` compares props with `Object.is`. An inline object, array, function or JSX element
is new on every render, so the comparison fails and `memo` does nothing. Stabilize only props
that reach a `memo` child, a dependency array or a context value.

```jsx
// Avoid
const Row = memo(RowImpl);
<Row style={{ padding: 2 }} onSelect={(id) => setSelected(id)} />
// Write
const ROW_STYLE = { padding: 2 };                 // module constant for static values
<Row style={ROW_STYLE} onSelect={setSelected} />  // a state setter is already stable
// A callback that needs local values
const onSelect = useCallback((id) => select(listId, id), [listId]);
```
- A component that re-renders only because its parent did (equal props) is either moved out of
  the parent's render path (rule 2, `children`) or wrapped in `memo` if it is costly.
- Never memoize primitives (`useMemo(() => a + b)`) or callbacks given only to DOM elements.

## 8. Primitive or stable hook dependencies (F15)

`useMemo`, `useCallback` and effects compare each dependency with `Object.is`. An object or
function created during render is new every time, so the memo recomputes and the effect cleans
up and re-runs (re-subscribing listeners, re-fetching) on every render.

```jsx
// Avoid: `options` is a new object each render
function useWindowWidth(options) {
  useEffect(() => { /* subscribe with options.passive */ }, [options]);
}
useWindowWidth({ passive: true });
// Write: depend on the primitive the effect reads
function useWindowWidth({ passive }) {
  useEffect(() => { /* subscribe with passive */ }, [passive]);
}

// Avoid: a config object as a memo dependency
const options = { iterations: 1e6 };
const stats = useMemo(() => summarize(items, options), [items, options]);
// Write: hoist what never changes
const OPTIONS = { iterations: 1e6 };
const stats = useMemo(() => summarize(items, OPTIONS), [items]);
```
- Create objects and helper functions inside the effect that uses them.
- For a callback called only inside the effect that must read the latest props or state without
  re-subscribing, use `useEffectEvent` (React 19.2+, with the matching eslint-plugin-react-hooks).
  Call it only from effects or other Effect Events: never pass it as a prop or list it in deps.
  Before 19.2, keep the latest callback in a ref updated in an effect.
- Never remove a dependency the code reads to stop re-runs; make it stable instead.

## 9. Memoize measured work; hoist constants; lazy state (F5)

`useMemo` pays off when the computation costs about 1 ms or more per render (measure with
`console.time` or fix-rerenders) and its inputs change less often than the component renders.

```jsx
const sorted = useMemo(() => [...items].sort(byScore), [items]);   // real deps only
const COLUMNS = buildColumns();                                    // pure and static: module scope
const [grid, setGrid] = useState(() => createEmptyGrid(64));       // initializer runs once
```
A lazy initializer runs only on mount. Do not use it to copy a prop that can change (rule 3):
derive the value during render, with `useMemo` if it is expensive.

## 10. Window long lists (F6)

Rendering, layout and memory grow with the number of rows. Past a few hundred rows that update,
render only the visible window (TanStack Virtual, react-window): that is the only option that cuts
React render work, DOM size and memory. For long static content, CSS `content-visibility: auto`
with `contain-intrinsic-size` lets the browser skip off-screen layout and paint, but every row is
still rendered by React and kept in the DOM: a filter or a sort still mounts and renders all of
them. Memoize the row component and keep its props stable (rule 7).

When no library may be added, a fixed row height is enough to window by hand:

```jsx
const ROW = 36, OVERSCAN = 6; // px per row, rows kept above and below the viewport
function Window({ items, height, renderRow }) {
  const [first, setFirst] = useState(0); // first visible index: changes once per row scrolled, not per pixel
  const start = Math.max(0, first - OVERSCAN);
  const count = Math.ceil(height / ROW) + 2 * OVERSCAN;
  return (
    <div style={{ height, overflowY: 'auto' }} onScroll={(e) => setFirst(Math.floor(e.currentTarget.scrollTop / ROW))}>
      <div style={{ height: items.length * ROW, position: 'relative' }}>
        <div style={{ position: 'absolute', top: start * ROW, left: 0, right: 0 }}>
          {items.slice(start, start + count).map(renderRow)}
        </div>
      </div>
    </div>
  );
}
// <Window items={visible} height={600} renderRow={(p) => <Row key={p.id} product={p} />} />
```
The scroll handler stores an index, so it re-renders once per row, not per scroll event (rule 5).
Give every row the fixed height in CSS, and keep `renderRow` at module scope or in `useCallback`.

## 11. Transitions for heavy non-urgent updates (F8)

Typing must stay responsive. Keep the input's own state urgent and let the expensive result lag.

```jsx
const [query, setQuery] = useState('');
const deferred = useDeferredValue(query);
<input value={query} onChange={(e) => setQuery(e.target.value)} />
<Results query={deferred} />            // Results must be memo'd (or compiled): the urgent render
                                        // still passes the old value, and only memo lets it skip Results
// Or for a navigation-like update
startTransition(() => setTab(next));
```

## 12. Narrow store subscriptions (F16, F3)

Choose the owner and the smallest read independently of the state library. Keep a local draft
with its editor; derive totals from the source of truth; let a reducer return its current state
for a no-op. Subscribe to the atom, query fields or store slice the UI actually uses, including
pending and error state where shown. A write-only control should not subscribe to the entire
value just to obtain a dispatcher.

`useSyncExternalStore` compares snapshots with `Object.is`; React Redux's `useSelector` defaults
to strict `===` equality. Under either default a freshly allocated object or array is different
even if its fields are equal. In Zustand v5 an uncached snapshot can even cause an update loop.

```jsx
// Avoid
const { user, cart } = useStore((s) => ({ user: s.user, cart: s.cart }));   // new object each time
const state = useStore((s) => s);                                           // re-renders on everything
// Write
const userName = useStore((s) => s.user.name);                              // primitive
const { user, cart } = useStore(useShallow((s) => ({ user: s.user, cart: s.cart })));  // zustand
const items = useSelector(selectVisibleItems);   // react-redux: selectVisibleItems = createSelector(...)
const ids = useSelector(selectIds, shallowEqual); // or shallow equality when memoizing is not possible
```
With `useSyncExternalStore`, `getSnapshot` must return the same value until the store changes
(cache derived snapshots); a new object per call re-renders on every check and can loop. Its
`subscribe` function must be stable too (module scope or `useCallback`), or React re-subscribes
on every render.

## 13. Clean up every effect

One effect per concern, with everything it uses defined inside it:

```jsx
useEffect(() => {
  const ctrl = new AbortController();
  fetch(url, { signal: ctrl.signal })
    .then((res) => res.json())
    .then(setData)
    .catch((err) => { if (err.name !== 'AbortError') setError(err); });
  return () => ctrl.abort();
}, [url]);

useEffect(() => {
  const onResize = () => setWidth(window.innerWidth);
  window.addEventListener('resize', onResize);
  return () => window.removeEventListener('resize', onResize);
}, []);

useEffect(() => {
  const id = setInterval(() => setNow(Date.now()), 1000);
  return () => clearInterval(id);
}, []);
```
Without cleanup, each re-run or remount adds another listener, timer or in-flight request. Only
abort errors are ignored; real failures still reach the UI.
