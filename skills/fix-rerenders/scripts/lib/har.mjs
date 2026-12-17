// Frozen API responses (`measure.mjs --record-har <file>` / `--har <file>`).
//
// On a real app the backend answers in a different time on every run, and sometimes with
// different data: the largest source of noise and INCONCLUSIVE verdicts. Recording the API
// responses once and replaying them makes every run, before and after, see the same data at
// the same (zero) latency.
//
// Only fetch() and XMLHttpRequest responses are recorded and replayed. Documents, scripts and
// stylesheets always come from the dev server: replaying them would serve the code from before
// the edit.
// The file is a HAR 1.2 log, so it opens in browser dev tools. It holds response bodies of the
// app's API (possibly private data): keep it in .render-doctor/, which is never committed; it is
// written readable by its owner only. Request headers, request bodies (a login form's password)
// and Set-Cookie response headers are not stored: a request body is kept as its SHA-256
// (postData._sha256), which is all replay needs to tell two requests apart.
// Anything that would freeze a wrong answer is left out of the recording and reported: a
// request that failed, a body that could not be read, a body shorter than its Content-Length.
//
// React Server Component payloads are fetch() responses too (a Next.js App Router navigation,
// refresh or server action answers text/x-component), but they are the rendered output of the
// app's Server Components, not API data: replayed, the after run would show the tree from
// before a Server Component edit. They are never written to the file, never replayed from an
// older file that has them, and not counted as requests that missed the recording.
import { createHash } from 'node:crypto';
import { payloadKind, unstamped } from './served.mjs';

export const isApiRequest = (resourceType) => resourceType === 'fetch' || resourceType === 'xhr';
// Rendered by the app's server code: always live. With only a URL, the "_rsc" parameter Next.js
// adds to every such request decides.
export const isRenderedPayload = (url, mimeType = '') => payloadKind({ resourceType: 'fetch', url, contentType: mimeType }) === 'rsc';
const renderedEntry = (e) => isRenderedPayload(e?.request?.url, e?.response?.content?.mimeType || '');

const sha = (data) => createHash('sha256').update(data).digest('hex');
// A request is the same when method, full URL and body are. A cache-busting timestamp in the
// query ("?_=1796932318596", jQuery and many fetch wrappers add one to every GET) is not part of
// the URL: with it, no request of a later run matched the recording and every one went live.
const urlKey = (url) => unstamped(String(url));
const bodyHash = (postData) => (postData ? sha(postData).slice(0, 16) : '');
// The body of a recorded request: its hash, or the text an older file (or another tool) stored.
const recordedBody = (request) => (typeof request?.postData?._sha256 === 'string' ? request.postData._sha256.slice(0, 16) : bodyHash(request?.postData?.text));
const keyOf = (method, url, hash) => `${String(method).toUpperCase()} ${url}${hash ? ' #' + hash : ''}`;
export const requestKey = (method, url, postData) => keyOf(method, urlKey(url), bodyHash(postData));

// Headers that describe the bytes on the wire, not the decoded body that is stored.
const DROP = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']);
const NOT_STORED = new Set([...DROP, 'set-cookie']); // session cookies stay out of the file
const isText = (mime) => /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded|graphql)|[^;]+\+(json|xml))/i.test(mime || '');
// Text is stored readable only when it is UTF-8: bytes in another charset would not survive.
const utf8 = (buf) => { const text = buf.toString('utf8'); return Buffer.from(text, 'utf8').equals(buf) ? text : null; };

// Why a response must not be recorded, or null. `body` is null when it could not be read.
// A response without a body is fine where HTTP has none (redirects, 204, 205, 304, HEAD).
export function unrecordable({ method = 'GET', status, headers = {}, body = null, failed = false }) {
  if (failed) return 'the request failed';
  const bodyless = (status >= 300 && status < 400) || status === 204 || status === 205 || String(method).toUpperCase() === 'HEAD';
  if (body == null) return bodyless ? null : 'its body could not be read';
  const length = Number(headers['content-length']);
  if (!headers['content-encoding'] && Number.isFinite(length) && body.length < length) return `its body is incomplete (${body.length} of ${length} bytes)`;
  return null;
}

export function harEntry({ method, url, postData, status, statusText = '', headers = {}, body = null }) {
  const mimeType = headers['content-type'] || '';
  const buf = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const content = { size: buf ? buf.length : 0, mimeType };
  const text = buf && buf.length && isText(mimeType) ? utf8(buf) : null;
  if (buf && buf.length) Object.assign(content, text != null ? { text } : { text: buf.toString('base64'), encoding: 'base64' });
  return {
    startedDateTime: new Date(0).toISOString(), time: 0, cache: {}, timings: { send: 0, wait: 0, receive: 0 },
    request: { method: String(method).toUpperCase(), url, httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1,
      bodySize: postData ? Buffer.byteLength(postData) : 0, ...(postData ? { postData: { mimeType: '', text: '', _sha256: sha(postData) } } : {}) },
    response: { status, statusText, httpVersion: 'HTTP/1.1', cookies: [], redirectURL: headers.location || '', headersSize: -1, bodySize: content.size,
      headers: Object.entries(headers).filter(([k]) => !NOT_STORED.has(k.toLowerCase())).map(([name, value]) => ({ name, value: String(value) })), content },
  };
}

export const harLog = (entries) => ({ log: { version: '1.2', creator: { name: 'render-doctor', version: '1' }, entries: entries.filter((e) => !renderedEntry(e)) } });

// Identity of what will be replayed: compare.mjs refuses to compare runs that replayed
// different data, or one replayed run with one live run. The order of different requests does
// not matter (it is network timing); the order of repeats of one request does (they are
// replayed in sequence).
export function harHash(har) {
  const nth = new Map();
  const lines = (har?.log?.entries || []).map((e) => {
    const key = keyOf(e.request.method, e.request.url, recordedBody(e.request)); // the URL as recorded: the hash of a file never changes
    const i = nth.get(key) || 0;
    nth.set(key, i + 1);
    return `${key} #${i} ${e.response.status} ${sha(e.response.content?.text || '').slice(0, 16)}`;
  });
  return sha(lines.sort().join('\n')).slice(0, 16);
}

function parse(har) {
  const entries = har?.log?.entries;
  if (!Array.isArray(entries)) throw new Error('not a HAR file (no log.entries)');
  const byKey = new Map(), urls = new Set();
  let count = 0; // entries that can be replayed
  for (const e of entries) {
    if (!e?.request?.url || !e.response || renderedEntry(e)) continue;
    count++;
    const key = keyOf(e.request.method || 'GET', urlKey(e.request.url), recordedBody(e.request));
    const c = e.response.content || {};
    const list = byKey.get(key) || [];
    list.push({
      status: e.response.status || 200,
      headers: Object.fromEntries((e.response.headers || []).filter((h) => !DROP.has(String(h.name).toLowerCase())).map((h) => [h.name, h.value])),
      body: c.text == null ? Buffer.alloc(0) : Buffer.from(c.text, c.encoding === 'base64' ? 'base64' : 'utf8'),
    });
    byKey.set(key, list);
    urls.add(urlKey(e.request.url));
  }
  return { byKey, urls, count };
}

// One replayer per HAR; one session per page load. The same request made several times gets
// the recorded responses in order, then the last one again (a poll, a refetch after a save).
export function harReplayer(har) {
  const { byKey, urls, count } = parse(har);
  return {
    entries: count,
    hasUrl: (url) => urls.has(urlKey(url)),
    session() {
      const next = new Map();
      const stats = { served: 0, missed: 0, missedSample: [], rendered: 0 };
      const miss = (method, url) => {
        if (isRenderedPayload(url)) { stats.rendered++; return; } // live by design, not a gap in the recording
        stats.missed++; if (stats.missedSample.length < 3) stats.missedSample.push(`${String(method).toUpperCase()} ${url}`);
      };
      return {
        stats, miss,
        find(method, url, postData) {
          const key = requestKey(method, url, postData);
          const list = byKey.get(key);
          if (!list) { miss(method, url); return null; }
          const i = next.get(key) || 0;
          next.set(key, i + 1);
          stats.served++;
          return list[Math.min(i, list.length - 1)];
        },
      };
    },
  };
}
