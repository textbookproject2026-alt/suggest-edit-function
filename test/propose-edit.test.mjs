/**
 * /api/propose-edit and /api/github-auth, against an in-memory GitHub.
 * Run with `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

for (const name of ['GITHUB_APP_ID', 'GITHUB_APP_INSTALLATION_ID', 'GITHUB_APP_PRIVATE_KEY']) delete process.env[name];
process.env.BOT_TOKEN = 'test-token';
process.env.IDENTITY_SECRET = 'x'.repeat(40);
process.env.GITHUB_OAUTH_CLIENT_ID = 'client-id';
process.env.GITHUB_OAUTH_CLIENT_SECRET = 'client-secret';
// Most tests below exercise the anonymous path, kept behind this flag; the
// sign-in-required test turns it off, as it is in production.
process.env.PROPOSE_EDIT_ANONYMOUS = 'on';

const { default: BUNDLE } = await import('../registry/bundled.mjs');
const BOOK = BUNDLE.registry.books.find((b) => b.status !== 'retired' && b.site.domain && b.suggest_edit.enabled);
const ORIGIN = `https://${BOOK.site.domain}`;
const REPO = BOOK.content.repo;
const BASE = BOOK.content.drafts_branch || BOOK.content.live_branch;
const PATH = 'chapters/chapter-03.md';
const COMMIT = 'c'.repeat(40);
const TEXT0 = '---\ntitle: T\n---\n\nFirst paragraph here.\n\nSecond paragraph, recieve.\n\nThird.\n';
/** git's blob id: what GitHub calls a file with these contents. */
const blobId = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
const SHA0 = blobId(TEXT0);

// --- a small GitHub -----------------------------------------------------------
const gh = {};
function resetGitHub({ text = TEXT0, crlf = false } = {}) {
  const served = crlf ? text.replace(/\n/g, '\r\n') : text;
  Object.assign(gh, {
    text: served, sha: blobId(served), commit: COMMIT, refs: [], puts: [], pulls: [], issues: [],
    deleted: [], labelled: [], putStatus: 200, prStatus: 201, calls: [], noBranch: false,
  });
}
resetGitHub();
const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  const method = opts.method ?? 'GET';
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  gh.calls.push({ method, url, body, headers: opts.headers });
  const api = `https://api.github.com/repos/${REPO}`;
  if (url === 'https://github.com/login/oauth/access_token') return json(200, { access_token: 'gho_secret' });
  if (url === 'https://api.github.com/user') return json(200, { login: 'ada-l', id: 42, name: 'Ada' });
  if (url.startsWith('https://api.github.com/applications/')) return { ok: true, status: 204 };
  if (url === 'https://api.github.com/graphql') {
    // The write's one read: drafts' head and the file in it.
    const v = body.variables;
    if (v.ref !== `refs/heads/${BASE}` || gh.noBranch) return json(200, { data: { repository: { ref: null } } });
    const file = v.path === PATH ? { object: { oid: gh.sha, byteSize: gh.text.length, isBinary: false, isTruncated: false, text: gh.text } } : null;
    // As GitHub: a path that isn't there is a NOT_FOUND error beside the null field.
    const errors = file ? [] : [{ type: 'NOT_FOUND', path: ['repository', 'ref', 'target', 'file'], message: 'Could not resolve file' }];
    return json(200, { data: { repository: { ref: { target: { oid: gh.commit, file } } } }, ...(errors.length ? { errors } : {}) });
  }
  if (!url.startsWith(api)) throw new Error(`unexpected ${method} ${url}`);
  const rest = url.slice(api.length);
  if (method === 'GET' && rest === `/git/ref/heads/${BASE}`) return json(200, { object: { sha: gh.commit } });
  if (method === 'GET' && rest.startsWith(`/contents/${PATH}?ref=`)) {
    return new Response(gh.text, { status: 200, headers: { 'content-type': 'application/vnd.github.raw; charset=utf-8' } });
  }
  if (method === 'GET' && rest.startsWith('/contents/')) return json(404, { message: 'Not Found' });
  if (method === 'GET' && rest === `/git/blobs/${SHA0}`) {
    return json(200, { encoding: 'base64', content: Buffer.from(TEXT0).toString('base64') });
  }
  if (method === 'POST' && rest === '/git/refs') { gh.refs.push(body); return json(201, {}); }
  if (method === 'PUT' && rest === `/contents/${PATH}`) { gh.puts.push(body); return json(gh.putStatus, {}); }
  if (method === 'POST' && rest === '/pulls') {
    gh.pulls.push(body);
    return json(gh.prStatus, { html_url: `https://github.com/${REPO}/pull/7`, number: 7, base: { repo: { full_name: REPO } } });
  }
  if (method === 'POST' && rest === '/issues') { gh.issues.push(body); return json(201, { html_url: `https://github.com/${REPO}/issues/9` }); }
  if (method === 'POST' && rest === '/issues/7/labels') { gh.labelled.push(body); return json(200, []); }
  if (method === 'DELETE' && rest.startsWith('/git/refs/heads/')) { gh.deleted.push(rest); return { ok: true, status: 204 }; }
  if (rest.startsWith('/labels/')) return json(200, {});
  if (method === 'GET' && rest.startsWith('/pulls?state=open')) return json(200, gh.open ?? []);
  throw new Error(`unexpected ${method} ${url}`);
};

const { default: handler } = await import('../api/propose-edit.js');
const { default: auth } = await import('../api/github-auth.js');
const { applyEdit, lineDiff, readProposalBlock, textKey } = await import('../api/propose-edit.js');
const { issueIdentity, readIdentity, sign } = await import('../lib/identity.mjs');

function mockRes() {
  return {
    headers: {}, statusCode: 0, payload: undefined, body: '', ended: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; this.ended = true; return this; },
    end(b) { if (b) this.body = b; this.ended = true; return this; },
    get headersSent() { return this.ended; },
  };
}
let ip = 0;
async function call({ method = 'POST', body, origin = ORIGIN, url = '/api/propose-edit', cookie, handle = handler } = {}) {
  const headers = { 'x-forwarded-for': `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`, 'content-type': 'application/json', host: 'fn.example' };
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  const res = mockRes();
  await handle({ method, headers, url, body, socket: {} }, res);
  return res;
}
const ANON = { name: 'A Reader', email: 'reader@example.org' };
const para = (extra = {}) => ({
  mode: 'paragraph', path: PATH, baseSha: SHA0, startLine: 6,
  original: 'Second paragraph, recieve.', replacement: 'Second paragraph, receive.', paragraph: 2,
  title: '', description: '', ...ANON, ...extra,
});
const decodePut = () => Buffer.from(gh.puts[0].content, 'base64').toString('utf8');

// --- GET ---------------------------------------------------------------------------

test('GET returns the drafts source, its sha, and whether sign-in is on', async () => {
  resetGitHub();
  const r = await call({ method: 'GET', url: `/api/propose-edit?path=${encodeURIComponent(PATH)}` });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.payload, { path: PATH, branch: BASE, sha: SHA0, content: TEXT0, signIn: true });
  assert.equal(r.headers['access-control-allow-origin'], ORIGIN);
});

test('GET normalises CRLF to LF, and refuses unsafe paths and unknown pages', async () => {
  resetGitHub({ crlf: true });
  const ok = await call({ method: 'GET', url: `/api/propose-edit?path=${PATH}` });
  assert.equal(ok.payload.content, TEXT0);
  assert.equal((await call({ method: 'GET', url: '/api/propose-edit?path=../x.md' })).statusCode, 400);
  assert.equal((await call({ method: 'GET', url: '/api/propose-edit?path=nope.md' })).statusCode, 404);
});

test('an unregistered or missing Origin gets 403 and no CORS headers, GET and POST alike', async () => {
  for (const method of ['GET', 'POST']) {
    for (const origin of ['https://evil.example', null]) {
      const r = await call({ method, origin, body: para(), url: `/api/propose-edit?path=${PATH}` });
      assert.equal(r.statusCode, 403);
      assert.equal(r.headers['access-control-allow-origin'], undefined);
    }
  }
});

// --- POST: applied -------------------------------------------------------------------

test('paragraph edit: branch from the drafts head, one commit, PR into drafts, labelled', async () => {
  resetGitHub();
  const r = await call({ body: para() });
  assert.equal(r.statusCode, 201);
  assert.equal(r.payload.prUrl, `https://github.com/${REPO}/pull/7`);
  assert.equal(gh.refs[0].sha, COMMIT);
  assert.match(gh.refs[0].ref, /^refs\/heads\/proposed-edits\/chapter-03-[a-z0-9]+-[0-9a-f]{4}$/);
  assert.equal(decodePut(), TEXT0.replace('recieve', 'receive'));
  assert.equal(gh.puts[0].sha, SHA0);
  assert.equal(gh.puts[0].author, undefined, 'anonymous: the App is the author');
  assert.equal(gh.pulls[0].base, BASE);
  assert.equal(gh.pulls[0].title, 'Update chapter-03');
  assert.match(gh.pulls[0].body, /\*\*Where:\*\* ¶2/);
  assert.match(gh.pulls[0].body, /`A Reader` \(`r\*\*\*@example\.org`\)/);
  assert.ok(!gh.pulls[0].body.includes('reader@example.org'), 'never the full email');
  assert.match(gh.puts[0].message, /\n\nProposed-by: A Reader$/, 'the name, as a trailer, for the Contributors page');
  assert.ok(!gh.puts[0].message.includes('example.org'), 'never the email in git history');
  assert.deepEqual(gh.labelled[0].labels, ['proposed-edit', 'needs-triage']);
});

test('anonymous with no name: "a reader" in the PR, no trailer', async () => {
  resetGitHub();
  const r = await call({ body: { ...para(), name: '  ' } });
  assert.equal(r.statusCode, 201);
  assert.match(gh.pulls[0].body, /\*\*Proposed by:\*\* a reader \(`r\*\*\*@example\.org`\)/);
  assert.ok(!gh.puts[0].message.includes('Proposed-by:'), 'no trailer without a name');
});

test('the book\'s authors are @mentioned in the pull request, so GitHub emails them; a signed-in author is not', async (t) => {
  // Every author mentioned, whatever the live registry has (authors opt out there): the
  // registry entry this function runs with, for this test only.
  const was = BOOK.mentions_off;
  BOOK.mentions_off = [];
  t.after(() => { BOOK.mentions_off = was; });
  resetGitHub();
  const r = await call({ body: para() });
  assert.equal(r.statusCode, 201);
  const authors = BOOK.authors.filter((a) => !(BOOK.mentions_off ?? []).some((m) => m.toLowerCase() === a.toLowerCase()));
  assert.ok(authors.length, 'the test book has authors to mention');
  assert.ok(gh.pulls[0].body.includes(`For this book's authors: ${authors.map((a) => `@${a}`).join(' ')}.`), gh.pulls[0].body);
  resetGitHub();
  const identity = issueIdentity(process.env.IDENTITY_SECRET, { login: authors[0], id: 7, name: 'An author' }, ORIGIN);
  await call({ body: para({ name: '', email: '', identity }) });
  const line = gh.pulls[0].body.split('\n').find((l) => l.startsWith("For this book's authors:")) ?? '';
  assert.ok(!line.includes(`@${authors[0]} `) && !line.includes(`@${authors[0]}.`), `the author who proposed it is not mentioned: ${line}`);
});

test('the summary: commit subject (cut at 72), PR title tail, and the Summary atop the PR body', async () => {
  resetGitHub();
  const identity = issueIdentity(process.env.IDENTITY_SECRET, { login: 'ada-l', id: 42, name: 'Ada' }, ORIGIN);
  const summary = 'Fixed the spelling of receive in the second paragraph, because the old spelling was simply wrong and confusing';
  const r = await call({ body: para({ name: '', email: '', identity, summary: `  ${summary}\n`, description: 'More.' }) });
  assert.equal(r.statusCode, 201);
  const [subject, ...rest] = gh.puts[0].message.split('\n\n');
  assert.ok(subject.length <= 72 && subject.endsWith('…') && summary.startsWith(subject.slice(0, -1)), subject);
  assert.deepEqual(rest, [summary, 'More.'], 'the full summary, then the description');
  assert.equal(gh.pulls[0].title, `Update chapter-03: ${summary}`);
  assert.ok(gh.pulls[0].body.startsWith(`### Summary\n\n\`\`\`text\n${summary}\n\`\`\`\n`), gh.pulls[0].body);
  // A short one is the subject as it is.
  resetGitHub();
  await call({ body: para({ name: '', email: '', identity, summary: 'Fixed a typo in paragraph 2.' }) });
  assert.equal(gh.puts[0].message, 'Fixed a typo in paragraph 2.');
});

test('no summary (a page built before it): accepted, "(no summary given)", the title as before', async () => {
  resetGitHub();
  const r = await call({ body: para({ title: 'Fix spelling' }) });
  assert.equal(r.statusCode, 201);
  assert.equal(gh.pulls[0].title, 'Fix spelling');
  assert.match(gh.puts[0].message, /^Fix spelling\n\n/);
  assert.ok(gh.pulls[0].body.startsWith('### Summary\n\n```text\n(no summary given)\n```'), gh.pulls[0].body);
  resetGitHub();
  const long = await call({ body: para({ summary: 'x'.repeat(501) }) });
  assert.equal(long.statusCode, 400);
  assert.equal(gh.puts.length, 0);
});

test('page edit keeps the file\'s CRLF line endings', async () => {
  resetGitHub({ crlf: true });
  const content = TEXT0.replace('Third.', 'Third, edited.');
  // baseSha: the CRLF file's own blob, as GET gave it to the editor.
  const r = await call({ body: { mode: 'page', path: PATH, baseSha: gh.sha, content, title: 'Fix', ...ANON } });
  assert.equal(r.statusCode, 201);
  assert.equal(decodePut(), content.replace(/\n/g, '\r\n'));
});

test('signed in: the commit is authored by the reader\'s GitHub noreply address, and the PR names them', async () => {
  resetGitHub();
  const identity = issueIdentity(process.env.IDENTITY_SECRET, { login: 'ada-l', id: 42, name: 'Ada' }, ORIGIN);
  const r = await call({ body: para({ name: '', email: '', identity }) });
  assert.equal(r.statusCode, 201);
  assert.deepEqual(gh.puts[0].author, { name: 'Ada', email: '42+ada-l@users.noreply.github.com' });
  assert.match(gh.pulls[0].body, /\*\*Proposed by:\*\* @ada-l \(signed in with GitHub\)/);
});

test('a forged, expired or other-book identity is a 401 with a way forward, and writes nothing', async () => {
  resetGitHub();
  const secret = process.env.IDENTITY_SECRET;
  const bad = [
    issueIdentity('y'.repeat(40), { login: 'ada-l', id: 42 }, ORIGIN),
    issueIdentity(secret, { login: 'ada-l', id: 42 }, ORIGIN, Date.now() - 9 * 3600e3),
    issueIdentity(secret, { login: 'ada-l', id: 42 }, 'https://other.example'),
    sign(secret, { k: 'state', o: ORIGIN, n: 'x', e: Date.now() + 1e6 }), // a state is not an identity
  ];
  for (const identity of bad) {
    const r = await call({ body: para({ identity }) });
    assert.equal(r.statusCode, 401);
    assert.ok(r.payload.userMessage);
  }
  assert.equal(gh.refs.length, 0);
});

test('anonymous proposals are off by default: 401, a pointer to sign-in or Suggest an edit, nothing written', async () => {
  resetGitHub();
  delete process.env.PROPOSE_EDIT_ANONYMOUS;
  try {
    const r = await call({ body: para() });
    assert.equal(r.statusCode, 401);
    assert.equal(r.payload.error, 'sign-in required');
    assert.match(r.payload.userMessage, /sign in with GitHub.*Suggest an edit/);
    assert.equal(gh.refs.length, 0);
    assert.equal(gh.issues.length, 0);
    const expired = issueIdentity(process.env.IDENTITY_SECRET, { login: 'ada-l', id: 42 }, ORIGIN, Date.now() - 9 * 3600e3);
    const e = await call({ body: para({ identity: expired }) });
    assert.equal(e.statusCode, 401);
    assert.doesNotMatch(e.payload.userMessage, /without signing in/);
    // Signed in still works.
    const identity = issueIdentity(process.env.IDENTITY_SECRET, { login: 'ada-l', id: 42, name: 'Ada' }, ORIGIN);
    const ok = await call({ body: para({ name: '', email: '', identity }) });
    assert.equal(ok.statusCode, 201);
  } finally {
    process.env.PROPOSE_EDIT_ANONYMOUS = 'on';
  }
});

test('the conflict check is the file\'s blob, not the drafts head: drafts moved (a sync, another page) but this file didn\'t', async () => {
  for (const body of [
    { mode: 'page', path: PATH, baseSha: SHA0, content: TEXT0.replace('Third.', 'Third, edited.'), title: 'Fix', ...ANON },
    para(),
  ]) {
    resetGitHub();
    gh.commit = 'd'.repeat(40); // drafts' head is not the one the editor loaded from
    const r = await call({ body });
    assert.equal(r.statusCode, 201, body.mode);
    assert.ok(r.payload.prUrl, `${body.mode}: a pull request, not the issue fallback`);
    assert.equal(gh.issues.length, 0);
    assert.equal(gh.refs[0].sha, 'd'.repeat(40), 'branched from drafts as it is now');
    assert.equal(gh.puts[0].sha, SHA0);
  }
  // And the same blob check does catch the file itself changing.
  resetGitHub({ text: `${TEXT0}A line added since.\n` });
  const moved = await call({ body: { mode: 'page', path: PATH, baseSha: SHA0, content: 'x', title: 'Fix', ...ANON } });
  assert.equal(moved.payload.fallback, true);
});

// --- POST: conflicts fall back to an issue -------------------------------------------------

test('drafts moved but the paragraph is still there once: applied by text', async () => {
  resetGitHub({ text: 'New intro.\n\n' + TEXT0 });
  const r = await call({ body: para() });
  assert.equal(r.statusCode, 201);
  assert.ok(r.payload.prUrl);
  assert.equal(decodePut(), ('New intro.\n\n' + TEXT0).replace('recieve', 'receive'));
});

test('drafts moved and the paragraph is gone: an issue with the reader\'s change, no branch', async () => {
  resetGitHub({ text: TEXT0.replace('Second paragraph, recieve.', 'Rewritten.') });
  const r = await call({ body: para() });
  assert.equal(r.statusCode, 201);
  assert.deepEqual(r.payload, { issueUrl: `https://github.com/${REPO}/issues/9`, fallback: true });
  assert.equal(gh.refs.length, 0);
  assert.match(gh.issues[0].body, /-Second paragraph, recieve\.\n\+Second paragraph, receive\./);
});

test('page mode on a moved file: an issue with the diff against what they edited', async () => {
  resetGitHub({ text: `${TEXT0}A line added since.\n` });
  const content = TEXT0.replace('Third.', 'Third, edited.');
  const r = await call({ body: { mode: 'page', path: PATH, baseSha: SHA0, content, ...ANON } });
  assert.equal(r.payload.fallback, true);
  assert.match(gh.issues[0].body, /-Third\.\n\+Third, edited\./);
});

test('a 409 from the commit (a race) also becomes an issue, and the branch is removed', async () => {
  resetGitHub();
  gh.putStatus = 409;
  const r = await call({ body: para() });
  assert.equal(r.payload.fallback, true);
  assert.equal(gh.deleted.length, 1);
});

test('a failed PR is a 502, cleans up its branch, and leaks nothing', async () => {
  resetGitHub();
  gh.prStatus = 500;
  const r = await call({ body: para() });
  assert.equal(r.statusCode, 502);
  assert.equal(gh.deleted.length, 1);
  assert.ok(!JSON.stringify(r.payload).includes('test-token'));
});

// --- POST: refusals ------------------------------------------------------------------------

test('no change, bad fields, and the honeypot', async () => {
  resetGitHub();
  const same = await call({ body: para({ replacement: 'Second paragraph, recieve.' }) });
  assert.equal(same.statusCode, 400);
  assert.equal(same.payload.userMessage, "You haven't changed anything yet.");
  for (const body of [
    para({ mode: 'other' }), para({ path: '../etc.md' }), para({ baseSha: 'zz' }), para({ startLine: -1 }),
    para({ original: '' }), para({ email: 'nope' }), para({ name: 'x'.repeat(201) }), para({ title: 'x'.repeat(201) }),
    { mode: 'page', path: PATH, baseSha: SHA0, content: 'x'.repeat(400_001), ...ANON },
  ]) {
    assert.equal((await call({ body })).statusCode, 400, JSON.stringify(body).slice(0, 80));
  }
  const bot = await call({ body: para({ website: 'http://spam' }) });
  assert.equal(bot.statusCode, 201);
  assert.equal(gh.refs.length, 0);
});

test('text/plain is refused before anything else (forces a CORS preflight)', async () => {
  const res = mockRes();
  await handler({ method: 'POST', headers: { origin: ORIGIN, 'content-type': 'text/plain' }, body: '{}', socket: {} }, res);
  assert.equal(res.statusCode, 415);
});

test('invalid posts from one IP never consume the write budget', async () => {
  resetGitHub();
  const headers = { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': '10.99.0.1' };
  for (let i = 0; i < 150; i++) {
    const res = mockRes();
    await handler({ method: 'POST', headers, body: para({ mode: 'bad' }), socket: {} }, res);
    assert.equal(res.statusCode, 400);
  }
});

test('100 proposals an hour per signed-in login, from any IP; then a 429 that says when', async () => {
  const identity = issueIdentity(process.env.IDENTITY_SECRET, { login: 'Busy-Reader', id: 77, name: 'B' }, ORIGIN);
  for (let i = 0; i < 100; i++) {
    resetGitHub();
    assert.equal((await call({ body: para({ name: '', email: '', identity }) })).statusCode, 201, `proposal ${i + 1}`);
  }
  resetGitHub();
  const r = await call({ body: para({ name: '', email: '', identity }) });
  assert.equal(r.statusCode, 429);
  assert.match(r.payload.userMessage, /Your text is still in the editor\. Please try again in about (a minute|\d+ minutes)\./);
  assert.ok(Number(r.headers['retry-after']) > 0);
  assert.equal(gh.calls.length, 0, 'refused before any GitHub call');
  // Another signed-in reader on the same network has their own budget.
  const other = issueIdentity(process.env.IDENTITY_SECRET, { login: 'classmate', id: 78 }, ORIGIN);
  assert.equal((await call({ body: para({ name: '', email: '', identity: other }) })).statusCode, 201);
});

test("the book's authors and the maintainer are never limited", async () => {
  for (const login of [BOOK.authors[0].toUpperCase(), 'textbookproject2026-alt']) {
    const identity = issueIdentity(process.env.IDENTITY_SECRET, { login, id: 7 }, ORIGIN);
    for (let i = 0; i < 105; i++) {
      resetGitHub();
      assert.equal((await call({ body: para({ name: '', email: '', identity }) })).statusCode, 201, `${login} ${i + 1}`);
    }
  }
});

// --- pure helpers --------------------------------------------------------------------------

test('applyEdit: exact line replacement on the same snapshot, even with a duplicate elsewhere', () => {
  const text = 'Same.\n\nSame.\n';
  const out = applyEdit({ sha: SHA0, text }, { mode: 'paragraph', baseSha: SHA0, startLine: 2, original: 'Same.', replacement: 'Changed.' });
  assert.equal(out, 'Same.\n\nChanged.\n');
  assert.throws(() => applyEdit({ sha: 'b'.repeat(40), text }, { mode: 'paragraph', baseSha: SHA0, startLine: 2, original: 'Same.', replacement: 'x' }));
});

test('lineDiff shows only the changed middle', () => {
  assert.equal(lineDiff('a\nb\nc', 'a\nB\nc'), '@@ line 2 @@\n-b\n+B');
});

// --- github-auth ---------------------------------------------------------------------------

test('sign-in start: a registered origin gets a nonce cookie and a redirect to GitHub with no scopes', async () => {
  const r = await call({ method: 'GET', handle: auth, origin: null, url: `/api/github-auth?origin=${encodeURIComponent(ORIGIN)}` });
  assert.equal(r.statusCode, 302);
  const loc = new URL(r.headers.location);
  assert.equal(loc.origin + loc.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(loc.searchParams.get('scope'), '');
  assert.equal(loc.searchParams.get('redirect_uri'), 'https://fn.example/api/github-auth');
  assert.match(r.headers['set-cookie'], /^tb_oauth=[\w-]+; Path=\/api\/github-auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
  const bad = await call({ method: 'GET', handle: auth, origin: null, url: '/api/github-auth?origin=https%3A%2F%2Fevil.example' });
  assert.equal(bad.statusCode, 403);
});

test('sign-in callback: posts an identity to the book origin only, and revokes GitHub\'s token', async () => {
  resetGitHub();
  const start = await call({ method: 'GET', handle: auth, origin: null, url: `/api/github-auth?origin=${encodeURIComponent(ORIGIN)}` });
  const state = new URL(start.headers.location).searchParams.get('state');
  const nonce = start.headers['set-cookie'].split(';')[0];
  const r = await call({ method: 'GET', handle: auth, origin: null, cookie: nonce, url: `/api/github-auth?code=abc&state=${encodeURIComponent(state)}` });
  assert.equal(r.statusCode, 200);
  const data = JSON.parse(/var d = (\{.*\});/.exec(r.body)[1]);
  assert.equal(data.origin, ORIGIN);
  assert.equal(data.message.login, 'ada-l');
  assert.deepEqual(readIdentity(process.env.IDENTITY_SECRET, data.message.token, ORIGIN), { login: 'ada-l', id: 42, name: 'Ada' });
  assert.ok(!r.body.includes('gho_secret'), 'GitHub\'s token never reaches the page');
  assert.ok(gh.calls.some((c) => c.method === 'DELETE' && c.url.includes('/applications/client-id/token')), 'revoked');
  assert.match(r.headers['content-security-policy'], /default-src 'none'/);

  // Without the nonce cookie (another browser), the same state is refused.
  const stolen = await call({ method: 'GET', handle: auth, origin: null, url: `/api/github-auth?code=abc&state=${encodeURIComponent(state)}` });
  assert.equal(stolen.statusCode, 400);
});

test('setup problems tell the reader plainly: no drafts branch, and no usable credential', async () => {
  resetGitHub();
  const saved = globalThis.fetch;
  // No drafts branch: its ref is missing, and so is any file read at its name.
  globalThis.fetch = async (url, opts) =>
    /\/git\/ref\/heads\/|\/contents\//.test(String(url)) ? json(404, { message: 'Not Found' }) : saved(url, opts);
  try {
    const r = await call({ method: 'GET', url: `/api/propose-edit?path=${PATH}` });
    assert.equal(r.statusCode, 502);
    assert.match(r.payload.userMessage, /no drafts branch/);
  } finally {
    globalThis.fetch = saved;
  }
});

test('a proposal without a drafts branch: the same plain message, nothing written', async () => {
  resetGitHub();
  gh.noBranch = true;
  const r = await call({ body: para() });
  assert.equal(r.statusCode, 502);
  assert.match(r.payload.userMessage, /no drafts branch/);
  assert.equal(gh.refs.length, 0);
});

test('a signed-in proposal is five GitHub calls: read, branch, commit, pull request, labels', async () => {
  resetGitHub();
  const identity = issueIdentity(process.env.IDENTITY_SECRET, { login: 'ada-l', id: 42, name: 'Ada' }, ORIGIN);
  const r = await call({ body: para({ name: '', email: '', identity }) });
  assert.equal(r.statusCode, 201);
  const calls = gh.calls.filter((c) => c.url.startsWith('https://api.github.com/')).map((c) => `${c.method} ${c.url.replace(/^https:\/\/api\.github\.com(\/repos\/[^/]+\/[^/]+)?/, '')}`);
  assert.deepEqual(calls, ['POST /graphql', 'POST /git/refs', `PUT /contents/${PATH}`, 'POST /pulls', 'POST /issues/7/labels']);
  assert.equal(gh.puts[0].author.email, '42+ada-l@users.noreply.github.com', 'credit unchanged');
});

test('labels: added directly; a 422 for a missing label makes them once and tries again', async () => {
  resetGitHub();
  const saved = globalThis.fetch;
  const made = [];
  let first = true;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).endsWith('/issues/7/labels') && first) { first = false; return json(422, { message: 'Validation Failed' }); }
    if (String(url).endsWith(`/repos/${REPO}/labels`)) { made.push(JSON.parse(opts.body).name); return json(201, {}); }
    return saved(url, opts);
  };
  try {
    const r = await call({ body: para() });
    assert.equal(r.statusCode, 201);
    assert.deepEqual(made, ['proposed-edit', 'needs-triage']);
    assert.equal(gh.labelled.length, 1, 'the retry labelled the PR');
  } finally {
    globalThis.fetch = saved;
  }
});

test('the PR records its base (the drafts commit the edit was made on) and the replaced text\'s key, hidden', async () => {
  resetGitHub();
  const r = await call({ body: para() });
  assert.equal(r.statusCode, 201);
  const block = readProposalBlock(gh.pulls[0].body);
  assert.deepEqual(block, { base: COMMIT, path: PATH, paragraph: 2, original: textKey('Second paragraph, recieve.') });
  assert.match(gh.pulls[0].body, /\n<!-- c4n-proposal \{.*\} -->$/);
});

test('GET ?pending=1: open proposals on this page, by the replaced text\'s key or (older ones) ¶ number; never cached', async () => {
  resetGitHub();
  const block = (o) => `x\n\n<!-- c4n-proposal ${JSON.stringify(o)} -->`;
  gh.open = [
    { labels: [{ name: 'proposed-edit' }], html_url: 'u1', body: block({ base: COMMIT, path: PATH, paragraph: 2, original: 'abc' }) },
    { labels: [{ name: 'proposed-edit' }], html_url: 'u2', body: '**File:** [`chapters/chapter-03.md`](x)\n**Where:** ¶3' },
    { labels: [{ name: 'proposed-edit' }], html_url: 'u3', body: block({ base: COMMIT, path: 'chapters/other.md', paragraph: 2, original: 'abc' }) },
    { labels: [{ name: 'publish' }], html_url: 'u4', body: block({ base: COMMIT, path: PATH }) },
  ];
  const r = await call({ method: 'GET', url: `/api/propose-edit?path=${encodeURIComponent(PATH)}&pending=1` });
  delete gh.open;
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.payload.pending, [{ paragraph: 2, original: 'abc', url: 'u1' }, { paragraph: 3, original: null, url: 'u2' }]);
  assert.equal(r.headers['cache-control'], 'no-store');
});

test('urgent (17 Dec 2026): only a literal true adds the `urgent` label, on the PR and on the fallback issue; a 422 makes only the labels used', async () => {
  for (const [urgent, want] of [[true, ['proposed-edit', 'needs-triage', 'urgent']], ['true', ['proposed-edit', 'needs-triage']], [1, ['proposed-edit', 'needs-triage']]]) {
    resetGitHub();
    const r = await call({ body: { ...para(), urgent } });
    assert.equal(r.statusCode, 201);
    assert.deepEqual(gh.labelled[0].labels, want, JSON.stringify(urgent));
  }
  resetGitHub({ text: TEXT0.replace('Second paragraph, recieve.', 'Rewritten.') });
  const moved = await call({ body: { ...para(), urgent: true } });
  assert.equal(moved.payload.fallback, true);
  assert.deepEqual(gh.issues[0].labels, ['proposed-edit', 'needs-triage', 'urgent']);
  resetGitHub();
  const saved = globalThis.fetch;
  const made = [];
  let first = true;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).endsWith('/issues/7/labels') && first) { first = false; return json(422, { message: 'Validation Failed' }); }
    if (String(url).endsWith(`/repos/${REPO}/labels`)) { made.push(JSON.parse(opts.body)); return json(201, {}); }
    return saved(url, opts);
  };
  try {
    await call({ body: { ...para(), urgent: true } });
  } finally {
    globalThis.fetch = saved;
  }
  assert.deepEqual(made.map((l) => l.name), ['proposed-edit', 'needs-triage', 'urgent']);
  assert.equal(made[2].color, 'b60205');
});
