# State management in Chrome

Run from the repository root with Node 22.12+ and Chrome (or `CHROME_PATH`):

```sh
npm ci --prefix skills/fix-rerenders/scripts
npm ci --prefix examples/integrations
npm run lint --prefix examples/integrations
npm run selftest:state
```

The test starts and closes loopback Vite servers itself. No app checkout, API, credentials or
existing dev server required. The full run writes `.render-doctor/integrations/report.html`.
Use `npm run selftest:state -- zustand redux` to run a subset and write `focused.html` instead.
The JSON files next to the dashboard support inspection with `diagnose.mjs --step notifications`.

## One interaction, different owners

The screen compares 24 quotes. Two notifications change the unread count without changing a
price; increasing the order quantity then changes every quote. Each click checks the UI. The
collector must also observe the right components updating at the right steps. A frozen price
list fails even if it eliminates every render.

- `state`: `useState` above the pricing tree causes unnecessary work (F7). Move the unread count
  into its own inbox.
- `reducer`: an unchanged refresh returns a new object (F16). Returning the existing state must
  skip the quote rows; the reducer must still handle a real change.
- `context-wide`: consumers read a combined value (F3). Separate the quantity from the
  notification count. The real quantity update still reaches all 24 consumers, so assertions
  on the unrelated update use a step-specific diagnosis.
- `context-unstable`: an object containing the same quantity is recreated on each notification
  (F2). Check that stabilizing that object removes the redundant updates.
- `external`, `zustand`, `redux`: native `useSyncExternalStore`, Zustand and React Redux with
  Redux Toolkit. Compare a subscription to the whole order (F3, not F7) with a primitive
  selector. Another subscriber selects unread count throughout as a control.
- `zustand-shallow`, `redux-shallow`: selecting `{ quantity }` can return a fresh but equal
  object after a notification (F16, not F3). The selector caches each snapshot so a repeated
  read without a write is stable. Compare against `useShallow` and `shallowEqual` respectively.
- `jotai`: compare a whole order atom with a derived quantity atom.
- `mobx`: compare spreading an observable inside `observer` with reading only the required field.
- `signals`: compare a computed order with reading the quantity signal directly. A separate signal
  renders the unread count in JSX; the test checks that text even when `Inbox` does not re-render.
  These three adapters verify actual child work (F4), not a guessed library-specific root cause.

For each of the three external stores a second comparison keeps the **broad** subscription and enables the
React Compiler Babel plugin. The test checks the transformed module, the runtime memo cache on
`QuoteList` and the absence of an F11 recommendation. The reader still updates on notifications;
its unchanged rows should not. This isolates the compiler from selector narrowing.

## Server state and rollback

`npm run selftest:state -- query swr` runs the same seven checkpoints with TanStack Query
and SWR. They use real caches and mutations, with per-run test responses controlled by
`server-scenario.mjs` instead of a live backend. Do not combine these routes with HAR replay.

1. Load the unopened order, then open it and verify loading before releasing the two reads.
2. Receive a notification. Broad invalidation refetches both resources; targeted invalidation
   must fetch only unread count. The order remains usable while the request is pending.
3. Submit a change. Check the optimistic quantity while the response is held, then a server-only
   revision on success. The mutation response is authoritative: no immediate refetch.
4. Submit again. Return HTTP 409, check rollback of every quote, then dismiss the error.
5. Refresh the order explicitly. Check that the cached data stays visible while loading and
   a new server revision replaces it. An implementation that suppresses all requests fails.

Both the route log and Render Doctor's measured `networkByStep` counters must agree with
the expected requests. A handled 409 is the expected outcome here, not a transport failure.

Each pair uses the same URL, scenario, React development build, five measured runs and 4× CPU
throttling. The gate must report `IMPROVED` with render-count evidence, unchanged behavior at
all checkpoints and no ignored fields. The numbers belong to the fixture, not a ranking of
libraries or a prediction of application latency.
