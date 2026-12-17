// Ensure the output directory exists, and when it is `.render-doctor`, drop a self-ignoring
// `.gitignore` inside it so measurement reports, traces and auth state never pollute `git status`
// or touch the project's own tracked `.gitignore`.
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export function ensureOutDir(filePath) {
  const dir = resolve(filePath, '..');
  mkdirSync(dir, { recursive: true });
  if (basename(dir) !== '.render-doctor') return;
  try {
    if (lstatSync(dir).isSymbolicLink()) return;
    const gi = join(dir, '.gitignore');
    if (!existsSync(gi)) {
      writeFileSync(gi, '# Created by render-doctor so measurement artifacts and auth state stay untracked.\n*\n');
    }
  } catch { /* best effort */ }
}
