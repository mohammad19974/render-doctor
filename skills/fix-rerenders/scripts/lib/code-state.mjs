// Which source code a measurement ran, as one fingerprint of the project's source files.
//
// The Stop hook used to learn about edits only from the agent's Write/Edit tools. A formatter,
// `sed -i`, `git checkout -- file` or `git stash` run through the shell changes the code without
// either, and the hook then accepted a verdict about code that no longer existed. measure.mjs
// records this fingerprint when it starts, compare.mjs keeps the after report's in the verdict,
// and the Stop hook compares it with the code as it is now (hooks/require-verdict.mjs).
//
// The fingerprint is git's own content hash of every source file in the working tree, staged or
// not, tracked or new (ignored files excepted), read through a temporary index so the user's
// index is never touched. It does not depend on commits: committing the measured code keeps it.
// Tests, stories, lockfiles and .render-doctor/ are not source: editing a test after the proof
// does not invalidate it. Outside a git repository, or when git is slow, it is null and the
// hooks fall back to the edits they saw.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

// What the page loads from: code, styles, markup, data files, environment files.
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|css|scss|sass|less|html|json|mdx|svg|vue|svelte|astro)$|(?:^|[\\/])\.env(?:\.[\w.-]+)?$/i;
const NOT_SOURCE = /(?:^|[\\/])(?:\.render-doctor|node_modules|\.git|__tests__|__mocks__|__snapshots__)(?:[\\/]|$)|\.(?:test|spec|stories|story)\.[cm]?[jt]sx?$|(?:^|[\\/])(?:package-lock|npm-shrinkwrap)\.json$/i;
export const isSourcePath = (rel) => typeof rel === 'string' && SOURCE_FILE.test(rel) && !NOT_SOURCE.test(rel);

// { hash, files } for the git working tree that contains `dir`, or null. `budgetMs` bounds all the
// git commands together (the Stop hook has 10 s in all).
export function codeState(dir, { budgetMs = 10000 } = {}) {
  const deadline = Date.now() + budgetMs;
  const git = (args, opts = {}) => {
    const left = deadline - Date.now();
    if (left <= 0) return { status: null };
    // No fsmonitor daemon from the repository's config: a plain stat walk.
    return spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: dir, encoding: 'utf8', timeout: left, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], ...opts });
  };
  const top = git(['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || !top.stdout.trim()) return null;
  const root = top.stdout.trim();
  const indexRel = git(['rev-parse', '--git-path', 'index'], { cwd: root });
  if (indexRel.status !== 0) return null;
  const index = indexRel.stdout.trim();
  const realIndex = isAbsolute(index) ? index : resolve(root, index);
  // A folder of its own (mode 0700, unpredictable name): another user cannot plant the index or its lock.
  let dirTmp = null;
  try { dirTmp = mkdtempSync(join(tmpdir(), 'render-doctor-index-')); } catch { return null; }
  const tmp = join(dirTmp, 'index');
  try {
    // A copy of the real index lets git skip every file whose stat did not change. The copy keeps
    // the index's own mtime: git re-reads the files changed in the same second as the index was
    // written ("racily clean"), which a fresh mtime would hide (an edit of the same size, right
    // after a commit, would then go unseen).
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tmp);
      const st = statSync(realIndex);
      utimesSync(tmp, st.atime, st.mtime);
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmp, GIT_OPTIONAL_LOCKS: '0' };
    const add = git(['add', '-A', '--', '.'], { cwd: root, env });
    if (add.status !== 0) return null;
    const ls = git(['ls-files', '-s', '-z'], { cwd: root, env });
    if (ls.status !== 0) return null;
    const h = createHash('sha256');
    let files = 0;
    for (const entry of ls.stdout.split('\0')) {
      // "<mode> <object> <stage>\t<path>"
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const path = entry.slice(tab + 1);
      if (!isSourcePath(path)) continue;
      h.update(entry.slice(0, tab).split(' ')[1] + ' ' + path + '\n');
      files++;
    }
    return { hash: h.digest('hex').slice(0, 16), files };
  } catch {
    return null;
  } finally {
    rmSync(dirTmp, { recursive: true, force: true });
  }
}
