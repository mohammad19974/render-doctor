# Writing scenarios

A scenario is the repeatable user journey that `measure.mjs` runs N times. It receives
`{ page, step, check, url, run }` — `page` is a Playwright `Page`, `step(label)` tags everything that
happens next (commits, renders, interactions, long frames) with that label, and `check` asserts
that the app still does what the journey expects.

## Contents
- Rules for a good scenario
- Discovering routes and controls (`probe.mjs`)
- Recording with codegen
- Authentication
- Selector pitfalls
- When the scenario starts
- Functional checks (`check`) and the visible-behavior check
- Navigation: stay in one document
- Stable data (mocking the network)
- Common interactions
- Troubleshooting

## Rules for a good scenario
1. Reproduce the exact complaint ("typing in the title lags" → type in the title).
2. Deterministic: same data, same steps, no random waits. Wait for selectors, not timeouts.
3. Short: 2–10 s of interaction. Long scenarios add noise and hide the signal.
4. Label every phase with `step()`; findings and INP are attributed per step.
5. Use real input methods (`keyboard.type` with `delay`, `mouse.wheel`, `click`) — they produce Event Timing entries for INP. `fill()` does not simulate typing.
6. Validate with `measure.mjs --dry-run` before running 5 throttled runs: it executes once unthrottled and reports the exact failing `step()` label.
7. Never change the scenario between before and after. `compare.mjs` refuses a verdict when the
   scenario file or any local file it imports (`./helpers/login.mjs`, a fixture read through
   `new URL('./items.json', import.meta.url)`) changed. Files it only names as a string
   (`route.fulfill({ path })`) are not covered: do not edit them during a session.
8. End each step with a `check` on its result (below): it waits for the result and proves it is still there.

## Discovering routes and controls (`probe.mjs`)
```bash
node "$SCRIPTS/probe.mjs" --url http://localhost:3000 --path / \
  --storage-state .render-doctor/auth.json --link-match "/builder/"
```
Prints visible links matching the regex plus visible buttons, tabs, menuitems and inputs with their
accessible names, `data-testid`s and duplicate counts.

## Recording with codegen
```bash
npx playwright codegen http://localhost:5173 --target javascript -o .render-doctor/recorded.js
```
Copy the body of the generated test into `export default async function ({ page, step }) { ... }`,
remove the `goto` (measure.mjs navigates), add `step()` labels, and replace `fill()` with
`click()` + `keyboard.type(text, { delay: 30 })` when measuring typing.

## Authentication
Capture a logged-in session once with `probe.mjs --save-auth` (or save outside the repo):
```bash
node "$SCRIPTS/probe.mjs" --url http://localhost:3000/login \
  --save-auth .render-doctor/auth.json --wait-url "**/dashboard"
```
Then pass `--storage-state .render-doctor/auth.json` to `measure.mjs`. Never commit `auth.json`
(`.render-doctor/.gitignore` ignores it automatically; it is written with mode 0600).

The file holds cookies, localStorage **and IndexedDB** (Firebase Auth keeps its session there) plus
`sessionStorage` per origin (MSAL keeps its tokens there), which `measure.mjs` restores before the
page loads. If `measure.mjs` warns `NOT LOGGED IN?` (the page landed on a login form or an identity
provider), the saved session expired or did not take: run `probe.mjs --save-auth` again. It is a
warning, not a failure, because a scenario may sign in by itself.

API responses can be frozen with `--record-har` / `--har`; server-rendered payloads (RSC
`text/x-component`, `?_rsc=` requests, loader `.data`) are never recorded or replayed, so a Server
Component edit still reaches the page. Such an edit changes the server output but not the client
code: `compare.mjs` then says `Same-code check skipped` instead of refusing the verdict.

## Selector pitfalls
- **Strict mode multi-matches:** `getByRole('button', { name: 'Step 2' })` matches substrings and
  fails when multiple elements match. Pass `{ exact: true }`, scope to a container
  (`page.locator('aside').getByRole(...)`), or use `.first()` when duplicates are intentional.
- **Hidden DOM nodes (collapsed accordions, tabs, drawers):** the first DOM match may be hidden
  (`display: none`). Filter to visible elements:
  `page.getByRole('button', { name: 'Save', exact: true }).locator('visible=true')` or
  `page.locator('button:visible', { hasText: 'Save' })`.
- **Dynamic sidebars / view transitions:** selecting an item or step often replaces the sidebar or
  hides controls from the previous view (e.g. an "All" overview button disappears once a step is
  selected). Wait for the new panel's heading/button before clicking inside it, and return to the
  parent view explicitly if the next step expects controls from it.

## When the scenario starts
`measure.mjs` loads the page, waits until React has committed and then made no commit for 500 ms
(hydration of a server-rendered page, lazy chunks), and only then runs the scenario: that work is
in the `load` step, not in your first step.
- A page on which React has not committed at all is never taken as ready. The wait for the first
  commit is 5 s × `--cpu`, at least 10 s (20 s at the default `--cpu 4`); change it with
  `--ready-timeout <ms>`. When it runs out the scenario starts anyway, with a warning that names
  the step React first rendered in: a late hydration is then inside that step (its INP and render
  counts are inflated), so raise the timeout or wait, before the first `step()`, for an element
  that exists only once the page is interactive. `--ready-timeout 0` skips the wait for a page
  whose React is mounted by the scenario itself.
- A page that never stops rendering (an animation, a poll) starts after 6 s (longer above
  `--cpu 4`) with a warning: wait in the scenario for the element that marks it ready.
- The report records how each run started in `readiness`.

## Functional checks (`check`) and the visible-behavior check
A change can make every number better by breaking the feature: a row that no longer reads the theme
renders less and shows the wrong color. Two things stand against that.

**1. Your checks.** `check` is passed to the scenario (playwright-core has no `expect`). A failed
check fails the run, and with it the measurement, naming the step:
`Scenario check failed during step "toggle-theme" (run 2/5): color of li: expected "rgb(238, 238, 238)", got "rgb(17, 17, 17)"`.
```js
export default async function ({ page, step, check }) {
  await step('toggle-theme');
  await page.click('#toggle');
  await check.style('li', 'color', 'rgb(238, 238, 238)');      // computed style of the first match
  await step('search');
  await page.click('#q');
  await page.keyboard.type('chair', { delay: 30 });
  await check.text('#count', '12 results');                     // string (whitespace-insensitive) or RegExp
  await check.value('#q', 'chair');                             // an input's value
  await check.count('[data-row]', 12);
  await check.visible('#results'); await check.hidden('#spinner');
  await check.url('/search?q=chair');                           // path + query + hash
  check(await page.locator('#q').evaluate((el) => el === document.activeElement), 'the search box keeps focus');
  check.equal(await page.title(), 'Search – chair');
}
```
- The `check.text / value / count / visible / hidden / style / url` forms wait up to 5 s for their
  condition (`{ timeout: ms }` as the last argument changes that), so they replace
  `waitForSelector` + a comparison. `check(condition, message)` and `check.equal(actual, expected,
  message)` judge a value you already have. A selector with several matches uses the first.
- Any other error the scenario throws (`throw new Error('cart is empty')`) fails the run the same way.
- Checks run in every run of both measurements, so they cost the same on both sides. Put them at
  the end of a step, where they double as the wait for the step's result.
- Validate them with `--dry-run` like selectors.

**2. The visible-behavior check.** In the unmeasured snapshot runs (by default the warm-up and one extra
run after the measured ones), `measure.mjs` records what the user sees at the end of every step,
after the page settled (React idle, no CSS transition running, no fetch in flight, DOM quiet for
400 ms):
- every visible text inside the viewport, in document order, with its color, effective background,
  font size / weight / style, text decoration, text transform and opacity;
- form controls and stateful widgets: value, checked, selected option, disabled, `aria-checked` /
  `-selected` / `-expanded` / `-pressed` / `-current`, `open` of `<details>` / `<dialog>`; images (alt, path);
- the focused element, the URL (path, query, hash) and the document title.

`compare.mjs` compares that between before and after and answers a difference with
`BEHAVIOR-CHANGED`, naming the step and the texts. It compares what is seen, not the DOM: wrappers,
`display: contents`, a CSS variable instead of an inline style, state moved to another component and
a virtualized list (only rows in the viewport count) are the same output.

If a field varies in the same place on both sides with the same observed values or matching
clock/ID patterns, the check warns and ignores that field. If it varies on only one side
(`Saved` in one run, `Failed` in another), or the sets of outcomes conflict, a
performance win becomes `INCONCLUSIVE`. Missing, unsettled and truncated snapshots can also block
a win. Fix the step's assertion or data first. `--behavior-samples 4` on both measurements requests
at least four samples, counting warm-ups and always taking at least one after the measured runs.
More samples improve the chance of observing a rare failure; `check.*` still runs in **every** run.

Stable time strings count: changing a booking from `09:00` to `10:00` is a real difference. For an
unrelated live clock that may tick only once between measurements, declare a narrow CSS selector in
the scenario **before** measuring the baseline:

```js
export const dynamicText = ['[data-testid="live-clock"]'];
```

The recorder replaces visible text under matching elements with a placeholder. It still compares
text presence and styles, adjacent content, control states and focus. Masked steps are reported.
The selectors do not change the quiet-window test. Freeze a continuously updating timer in
the test fixture if it prevents the page from settling. For a truncated capture (over 1500 text
runs or 400 controls), use a smaller viewport or narrower scenario and remeasure both sides.
This is not a privacy filter: control names or the title can still contain the text. Never select
an entire app, a result you are testing or an error message. Changing the selectors requires a new
baseline, just like changing a scenario step.

What it cannot see, and a `check` must cover: layout and positions, canvas and SVG drawing,
pseudo-element content, iframes, anything below the fold, and anything that is only wrong *during*
a step. If a step ends while its result is still on its way (a debounced search), the snapshot shows
the old state on both sides: end the step with a `check` that waits for the result.

## Server state and optimistic updates

Use a controlled test backend or Playwright routes that reset for each run. Exercise a cold
load, a background refresh of an unrelated resource, and both successful and rejected writes.
Do not use live production mutations. If the scenario installs routes before the first click,
start the request from that click, not from a mount that has already run.

- Hold a response with a promise. While the write is pending, check the optimistic value
  **and** the saving state. Release the response in `finally` before ending the step.
- On success, check a server-only value (e.g. revision), not just the optimistic quantity.
  On rejection, check the error and rollback to the last confirmed value. Dismiss the error
  and verify the data is still correct. The settled snapshots alone miss these transient states.
- Count which endpoints were called in the fixture. `State & API` shows the volume of fetch/XHR
  activity and state readers by step, not the cache key, request contents, or who triggered it.
  A broad invalidation, background poll and retry can look alike. Verify the writer in source.
- A signal can update displayed text without rerunning the surrounding component. Always check
  the displayed value, including when React recorded zero updates for that reader.

## Navigation: stay in one document
The recorder is a script inside the page, so a new document starts a new recording: what happened
before is gone, and the renders after it would count as page load. `measure.mjs` therefore fails a
run in which the page loads a new document after the first `step()`:
`The page loaded a new document during step "submit" (http://localhost:3000/login → …/dashboard)`.
- Before the first `step()` anything goes (that is the load phase): log in, follow redirects,
  `page.goto` a deep link, `page.reload()` after `page.route`. Wait there for the page you want to
  measure (`await page.waitForSelector(...)`), then call `step()`.
- Inside the journey use client-side navigation: click the app's own links and buttons
  (`<Link>`, `router.push`); the URL may change, the document stays.
- A flow that really reloads (a form that posts to the server, a plain `<a href>`) is two
  measurements: one scenario per document, each with the reload in its load phase.

## Stable data (mocking the network)
Backend latency makes runs noisy. Freeze the API with a recording, without writing mocks:
```bash
node "$SCRIPTS/measure.mjs" … --out .render-doctor/before.json --record-har .render-doctor/api.har   # first measurement
node "$SCRIPTS/measure.mjs" … --out .render-doctor/after.json  --har .render-doctor/api.har          # every later one
```
- The last warm-up run records every `fetch`/XHR response; the measured runs (and later `--har` runs)
  answer the same requests from the file, at once. Documents, scripts and stylesheets are never
  replayed: your edit still comes from the dev server.
- A request matches by method, full URL and body. Repeats of one request get the recorded responses
  in order, then the last one again. A POST that saves something is answered from the file too, so
  the backend is not changed by measured runs.
- Requests that do not match go to the live backend and are reported in a warning: a URL or body with
  a timestamp or random id never matches (mock that one by hand, below). Record again when the
  scenario or the app's requests change.
- Both sides of a comparison must use the same file (or both the live backend): `compare.mjs` refuses
  otherwise. The file holds API responses, possibly private data: keep it in `.render-doctor/`.
- A response that would freeze a wrong answer is left out and named in a warning: a request that
  failed or was aborted, a body that never ended (a stream, a long poll: the recording waits 10 s
  for it) or was cut short. Those requests stay live.
- Service workers are blocked while a HAR is recorded or replayed (requests they answer cannot be
  replayed). `Set-Cookie` and request headers are not stored. Data files your app `fetch()`es
  from the dev server are frozen like any API response: record again after editing one.
- Not covered: WebSockets and server-sent events.

For a single endpoint, or one the recording cannot match, mock it in the scenario:
```js
export default async function ({ page, step }) {
  await page.route('**/api/items*', (r) => r.fulfill({ path: '.render-doctor/fixtures/items.json' }));
  await page.reload(); // routes apply to subsequent requests
  ...
}
```

## Common interactions
```js
await page.mouse.wheel(0, 2000);                 // scroll
await page.waitForTimeout(300);                  // allow frames to render (only after an action)
await page.dragAndDrop('#card-1', '#column-2');  // drag
await page.hover('[data-testid=menu]');           // hover effects
for (let i = 0; i < 5; i++) await page.click('#next');   // repeated actions amplify signal
```

## Troubleshooting
- **No React commits**: the page uses a CSP that blocks init scripts, or React loads in an iframe. Measure the iframe origin directly.
- **Flaky selectors**: prefer `data-testid` / roles (`page.getByRole('button', { name: 'Save' })`).
- **`BEHAVIOR-CHANGED` on a change that looks harmless**: open the step it names and compare the
  texts it lists; a `Behavior snapshots: the page had not settled` warning from `measure.mjs` points
  at a step that ends before its result arrived (add a `check` that waits for it).
- **`The page loaded a new document during step …`**: see "Navigation: stay in one document".
- **Noisy metrics warning**: close other apps, increase `--runs`, mock network, remove animations from the scenario path.
