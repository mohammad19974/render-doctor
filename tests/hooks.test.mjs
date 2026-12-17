import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync, existsSync, readFileSync, symlinkSync, lstatSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmp, REPO } from './helpers/report.mjs';

const hook = (name, input, extraEnv = {}) => {
  const env = { ...process.env, ...extraEnv };
  if (!('CLAUDE_PROJECT_DIR' in extraEnv)) delete env.CLAUDE_PROJECT_DIR;
  const r = spawnSync(process.execPath, [join(REPO, 'hooks', name)], { input: JSON.stringify(input), encoding: 'utf8', env });
  return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr };
};
const at = (path, secondsAgo) => { const t = Date.now() / 1000 - secondsAgo; utimesSync(path, t, t); };

function session({ before = true, after = true, verdict = 'improved', ages = {} } = {}) {
  const cwd = tmp();
  const d = join(cwd, '.render-doctor');
  mkdirSync(d);
  writeFileSync(join(d, 'ACTIVE'), ''); at(join(d, 'ACTIVE'), ages.active ?? 100);
  if (before) { writeFileSync(join(d, 'before.json'), '{}'); at(join(d, 'before.json'), ages.before ?? 90); }
  if (after) { writeFileSync(join(d, 'after.json'), '{}'); at(join(d, 'after.json'), ages.after ?? 20); }
  if (verdict) {
    writeFileSync(join(d, 'verdict.json'), verdict === 'corrupt' ? '{not json' : JSON.stringify({ verdict, after: join(d, 'after.json') }));
    at(join(d, 'verdict.json'), ages.verdict ?? 10);
  }
  return { cwd, d };
}

// ---------- Stop: require-verdict.mjs ----------
test('Stop: no active session -> allows stopping silently', () => {
  const r = hook('require-verdict.mjs', { cwd: tmp(), hook_event_name: 'Stop' });
  assert.equal(r.code, 0);
  assert.equal(r.out, null);
});

test('Stop: stop_hook_active -> never blocks twice in a row and clears ACTIVE', () => {
  const { cwd, d } = session({ before: false, after: false, verdict: null });
  assert.equal(hook('require-verdict.mjs', { cwd, session_id: 's1' }).out.decision, 'block');
  const r = hook('require-verdict.mjs', { cwd, session_id: 's1', stop_hook_active: true });
  assert.equal(r.out.decision, undefined);
  assert.match(r.out.systemMessage, /without a fresh IMPROVED verdict/);
  assert.equal(existsSync(join(d, 'ACTIVE')), false, 'stopped session must not leave ACTIVE stuck on disk');
});

test('Stop: stale ACTIVE (>8h without activity) is cleared automatically', () => {
  const { cwd, d } = session({ before: false, after: false, verdict: null, ages: { active: 9 * 3600 } });
  const r = hook('require-verdict.mjs', { cwd });
  assert.equal(r.out.decision, undefined);
  assert.match(r.out.systemMessage, /stale .render-doctor\/ACTIVE/);
  assert.equal(existsSync(join(d, 'ACTIVE')), false);
});

test('Stop: symlinked .render-doctor is never unlinked on stop_hook_active', () => {
  const { d } = session({ before: false, after: false, verdict: null });
  const cwd = tmp();
  symlinkSync(d, join(cwd, '.render-doctor'));
  const r = hook('require-verdict.mjs', { cwd, stop_hook_active: true });
  assert.equal(r.out.decision, undefined);
  assert.equal(existsSync(join(d, 'ACTIVE')), true, 'must never delete through a symlink');
});

test('Stop: active session without a baseline -> blocks', () => {
  const { cwd } = session({ before: false, after: false, verdict: null });
  const r = hook('require-verdict.mjs', { cwd });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /baseline/);
});

test('Stop: fresh IMPROVED verdict and no later edits -> allows', () => {
  const { cwd } = session();
  assert.equal(hook('require-verdict.mjs', { cwd }).out, null);
});

test('Stop: source edited AFTER the last measurement -> blocks and names the file', () => {
  const { cwd, d } = session();
  writeFileSync(join(d, 'last-edit.json'), JSON.stringify({ file: 'src/List.tsx' })); at(join(d, 'last-edit.json'), 5);
  const r = hook('require-verdict.mjs', { cwd });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /src\/List\.tsx/);
});

test('Stop: verdict newer than the edit but computed from a stale after.json -> blocks', () => {
  const { cwd, d } = session({ ages: { after: 30, verdict: 2 } });
  writeFileSync(join(d, 'last-edit.json'), JSON.stringify({ file: 'src/A.tsx' })); at(join(d, 'last-edit.json'), 10);
  assert.equal(hook('require-verdict.mjs', { cwd }).out.decision, 'block');
});

test('Stop: NO-CHANGE / INCONCLUSIVE verdicts block with specific guidance', () => {
  assert.match(hook('require-verdict.mjs', { cwd: session({ verdict: 'no-change' }).cwd }).out.reason, /revert/i);
  assert.match(hook('require-verdict.mjs', { cwd: session({ verdict: 'inconclusive' }).cwd }).out.reason, /--runs 10/);
});

test('Stop: an unreadable verdict.json blocks instead of being ignored', () => {
  const r = hook('require-verdict.mjs', { cwd: session({ verdict: 'corrupt' }).cwd });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /compare\.mjs/);
});

test('Stop: a verdict.json holding null or a non-object blocks as unreadable instead of crashing', () => {
  for (const body of ['null', '42', '{"after":"x"}']) {
    const { cwd, d } = session();
    writeFileSync(join(d, 'verdict.json'), body);
    const r = hook('require-verdict.mjs', { cwd });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out.decision, 'block');
    assert.match(r.out.reason, /unreadable/);
  }
});

test('Stop: an IMPROVED verdict produced with --allow-mismatch is not proof', () => {
  const { cwd, d } = session();
  writeFileSync(join(d, 'verdict.json'), JSON.stringify({ verdict: 'improved', after: join(d, 'after.json'), mismatches: ['cpu differs (4 → 1)'] }));
  const r = hook('require-verdict.mjs', { cwd });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /different setups.*cpu differs/);
});

test('Stop: an IMPROVED verdict over identical code (--allow-mismatch) is not proof', () => {
  const { cwd, d } = session();
  writeFileSync(join(d, 'verdict.json'), JSON.stringify({ verdict: 'improved', after: join(d, 'after.json'), mismatches: [], sameCodeCheck: 'identical' }));
  const r = hook('require-verdict.mjs', { cwd });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /identical code/);
});

test('Stop: an IMPROVED verdict over different code, or with the check skipped, is accepted', () => {
  for (const sameCodeCheck of ['different', 'skipped']) {
    const { cwd, d } = session();
    writeFileSync(join(d, 'verdict.json'), JSON.stringify({ verdict: 'improved', after: join(d, 'after.json'), mismatches: [], sameCodeCheck }));
    assert.equal(hook('require-verdict.mjs', { cwd }).out, null, sameCodeCheck);
  }
});

// ---------- Stop: a change that alters what the user sees ----------
const DIFF = [{ step: 'toggle-theme', kind: 'style', count: 27, message: '27 visible texts: color rgb(238, 238, 238) → rgb(17, 17, 17) (e.g. "Item 0", "Item 1", "Item 2")' }];
const behaviorVerdict = (verdict, behavior, perfVerdict) => {
  const { cwd, d } = session();
  writeFileSync(join(d, 'verdict.json'), JSON.stringify({ verdict, perfVerdict, after: join(d, 'after.json'), mismatches: [], sameCodeCheck: 'different', behavior }));
  return hook('require-verdict.mjs', { cwd });
};

test('Stop: uncertain behavior needs a scenario check, not more timing runs or an override', () => {
  const uncertain = [{ step: 'save', message: 'after alternated between Saved and Failed' }];
  for (const verdict of ['inconclusive', 'improved']) {
    const r = behaviorVerdict(verdict, { status: 'uncertain', allowed: true, uncertain });
    assert.equal(r.out.decision, 'block');
    assert.match(r.out.reason, /save.*Failed.*check\.text/);
    assert.doesNotMatch(r.out.reason, /--runs 10/);
  }
  const both = behaviorVerdict('inconclusive', { status: 'uncertain', uncertain }, 'inconclusive');
  assert.match(both.out.reason, /check\.text.*--runs 10/);
});

test('Stop: a BEHAVIOR-CHANGED verdict blocks and tells the agent which step shows what', () => {
  const r = behaviorVerdict('behavior-changed', { status: 'changed', allowed: false, differences: DIFF });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /Last verdict is "behavior-changed" \(after toggle-theme: 27 visible texts: color rgb\(238, 238, 238\) → rgb\(17, 17, 17\)/);
  assert.match(r.out.reason, /keep the visible output \(or revert it\)/);
  assert.match(r.out.reason, /--allow-behavior-change/);
});

test('Stop: IMPROVED with an accepted visible change (--allow-behavior-change) lets the agent finish and tells the user what changed', () => {
  const r = behaviorVerdict('improved', { status: 'changed', allowed: true, differences: DIFF });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.decision, undefined);
  assert.match(r.out.systemMessage, /the verdict is IMPROVED, but the change also alters what the user sees \(accepted with --allow-behavior-change\): after toggle-theme: 27 visible texts/);
});

test('Stop: IMPROVED over a visible change that was not accepted is not proof (a verdict compare.mjs never writes)', () => {
  const r = behaviorVerdict('improved', { status: 'changed', allowed: false, differences: DIFF });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /not accepted with --allow-behavior-change/);
});

test('Stop: IMPROVED with the same visible output is accepted silently; with the check skipped the user is told', () => {
  assert.equal(behaviorVerdict('improved', { status: 'same', allowed: false, differences: [] }).out, null);
  const skipped = behaviorVerdict('improved', { status: 'skipped', reason: 'before has no behavior snapshots (measured with an older version)', differences: [] });
  assert.equal(skipped.out.decision, undefined, 'older reports are never refused');
  assert.match(skipped.out.systemMessage, /nothing checked that the page still shows the same \(visible-behavior check skipped: before has no behavior snapshots/);
});

test('Stop: an IMPROVED verdict whose after report is missing blocks', () => {
  const { cwd, d } = session();
  writeFileSync(join(d, 'verdict.json'), JSON.stringify({ verdict: 'improved', after: join(d, 'gone.json') }));
  const r = hook('require-verdict.mjs', { cwd });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /missing/);
});

test('Stop: a symlinked .render-doctor folder is reported, not silently trusted', () => {
  const { d } = session();
  const cwd = tmp();
  symlinkSync(d, join(cwd, '.render-doctor'));
  const r = hook('require-verdict.mjs', { cwd });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /symlink/);
});

test('Stop: the session is found from a subfolder of the project (Claude cd-ed into src/)', () => {
  const { cwd } = session({ verdict: 'no-change' });
  mkdirSync(join(cwd, 'src'));
  const r = hook('require-verdict.mjs', { cwd: join(cwd, 'src') }, { CLAUDE_PROJECT_DIR: cwd });
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /no-change/);
  assert.equal(hook('require-verdict.mjs', { cwd: join(cwd, 'src') }).out, null, 'without a project dir only cwd is checked');
});

// ---------- PostToolUse: track-edit.mjs ----------
test('PostToolUse: no active session -> does nothing', () => {
  const cwd = tmp();
  const r = hook('track-edit.mjs', { cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'src/App.tsx') } });
  assert.equal(r.out, null);
  assert.equal(existsSync(join(cwd, '.render-doctor', 'last-edit.json')), false);
});

test('PostToolUse: source edit during a session is recorded and the agent is reminded to re-measure', () => {
  const { cwd, d } = session();
  const file = join(cwd, 'src', 'Row.tsx');
  const r = hook('track-edit.mjs', { cwd, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: file } });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(readFileSync(join(d, 'last-edit.json'), 'utf8')).file, 'src/Row.tsx');
  assert.equal(r.out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(r.out.hookSpecificOutput.additionalContext, /re-measure/i);
});

test('PostToolUse: edits to .render-doctor files and non-source files are not tracked', () => {
  const { cwd, d } = session();
  hook('track-edit.mjs', { cwd, tool_name: 'Write', tool_input: { file_path: join(d, 'scenario.mjs') } });
  hook('track-edit.mjs', { cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'README.md') } });
  assert.equal(existsSync(join(d, 'last-edit.json')), false);
});

test('PostToolUse: a symlinked last-edit.json is replaced, never written through', () => {
  const { cwd, d } = session();
  const victim = join(tmp(), 'victim.txt');
  writeFileSync(victim, 'original');
  symlinkSync(victim, join(d, 'last-edit.json'));
  const r = hook('track-edit.mjs', { cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'src', 'App.jsx') } });
  assert.equal(r.code, 0);
  assert.equal(readFileSync(victim, 'utf8'), 'original');
  assert.equal(lstatSync(join(d, 'last-edit.json')).isSymbolicLink(), false);
  assert.equal(JSON.parse(readFileSync(join(d, 'last-edit.json'), 'utf8')).file, 'src/App.jsx');
});

test('PostToolUse: a symlinked .render-doctor folder is ignored', () => {
  const real = session().d;
  const cwd = tmp();
  symlinkSync(real, join(cwd, '.render-doctor'));
  const r = hook('track-edit.mjs', { cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'src', 'App.jsx') } });
  assert.equal(r.out, null);
  assert.equal(existsSync(join(real, 'last-edit.json')), false);
});

test('PostToolUse: an edit in another package of the project counts (monorepo)', () => {
  const project = tmp();
  const app = join(project, 'apps', 'web');
  mkdirSync(join(app, '.render-doctor'), { recursive: true });
  writeFileSync(join(app, '.render-doctor', 'ACTIVE'), '');
  const shared = join(project, 'packages', 'ui', 'Button.tsx');
  hook('track-edit.mjs', { cwd: app, tool_name: 'Edit', tool_input: { file_path: shared } }, { CLAUDE_PROJECT_DIR: project });
  assert.equal(JSON.parse(readFileSync(join(app, '.render-doctor', 'last-edit.json'), 'utf8')).file, 'packages/ui/Button.tsx');
});

test('PostToolUse: a lint run that fails is reported, not hidden', () => {
  const { cwd } = session();
  mkdirSync(join(cwd, 'node_modules', '.bin'), { recursive: true });
  mkdirSync(join(cwd, 'node_modules', 'eslint-plugin-react-hooks'));
  writeFileSync(join(cwd, 'package.json'), '{}');
  writeFileSync(join(cwd, 'node_modules', '.bin', 'eslint'), '#!/bin/sh\necho "Oops! config error" >&2\nexit 2\n');
  chmodSync(join(cwd, 'node_modules', '.bin', 'eslint'), 0o755);
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'src', 'App.jsx'), 'export default 1;\n');
  const r = hook('track-edit.mjs', { cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'src', 'App.jsx') } });
  assert.match(r.out.hookSpecificOutput.additionalContext, /lint did not run: ESLint failed: Oops! config error/);
});

test('hooks.json is valid and wires both hooks through CLAUDE_PLUGIN_ROOT', () => {
  const cfg = JSON.parse(readFileSync(join(REPO, 'hooks', 'hooks.json'), 'utf8'));
  assert.ok(cfg.hooks.Stop && cfg.hooks.PostToolUse);
  assert.match(cfg.hooks.PostToolUse[0].matcher, /Edit/);
  for (const ev of Object.values(cfg.hooks)) for (const g of ev) for (const h of g.hooks) {
    assert.match(h.command, /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.ok(existsSync(join(REPO, h.command.match(/ROOT\}\/([^"]+)/)[1])));
  }
});

test('session.mjs start/status/end manages .render-doctor/ACTIVE and .gitignore and refuses symlinks', () => {
  const script = join(REPO, 'skills/fix-rerenders/scripts/session.mjs');
  const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const dir = tmp();
  assert.equal(run(['start', '--cwd', dir]).status, 0);
  assert.equal(existsSync(join(dir, '.render-doctor', 'ACTIVE')), true);
  assert.equal(existsSync(join(dir, '.render-doctor', '.gitignore')), true);
  assert.match(run(['status', '--cwd', dir]).stdout, /ACTIVE/);
  assert.equal(run(['end', '--cwd', dir]).status, 0);
  assert.equal(existsSync(join(dir, '.render-doctor', 'ACTIVE')), false);
  assert.equal(run(['end', '--cwd', dir]).status, 0, 'end is idempotent');
  assert.match(run(['status', '--cwd', dir]).stdout, /inactive/);
  // Refuses symlinked .render-doctor
  const linkParent = tmp();
  symlinkSync(join(dir, '.render-doctor'), join(linkParent, '.render-doctor'));
  assert.equal(run(['start', '--cwd', linkParent]).status, 2);
});
