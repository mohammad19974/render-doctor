import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { SCRIPTS, runScript, tmp } from './helpers/report.mjs';
import { behaviorRecorder, compareBehavior } from '../skills/fix-rerenders/scripts/lib/behavior.mjs';

test('measure validates behavior sampling and dynamic text before launching Chrome', () => {
  for (const value of ['0', '1', '2.5', 'NaN']) {
    const r = runScript('measure.mjs', ['--help', '--behavior-samples', value]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /Invalid --behavior-samples/);
  }
  const file = join(tmp(), 'scenario.mjs');
  writeFileSync(file, `export const dynamicText = ['']; export default async function scenario() {}`);
  const r = runScript('measure.mjs', ['--url', 'http://localhost:5173', '--scenario', file, '--chrome', '/nonexistent']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /dynamicText/);
});

test('dynamicText masks only the selected text, keeping adjacent text, style, controls and presence', async (t) => {
  const { chromium } = createRequire(join(SCRIPTS, 'package.json'))('playwright-core');
  let browser;
  try { browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch()); }
  catch { t.skip('no browser to launch'); return; }
  t.after(() => browser.close());
  const page = await browser.newPage();
  const recorder = behaviorRecorder(page, { dynamicText: ['.clock'] });
  const take = async (time, { label = 'Meeting 09:00', color = 'black', checked = false } = {}) => {
    await page.setContent(`<p>${label}<span class="clock" style="color:${color}">${time}<input type="checkbox" ${checked ? 'checked' : ''}></span></p>`);
    const snap = await recorder.take('book');
    assert.ok(!snap.error, snap.error);
    return { samples: [{ steps: [snap] }, { steps: [snap] }] };
  };
  const before = await take('12:30');
  assert.equal(before.samples[0].steps[0].masked, 1);
  const same = compareBehavior(before, await take('12:31'));
  assert.equal(same.status, 'same');
  assert.deepEqual(same.maskedSteps, ['book']);
  for (const [time, options] of [['12:31', { label: 'Meeting 10:00' }], ['12:31', { color: 'red' }],
    ['12:31', { checked: true }], ['', {}]]) {
    assert.equal(compareBehavior(before, await take(time, options)).status, 'changed');
  }
});
