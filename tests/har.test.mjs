// Frozen API responses: what is stored, what is replayed, and what counts as the same request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isApiRequest, isRenderedPayload, requestKey, harEntry, harLog, harHash, harReplayer, unrecordable } from '../skills/fix-rerenders/scripts/lib/har.mjs';
import { compareServed } from '../skills/fix-rerenders/scripts/lib/served.mjs';
import { inferAppDir } from '../skills/fix-rerenders/scripts/lib/paths.mjs';

const json = (url, body, over = {}) => harEntry({ method: 'GET', url, status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...over });

test('only fetch and XHR are API requests: code always comes from the dev server', () => {
  assert.deepEqual(['fetch', 'xhr', 'script', 'document', 'stylesheet', 'image', 'websocket'].map(isApiRequest), [true, true, false, false, false, false, false]);
});

test('a request is the same when method, full URL and body are the same', () => {
  assert.equal(requestKey('get', 'http://a/api?x=1'), requestKey('GET', 'http://a/api?x=1'));
  assert.notEqual(requestKey('GET', 'http://a/api?x=1'), requestKey('GET', 'http://a/api?x=2'));
  assert.notEqual(requestKey('GET', 'http://a/api'), requestKey('POST', 'http://a/api'));
  assert.notEqual(requestKey('POST', 'http://a/api', '{"a":1}'), requestKey('POST', 'http://a/api', '{"a":2}'));
  assert.equal(requestKey('POST', 'http://a/api', '{"a":1}'), requestKey('POST', 'http://a/api', '{"a":1}'));
});

test('text bodies are stored as text, binary bodies as base64, and both come back byte for byte', () => {
  const text = json('http://a/api/users', [{ id: 1, name: 'Zoë' }]);
  assert.equal(text.response.content.text, '[{"id":1,"name":"Zoë"}]');
  assert.equal(text.response.content.encoding, undefined);
  const bytes = Buffer.from([0, 255, 10, 13, 200]);
  const bin = harEntry({ method: 'GET', url: 'http://a/api/file', status: 200, headers: { 'content-type': 'application/octet-stream' }, body: bytes });
  assert.equal(bin.response.content.encoding, 'base64');
  const session = harReplayer(harLog([text, bin])).session();
  assert.equal(session.find('GET', 'http://a/api/users').body.toString('utf8'), '[{"id":1,"name":"Zoë"}]');
  assert.deepEqual(session.find('GET', 'http://a/api/file').body, bytes);
});

test('headers that describe the wire encoding are not replayed; the others are', () => {
  const e = harEntry({ method: 'GET', url: 'http://a/api', status: 200, body: '{}',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '20', 'access-control-allow-origin': '*' } });
  const hit = harReplayer(harLog([e])).session().find('GET', 'http://a/api');
  assert.deepEqual(hit.headers, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  assert.equal(hit.status, 200);
});

test('no request headers are stored (cookies and tokens stay out of the file)', () => {
  assert.deepEqual(json('http://a/api', {}).request.headers, []);
});

test('the same request made several times gets the responses in order, then the last one again', () => {
  const har = harLog([json('http://a/api/n', { n: 1 }), json('http://a/api/n', { n: 2 })]);
  const s = harReplayer(har).session();
  const read = () => JSON.parse(s.find('GET', 'http://a/api/n').body).n;
  assert.deepEqual([read(), read(), read(), read()], [1, 2, 2, 2]);
});

test('every page load starts the sequence again', () => {
  const replayer = harReplayer(harLog([json('http://a/api/n', { n: 1 }), json('http://a/api/n', { n: 2 })]));
  const first = (s) => JSON.parse(s.find('GET', 'http://a/api/n').body).n;
  assert.deepEqual([first(replayer.session()), first(replayer.session())], [1, 1]);
});

test('a request that is not in the HAR is a miss, counted with a sample', () => {
  const replayer = harReplayer(harLog([json('http://a/api/users', [])]));
  const s = replayer.session();
  assert.equal(s.find('GET', 'http://a/api/other'), null);
  assert.equal(s.find('POST', 'http://a/api/users', '{"x":1}'), null); // the URL is known, the request is not
  assert.ok(s.find('GET', 'http://a/api/users'));
  assert.deepEqual(s.stats, { served: 1, missed: 2, missedSample: ['GET http://a/api/other', 'POST http://a/api/users'], rendered: 0 });
  assert.deepEqual([replayer.hasUrl('http://a/api/users'), replayer.hasUrl('http://a/api/other'), replayer.entries], [true, false, 1]);
});

test('a POST is matched with its body', () => {
  const save = harEntry({ method: 'POST', url: 'http://a/api/save', postData: '{"id":7}', status: 201, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' });
  const s = harReplayer(harLog([save])).session();
  assert.equal(s.find('POST', 'http://a/api/save', '{"id":7}').status, 201);
  assert.equal(s.find('POST', 'http://a/api/save', '{"id":8}'), null);
});

test('a response without a body (a redirect, 204) replays with an empty body', () => {
  const e = harEntry({ method: 'GET', url: 'http://a/api/old', status: 302, headers: { location: '/api/new' } });
  const hit = harReplayer(harLog([e])).session().find('GET', 'http://a/api/old');
  assert.deepEqual([hit.status, hit.body.length, hit.headers.location], [302, 0, '/api/new']);
});

test('the hash is the same for the same data in any order, and changes with a body', () => {
  const a = json('http://a/api/a', { v: 1 }), b = json('http://a/api/b', { v: 1 });
  assert.equal(harHash(harLog([a, b])), harHash(harLog([b, a])));
  assert.notEqual(harHash(harLog([a, b])), harHash(harLog([a, json('http://a/api/b', { v: 2 })])));
  assert.match(harHash(harLog([])), /^[0-9a-f]{16}$/);
});

test('a file that is not a HAR is rejected', () => {
  assert.throws(() => harReplayer({}), /not a HAR file/);
  assert.throws(() => harReplayer({ log: {} }), /not a HAR file/);
  assert.equal(harReplayer(harLog([])).entries, 0);
});

// ---------- measure.mjs --expect-diff ----------
test('compareServed: identical only when both fingerprints are known and equal', () => {
  const a = { hash: 'aaaa1111bbbb2222', resources: 12 };
  assert.equal(compareServed(a, { ...a }), 'identical');
  assert.equal(compareServed(a, { hash: 'cccc3333dddd4444', resources: 12 }), 'different');
  for (const unknown of [null, undefined, { hash: null, unread: 1 }, { hash: true }, {}]) {
    assert.equal(compareServed(a, unknown), 'skipped');
    assert.equal(compareServed(unknown, a), 'skipped');
  }
});

// ---------- measure.mjs run from a monorepo root ----------
const at = (file, over = {}) => ({ name: 'C', owner: 'App', ownerKeys: ['App|x'], site: { file, line: 1 }, ...over });

test('inferAppDir: the app is where the root component lives', () => {
  const comps = [
    at('packages/ui/src/Button.tsx'), at('packages/ui/src/Card.tsx'), at('packages/ui/src/Input.tsx'),
    at('packages/apps/product/src/main.tsx', { owner: null, ownerKeys: [] }), at('packages/apps/product/src/App.tsx'),
  ];
  assert.equal(inferAppDir(comps), 'packages/apps/product');
});

test('inferAppDir: without a located root, the folder most components come from', () => {
  assert.equal(inferAppDir([at('apps/web/src/a.tsx'), at('apps/web/src/b.tsx'), at('packages/ui/src/c.tsx')]), 'apps/web');
});

test('inferAppDir: locations that already start at src/, library and outside paths say nothing', () => {
  assert.equal(inferAppDir([at('src/App.tsx'), at('src/main.tsx', { owner: null, ownerKeys: [] })]), null);
  assert.equal(inferAppDir([at('node_modules/@radix-ui/react-menu/src/Menu.tsx'), at('../shared/src/x.tsx'), at('/abs/app/src/y.tsx'), { name: 'NoSite' }]), null);
  assert.equal(inferAppDir([]), null);
});

// ---------- what must not be frozen ----------
test('unrecordable: a failed request, an unreadable body and a cut-off body are left out', () => {
  const ok = { method: 'GET', status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') };
  assert.equal(unrecordable(ok), null);
  assert.match(unrecordable({ ...ok, failed: true }), /failed/); // aborted or reset, also after the headers
  assert.match(unrecordable({ ...ok, body: null }), /could not be read/); // a stream that never ended, a navigation
  assert.match(unrecordable({ ...ok, headers: { 'content-length': '100' }, body: Buffer.alloc(40) }), /incomplete \(40 of 100 bytes\)/);
});

test('unrecordable: responses that have no body by definition are kept', () => {
  for (const status of [204, 205, 301, 302, 304]) assert.equal(unrecordable({ method: 'GET', status, headers: {}, body: null }), null, String(status));
  assert.equal(unrecordable({ method: 'HEAD', status: 200, headers: { 'content-length': '900' }, body: null }), null);
});

test('unrecordable: a compressed body is longer than its Content-Length says, which is not a cut', () => {
  assert.equal(unrecordable({ method: 'GET', status: 200, headers: { 'content-length': '20', 'content-encoding': 'gzip' }, body: Buffer.alloc(300) }), null);
  assert.equal(unrecordable({ method: 'GET', status: 200, headers: {}, body: Buffer.alloc(0) }), null); // really empty
});

test('text that is not UTF-8 is stored as bytes and comes back unchanged', () => {
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9]); // "café" in ISO-8859-1
  const e = harEntry({ method: 'GET', url: 'http://a/api/t', status: 200, headers: { 'content-type': 'text/plain; charset=iso-8859-1' }, body: latin1 });
  assert.equal(e.response.content.encoding, 'base64');
  assert.deepEqual(harReplayer(harLog([e])).session().find('GET', 'http://a/api/t').body, latin1);
});

test('Set-Cookie is not stored', () => {
  const e = harEntry({ method: 'GET', url: 'http://a/api', status: 200, body: '{}', headers: { 'content-type': 'application/json', 'set-cookie': 'sid=secret' } });
  assert.deepEqual(e.response.headers.map((h) => h.name), ['content-type']);
});

test('entries that cannot be replayed are not counted', () => {
  const har = harLog([json('http://a/api/a', {}), { request: {} }, { request: { url: 'http://a/x' } }]);
  assert.equal(harReplayer(har).entries, 1);
});

// ---------- Server Component payloads are code output, not API data ----------
const rsc = (url, body, over = {}) => harEntry({ method: 'GET', url, status: 200, headers: { 'content-type': 'text/x-component' }, body, ...over });

test('RSC payloads are never recorded: replayed, the after run would render the tree from before the edit', () => {
  const har = harLog([json('http://a/api/users', [1]), rsc('http://a/users?_rsc=bDxByZpq', '1:["$","h1",null,{}]'),
    rsc('http://a/users', '0:{"a":"$@1"}', { method: 'POST', postData: '[]' })]); // a server action answers text/x-component too
  assert.deepEqual(har.log.entries.map((e) => e.request.url), ['http://a/api/users']);
  const replay = harReplayer(har);
  assert.equal(replay.entries, 1);
  assert.equal(replay.hasUrl('http://a/users?_rsc=bDxByZpq'), false); // not routed: answered by the dev server
});

test('an older HAR that holds RSC payloads does not replay them, and a live RSC request is not a miss', () => {
  const old = { log: { version: '1.2', entries: [json('http://a/api/users', [1]), rsc('http://a/users?_rsc=bDxByZpq', 'old tree')] } };
  const replay = harReplayer(old);
  assert.equal(replay.entries, 1);
  assert.equal(replay.hasUrl('http://a/users?_rsc=bDxByZpq'), false);
  const s = replay.session();
  s.miss('GET', 'http://a/users?_rsc=bDxByZpq');
  s.miss('GET', 'http://a/api/other');
  assert.deepEqual([s.stats.missed, s.stats.rendered, s.stats.missedSample], [1, 1, ['GET http://a/api/other']]);
});

test('loader data and API responses stay replayable', () => {
  assert.equal(isRenderedPayload('http://a/users?_rsc=1'), true);
  assert.equal(isRenderedPayload('http://a/users', 'text/x-component'), true);
  assert.equal(isRenderedPayload('http://a/users.data', 'text/x-script'), false);
  assert.equal(isRenderedPayload('http://a/api/users', 'application/json'), false);
});

test('a cache-busting timestamp in the query does not make it another request', () => {
  // Recorded at one time, requested at another: jQuery's "_=<now>", a hand-written "?t=<now>".
  const har = harLog([json('http://a/api/users?page=2&_=1796932318596', [1]), json('http://a/api/me?t=1796932318596', { id: 7 })]);
  const replay = harReplayer(har);
  assert.equal(replay.hasUrl('http://a/api/users?page=2&_=1796939999999'), true);
  assert.equal(replay.hasUrl('http://a/api/users?page=3&_=1796939999999'), false); // a real parameter still counts
  const s = replay.session();
  assert.equal(s.find('GET', 'http://a/api/users?page=2&_=1796939999999').body.toString(), '[1]');
  assert.equal(s.find('GET', 'http://a/api/me?t=1796940000000').body.toString(), '{"id":7}');
  assert.equal(s.find('GET', 'http://a/api/users?page=3&_=1796939999999'), null);
  assert.equal(requestKey('GET', 'http://a/api?id=1796932318'), requestKey('GET', 'http://a/api?id=1796932318')); // unchanged where nothing differs
  assert.notEqual(requestKey('GET', 'http://a/api?id=42'), requestKey('GET', 'http://a/api?id=43'));
});

// ---------- request bodies are stored as a hash, never as text ----------
const BODY = '{"user":"ann","password":"hunter2"}';
const saved = (over = {}) => harEntry({ method: 'POST', url: 'http://a/api/login', postData: BODY, status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}', ...over });
// What a file written before the body became a hash holds: the text, no hash.
const oldStyle = (e, text = BODY) => ({ ...e, request: { ...e.request, postData: { mimeType: 'application/json', text } } });

test('a request body is stored as its SHA-256, not as text', () => {
  const { postData } = saved().request;
  assert.equal(postData.text, '');
  assert.match(postData._sha256, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(saved()), /hunter2/, 'the password is nowhere in the entry');
  assert.equal(saved({ postData: undefined }).request.postData, undefined, 'a request without a body has no postData');
});

test('a HAR of hashed bodies replays the same request and misses a different body', () => {
  const session = harReplayer(harLog([saved()])).session();
  assert.equal(session.find('POST', 'http://a/api/login', BODY).body.toString(), '{"ok":true}');
  assert.equal(session.find('POST', 'http://a/api/login', '{"user":"ann","password":"other"}'), null);
  assert.equal(session.find('POST', 'http://a/api/login'), null, 'no body is another request');
  assert.equal(session.stats.served, 1);
  assert.equal(session.stats.missed, 2);
});

test('an older entry with the body as text still matches the same body, and only that', () => {
  const session = harReplayer(harLog([oldStyle(saved())])).session();
  assert.equal(session.find('POST', 'http://a/api/login', BODY).status, 200);
  assert.equal(session.find('POST', 'http://a/api/login', '{"user":"bob"}'), null);
});

test('the hash of a HAR is the same for an old-style and a new-style entry of the same request and response', () => {
  assert.equal(harHash(harLog([saved()])), harHash(harLog([oldStyle(saved())])));
  assert.notEqual(harHash(harLog([saved()])), harHash(harLog([saved({ postData: '{"other":1}' })])), 'another body is another request');
});
