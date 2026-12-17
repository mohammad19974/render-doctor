// node tools/smoke-react17.mjs <npm prefix with react@17.0.2 and react-dom@17.0.2>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scenario = `export default async function ({ page, step, check }) {
  check(await page.evaluate(() => React.version === '17.0.2'), 'expected React 17.0.2');
  await check.text('button', 'Count: 0');
  await step('increment');
  await page.click('button');
  await check.text('button', 'Count: 1');
}`;

function checkReport({ react, pageErrors, metrics, components, behavior }) {
  assert.deepEqual(pageErrors, []);
  assert.equal(react.version, '17.0.2');
  assert.equal(react.buildType, 'development');
  assert.ok(metrics.commits.median >= 2, 'expected mount and update commits');
  assert.ok(metrics.interactionInputs.median > 0, 'expected trusted input');
  assert.equal(metrics.interactionRenders.median, 1);
  const counter = components.find((c) => c.name === 'Counter');
  assert.equal(counter?.byStep.increment?.updates, 1, 'expected one Counter update on click');
  assert.ok(behavior.samples.length >= 2, 'expected two behavior samples');
  for (const { steps } of behavior.samples) {
    for (const [step, label] of [['load', 'Count: 0'], ['increment', 'Count: 1']]) {
      const snap = steps.find((s) => s.step === step);
      assert.ok(snap?.settled && !snap.error, snap?.error || `missing or unsettled ${step} snapshot`);
      assert.ok(snap.texts.some((text) => text.endsWith('\t' + label)), `missing ${label} in snapshot`);
      assert.ok(snap.styles.length && Array.isArray(snap.controls), `incomplete ${step} snapshot`);
    }
  }
}

const html = `<!doctype html>
<div id="root"></div>
<script src="/react.js"></script>
<script src="/react-dom.js"></script>
<script>
  function Counter() {
    const [count, setCount] = React.useState(0);
    return React.createElement('button', { onClick: () => setCount(count + 1) }, 'Count: ' + count);
  }
  ReactDOM.render(React.createElement(Counter), document.getElementById('root'));
</script>`;

const prefix = process.argv[2];
assert.ok(prefix, 'Pass the temporary React 17 npm prefix');
const files = new Map([['/', html]]);
for (const pkg of ['react', 'react-dom']) {
  files.set(`/${pkg}.js`, readFileSync(join(prefix, 'node_modules', pkg, 'umd', `${pkg}.development.js`)));
}
const server = createServer((req, res) => {
  if (!files.has(req.url)) return res.writeHead(404).end();
  res.setHeader('Content-Type', req.url === '/' ? 'text/html' : 'text/javascript');
  res.end(files.get(req.url));
});

const dir = mkdtempSync(join(tmpdir(), 'render-doctor-react17-'));
try {
  writeFileSync(join(dir, 'scenario.mjs'), scenario);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const measure = fileURLToPath(new URL('../skills/fix-rerenders/scripts/measure.mjs', import.meta.url));
  const child = spawn(process.execPath, [measure, '--url', url, '--scenario', 'scenario.mjs',
    '--runs', '1', '--cpu', '1', '--out', 'report.json'], { cwd: dir, stdio: 'inherit' });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, 'measure.mjs failed');
  checkReport(JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')));
  console.log('PASS React 17.0.2 legacy root: click, Counter update and behavior snapshots');
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
