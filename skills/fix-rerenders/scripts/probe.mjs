#!/usr/bin/env node
// Discover routes/links and visible interactive controls on a running app, or capture an
// authenticated Playwright storage state once for --storage-state (cookies, localStorage,
// IndexedDB and sessionStorage: lib/auth.mjs).
//
//   node probe.mjs --url http://localhost:3000 --save-auth .render-doctor/auth.json
//   node probe.mjs --url http://localhost:3000 [--path /builder] [--storage-state .render-doctor/auth.json] [--link-match "/builder/"]
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { ensureOutDir } from './lib/gitignore.mjs';
import { saveAuth, loadAuth, restoreSession, checkLanded } from './lib/auth.mjs';

const here = dirname(fileURLToPath(import.meta.url));
let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch (e) {
  if (e && e.code === 'ERR_MODULE_NOT_FOUND') {
    console.error(`Missing dependencies. Run once:\n  npm install --prefix "${here}"`);
    process.exit(2);
  }
  throw e;
}

function parseArgs(argv) {
  const a = { path: '', waitMs: 5000 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === '--url') a.url = v();
    else if (k === '--path') a.path = v();
    else if (k === '--storage-state') a.storageState = v();
    else if (k === '--save-auth') a.saveAuth = v();
    else if (k === '--wait-url') a.waitUrl = v();
    else if (k === '--wait-selector') a.waitSelector = v();
    else if (k === '--link-match') a.linkMatch = v();
    else if (k === '--wait-ms') a.waitMs = +v();
    else if (k === '--chrome') a.chrome = v();
    else if (k === '--headed') a.headed = true;
    else if (k === '--help' || k === '-h') a.help = true;
  }
  return a;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.url) {
  console.log(`Usage:
  Save login session once:
    node probe.mjs --url <login url> --save-auth .render-doctor/auth.json [--wait-url "**/dashboard"]
  Inspect links and visible controls (buttons, tabs, inputs) to write a scenario:
    node probe.mjs --url <app url> [--path /route] [--storage-state .render-doctor/auth.json]
      [--link-match <regex>] [--wait-selector <css>] [--wait-ms 5000]`);
  process.exit(args.help ? 0 : 2);
}
try { new URL(args.url); } catch { console.error(`Invalid --url: ${args.url}`); process.exit(2); }
let linkRe = null;
if (args.linkMatch) {
  try { linkRe = new RegExp(args.linkMatch, 'i'); } catch (e) { console.error(`Invalid --link-match regex: ${e.message}`); process.exit(2); }
}

async function launch(headed) {
  const opts = { headless: !headed };
  const explicit = args.chrome || process.env.CHROME_PATH;
  if (explicit) return chromium.launch({ ...opts, executablePath: explicit });
  try { return await chromium.launch({ ...opts, channel: 'chrome' }); } catch { return chromium.launch(opts); }
}

const snapshot = (page) => page.evaluate(() => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
  };
  const labelOf = (el) => (
    el.getAttribute('aria-label')
    || el.getAttribute('placeholder')
    || el.getAttribute('title')
    || (el.innerText || el.textContent || '')
  ).replace(/\s+/g, ' ').trim().slice(0, 60);

  const links = [];
  const seenHref = new Set();
  for (const a of document.querySelectorAll('a[href]')) {
    if (!visible(a)) continue;
    const href = a.getAttribute('href');
    if (!href || href.startsWith('javascript:') || seenHref.has(href)) continue;
    seenHref.add(href);
    links.push({ href, text: labelOf(a) });
  }

  const controls = new Map();
  for (const el of document.querySelectorAll('button, [role="button"], [role="tab"], [role="menuitem"], input:not([type="hidden"]), select, textarea')) {
    if (!visible(el)) continue;
    const role = el.getAttribute('role') || el.tagName.toLowerCase();
    const name = labelOf(el);
    const testId = el.getAttribute('data-testid');
    const k = `${role}|${name}|${testId || ''}`;
    const cur = controls.get(k) || { role, name, testId, count: 0 };
    cur.count++;
    controls.set(k, cur);
  }
  return { url: location.href, title: document.title, links, controls: [...controls.values()] };
});

const targetUrl = new URL(args.path || '', args.url).href;
let auth = null;
if (args.storageState) {
  try { auth = loadAuth(args.storageState); } catch (e) { console.error(e.message); process.exit(2); }
  for (const w of auth.warnings) console.log(`! ${w}`);
}
const browser = await launch(Boolean(args.headed || args.saveAuth));
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, storageState: auth?.storageState });
  if (auth) await restoreSession(context, auth); // sessionStorage: Playwright restores the rest
  const page = await context.newPage();
  await page.goto(targetUrl, { waitUntil: 'load' });

  if (args.saveAuth) {
    const out = resolve(args.saveAuth);
    if (args.waitUrl) {
      console.log(`Log in inside the browser window; waiting for URL matching ${args.waitUrl}…`);
      await page.waitForURL(args.waitUrl, { timeout: 300000 });
    } else {
      console.log('Log in inside the browser window, then press Enter here to save storage state…');
      await new Promise((r) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        rl.question('', () => { rl.close(); r(); });
      });
    }
    // The URL changes before the app has stored its tokens (MSAL handles the redirect, Firebase
    // writes IndexedDB after it): let the page settle, or an empty session is saved.
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(500);
    ensureOutDir(out);
    const { summary, warnings } = await saveAuth(context, out);
    console.log(`Saved login → ${out}: ${summary.cookies} cookie(s), ${summary.localStorage} localStorage, ${summary.sessionStorage} sessionStorage item(s), ${summary.indexedDB} IndexedDB database(s).`);
    for (const w of warnings) console.log(`! ${w}`);
    console.log(`Never commit this file; pass --storage-state "${args.saveAuth}" to measure.mjs.`);
    if (basename(dirname(out)) !== '.render-doctor') console.log(`! ${args.saveAuth} is outside .render-doctor/ (which ignores itself in git): add it to .gitignore, it holds your session.`);
    process.exit(0);
  }

  // Wait for SPA hydration: explicit selector, else networkidle + polling until controls appear.
  const deadline = Date.now() + Math.max(0, args.waitMs);
  if (args.waitSelector) {
    await page.waitForSelector(args.waitSelector, { state: 'visible', timeout: Math.max(1000, args.waitMs) });
  } else {
    const idleTimeout = Math.min(Math.max(args.waitMs, 1000), 8000);
    await page.waitForLoadState('networkidle', { timeout: idleTimeout }).catch(() => {});
  }
  let info = await snapshot(page);
  while (!args.waitSelector && info.controls.length <= 2 && info.links.length === 0 && Date.now() < deadline) {
    await page.waitForTimeout(400);
    info = await snapshot(page);
  }

  const matchedLinks = linkRe ? info.links.filter((l) => linkRe.test(l.href) || linkRe.test(l.text)) : info.links;
  console.log(`Page: ${info.url}${info.title ? ` (${info.title})` : ''}`);
  console.log(`Visible links (${matchedLinks.length}${linkRe ? ` matching /${args.linkMatch}/i` : ''}):`);
  for (const l of matchedLinks.slice(0, 30)) console.log(`  ${l.href}${l.text ? `  — "${l.text}"` : ''}`);
  console.log(`Visible interactive controls (${info.controls.length} distinct):`);
  for (const c of info.controls.slice(0, 40)) {
    const dup = c.count > 1 ? `  (×${c.count} — use exact/scoped selector or .first())` : '';
    const tid = c.testId ? ` [data-testid="${c.testId}"]` : '';
    console.log(`  ${c.role.padEnd(10)} ${c.name ? JSON.stringify(c.name) : '(unnamed)'}${tid}${dup}`);
  }
  const login = await checkLanded(page, targetUrl, { hasAuth: Boolean(auth), file: args.storageState || '.render-doctor/auth.json' });
  if (login) console.log(`! ${login.message}`);
  if (info.controls.length <= 2 && matchedLinks.length === 0) {
    console.log(`! Only ${info.controls.length} visible control(s) found — the page may not have finished rendering or may have redirected to login. Re-run with --wait-ms 10000 or --wait-selector "<css>".`);
  }
} finally {
  await browser.close();
}
