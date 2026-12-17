#!/usr/bin/env node
// Stop hook: while a render-doctor session is ACTIVE, the agent cannot finish without a
// fresh IMPROVED verdict that was measured AFTER the last source edit.
// Opt-in: it only acts when .render-doctor/ACTIVE exists (the skill creates it at the start of a
// session and removes it at the end); see lib/session.mjs for where it is looked up.
// Output contract (Claude Code hooks): {"decision":"block","reason":…} blocks the stop.
// It blocks at most once in a row: if Claude stops again without proof, the user gets a visible
// systemMessage instead of silence. "In a row" is its own block (.render-doctor/STOP-BLOCKED holds the
// session it blocked), not stop_hook_active alone, which is also set when another plugin's Stop
// hook blocked: then this one still gets its turn.
// The verdict covers the code it measured: the after report's source fingerprint
// (lib/code-state.mjs) must match the code now, so an edit made through the shell, a formatter or
// git, which the PostToolUse hook never sees, voids the proof too.
// A verdict that changed what the user sees (BEHAVIOR-CHANGED) is not proof either. When the
// agent declared the visible change intended (compare.mjs --allow-behavior-change), the stop is
// allowed and the user is told what changed: that decision is theirs to review.
import { existsSync, statSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readHookInput, findSession } from './lib/session.mjs';

// The code fingerprint is optional here: without it (the skill's scripts missing) the hook checks
// the edits it saw, and says so.
let codeState = null;
try { ({ codeState } = await import('../skills/fix-rerenders/scripts/lib/code-state.mjs')); } catch { /* checked below */ }

const input = readHookInput() || {};
const session = findSession(input.cwd || process.cwd(), undefined, input.session_id || null);
if (!session) {
  // A session another Claude Code session started is not this one's to prove; say it exists, so a
  // session id that changed (/clear) does not leave the work unchecked without a word.
  const other = input.session_id ? findSession(input.cwd || process.cwd(), undefined, null) : null;
  if (other && other.owner && other.owner !== input.session_id)
    process.stdout.write(JSON.stringify({ systemMessage: `render-doctor:a session started by another Claude Code session is active in ${other.dir}; this session's changes are not checked against it. If it is this work's session (after /clear), run session.mjs start again, or end it with session.mjs end.` }));
  process.exit(0);
}

const mtime = (p) => { try { return p ? statSync(p).mtimeMs : 0; } catch { return 0; } };
const clearActive = () => {
  if (session.symlinked) return false;
  try { rmSync(join(session.dir, 'ACTIVE'), { force: true }); return true; } catch { return false; }
};
// An abandoned/crashed session from hours ago must not trap later turns in the same workspace.
const STALE_MS = 8 * 60 * 60 * 1000;
if (!session.symlinked) {
  const newest = Math.max(...['ACTIVE', 'before.json', 'after.json', 'verdict.json', 'last-edit.json'].map((f) => mtime(join(session.dir, f))));
  if (newest > 0 && Date.now() - newest > STALE_MS) {
    clearActive();
    process.stdout.write(JSON.stringify({ systemMessage: 'render-doctor:cleared stale .render-doctor/ACTIVE from an earlier session.' }));
    process.exit(0);
  }
}
const guidance = {
  'no-change': 'The last change did not measurably help: revert it (speculative memoization is clutter) and try the next hypothesis.',
  regressed: 'The last change made performance worse: revert it.',
  inconclusive: 'The last change moved a metric but not significantly: re-measure BOTH sides with --runs 10, then compare again.',
  invalid: 'The comparison is invalid (page errors, a broken measurement or a setup mismatch): fix the cause, re-measure, and compare again.',
  'behavior-changed': 'The last change alters what the user sees, so it is not a performance fix: make it keep the visible output (or revert it), re-measure and compare again. Only if the user asked for that visible change, run compare.mjs again with --allow-behavior-change and tell them what changed.',
};
// The visible differences a verdict lists ("after toggle-theme: 33 visible texts: color … → …").
const visibleChanges = (v, field = 'differences', max = 3) => {
  const items = v.behavior?.[field];
  const list = Array.isArray(items) ? items.filter((d) => d && typeof d.message === 'string') : [];
  const lines = list.slice(0, max).map((d) => `after ${d.step}: ${d.message}`);
  return lines.length ? lines.join(' | ') + (list.length > max ? ` | and ${list.length - max} more` : '') : '';
};

// Returns why the session is not proven, or null when it is.
function unproven() {
  const { dir } = session;
  if (session.symlinked)
    return '.render-doctor is a symlink, which the render-doctor hooks do not follow, so edits are not tracked. Replace it with a real folder.';
  if (!existsSync(join(dir, 'before.json')))
    return 'A render-doctor session is active but there is no baseline. Run measure.mjs to create .render-doctor/before.json before changing code.';

  const verdictPath = join(dir, 'verdict.json');
  if (!existsSync(verdictPath) || mtime(verdictPath) < mtime(join(dir, 'ACTIVE')))
    return 'Performance changes are not proven yet. Re-measure (.render-doctor/after.json) and run compare.mjs before finishing.';
  let v = null;
  try { v = JSON.parse(readFileSync(verdictPath, 'utf8')); } catch { /* handled below */ }
  if (!v || typeof v !== 'object' || typeof v.verdict !== 'string')
    return '.render-doctor/verdict.json is unreadable. Re-run compare.mjs to produce a valid verdict.';

  const afterPath = typeof v.after === 'string' ? resolve(session.root, v.after) : join(dir, 'after.json');
  if (!existsSync(afterPath))
    return `The after report the verdict refers to (${v.after || 'after.json'}) is missing. Re-measure and re-run compare.mjs.`;
  if (Array.isArray(v.mismatches) && v.mismatches.length)
    return `The verdict compares different setups (${v.mismatches.join('; ')}; --allow-mismatch), so it proves nothing. Re-measure with the same setup and compare again.`;
  if (v.sameCodeCheck === 'identical')
    return 'The verdict compares two measurements of identical code (--allow-mismatch), so it shows noise, not a change. Make sure the dev server reloaded your edit, re-measure and compare again.';

  // The code measured, against the code now (null: not a git repository, or git too slow).
  if (v.codeState && typeof v.codeState.hash === 'string') {
    const now = codeState ? codeState(session.root, { budgetMs: 6000 }) : null;
    if (now && now.hash !== v.codeState.hash)
      return 'The source code changed after the last measurement (an edit through the shell, a formatter, git or another tool). Re-measure (after.json) and re-run compare.mjs so the verdict covers the final code.';
    if (!now) unchecked = 'render-doctor:the source fingerprint could not be computed now (git missing or too slow), so only edits made with the edit tools were checked against the verdict.';
  }

  // Edits after the measurement invalidate it (recorded by the PostToolUse hook).
  const lastEditPath = join(dir, 'last-edit.json');
  const lastEdit = mtime(lastEditPath);
  if (lastEdit && (lastEdit > mtime(verdictPath) || lastEdit > mtime(afterPath))) {
    let file = 'a source file';
    try { file = JSON.parse(readFileSync(lastEditPath, 'utf8')).file || file; } catch { /* name is cosmetic */ }
    return `${file} was edited after the last measurement. Re-measure (after.json) and re-run compare.mjs so the verdict covers the final code.`;
  }
  if ((v.verdict === 'inconclusive' || v.verdict === 'improved') &&
      (v.behavior?.status === 'uncertain' || v.behavior?.uncertain?.length)) {
    const runs = v.perfVerdict === 'inconclusive' ? ' with --runs 10 (performance is also inconclusive)' : '';
    return `Visible behavior is uncertain (${visibleChanges(v, 'uncertain') || 'incomplete snapshots'}). Resolve capture issues or assert the intended result with check.text or check.visible, then re-measure BOTH sides${runs} and compare again.`;
  }
  if (v.verdict !== 'improved') {
    const seen = v.verdict === 'behavior-changed' ? visibleChanges(v) : '';
    return `Last verdict is "${v.verdict}"${seen ? ` (${seen})` : ''}. ${guidance[v.verdict] || 'Re-measure and compare again.'}`;
  }
  // compare.mjs never writes IMPROVED over a visible change that was not declared intended.
  if (v.behavior?.status === 'changed' && v.behavior.allowed !== true)
    return `The verdict lists a change in what the user sees (${visibleChanges(v) || 'behavior.differences'}) that was not accepted with --allow-behavior-change. ${guidance['behavior-changed']}`;
  // Proven. What the user still has to know about the proof:
  if (v.behavior?.status === 'changed')
    notice = `render-doctor:the verdict is IMPROVED, but the change also alters what the user sees (accepted with --allow-behavior-change): ${visibleChanges(v) || 'see .render-doctor/verdict.json'}. Check that this is intended.`;
  else if (v.behavior?.status === 'skipped')
    notice = `render-doctor:the verdict is IMPROVED, but nothing checked that the page still shows the same (visible-behavior check skipped: ${v.behavior.reason || 'no snapshots'}).`;
  return null;
}

// Whether this hook blocked the stop Claude is now continuing from.
const blockedPath = join(session.dir, 'STOP-BLOCKED');
const blockedBefore = () => {
  if (!input.stop_hook_active) return false;
  if (session.symlinked) return true; // nothing is written through a symlink: stop_hook_active alone decides
  try { return readFileSync(blockedPath, 'utf8').trim() === String(input.session_id || ''); } catch { return false; }
};
const forgetBlock = () => { try { rmSync(blockedPath, { force: true }); } catch { /* best effort */ } };

let notice = null, unchecked = null;
const reason = unproven();
if (!reason) {
  forgetBlock();
  const say = [unchecked, notice].filter(Boolean).join(' ');
  if (say) process.stdout.write(JSON.stringify({ systemMessage: say }));
  process.exit(0);
}
if (blockedBefore()) {
  // Claude already continued once because of this hook: never block twice in a row (no loops),
  // clear ACTIVE so future turns are not stuck, and tell the user the work ends unproven.
  forgetBlock();
  const cleared = clearActive();
  process.stdout.write(JSON.stringify({ systemMessage: `render-doctor:finished without a fresh IMPROVED verdict${cleared ? ' (cleared .render-doctor/ACTIVE)' : ''}. ${reason}` }));
  process.exit(0);
}
if (!session.symlinked) {
  // A fresh file renamed into place: rename replaces a planted symlink instead of writing through it.
  const tmpPath = join(session.dir, `.stop-blocked.${process.pid}.tmp`);
  try { writeFileSync(tmpPath, `${input.session_id || ''}\n`, { flag: 'wx' }); renameSync(tmpPath, blockedPath); } catch {
    try { rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
    // Without the record the next stop could block again: give up now instead of looping.
    process.stdout.write(JSON.stringify({ systemMessage: `render-doctor:finished without a fresh IMPROVED verdict. ${reason}` }));
    process.exit(0);
  }
}
process.stdout.write(JSON.stringify({ decision: 'block', reason: `${reason} If the session is finished or abandoned (all unproven changes reverted), remove .render-doctor/ACTIVE.` }));
