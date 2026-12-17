import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ensureOutDir } from './gitignore.mjs';

// Reports can include visible page data. Replace atomically with a private file, even on repeat runs.
export function writeHtml(path, html) {
  const file = resolve(path), tmp = `${file}.${randomUUID()}.tmp`;
  ensureOutDir(file);
  try {
    writeFileSync(tmp, html, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
