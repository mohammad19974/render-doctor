#!/usr/bin/env node
// Post the PR check's summary as a pull-request comment, or update the one already there.
//   GITHUB_TOKEN=… node comment.mjs --repo owner/name --pr 123 --body-file summary.md [--id <name>] [--update-only]
//
// One comment per check: the body starts with a hidden marker (summary.mjs), and the comment
// carrying it is edited in place on every push instead of a new one being added below it. Only a
// comment the token's own account wrote counts: anyone can paste the marker into a comment, and
// the check would then overwrite theirs (or fail to, and post nothing). The account is the one
// GET /user names; a workflow or app token cannot ask that, and then a bot's comment counts.
//
// A token that may not write (a pull_request run from a fork gets a read-only GITHUB_TOKEN)
// is not a failure of the check: the result is `forbidden`, and the caller falls back to the
// job summary.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { marker } from './summary.mjs';

const MAX_PAGES = 20; // 2,000 comments: beyond that a new comment is better than a longer search

/**
 * @returns {Promise<{ action: 'created' | 'updated' | 'skipped' | 'forbidden' | 'failed', status?: number, url?: string, message?: string }>}
 */
export async function upsertComment({ repo, pr, token, body, id = '', updateOnly = false, apiUrl = 'https://api.github.com', fetchImpl = fetch }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo))) throw new Error(`Invalid repository: ${repo} (expected owner/name)`);
  if (!Number.isInteger(+pr) || +pr <= 0) throw new Error(`Invalid pull request number: ${pr}`);
  if (!token) throw new Error('No token: set GITHUB_TOKEN (it needs pull-requests: write).');
  const tag = marker(id);
  if (!body.startsWith(tag)) throw new Error(`The body does not start with the marker ${tag}: it could never be found again.`);
  const api = String(apiUrl).replace(/\/+$/, '');
  const call = async (method, path, payload) => {
    const res = await fetchImpl(`${api}${path}`, { method, body: payload ? JSON.stringify(payload) : undefined,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
        'user-agent': 'render-doctor-pr-check', ...(payload ? { 'content-type': 'application/json' } : {}) } });
    let json = null;
    try { json = await res.json(); } catch { /* an empty or non-JSON answer */ }
    return { status: res.status, ok: res.status >= 200 && res.status < 300, json };
  };
  const refused = (r) => ({ action: r.status === 403 || r.status === 404 || r.status === 401 ? 'forbidden' : 'failed', status: r.status, message: r.json?.message || `HTTP ${r.status}` });

  // Who the token writes as: a personal token can say; GITHUB_TOKEN and app tokens get 403 and
  // write as a bot ("github-actions[bot]", "<app>[bot]").
  const me = await call('GET', '/user');
  if (!me.ok && me.status !== 401 && me.status !== 403) return refused(me); // a GitHub error: no guess, no duplicate comment
  const login = me.ok && typeof me.json?.login === 'string' ? me.json.login : null;
  const ours = (c) => (login ? c?.user?.login === login : c?.user?.type === 'Bot');
  // The newest comment with the marker (an older duplicate, from before a rename, stays as it is).
  let existing = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await call('GET', `/repos/${repo}/issues/${+pr}/comments?per_page=100&page=${page}`);
    if (!r.ok) return refused(r);
    const comments = Array.isArray(r.json) ? r.json : [];
    // Starts with the marker: a bot that quotes a PR description holding the marker does not.
    for (const c of comments) if (typeof c?.body === 'string' && c.body.startsWith(tag) && ours(c)) existing = c;
    if (comments.length < 100) break;
  }
  if (existing) {
    if (existing.body === body) return { action: 'skipped', url: existing.html_url, message: 'the comment already says this' };
    const r = await call('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body });
    return r.ok ? { action: 'updated', status: r.status, url: r.json?.html_url || existing.html_url } : refused(r);
  }
  // Nothing to correct and nothing worth a new comment (a PR that does not touch the page).
  if (updateOnly) return { action: 'skipped', message: 'no earlier comment to update' };
  const r = await call('POST', `/repos/${repo}/issues/${+pr}/comments`, { body });
  return r.ok ? { action: 'created', status: r.status, url: r.json?.html_url } : refused(r);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const repo = opt('--repo', process.env.GITHUB_REPOSITORY), pr = opt('--pr'), file = opt('--body-file');
  if (!repo || !pr || !file) { console.error('Usage: GITHUB_TOKEN=… node comment.mjs --repo owner/name --pr <number> --body-file summary.md [--id <name>] [--update-only]'); process.exit(2); }
  try {
    const r = await upsertComment({ repo, pr, token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN, body: readFileSync(file, 'utf8'), id: opt('--id', ''),
      updateOnly: argv.includes('--update-only'), apiUrl: process.env.GITHUB_API_URL || undefined });
    console.log(`comment ${r.action}${r.url ? `: ${r.url}` : ''}${r.message ? ` (${r.message})` : ''}`);
    process.exit(r.action === 'failed' ? 1 : 0);
  } catch (e) { console.error(e.message); process.exit(2); }
}
