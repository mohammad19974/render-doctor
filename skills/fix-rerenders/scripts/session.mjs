#!/usr/bin/env node
// Manage a render-doctor session cleanly (.render-doctor/ACTIVE + .render-doctor/.gitignore).
//   node session.mjs start [--cwd <dir>]   create .render-doctor/, .gitignore, and ACTIVE
//   node session.mjs end   [--cwd <dir>]   remove .render-doctor/ACTIVE
//   node session.mjs status [--cwd <dir>]  print current session state
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureOutDir } from './lib/gitignore.mjs';

const argv = process.argv.slice(2);
const cmd = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--cwd');
const cwd = resolve(argv.includes('--cwd') ? argv[argv.indexOf('--cwd') + 1] : process.cwd());
if (!['start', 'end', 'status'].includes(cmd)) {
  console.error('Usage: node session.mjs <start|end|status> [--cwd <project>]');
  process.exit(2);
}

const dir = join(cwd, '.render-doctor');
const active = join(dir, 'ACTIVE');
// In a monorepo the hooks run from the repository root, above this folder: a pointer there,
// .render-doctor/ACTIVE-APP, leads them to it (hooks/lib/session.mjs).
let gitTrouble = null; // git could not answer (not installed, timed out): no pointer, and start says so
const top = (() => {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.error) { gitTrouble = r.error.code === 'ETIMEDOUT' ? 'git timed out' : r.error.code === 'ENOENT' ? 'git is not installed' : r.error.message; return null; }
  const t = r.status === 0 ? r.stdout.trim() : '';
  if (!t) return null; // not a git repository
  // git names the real path (/private/var on macOS for /var): compare real paths.
  let here = cwd;
  try { here = realpathSync(cwd); } catch { /* not created yet: as given */ }
  const rel = relative(resolve(t), here);
  return rel && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel) ? { root: resolve(t), rel: rel.split(sep).join('/') } : null;
})();
const pointer = top ? join(top.root, '.render-doctor', 'ACTIVE-APP') : null;
const pointsHere = () => { try { return readFileSync(pointer, 'utf8').trim() === top.rel; } catch { return false; } };
const isSymlink = existsSync(dir) && lstatSync(dir).isSymbolicLink();
if (isSymlink) {
  console.error(`${dir} is a symlink; refusing to modify it. Replace it with a real folder.`);
  process.exit(2);
}

if (cmd === 'start') {
  ensureOutDir(active);
  // The Claude Code session that started it: the hooks of another session in this folder skip it.
  const owner = process.env.CLAUDE_CODE_SESSION_ID;
  // A fresh file renamed into place: rename replaces a planted symlink instead of writing through it.
  const activeTmp = `${active}.${process.pid}.tmp`;
  try {
    writeFileSync(activeTmp, `${new Date().toISOString()}\n${owner && /^[\w-]+$/.test(owner) ? `session=${owner}\n` : ''}`, { flag: 'wx' });
    renameSync(activeTmp, active);
  } catch (e) { rmSync(activeTmp, { force: true }); console.error(`Could not write ${active} (${e.code || e.message}).`); process.exit(2); }
  let note = gitTrouble ? ` No pointer for the hooks (${gitTrouble}): they find this session only when Claude works inside ${cwd}.` : '';
  if (pointer && !(existsSync(join(top.root, '.render-doctor')) && lstatSync(join(top.root, '.render-doctor')).isSymbolicLink())) {
    // A fresh file renamed into place: rename replaces a planted symlink instead of writing through it.
    const tmp = `${pointer}.${process.pid}.tmp`;
    // One pointer per repository: another app's session found through it is no longer found.
    let before = null;
    try { before = readFileSync(pointer, 'utf8').trim(); } catch { /* none yet */ }
    if (before && before !== top.rel && existsSync(join(top.root, before, '.render-doctor', 'ACTIVE')))
      note += ` The pointer named the session in ${before}, which the hooks now find only when Claude works inside that folder.`;
    try { ensureOutDir(pointer); writeFileSync(tmp, `${top.rel}\n`, { flag: 'wx' }); renameSync(tmp, pointer); note += ` Pointer for the hooks: ${pointer}.`; } catch (e) { rmSync(tmp, { force: true }); note += ` Could not write ${pointer} (${e.code || e.message}): the hooks find this session only when Claude works inside ${cwd}.`; }
  }
  console.log(`render-doctor session started (${dir}; .gitignore created so artifacts stay untracked).${note}`);
} else if (cmd === 'end') {
  const existed = existsSync(active);
  if (existed) rmSync(active, { force: true });
  if (pointer && pointsHere()) {
    try { rmSync(pointer, { force: true }); } catch (e) { console.error(`Could not remove the hooks' pointer ${pointer} (${e.code || e.message}): remove it by hand.`); }
  }
  console.log(existed ? `render-doctor session ended (removed ${active}).` : `No active render-doctor session in ${cwd}.`);
} else {
  const on = existsSync(active);
  const files = ['before.json', 'after.json', 'findings.json', 'verdict.json', 'last-edit.json'].filter((f) => existsSync(join(dir, f)));
  const ageMin = on ? Math.round((Date.now() - statSync(active).mtimeMs) / 60000) : null;
  console.log(on
    ? `ACTIVE (${ageMin}m ago) · files: ${files.join(', ') || 'none'}`
    : `inactive · files: ${files.join(', ') || 'none'}`);
}
