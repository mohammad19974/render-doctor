// A saved login for the measured browser contexts, and a check that it worked.
//
// Every run starts in a new browser context, so an app behind a login is measured logged out
// unless the session is carried over. Playwright's storage state carries cookies and
// localStorage. That is not where every app keeps its session:
//
//   IndexedDB        Firebase Auth (firebaseLocalStorageDb), AWS Amplify, some Supabase setups
//   sessionStorage   MSAL (Microsoft Entra ID) by default, oidc-client-ts, Okta's SPA SDK option
//
// Without them the context is logged out, the app shows its login page, and that page is what
// got measured, with nothing in the report saying so.
//
// The file probe.mjs --save-auth writes is still a Playwright storage state (cookies, origins
// with localStorage, and IndexedDB since Playwright 1.51), so `newContext({ storageState: file })`
// keeps working, with one more top-level key that Playwright ignores:
//
//   "sessionStorage": [{ "origin": "https://app.example.com", "items": [{ "name": "…", "value": "…" }] }]
//
// Playwright restores cookies, localStorage and IndexedDB itself. sessionStorage has no such
// option, so it is written by an init script (restoreSession) before any app code runs.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';

const MARK = '__render_doctor_session__'; // set in sessionStorage once the saved items are written

// ---------- saving ----------
// What every frame of every open page has in sessionStorage, by origin.
async function collectSessionStorage(context) {
  const byOrigin = new Map();
  for (const page of context.pages()) {
    for (const frame of page.frames()) {
      let got = null;
      try {
        got = await frame.evaluate(() => {
          const items = [];
          for (let i = 0; i < sessionStorage.length; i++) { const name = sessionStorage.key(i); items.push({ name, value: sessionStorage.getItem(name) }); }
          return { origin: location.origin, items };
        });
      } catch { /* a frame without storage (about:blank, sandboxed) or one that just navigated */ }
      if (!got || !/^https?:/.test(got.origin)) continue;
      const items = byOrigin.get(got.origin) || new Map();
      for (const { name, value } of got.items) if (name !== MARK && typeof value === 'string') items.set(name, value);
      byOrigin.set(got.origin, items);
    }
  }
  return [...byOrigin].filter(([, items]) => items.size).map(([origin, items]) => ({ origin, items: [...items].map(([name, value]) => ({ name, value })) }));
}

// Everything a later context needs to be logged in, as one JSON-serializable object.
export async function captureAuth(context) {
  const warnings = [];
  let state;
  try { state = await context.storageState({ indexedDB: true }); } catch (e) {
    // Playwright before 1.51, or a database with values that cannot be serialized.
    state = await context.storageState();
    warnings.push(`IndexedDB could not be saved (${String(e?.message || e).split('\n')[0]}): an app that keeps its session there (Firebase Auth) will be logged out when measured.`);
  }
  return { state: { ...state, sessionStorage: await collectSessionStorage(context) }, warnings };
}

// Malformed entries of a hand-edited file count as nothing.
const total = (list, key) => (Array.isArray(list) ? list : []).reduce((n, o) => n + (Array.isArray(o?.[key]) ? o[key].length : 0), 0);
export const authSummary = (state) => ({
  cookies: Array.isArray(state?.cookies) ? state.cookies.length : 0,
  localStorage: total(state?.origins, 'localStorage'),
  indexedDB: total(state?.origins, 'indexedDB'),
  sessionStorage: total(state?.sessionStorage, 'items'),
});

// Capture and write. The file holds live credentials: readable by this user only.
export async function saveAuth(context, file) {
  const { state, warnings } = await captureAuth(context);
  writeFileSync(file, JSON.stringify(state, null, 1), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* a file system without modes */ }
  const summary = authSummary(state);
  if (!summary.cookies && !summary.localStorage && !summary.indexedDB && !summary.sessionStorage)
    warnings.push('The saved state is empty (no cookies, no storage): the browser was probably not logged in yet when it was saved.');
  return { summary, warnings };
}

// ---------- restoring ----------
// Cookies of a session usually have "session", "auth", "token"… in their name.
const SESSION_COOKIE = /sess|auth|token|sid|jwt|login|user|identity|sso|csrf/i;

// Read a file written by saveAuth (or a plain Playwright storage state). Returns what
// newContext() takes as `storageState`, the sessionStorage items for restoreSession(), and
// warnings about a state that can no longer log in. Throws with a message that names the file.
export function loadAuth(file, { now = Date.now() } = {}) {
  let state;
  try { state = JSON.parse(readFileSync(file, 'utf8')); } catch (e) {
    throw new Error(`Cannot read --storage-state ${file}: ${e.code === 'ENOENT' ? 'no such file' : e.message}. Save a login with: node probe.mjs --url <login url> --save-auth ${file}`);
  }
  if (!state || typeof state !== 'object' || Array.isArray(state) || (state.cookies && !Array.isArray(state.cookies)) || (state.origins && !Array.isArray(state.origins)))
    throw new Error(`--storage-state ${file} is not a Playwright storage state ({ cookies, origins }). Save a login with: node probe.mjs --url <login url> --save-auth ${file}`);
  const { sessionStorage, ...storageState } = state;
  const session = {};
  for (const entry of Array.isArray(sessionStorage) ? sessionStorage : []) {
    if (!entry || typeof entry.origin !== 'string' || !Array.isArray(entry.items)) continue;
    const items = entry.items.filter((i) => i && typeof i.name === 'string' && typeof i.value === 'string').map((i) => [i.name, i.value]);
    if (items.length) session[entry.origin] = [...(session[entry.origin] || []), ...items];
  }
  const warnings = [];
  const summary = authSummary(state);
  const expired = (storageState.cookies || []).filter((c) => Number.isFinite(c.expires) && c.expires > 0 && c.expires * 1000 < now);
  const lost = expired.filter((c) => SESSION_COOKIE.test(c.name));
  if (lost.length) warnings.push(`${lost.length} session cookie(s) in ${file} have expired (${lost.slice(0, 3).map((c) => c.name).join(', ')}): the app will probably be logged out. Save the login again with probe.mjs --save-auth.`);
  if (!summary.cookies && !summary.localStorage && !summary.indexedDB && !summary.sessionStorage) warnings.push(`${file} holds no cookies and no storage: it cannot log anything in.`);
  return { storageState, sessionStorage: session, summary, warnings };
}

// The init script that writes the saved sessionStorage items of the page's origin, or null when
// there are none. It runs before the page's own scripts on every document of the context, and
// writes once per tab and origin: later navigations keep what the app stored since (a
// refreshed token, a logout).
export function sessionInitScript(sessionByOrigin) {
  if (!sessionByOrigin || !Object.keys(sessionByOrigin).length) return null;
  return `(() => {
  try {
    const items = ${JSON.stringify(sessionByOrigin)}[location.origin];
    if (!items || sessionStorage.getItem(${JSON.stringify(MARK)})) return;
    sessionStorage.setItem(${JSON.stringify(MARK)}, '1');
    for (const [name, value] of items) if (sessionStorage.getItem(name) === null) sessionStorage.setItem(name, value);
  } catch (e) { /* storage disabled for this document */ }
})();`;
}

// Call once per browser context, after newContext({ storageState: auth.storageState }) and
// before the first page is opened. Returns true when an init script was added.
export async function restoreSession(context, auth) {
  const content = sessionInitScript(auth?.sessionStorage);
  if (!content) return false;
  await context.addInitScript({ content });
  return true;
}

// ---------- did it log in? ----------
// Hosts that only ever show a login.
const AUTH_HOST = /(^|\.)(login\.microsoftonline\.com|login\.microsoft\.com|login\.live\.com|login\.windows\.net|b2clogin\.com|ciamlogin\.com|accounts\.google\.com|auth0\.com|okta\.com|oktapreview\.com|okta-emea\.com|onelogin\.com|amazoncognito\.com|accounts\.dev|clerk\.accounts\.dev|kinde\.com|authkit\.app|workos\.com|descope\.com|stytch\.com|fusionauth\.io|pingone\.com|pingidentity\.com|duosecurity\.com|login\.salesforce\.com|appleid\.apple\.com|id\.atlassian\.com)$/i;
const LOGIN_PATH = /(?:^|\/)(?:log[-_]?in|sign[-_]?in|sso|authenticate|authorize|oauth2?|session\/new|users\/sign_in|openid-connect\/auth|saml2?)(?:\/|\.\w+$|$)/i;
const OAUTH_QUERY = ['client_id', 'redirect_uri', 'response_type', 'SAMLRequest'];
const RETURN_PARAMS = ['returnTo', 'return_to', 'returnUrl', 'ReturnUrl', 'return', 'redirect', 'redirect_to', 'redirectTo', 'redirect_url', 'next', 'callbackUrl', 'callback', 'continue', 'from', 'destination', 'rd', 'target'];

// Pure. Does the page a run landed on look like a login instead of the page that was asked
// for? `requested` and `landed` are URLs; `dom` are facts about the landed page:
// { passwordFields, inputs, signInButtons, controls } (all counts of visible elements).
// Returns null, or { reason, detail }.
export function loginSuspect({ requested, landed, dom = {} } = {}) {
  let r, l;
  try { r = new URL(requested); l = new URL(landed); } catch { return null; }
  if (!/^https?:$/.test(l.protocol)) return null;
  const askedForLogin = LOGIN_PATH.test(r.pathname);
  if (l.hostname !== r.hostname) {
    if (AUTH_HOST.test(l.hostname) || LOGIN_PATH.test(l.pathname) || OAUTH_QUERY.some((k) => l.searchParams.has(k)))
      return { reason: 'auth-origin', detail: `the page redirected to ${l.origin}${l.pathname}, a sign-in service` };
    return null; // another host for another reason (www, a locale domain): not ours to judge
  }
  if (askedForLogin) return null; // measuring the login page itself
  if (l.pathname !== r.pathname) {
    if (LOGIN_PATH.test(l.pathname)) return { reason: 'login-page', detail: `the page redirected to ${l.pathname}` };
    const back = RETURN_PARAMS.map((k) => l.searchParams.get(k)).find((v) => v && r.pathname !== '/' && decoded(v).includes(r.pathname));
    if (back) return { reason: 'login-page', detail: `the page redirected to ${l.pathname} with the requested path as its return address` };
    if (OAUTH_QUERY.filter((k) => l.searchParams.has(k)).length >= 2) return { reason: 'auth-origin', detail: `the page redirected to ${l.pathname}, an OAuth authorization request` };
  }
  // No redirect: a single-page app that renders its login in place (Firebase, MSAL popups).
  const { passwordFields = 0, inputs = 0, signInButtons = 0, controls = 0 } = dom;
  if (passwordFields > 0 && inputs <= 4 && signInButtons > 0) return { reason: 'login-form', detail: 'the page shows a sign-in form (a password field and a sign-in button)' };
  if (!passwordFields && signInButtons > 0 && controls > 0 && controls <= 6 && inputs <= 1) return { reason: 'login-form', detail: 'the page shows little more than a sign-in button' };
  return null;
}
const decoded = (v) => { try { return decodeURIComponent(v); } catch { return v; } };

// Runs in the page: counts of visible elements that tell a login form from an app.
/* c8 ignore start */
function domFacts() {
  const visible = (el) => { const r = el.getBoundingClientRect(); if (!r.width || !r.height) return false; const st = getComputedStyle(el); return st.display !== 'none' && st.visibility !== 'hidden'; };
  const all = (sel) => [...document.querySelectorAll(sel)].filter(visible);
  const SIGN_IN = /^\s*(?:(?:sign|log)[\s-]?in\b|login\b|continue with\b|anmelden\b|einloggen\b|se connecter\b|connexion\b|iniciar sesi[oó]n\b|entrar\b|accedi\b|inloggen\b|войти\b|تسجيل الدخول|登录|ログイン)/i;
  const buttons = all('button, [role="button"], input[type="submit"], a[href]');
  const inputs = all('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, select');
  return {
    passwordFields: all('input[type="password"]').length,
    inputs: inputs.length,
    signInButtons: buttons.filter((b) => SIGN_IN.test(b.getAttribute('aria-label') || b.value || b.innerText || '')).length,
    controls: buttons.length + inputs.length,
  };
}
/* c8 ignore stop */

// After the page was loaded and is ready: null, or a sentence saying that a login page is being
// measured and what to do. `hasAuth`: a --storage-state was given.
export async function checkLanded(page, requestedUrl, { hasAuth = false, file = '.render-doctor/auth.json' } = {}) {
  let dom = {};
  try { dom = await page.evaluate(domFacts); } catch { /* the page navigated: the URL alone decides */ }
  const hit = loginSuspect({ requested: requestedUrl, landed: page.url(), dom });
  return hit ? { ...hit, message: loginMessage(hit, { requestedUrl, hasAuth, file }) } : null;
}
export function loginMessage(hit, { requestedUrl, hasAuth = false, file = '.render-doctor/auth.json' } = {}) {
  const fix = hasAuth
    ? `The saved login (${file}) did not log the app in: it has expired, or the app keeps its session somewhere that was not saved. Save it again: node probe.mjs --url <login url> --save-auth ${file}`
    : `If the app needs a login, save one once: node probe.mjs --url <login url> --save-auth ${file}, then pass --storage-state ${file}`;
  return `NOT LOGGED IN? Asked for ${requestedUrl}, but ${hit.detail}. Unless the scenario signs in itself, this measures the login page, not the app. ${fix}`;
}
