import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync, existsSync, readFileSync, realpathSync, symlinkSync, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmp, REPO } from './helpers/report.mjs';
import { codeState } from '../skills/fix-rerenders/scripts/lib/code-state.mjs';

const hook = (name, input, extraEnv = {}) => {
  const env = { ...process.env, ...extraEnv };
  if (!('CLAUDE_PROJECT_DIR' in extraEnv)) delete env.CLAUDE_PROJECT_DIR;
  const r = spawnSync(process.execPath, [join(REPO, 'hooks', name)], { input: JSON.stringify(input), encoding: 'utf8', env });
  return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr };
};
const stop = (input, env) => hook('require-verdict.mjs', input, env);
const at = (path, secondsAgo) => { const t = Date.now() / 1000 - secondsAgo; utimesSync(path, t, t); };
const put = (root, rel, body) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); };
const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

// A session folder in `root` (default: a fresh temp dir). `active`: the content of ACTIVE.
function session({ root = tmp(), active = '', before = true, after = true, verdict = null, ages = {} } = {}) {
  const d = join(root, '.render-doctor');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'ACTIVE'), active); at(join(d, 'ACTIVE'), ages.active ?? 100);
  if (before) { writeFileSync(join(d, 'before.json'), '{}'); at(join(d, 'before.json'), 90); }
  if (after) { writeFileSync(join(d, 'after.json'), '{}'); at(join(d, 'after.json'), 20); }
  if (verdict) { writeFileSync(join(d, 'verdict.json'), JSON.stringify({ after: join(d, 'after.json'), ...verdict })); at(join(d, 'verdict.json'), 10); }
  return { cwd: root, d };
}

// ---------- Stop: blocking at most once in a row, by this hook's own block ----------
test('Stop: stop_hook_active without a previous block by this hook (another plugin blocked first) still blocks; the next stop gives up', () => {
  const { cwd, d } = session({ before: false, after: false });
  const first = stop({ cwd, session_id: 's1', stop_hook_active: true });
  assert.equal(first.out.decision, 'block');
  assert.match(first.out.reason, /baseline/);
  assert.equal(readFileSync(join(d, 'STOP-BLOCKED'), 'utf8').trim(), 's1');
  const second = stop({ cwd, session_id: 's1', stop_hook_active: true });
  assert.equal(second.out.decision, undefined);
  assert.match(second.out.systemMessage, /without a fresh IMPROVED verdict \(cleared \.render-doctor\/ACTIVE\)/);
  assert.equal(existsSync(join(d, 'ACTIVE')), false);
  assert.equal(existsSync(join(d, 'STOP-BLOCKED')), false);
});

test('Stop: a STOP-BLOCKED left by another session does not make this one give up', () => {
  const { cwd, d } = session({ before: false, after: false });
  writeFileSync(join(d, 'STOP-BLOCKED'), 'other\n');
  const r = stop({ cwd, session_id: 's1', stop_hook_active: true });
  assert.equal(r.out.decision, 'block');
  assert.equal(existsSync(join(d, 'ACTIVE')), true);
});

test('Stop: a proven session clears STOP-BLOCKED', () => {
  const { cwd, d } = session({ verdict: { verdict: 'improved' } });
  writeFileSync(join(d, 'STOP-BLOCKED'), 's1\n');
  const r = stop({ cwd, session_id: 's1', stop_hook_active: true });
  assert.equal(r.out, null);
  assert.equal(existsSync(join(d, 'STOP-BLOCKED')), false);
});

// ---------- Owner isolation ----------
test('hooks: ACTIVE started by another Claude session (session=abc) is ignored by session xyz, honored by abc', () => {
  const { cwd } = session({ active: '2026-12-10T00:00:00.000Z\nsession=abc\n', before: false, after: false });
  const other = stop({ cwd, session_id: 'xyz' });
  assert.equal(other.code, 0);
  assert.equal(other.out.decision, undefined, 'never blocks another session');
  assert.match(other.out.systemMessage, /another Claude Code session is active/);
  const owner = stop({ cwd, session_id: 'abc' });
  assert.equal(owner.out.decision, 'block');
  assert.match(owner.out.reason, /baseline/);
});

test('hooks: ACTIVE without a session line applies to any session_id', () => {
  const { cwd } = session({ active: '2026-12-10T00:00:00.000Z\n', before: false, after: false });
  assert.equal(stop({ cwd, session_id: 'whatever' }).out.decision, 'block');
});

test('track-edit: another session\'s ACTIVE is ignored, the owner\'s is tracked', () => {
  const { cwd, d } = session({ active: 'session=abc\n' });
  const input = (session_id) => ({ cwd, session_id, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'src', 'App.jsx') } });
  assert.equal(hook('track-edit.mjs', input('xyz')).out, null);
  assert.equal(existsSync(join(d, 'last-edit.json')), false);
  hook('track-edit.mjs', input('abc'));
  assert.equal(JSON.parse(readFileSync(join(d, 'last-edit.json'), 'utf8')).file, 'src/App.jsx');
});

// ---------- Monorepo pointer ----------
test('Stop: the repository-root pointer ACTIVE-APP leads the hook to the app session', () => {
  const root = tmp();
  put(root, '.render-doctor/ACTIVE-APP', 'apps/web\n');
  session({ root: join(root, 'apps', 'web'), before: false, after: false });
  const r = stop({ cwd: root, session_id: 's1' }, { CLAUDE_PROJECT_DIR: root });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /baseline/);
  assert.equal(stop({ cwd: root, session_id: 's1' }).out.decision, 'block', 'cwd alone is enough');
});

test('Stop: a pointer that leads outside its repository is ignored', () => {
  const parent = tmp();
  const root = join(parent, 'repo');
  put(root, '.render-doctor/ACTIVE-APP', '../outside\n');
  session({ root: join(parent, 'outside'), before: false, after: false });
  const r = stop({ cwd: root, session_id: 's1' }, { CLAUDE_PROJECT_DIR: root });
  assert.equal(r.code, 0);
  assert.equal(r.out, null);
});

// ---------- session.mjs start/end in a monorepo, with the Claude Code session id ----------
const SESSION_SCRIPT = join(REPO, 'skills/fix-rerenders/scripts/session.mjs');
const sessionCmd = (cmd, app, env = {}) => spawnSync(process.execPath, [SESSION_SCRIPT, cmd, '--cwd', app], { encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: '', ...env } });

test('session.mjs: start writes session=<id> and the root pointer, end removes ACTIVE and the pointer', () => {
  const root = realpathSync(tmp()); // git reports real paths; /var is a symlink on macOS (see the skipped test below)
  assert.equal(git(root, 'init', '-q').status, 0);
  const app = join(root, 'apps', 'web');
  mkdirSync(app, { recursive: true });
  const started = sessionCmd('start', app, { CLAUDE_CODE_SESSION_ID: 's-1' });
  assert.equal(started.status, 0, started.stderr);
  assert.match(readFileSync(join(app, '.render-doctor', 'ACTIVE'), 'utf8'), /^session=s-1$/m);
  assert.equal(readFileSync(join(root, '.render-doctor', 'ACTIVE-APP'), 'utf8').trim(), 'apps/web');
  const ended = sessionCmd('end', app);
  assert.equal(ended.status, 0, ended.stderr);
  assert.equal(existsSync(join(app, '.render-doctor', 'ACTIVE')), false);
  assert.equal(existsSync(join(root, '.render-doctor', 'ACTIVE-APP')), false);
});

// git names the real path (macOS tmp dirs: /var -> /private/var): session.mjs compares real paths.
test('session.mjs: the pointer is also written when --cwd goes through a symlink', () => {
  const real = realpathSync(tmp());
  assert.equal(git(real, 'init', '-q').status, 0);
  mkdirSync(join(real, 'apps', 'web'), { recursive: true });
  const link = join(tmp(), 'link');
  symlinkSync(real, link);
  assert.equal(sessionCmd('start', join(link, 'apps', 'web')).status, 0);
  assert.equal(readFileSync(join(real, '.render-doctor', 'ACTIVE-APP'), 'utf8').trim(), 'apps/web');
});

test('hooks: a pointer through a symlink that leaves the repository is ignored', () => {
  const root = realpathSync(tmp());
  const elsewhere = realpathSync(tmp()); // another project with an active session
  mkdirSync(join(elsewhere, 'web', '.render-doctor'), { recursive: true });
  writeFileSync(join(elsewhere, 'web', '.render-doctor', 'ACTIVE'), 'x\n');
  symlinkSync(elsewhere, join(root, 'apps'));
  mkdirSync(join(root, '.render-doctor'), { recursive: true });
  writeFileSync(join(root, '.render-doctor', 'ACTIVE-APP'), 'apps/web\n');
  const r = spawnSync(process.execPath, [join(REPO, 'hooks/require-verdict.mjs')], { input: JSON.stringify({ cwd: root }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '', 'nothing is enforced, written or cleared for a session outside the repository');
  assert.equal(existsSync(join(elsewhere, 'web', '.render-doctor', 'ACTIVE')), true);
  assert.equal(existsSync(join(elsewhere, 'web', '.render-doctor', 'STOP-BLOCKED')), false);
});

test('session.mjs: start without a Claude Code session id writes no session line', () => {
  const script = join(REPO, 'skills/fix-rerenders/scripts/session.mjs');
  const dir = tmp();
  const env = { ...process.env }; delete env.CLAUDE_CODE_SESSION_ID;
  assert.equal(spawnSync(process.execPath, [script, 'start', '--cwd', dir], { encoding: 'utf8', env }).status, 0);
  assert.doesNotMatch(readFileSync(join(dir, '.render-doctor', 'ACTIVE'), 'utf8'), /session=/);
});

// ---------- Stop: the verdict covers the code it measured ----------
function provenRepo() {
  const root = tmp();
  assert.equal(git(root, 'init', '-q').status, 0);
  put(root, 'src/App.jsx', 'export default () => 1;\n');
  put(root, 'src/App.test.jsx', 'test("x", () => {});\n');
  git(root, 'add', '-A');
  assert.equal(git(root, 'commit', '-q', '-m', 'init').status, 0);
  const state = codeState(root);
  assert.ok(state, 'codeState must work in the temp repo');
  const s = session({ root, verdict: { verdict: 'improved', codeState: state } });
  return { ...s, root };
}

test('Stop: a verdict whose code fingerprint matches the code now is accepted', () => {
  const { cwd } = provenRepo();
  assert.equal(stop({ cwd, session_id: 's1' }).out, null);
});

test('Stop: a source edit made outside the Write/Edit tools (shell, formatter, git) voids the proof', () => {
  const { cwd, d, root } = provenRepo();
  writeFileSync(join(root, 'src', 'App.jsx'), 'export default () => 22222;\n');
  assert.equal(existsSync(join(d, 'last-edit.json')), false, 'no track-edit call happened');
  const r = stop({ cwd, session_id: 's1' });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /source code changed after the last measurement/);
});

test('Stop: a new untracked source file also voids the proof', () => {
  const { cwd, root } = provenRepo();
  put(root, 'src/New.jsx', 'export default () => 3;\n');
  assert.match(stop({ cwd, session_id: 's1' }).out.reason, /source code changed after the last measurement/);
});

test('Stop: changing only a test file or docs keeps the proof', () => {
  const { cwd, root } = provenRepo();
  writeFileSync(join(root, 'src', 'App.test.jsx'), 'test("y", () => {});\n');
  put(root, 'README.md', '# docs\n');
  assert.equal(stop({ cwd, session_id: 's1' }).out, null);
});

test('Stop: committing the measured code keeps the proof (the fingerprint is content, not commits)', () => {
  const { cwd, d, root } = provenRepo();
  writeFileSync(join(root, 'src', 'App.jsx'), 'export default () => 22222;\n');
  const measured = codeState(root);
  writeFileSync(join(d, 'verdict.json'), JSON.stringify({ verdict: 'improved', after: join(d, 'after.json'), codeState: measured }));
  assert.equal(stop({ cwd, session_id: 's1' }).out, null);
  git(root, 'add', '-A');
  assert.equal(git(root, 'commit', '-q', '-m', 'measured code').status, 0);
  assert.equal(stop({ cwd, session_id: 's1' }).out, null);
});

// ---------- PostToolUse: which edits count as source ----------
test('track-edit: tests and stories are not recorded; .vue, .mdx and .svg files are', () => {
  const { cwd, d } = session({ verdict: { verdict: 'improved' } });
  const edit = (rel) => hook('track-edit.mjs', { cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, rel) } });
  edit('src/a.test.tsx');
  edit('x.stories.tsx');
  assert.equal(existsSync(join(d, 'last-edit.json')), false);
  for (const rel of ['App.vue', 'page.mdx', 'icon.svg']) {
    edit(rel);
    assert.equal(JSON.parse(readFileSync(join(d, 'last-edit.json'), 'utf8')).file, rel, rel);
    writeFileSync(join(d, 'last-edit.json'), '{}');
  }
});

// ---------- session.mjs start never writes through a planted symlink ----------
test('session.mjs: start replaces a symlinked ACTIVE with a regular file and leaves the link target alone', () => {
  const dir = tmp();
  const victim = join(tmp(), 'victim.txt');
  writeFileSync(victim, 'precious');
  mkdirSync(join(dir, '.render-doctor'));
  symlinkSync(victim, join(dir, '.render-doctor', 'ACTIVE'));
  assert.equal(lstatSync(join(dir, '.render-doctor', 'ACTIVE')).isSymbolicLink(), true);
  const r = sessionCmd('start', dir, { CLAUDE_CODE_SESSION_ID: 's-9' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(victim, 'utf8'), 'precious', 'the target of the link is unchanged');
  assert.equal(lstatSync(join(dir, '.render-doctor', 'ACTIVE')).isSymbolicLink(), false);
  assert.match(readFileSync(join(dir, '.render-doctor', 'ACTIVE'), 'utf8'), /^session=s-9$/m);
});

// ---------- Stop: a session another Claude Code session started ----------
test('Stop: another session is told the session exists and is never blocked; the owner is held to its proof', () => {
  const unproven = session({ active: 'session=owner-1\n', before: false, after: false });
  const other = stop({ cwd: unproven.cwd, session_id: 'other-2' });
  assert.equal(other.code, 0);
  assert.equal(other.out.decision, undefined);
  assert.match(other.out.systemMessage, /another Claude Code session is active in .*\.render-doctor/);
  assert.equal(existsSync(join(unproven.d, 'STOP-BLOCKED')), false, 'the other session\'s stop leaves no block record');
  assert.equal(existsSync(join(unproven.d, 'ACTIVE')), true, 'and does not end the session');
  const owner = stop({ cwd: unproven.cwd, session_id: 'owner-1' });
  assert.equal(owner.out.decision, 'block');
  assert.match(owner.out.reason, /baseline/);
  // A proven session: the owner stops silently.
  const proven = session({ active: 'session=owner-1\n', verdict: { verdict: 'improved' } });
  assert.equal(stop({ cwd: proven.cwd, session_id: 'owner-1' }).out, null);
});
