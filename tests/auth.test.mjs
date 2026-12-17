// A saved login: what is stored, how sessionStorage comes back, and how a login page is told
// from the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { saveAuth, loadAuth, restoreSession, sessionInitScript, authSummary, loginSuspect, loginMessage, checkLanded } from '../skills/fix-rerenders/scripts/lib/auth.mjs';
import { tmp, SCRIPTS, runScript } from './helpers/report.mjs';

const APP = 'https://app.example.com';
const stateFile = (state) => { const f = join(tmp(), 'auth.json'); writeFileSync(f, typeof state === 'string' ? state : JSON.stringify(state)); return f; };

// ---------- the file ----------
test('loadAuth: sessionStorage is split from what Playwright takes; a plain Playwright state still loads', () => {
  const state = {
    cookies: [{ name: 'sid', value: 'x', domain: 'app.example.com', path: '/', expires: -1 }],
    origins: [{ origin: APP, localStorage: [{ name: 'theme', value: 'dark' }], indexedDB: [{ name: 'firebaseLocalStorageDb', version: 1, stores: [] }] }],
    sessionStorage: [{ origin: APP, items: [{ name: 'msal.token.keys', value: '{"idToken":[]}' }, { name: 'msal.account', value: 'a' }] }, { origin: 'bad' }, null],
  };
  const auth = loadAuth(stateFile(state));
  assert.deepEqual(Object.keys(auth.storageState), ['cookies', 'origins']); // nothing Playwright does not know
  assert.deepEqual(auth.storageState.origins[0].indexedDB[0].name, 'firebaseLocalStorageDb');
  assert.deepEqual(auth.sessionStorage, { [APP]: [['msal.token.keys', '{"idToken":[]}'], ['msal.account', 'a']] });
  assert.deepEqual(auth.summary, { cookies: 1, localStorage: 1, indexedDB: 1, sessionStorage: 2 });
  assert.deepEqual(auth.warnings, []);
  const plain = loadAuth(stateFile({ cookies: state.cookies, origins: [] }));
  assert.deepEqual(plain.sessionStorage, {});
  assert.equal(sessionInitScript(plain.sessionStorage), null);
});

test('loadAuth: a missing or wrong file says what to do; an expired or empty state warns', () => {
  assert.throws(() => loadAuth(join(tmp(), 'nope.json')), /Cannot read --storage-state .*no such file.*probe\.mjs --url <login url> --save-auth/);
  assert.throws(() => loadAuth(stateFile('{not json')), /Cannot read --storage-state/);
  assert.throws(() => loadAuth(stateFile('[]')), /is not a Playwright storage state/);
  assert.throws(() => loadAuth(stateFile({ cookies: 'x' })), /is not a Playwright storage state/);
  const now = Date.parse('2026-06-01T00:00:00Z');
  const cookie = (name, expires) => ({ name, value: 'x', domain: 'app.example.com', path: '/', expires });
  const expired = loadAuth(stateFile({ cookies: [cookie('__Secure-next-auth.session-token', now / 1000 - 60), cookie('theme', now / 1000 - 60), cookie('other_session', now / 1000 + 3600)], origins: [] }), { now });
  assert.equal(expired.warnings.length, 1);
  assert.match(expired.warnings[0], /1 session cookie\(s\).*have expired \(__Secure-next-auth\.session-token\)/);
  assert.match(loadAuth(stateFile({ cookies: [], origins: [] })).warnings[0], /holds no cookies and no storage/);
  assert.deepEqual(loadAuth(stateFile({ cookies: [cookie('sid', -1)], origins: [] }), { now }).warnings, []); // a session cookie has no expiry
});

// ---------- sessionStorage comes back through an init script ----------
function runInit(script, origin, existing = {}) {
  const store = new Map(Object.entries(existing));
  const sessionStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  vm.runInNewContext(script, { location: { origin }, sessionStorage });
  return { store, sessionStorage };
}

test('the init script writes the items of the page\'s own origin, once per tab', () => {
  const script = sessionInitScript({ [APP]: [['msal.account', 'a'], ['msal.token', 't']], 'https://other.example.com': [['x', '1']] });
  const first = runInit(script, APP);
  assert.equal(first.store.get('msal.account'), 'a');
  assert.equal(first.store.get('msal.token'), 't');
  assert.equal(first.store.has('x'), false); // another origin's items never leak
  // The app logs out, then navigates: the init script runs again and must not log it back in.
  first.sessionStorage.removeItem('msal.token');
  vm.runInNewContext(script, { location: { origin: APP }, sessionStorage: first.sessionStorage });
  assert.equal(first.store.has('msal.token'), false);
  // What the app already stored wins; an origin without saved items is left alone.
  assert.equal(runInit(script, APP, { 'msal.account': 'newer' }).store.get('msal.account'), 'newer');
  assert.equal(runInit(script, 'https://third.example.com').store.size, 0);
  // Storage that throws (a sandboxed document) must not break the page.
  assert.doesNotThrow(() => vm.runInNewContext(script, { location: { origin: APP }, sessionStorage: { getItem() { throw new Error('denied'); } } }));
});

test('values with quotes, newlines and </script> survive the init script', () => {
  const value = '{"a":"</script><b>\\n \'"}';
  assert.equal(runInit(sessionInitScript({ [APP]: [['k', value]] }), APP).store.get('k'), value);
});

// ---------- login page or app? ----------
const suspect = (requested, landed, dom) => loginSuspect({ requested, landed, dom })?.reason ?? null;

test('a redirect to a sign-in service or a login path is a login page', () => {
  assert.equal(suspect(`${APP}/dashboard`, 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=1&redirect_uri=x'), 'auth-origin');
  assert.equal(suspect(`${APP}/dashboard`, 'https://acme.eu.auth0.com/u/login?state=abc'), 'auth-origin');
  assert.equal(suspect(`${APP}/dashboard`, 'https://accounts.google.com/v3/signin/identifier'), 'auth-origin');
  assert.equal(suspect('http://localhost:3000/app', 'http://keycloak.local:8080/realms/acme/protocol/openid-connect/auth?client_id=web&response_type=code'), 'auth-origin');
  assert.equal(suspect(`${APP}/dashboard`, `${APP}/login?next=%2Fdashboard`), 'login-page');
  assert.equal(suspect(`${APP}/dashboard`, `${APP}/auth/sign-in`), 'login-page');
  assert.equal(suspect(`${APP}/dashboard`, `${APP}/api/auth/signin?callbackUrl=${encodeURIComponent(`${APP}/dashboard`)}`), 'login-page');
  assert.equal(suspect(`${APP}/dashboard/reports`, `${APP}/welcome?returnTo=%2Fdashboard%2Freports`), 'login-page'); // unknown path, but it remembers where to return
  assert.match(loginSuspect({ requested: `${APP}/dashboard`, landed: `${APP}/login` }).detail, /redirected to \/login/);
});

test('ordinary redirects and the login page measured on purpose are not flagged', () => {
  assert.equal(suspect(`${APP}/`, `${APP}/dashboard`), null);
  assert.equal(suspect(`${APP}/dashboard`, `${APP}/dashboard?tab=1`), null);
  assert.equal(suspect('http://example.com/', 'https://www.example.com/'), null);
  assert.equal(suspect(`${APP}/login`, `${APP}/login`, { passwordFields: 1, inputs: 2, signInButtons: 1, controls: 4 }), null); // asked for it
  assert.equal(suspect(`${APP}/blog/sign-in-with-passkeys-explained`, `${APP}/blog/sign-in-with-passkeys-explained`), null);
  assert.equal(suspect('not a url', `${APP}/login`), null);
  assert.equal(suspect(`${APP}/dashboard`, 'about:blank'), null);
});

test('a single-page app that renders its login in place is recognized by the form, not the URL', () => {
  // Firebase / MSAL apps: same URL, the login component instead of the app.
  assert.equal(suspect(`${APP}/dashboard`, `${APP}/dashboard`, { passwordFields: 1, inputs: 2, signInButtons: 1, controls: 5 }), 'login-form');
  assert.equal(suspect(`${APP}/dashboard`, `${APP}/dashboard`, { passwordFields: 0, inputs: 0, signInButtons: 2, controls: 3 }), 'login-form'); // "Continue with Google"
  // An app page that happens to have a password field or a sign-in link is not a login page.
  assert.equal(suspect(`${APP}/settings`, `${APP}/settings`, { passwordFields: 2, inputs: 9, signInButtons: 0, controls: 30 }), null);
  assert.equal(suspect(`${APP}/`, `${APP}/`, { passwordFields: 0, inputs: 1, signInButtons: 1, controls: 40 }), null);
  assert.equal(suspect(`${APP}/dashboard`, `${APP}/dashboard`, {}), null);
});

test('the message says what was asked for, what happened, and the command that fixes it', () => {
  const hit = loginSuspect({ requested: `${APP}/dashboard`, landed: `${APP}/login` });
  const withAuth = loginMessage(hit, { requestedUrl: `${APP}/dashboard`, hasAuth: true, file: '.render-doctor/auth.json' });
  assert.match(withAuth, /^NOT LOGGED IN\? Asked for https:\/\/app\.example\.com\/dashboard, but the page redirected to \/login\./);
  assert.match(withAuth, /did not log the app in.*probe\.mjs --url <login url> --save-auth \.render-doctor\/auth\.json/);
  assert.match(loginMessage(hit, { requestedUrl: `${APP}/dashboard` }), /then pass --storage-state \.render-doctor\/auth\.json/);
});

test('probe.mjs refuses an unreadable --storage-state with the command to create it', () => {
  const r = runScript('probe.mjs', ['--url', 'http://127.0.0.1:9/', '--storage-state', join(tmp(), 'missing.json')]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Cannot read --storage-state .*probe\.mjs --url <login url> --save-auth/);
});

// ---------- with a real browser ----------
// A tiny app that keeps its session the three ways real ones do, and shows a login form when
// one is missing. Skipped where no browser can be launched.
const PAGE = `<!doctype html><title>t</title><body><div id="root"></div><script>
const idb = () => new Promise((resolve, reject) => {
  const open = indexedDB.open('firebaseLocalStorageDb', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('firebaseLocalStorage', { keyPath: 'fbase_key' });
  open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
});
window.login = async () => {
  sessionStorage.setItem('msal.token', 'session-token');
  localStorage.setItem('theme', 'dark');
  const db = await idb();
  await new Promise((r) => { const tx = db.transaction('firebaseLocalStorage', 'readwrite'); tx.objectStore('firebaseLocalStorage').put({ fbase_key: 'firebase:authUser', value: { uid: 'u1' } }); tx.oncomplete = r; });
};
window.session = async () => {
  const db = await idb();
  const user = await new Promise((r) => { const g = db.transaction('firebaseLocalStorage').objectStore('firebaseLocalStorage').get('firebase:authUser'); g.onsuccess = () => r(g.result); });
  return { session: sessionStorage.getItem('msal.token'), local: localStorage.getItem('theme'), firebase: user ? user.value.uid : null };
};
window.session().then((s) => {
  document.getElementById('root').innerHTML = s.session && s.firebase
    ? '<h1>Dashboard</h1><button>Add row</button><input placeholder="Search">'
    : '<form><input type="email"><input type="password"><button>Sign in</button></form>';
  document.body.dataset.ready = '1';
});
</script>`;

test('a session in IndexedDB and sessionStorage survives into a new context; without it the login form is recognized', async (t) => {
  let chromium;
  try { ({ chromium } = createRequire(join(SCRIPTS, 'package.json'))('playwright-core')); } catch { t.skip('playwright-core is not installed'); return; }
  let browser;
  try { browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch()); } catch { t.skip('no browser to launch'); return; }
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/dashboard`;
  try {
    const ready = (page) => page.waitForSelector('body[data-ready]');
    // Log in, save.
    const first = await browser.newContext();
    const page = await first.newPage();
    await page.goto(url); await ready(page);
    assert.equal((await checkLanded(page, url)).reason, 'login-form'); // logged out: the form
    await page.evaluate(() => window.login());
    const file = join(tmp(), 'auth.json');
    const saved = await saveAuth(first, file);
    assert.deepEqual(saved.warnings, []);
    assert.deepEqual(saved.summary, { cookies: 0, localStorage: 1, indexedDB: 1, sessionStorage: 1 });
    assert.equal(statSync(file).mode & 0o077, 0); // credentials: this user only
    assert.equal(authSummary(JSON.parse(readFileSync(file, 'utf8'))).sessionStorage, 1);
    await first.close();

    // A new context from the file: logged in, the app is shown.
    const auth = loadAuth(file);
    const second = await browser.newContext({ storageState: auth.storageState });
    assert.equal(await restoreSession(second, auth), true);
    const p2 = await second.newPage();
    await p2.goto(url); await ready(p2);
    assert.deepEqual(await p2.evaluate(() => window.session()), { session: 'session-token', local: 'dark', firebase: 'u1' });
    assert.equal(await checkLanded(p2, url, { hasAuth: true }), null);
    await second.close();

    // The file given to Playwright directly (measure.mjs before it calls restoreSession): the
    // extra key is ignored, IndexedDB is back, sessionStorage is not, and the check says so.
    const third = await browser.newContext({ storageState: file });
    const p3 = await third.newPage();
    await p3.goto(url); await ready(p3);
    assert.deepEqual(await p3.evaluate(() => window.session()), { session: null, local: 'dark', firebase: 'u1' });
    const warn = await checkLanded(p3, url, { hasAuth: true, file });
    assert.equal(warn.reason, 'login-form');
    assert.match(warn.message, /NOT LOGGED IN\?.*shows a sign-in form.*did not log the app in/);
    await third.close();
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
});
