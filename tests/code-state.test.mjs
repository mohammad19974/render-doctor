import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmp } from './helpers/report.mjs';
import { codeState, isSourcePath } from '../skills/fix-rerenders/scripts/lib/code-state.mjs';

test('isSourcePath: what the page loads is source', () => {
  for (const p of ['src/App.jsx', 'a.ts', 'styles.scss', 'page.mdx', 'icon.svg', 'App.vue', 'x.svelte', 'y.astro', '.env', '.env.local', 'data.json'])
    assert.equal(isSourcePath(p), true, p);
});

test('isSourcePath: tests, stories, mocks, lockfiles, node_modules, .render-doctor and docs are not source', () => {
  for (const p of ['src/a.test.tsx', 'b.spec.js', 'c.stories.tsx', '__tests__/d.js', '__mocks__/e.js', 'package-lock.json',
    'node_modules/x/y.js', '.render-doctor/scenario.mjs', 'README.md'])
    assert.equal(isSourcePath(p), false, p);
  assert.equal(isSourcePath(undefined), false);
  assert.equal(isSourcePath(null), false);
});

const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
const put = (root, rel, body) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); };

function repo() {
  const root = tmp();
  assert.equal(git(root, 'init', '-q').status, 0);
  put(root, 'src/App.jsx', 'export default () => 1;\n');
  put(root, 'README.md', '# hi\n');
  git(root, 'add', '-A');
  assert.equal(git(root, 'commit', '-q', '-m', 'init').status, 0);
  return root;
}

test('codeState: returns { hash, files } and is stable across calls', () => {
  const root = repo();
  const a = codeState(root);
  assert.match(a.hash, /^[0-9a-f]{16}$/);
  assert.equal(a.files, 1);
  assert.deepEqual(codeState(root), a);
});

test('codeState: changes when a tracked source file changes (unstaged) or a new source file appears', () => {
  const root = repo();
  const base = codeState(root).hash;
  put(root, 'src/App.jsx', 'export default () => 22222;\n');
  const edited = codeState(root);
  assert.notEqual(edited.hash, base);
  put(root, 'src/New.jsx', 'export default () => 3;\n');
  const added = codeState(root);
  assert.notEqual(added.hash, edited.hash);
  assert.equal(added.files, 2);
});

// Racy git: an edit of the same size in the same second as the last index write keeps the file's
// stat as the index recorded it; git re-reads such files only while the index keeps its own mtime.
test('codeState: an edit of the same size right after a commit is seen (racily clean files are re-read)', () => {
  for (let i = 0; i < 20; i++) {
    const root = repo();
    const base = codeState(root).hash;
    put(root, 'src/App.jsx', 'export default () => 2;\n');
    assert.notEqual(codeState(root).hash, base, `attempt ${i + 1}`);
  }
});

test('codeState: tests and docs do not change it', () => {
  const root = repo();
  const base = codeState(root);
  put(root, 'src/App.test.jsx', 'test("x", () => {});\n');
  put(root, 'README.md', '# changed\n');
  assert.deepEqual(codeState(root), base);
});

test('codeState: depends on content, not on commits', () => {
  const root = repo();
  put(root, 'src/App.jsx', 'export default () => 22222;\n');
  const measured = codeState(root);
  git(root, 'add', '-A');
  assert.equal(git(root, 'commit', '-q', '-m', 'measured code').status, 0);
  assert.deepEqual(codeState(root), measured);
});

test('codeState: never touches the repository index', () => {
  const root = repo();
  put(root, 'src/App.jsx', 'export default () => 22222;\n');
  put(root, 'src/New.jsx', 'export default () => 3;\n');
  const snapshot = () => [git(root, 'ls-files', '-s').stdout, git(root, 'status', '--porcelain').stdout];
  const before = snapshot();
  assert.ok(codeState(root));
  assert.deepEqual(snapshot(), before);
  assert.match(before[1], /\?\? src\/New\.jsx/, 'the new file must still be untracked');
});

test('codeState: null outside a git repository', () => {
  assert.equal(codeState(tmp()), null);
});

test('codeState: leaves no render-doctor-index folder behind', () => {
  const root = repo();
  put(root, 'src/New.jsx', 'export default () => 3;\n');
  // Its own temp folder for the call, so what other test processes create meanwhile cannot show up here.
  const plainDir = tmp();
  const scratch = mkdtempSync(join(tmpdir(), 'rpa-tmpdir-'));
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  try {
    assert.equal(tmpdir(), scratch, 'os.tmpdir() follows TMPDIR');
    assert.ok(codeState(root));
    assert.equal(codeState(plainDir), null);
    assert.deepEqual(readdirSync(scratch).filter((n) => n.startsWith('render-doctor-index')), []);
    assert.deepEqual(readdirSync(scratch), [], 'nothing else either');
  } finally {
    if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
  }
});
