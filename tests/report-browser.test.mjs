import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRIPTS, tmp } from './helpers/report.mjs';
import { renderDashboard } from '../skills/fix-rerenders/scripts/lib/html-report.mjs';

async function start(t) {
  const { chromium } = createRequire(join(SCRIPTS, 'package.json'))('playwright-core');
  let browser;
  try { browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch()); }
  catch (error) {
    if (process.env.CI) throw error;
    t.skip('Chrome unavailable');
    return {};
  }
  t.after(() => browser.close());
  const dir = tmp(), file = join(dir, 'report.html');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { browser, file, url: pathToFileURL(file).href };
}

test('one offline file: switch journeys, inspect step costs and filter components at desktop and phone widths', async (t) => {
  const { browser, file } = await start(t);
  if (!browser) return;
  const verdict = { verdict: 'regressed', behavior: { status: 'same' },
    steps: [{ step: 'type-query', renders: [1, 9], selfMs: [1, 55], inpMs: [24, 72] }],
    components: [{ name: 'SearchBox', renders: [1, 4], selfMs: [3, 25] }, { name: 'Row', renders: [3, 15], selfMs: [1, 20] }],
  };
  const after = { findings: [{ component: 'SearchBox', fix: 'F7', action: 'Move state down', impactMs: 20 }],
    stateActivity: [{ step: 'type-query', api: { requests: 1, peakRequests: 1, gets: 1 }, readerCount: 1,
      readers: [{ component: 'SearchBox', hook: 'useSearch', kind: 'store', changes: 2, equal: 0 }] }] };
  writeFileSync(file, renderDashboard([
    { label: 'Search', verdict, after },
    { label: 'Checkout', verdict: { verdict: 'behavior-changed', behavior: { status: 'changed',
      differences: [{ step: 'pay', kind: 'text', message: 'Order missing </summary><script>alert(1)</script>' }] } } },
  ]));
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  const issues = [];
  page.on('pageerror', (e) => issues.push(e.message));
  page.on('console', (msg) => { if (msg.type() === 'error') issues.push(msg.text()); });
  page.on('request', (req) => { if (req.url() !== pathToFileURL(file).href) issues.push(req.url()); });
  page.on('dialog', async (d) => { issues.push(d.message()); await d.dismiss(); });
  const tab = (name) => page.getByRole('tab', { name, exact: true });
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  for (const width of [1366, 768, 375]) {
    await page.setViewportSize({ width, height: 810 });
    await page.goto(pathToFileURL(file).href);
    await fits();
    await tab('INP').click();
    assert.match(await page.locator('[data-chart]:visible').innerText(), /72/);
    await tab('Diagnosis').click();
    await page.getByText('Move state down', { exact: true }).waitFor();
    await fits();
    await tab('State & API').click();
    await page.getByText(/useSearch \(store\)/).waitFor();
    assert.match(await page.locator('tbody tr:visible').innerText(), /— → 1/);
    await fits();
    await tab('Components').click();
    const order = page.getByRole('combobox', { name: 'Order by' });
    await order.selectOption('renders');
    assert.match(await page.locator('tbody tr:visible').first().innerText(), /Row/);
    await order.selectOption('time');
    assert.match(await page.locator('tbody tr:visible').first().innerText(), /SearchBox/);
    await page.getByRole('searchbox', { name: 'Find a component' }).pressSequentially('row');
    assert.equal(await page.locator('tbody tr:visible').count(), 1);
    assert.match(await page.locator('tbody tr:visible').innerText(), /Row/);
    await fits();
    if (width <= 1000) await page.locator('[data-picker]').click();
    await page.getByRole('tab', { name: /Checkout/ }).click();
    await page.getByText(/Order missing/).first().waitFor();
    assert.equal(await page.getByText('type-query', { exact: true }).first().isVisible(), false);
    await page.emulateMedia({ media: 'print' });
    assert.equal(await page.locator('article:visible').count(), 1);
    await page.emulateMedia({ media: 'screen' });
    await fits();
  }
  assert.deepEqual(issues, []);
});

function manyCases() {
  return Array.from({ length: 21 }, (_, i) => ({
    label: `Example ${i + 1}`,
    verdict: {
      verdict: i === 19 ? 'regressed' : i === 20 ? 'behavior-changed' : 'improved',
      behavior: { status: i === 20 ? 'changed' : 'same' },
      steps: [{ step: 'tiny', renders: [0, 1] }, { step: 'large', renders: [8000, 40] }],
      components: [{ name: 'Same', renders: [1, 1] }, { name: 'Down', renders: [120, 4] }, { name: 'Up', renders: [2, 12] }],
    },
  }));
}

test('21 cases: accessible tabs, review filter, deep links and compact case picker', async (t) => {
  const { browser, file, url } = await start(t);
  if (!browser) return;
  writeFileSync(file, renderDashboard(manyCases()));
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.setDefaultTimeout(2500);
  await page.goto(url);
  const cases = page.getByRole('tablist', { name: 'Cases' });
  const results = cases.getByRole('tab');
  assert.equal(await results.count(), 21);
  assert.ok(await cases.evaluate((el) => el.scrollHeight > el.clientHeight));
  assert.equal(await page.locator('[data-chart]:visible .plot').first().locator('.bar').evaluateAll((bars) =>
    bars[0].offsetWidth === 0 && bars[1].offsetWidth >= 2), true);
  const review = page.getByRole('button', { name: /Needs review/ });
  await review.click();
  assert.equal(await results.count(), 2);
  const active = cases.locator('[aria-selected=true]');
  assert.match(await active.innerText(), /Example 20/);
  const historySize = await page.evaluate(() => history.length);
  await active.press('ArrowDown');
  assert.match(await active.innerText(), /Example 21/);
  await active.press('Home');
  assert.match(await active.innerText(), /Example 20/);
  assert.equal(await page.evaluate(() => history.length), historySize, 'arrow keys should not fill browser history');
  const search = page.getByRole('searchbox', { name: 'Search cases' });
  await search.fill('none');
  assert.equal(await page.locator('article:visible').count(), 0);
  await page.getByText(/No matching cases/).first().waitFor();
  await search.fill('eXaMpLe 21');
  assert.equal(await results.count(), 1);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  assert.equal(await results.count(), 21);
  await page.getByRole('tab', { name: 'Overview' }).press('End');
  const selected = page.getByRole('tab', { name: 'Components', selected: true });
  await selected.waitFor();
  assert.ok(await selected.evaluate((el) => document.activeElement === el));
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('[role=tab]')].every((tab) => {
    const pane = document.getElementById(tab.getAttribute('aria-controls'));
    return tab.id && pane?.getAttribute('role') === 'tabpanel' && pane.getAttribute('aria-labelledby') === tab.id;
  })));
  assert.match(page.url(), /#case=21&tab=components/);
  await page.reload();
  await selected.waitFor();
  assert.match(await active.innerText(), /Example 21/);
  assert.equal(await page.locator('[data-key="components"][aria-selected="true"]').count(), 1);
  await results.first().click();
  await page.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
  await results.last().click();
  await selected.waitFor();
  const order = page.getByRole('combobox', { name: 'Order by' });
  await order.selectOption('delta-desc');
  assert.match(await page.locator('tbody tr:visible').first().innerText(), /Up.*\+10/);
  await order.selectOption('delta-asc');
  assert.match(await page.locator('tbody tr:visible').first().innerText(), /Down.*-116/);
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.goBack();
  await selected.waitFor();
  await page.goto(`${url}#case=999&tab=bad`);
  await page.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
  assert.match(await active.innerText(), /Example 1\b/);
  await page.setViewportSize({ width: 375, height: 780 });
  assert.equal(await cases.isVisible(), false);
  assert.ok((await page.locator('article:visible').boundingBox()).y < 390);
  await review.click();
  assert.match(await page.locator('[data-picker]').innerText(), /2 matches/);
  await page.locator('[data-picker]').click();
  await results.last().click();
  assert.equal(await cases.isVisible(), false);
  assert.match(await page.locator('article:visible h1').innerText(), /BEHAVIOR-CHANGED/);
  await page.getByRole('tab', { name: 'Components' }).click();
  await page.goBack();
  await page.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
  await page.locator('[data-picker]').click();
  assert.equal(await results.count(), 2, 'Back within a case keeps the active filter');
});

test('finding jumps open and focus the right case and side even when every panel reuses P1 and P2', async (t) => {
  const { browser, file, url } = await start(t);
  if (!browser) return;
  const diagnosis = (side) => ({
    findings: [
      { id: 'P1', component: 'Owner', action: `${side} owner` },
      { id: 'P2', component: 'Row', action: `${side} row`, alsoFixedBy: 'P1' },
    ],
    renderReport: { components: [{ name: 'Row', avoidable: 12 }] },
  });
  const cases = manyCases().slice(0, 2).map((entry, i) => ({
    ...entry, before: diagnosis(`${i + 1} before`), after: diagnosis(`${i + 1} after`),
  }));
  writeFileSync(file, renderDashboard(cases));
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  await page.goto(`${url}#case=2&tab=diagnosis&side=before`);
  const jump = page.getByRole('link', { name: 'Fix P2' });
  const target = await jump.getAttribute('href');
  await jump.press('Enter');
  const focused = page.locator('details.finding[open]:has(> summary:focus)');
  await focused.getByText('2 before row', { exact: true }).waitFor();
  assert.equal(await page.locator('.finding[open]').filter({ hasText: /P2/ }).count(), 1);
  await page.getByRole('link', { name: 'May be resolved by P1' }).click();
  await focused.getByText('2 before owner', { exact: true }).waitFor();
  await page.goto(`${url}${target}`);
  await focused.getByText('2 before row', { exact: true }).waitFor();
  await page.getByRole('tab', { name: 'After', exact: true }).click();
  await jump.click();
  await focused.getByText('2 after row', { exact: true }).waitFor();
  await page.getByRole('tab', { name: /Example 1/ }).click();
  await page.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
  await page.getByRole('tab', { name: 'Diagnosis' }).click();
  await page.getByRole('tab', { name: 'After', exact: true, selected: true }).waitFor();
});

test('input borders and waste bars adapt to each theme with at least 3:1 contrast', async (t) => {
  const { browser, file, url } = await start(t);
  if (!browser) return;
  const cases = manyCases().slice(0, 2);
  cases[0].after = { findings: [], renderReport: { causes: [{ cause: 'parent', avoidable: true, pct: 50 }] } };
  writeFileSync(file, renderDashboard(cases));
  const page = await browser.newPage();
  await page.goto(`${url}#case=1&tab=diagnosis`);
  const colors = () => page.evaluate(() => {
    const style = (selector) => getComputedStyle(document.querySelector(selector));
    return [style('.case-tools input').borderColor, style('.case-tools select').borderColor,
      style('.bar.waste').backgroundColor, style('article').backgroundColor];
  });
  const luminance = (color) => color.match(/\d+/g).reduce((sum, channel, i) => {
    const v = Number(channel) / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }, 0);
  const light = await colors();
  await page.getByRole('combobox', { name: 'Theme' }).selectOption('dark');
  const dark = await colors();
  for (let i = 0; i < 3; i++) {
    assert.notEqual(light[i], dark[i]);
    for (const palette of [light, dark]) {
      const [lo, hi] = [palette[i], palette[3]].map(luminance).sort((a, b) => a - b);
      assert.ok((hi + 0.05) / (lo + 0.05) >= 3, `${palette[i]} on ${palette[3]}`);
    }
  }
});

test('offline theme preference, print isolation and readable no-JS fallback', async (t) => {
  const { browser, file, url } = await start(t);
  if (!browser) return;
  writeFileSync(file, renderDashboard(manyCases()));
  const page = await browser.newPage({ colorScheme: 'dark' });
  page.setDefaultTimeout(2500);
  await page.goto(url);
  const scheme = () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
  assert.equal(await scheme(), 'dark');
  const theme = page.getByRole('combobox', { name: 'Theme' });
  await theme.selectOption('light');
  assert.equal(await scheme(), 'light');
  await page.getByRole('checkbox', { name: 'Compact' }).check();
  await page.reload();
  assert.equal(await scheme(), 'light');
  assert.ok(await page.getByRole('checkbox', { name: 'Compact' }).isChecked());
  await theme.selectOption('dark');
  await page.emulateMedia({ media: 'print' });
  assert.equal(await scheme(), 'light');
  assert.equal(await page.locator('article:visible').count(), 1);
  const plain = await browser.newPage({ javaScriptEnabled: false });
  await plain.goto(url);
  assert.equal(await plain.locator('article:visible').count(), 21);
  assert.equal(await plain.locator('button:visible,input:visible,select:visible').count(), 0);
  assert.equal(await plain.locator('table:visible').count(), 21);
});
