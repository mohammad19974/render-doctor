#!/usr/bin/env node
// PostToolUse hook (Write|Edit): during an active render-doctor session, record that app
// source changed (the Stop hook then requires a NEWER measurement) and remind the agent
// to re-measure. For JS/TS files it also runs the project's own ESLint, if installed,
// limited to React Hooks / React Compiler rules (static-check.mjs).
// Output contract: {"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":…}}.
import { writeFileSync, renameSync, rmSync } from 'node:fs';
import { join, resolve, dirname, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readHookInput, findSession, relativeInside } from './lib/session.mjs';

// The source rule is shared with the code fingerprint; without the skill's scripts, the extensions alone.
let isSourcePath = (p) => /\.(?:[cm]?[jt]sx?|css|scss|sass|less|html|json)$/i.test(p) && !/(?:^|[\\/])(?:\.render-doctor|node_modules|\.git)(?:[\\/]|$)/.test(p);
try { ({ isSourcePath } = await import('../skills/fix-rerenders/scripts/lib/code-state.mjs')); } catch { /* the fallback above */ }

const say = (context) => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } }));
  process.exit(0);
};

const input = readHookInput();
if (!input) process.exit(0);
const cwd = input.cwd || process.cwd();
const session = findSession(cwd, undefined, input.session_id || null);
if (!session) process.exit(0);
// .render-doctor/ may come from a cloned repository: never write through a symlinked session
// folder. The Stop hook reports the same condition to the user.
if (session.symlinked) process.exit(0);

const raw = input.tool_input && (input.tool_input.file_path || input.tool_input.path);
if (!raw) process.exit(0);
const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
// Edits anywhere in the project count (e.g. a shared package in a monorepo), not only under
// the folder that holds .render-doctor/.
const rel = relativeInside(abs, session.root, session.project);
// What the page loads (code, styles, markup, .vue/.svelte/.astro/.mdx/.svg, .env files), not
// tests, stories or lockfiles: the same rule as the Stop hook's code fingerprint.
if (!rel || !isSourcePath(rel)) process.exit(0);
const shown = rel.split(sep).join('/');

// Write a fresh file and rename it into place: rename replaces a planted symlink instead of
// writing through it.
const tmpPath = join(session.dir, `.last-edit.${process.pid}.tmp`);
try {
  writeFileSync(tmpPath, JSON.stringify({ file: shown, tool: input.tool_name || null, at: new Date().toISOString() }), { flag: 'wx' });
  renameSync(tmpPath, join(session.dir, 'last-edit.json'));
} catch (e) {
  try { rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
  // Without this record the Stop hook cannot see the edit, so say so instead of failing silently.
  say(`render-doctor:could not record this edit in .render-doctor/last-edit.json (${e.code || e.message}). Re-measure and re-run compare.mjs after your last edit anyway.`);
}

let context = `render-doctor:${shown} changed. Wait ~2 s for hot reload, re-measure with the same scenario and --cpu, then run compare.mjs before claiming any gain. Keep the change only on IMPROVED.`;

if (/\.[cm]?[jt]sx?$/i.test(rel)) {
  const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'fix-rerenders', 'scripts', 'static-check.mjs');
  try {
    const out = execFileSync(process.execPath, [script, abs, '--json'], { encoding: 'utf8', timeout: 25000, stdio: ['ignore', 'pipe', 'ignore'] });
    const res = JSON.parse(out);
    if (res.problems && res.problems.length)
      context += `\nReact Hooks/Compiler lint on this file:\n` + res.problems.slice(0, 10).map((p) => `  ${p.file}:${p.line}:${p.column} ${p.rule} — ${p.message}`).join('\n');
    else if (res.skipped && !/not installed/.test(res.skipped))
      context += `\nReact Hooks lint did not run: ${res.skipped}`;
  } catch (e) {
    // Advisory only: a lint failure must never block the edit, but it should be visible.
    context += `\nReact Hooks lint did not run (${e.code === 'ETIMEDOUT' ? 'timed out' : 'static-check failed'}).`;
  }
}

say(context);
