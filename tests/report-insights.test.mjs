import { test } from 'node:test';
import assert from 'node:assert/strict';
import { componentInsights } from '../skills/fix-rerenders/scripts/lib/report-insights.mjs';

const text = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const format = { text, num: (n, unit = '') => `${n}${unit}` };
const render = (components, findings) => componentInsights({ renderReport: { components }, findings }, format);

test('ranks up to three positive avoidable counts per run, app first, without sorting the input', () => {
  const rows = Object.freeze([
    { name: 'Library', thirdParty: true, avoidable: 90 }, { name: 'Footer', avoidable: 2, avoidableMs: 80 },
    { name: 'OtherLib', thirdParty: true, avoidable: 30 }, { name: 'Needed', avoidable: 0 },
    { name: 'Row', avoidable: 13.5, avoidableMs: 4, why: [{ cause: 'unstable-props' }] },
  ]);
  const html = render(rows);
  assert.match(html, /Top offenders.*avoidable renders per run/is);
  const list = html.match(/<ol\b[^>]*>(.*?)<\/ol>/s)[1];
  assert.match(list, /Row.*13\.5.*4 ms.*unstable-props.*Footer.*Library.*third-party/is);
  assert.doesNotMatch(list, /OtherLib|Needed|<small><\/small>/);
});

test('shows only the first ranked matching ID or fix code and never prints private details', () => {
  const html = render([
    { name: '<Row>', location: 'private:10', avoidable: 9, why: [{ cause: 'parent', detail: 'private' }] },
    { name: '<Row>', location: 'private:20', avoidable: 5 },
    { name: 'Other', avoidable: 2 },
  ], [
    { component: '<Row>', id: 'P1', location: '?' },
    { component: '<Row>', id: 'P2', componentAt: 'private:10', location: 'private:30', action: 'private', evidence: 'private' },
    { component: '<Row>', id: 'P3', location: 'private:10' },
    { component: 'Other', fix: 'F4+F1' },
  ]);
  assert.match(html, /&lt;Row&gt;.*Fix <code>P2<\/code>.*&lt;Row&gt;.*Other.*Fix <code>F4\+F1<\/code>/s);
  assert.equal(html.match(/P2/g)?.length, 1);
  assert.doesNotMatch(html, /P1|P3|private|<Row>|<script|\sid=/);
});

test('a partial, collapsible owner tree nests unique owners even when rows arrive out of order', () => {
  const html = render([{ name: 'Child', owner: 'App' }, { name: 'App' }, { name: 'Leaf', owner: '<Outside>' }]);
  assert.match(html, /<details[^>]*><summary>Component tree.*partial/is);
  assert.match(html, /App.*?<ul>.*?Child.*?<\/ul>.*?Leaf.*?&lt;Outside&gt;/s);
  assert.doesNotMatch(html, /Top offenders|<Outside>/);
});

test('duplicate owners, self references and cycles do not create false branches or lose rows', () => {
  const html = render([
    { name: 'List' }, { name: 'List' }, { name: 'Row', owner: 'List' },
    { name: 'Self', owner: 'Self' }, { name: 'One', owner: 'Two' }, { name: 'Two', owner: 'One' },
  ]);
  assert.equal(html.match(/<li\b/g)?.length, 6);
  assert.equal(html.match(/<ul\b/g)?.length, 1);
  assert.match(html, /ambiguous/i);
});

test('omits the section when no usable summaries are available', () => {
  assert.equal(componentInsights(null, format), '');
  for (const rows of [undefined, [], [null, {}], [{ name: 'Needed', avoidable: 0 }]]) assert.equal(render(rows), '');
});
