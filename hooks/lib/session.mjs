// Shared by the hooks: find the active render-doctor session (.render-doctor/ACTIVE).
// Claude may have `cd`-ed into a subfolder, so search from the hook's cwd up to the project root
// (CLAUDE_PROJECT_DIR, exported to hook processes), then the project root itself. Without a
// project root, only cwd is checked.
// In a monorepo the session lives in the app's folder (session.mjs start --cwd apps/web), below
// where Claude runs: session.mjs then leaves a pointer, .render-doctor/ACTIVE-APP at the repository
// root, holding the app folder's path relative to it. A pointer that leads outside its own folder
// is ignored.
// ACTIVE names the Claude Code session that started it (session=<id>, from CLAUDE_CODE_SESSION_ID):
// another Claude session working in the same folder is not held to its proof.
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';

export function readHookInput() {
  try { return JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { return null; }
}

// The session id ACTIVE was started by, or null (started outside Claude Code, or by an older version).
export function sessionOwner(activePath) {
  try { return /^session=(\S+)$/m.exec(readFileSync(activePath, 'utf8'))?.[1] || null; } catch { return null; }
}

export function findSession(cwd, projectDir = process.env.CLAUDE_PROJECT_DIR, sessionId = null) {
  const project = projectDir ? resolve(projectDir) : null;
  const start = resolve(cwd);
  const candidates = [start];
  if (project && relativeInside(start, project)) {
    for (let d = dirname(start); d !== project; d = dirname(d)) candidates.push(d);
  }
  if (project && !candidates.includes(project)) candidates.push(project);
  const at = (root) => {
    const dir = join(root, '.render-doctor');
    const active = join(dir, 'ACTIVE');
    if (!existsSync(active)) return null;
    const owner = sessionOwner(active);
    if (owner && sessionId && owner !== sessionId) return null; // another Claude session's
    // The session can end (folder removed) between the two checks: then it is not active.
    try { return { root, dir, project, owner, symlinked: lstatSync(dir).isSymbolicLink() }; } catch { return null; }
  };
  for (const root of candidates) {
    const found = at(root);
    if (found) return found;
  }
  for (const root of candidates) {
    let rel = null;
    try { rel = readFileSync(join(root, '.render-doctor', 'ACTIVE-APP'), 'utf8').trim(); } catch { continue; }
    // Inside the folder by real path: a symlink in the pointed path (a cloned repository may commit
    // one) must not lead the hooks to another project's session.
    let app = null;
    try { app = rel ? realpathSync(resolve(root, rel)) : null; } catch { continue; }
    if (!app || !relativeInside(app, realpathSync(root))) continue;
    const found = at(app);
    if (found) return found;
  }
  return null;
}

// `file` relative to the first base that contains it, or null when it is outside all of them.
export function relativeInside(file, ...bases) {
  for (const base of bases.filter(Boolean)) {
    const rel = relative(base, file);
    if (rel && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel)) return rel;
  }
  return null;
}
