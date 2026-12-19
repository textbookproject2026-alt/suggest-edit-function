/**
 * What the author site's endpoints (api/author-*.js) share.
 *
 * Who may do anything is decided here, on every request, from three things only:
 *
 *   1. the Origin is a platform page whose registry entry lists `author-api`
 *      (platform.pages: the author site and its Pages previews);
 *   2. the request carries an identity token (lib/identity.mjs) that
 *      api/github-auth.js issued to that very origin, in `Authorization: Bearer`;
 *   3. that login is in the target book's `authors` (the registry), compared
 *      case-insensitively. Repository collaborator status plays no part.
 *
 * No GitHub token of the author's exists anywhere. Every read and write is made by
 * the GitHub App, and every write names the author: a commit's author is their
 * noreply address, and every comment, merge message and publish description says
 * "by @login via the author site".
 *
 * The App is the only credential: the BOT_TOKEN fallback the reader endpoints
 * still accept is refused here, since it would put an author's work under some
 * other account.
 */
import { createHash } from 'node:crypto';
import BUNDLE from '../registry/bundled.mjs';
import { validateRegistry, createPageResolver } from './registry.mjs';
import { blobJson, createCredentials, createRateLimiter, detailOf, fieldsOf, githubFetch, parseBody, send } from './common.mjs';
import { noreplyEmail, readIdentity, readIdentitySecret } from './identity.mjs';
import { bindingOf, bookOfRequest, memberIdentity, memberNoreply, readAssertion } from './member.mjs';
import { cacheKeys, forget } from './kv-cache.mjs';
import { platform } from './platform.mjs';

export const REGISTRY = validateRegistry(BUNDLE.registry);
const PAGES = createPageResolver(REGISTRY, 'author-api');
export const IDENTITY_SECRET = readIdentitySecret(process.env);

// The App's bot account commits on the author's behalf (the author is the commit's
// author). Public facts: GET /users/textbook-suggest-edit%5Bbot%5D.
const BOT = {
  name: (process.env.AUTHOR_BOT_LOGIN ?? '').trim() || 'textbook-suggest-edit[bot]',
  id: (process.env.AUTHOR_BOT_ID ?? '').trim() || '329478423',
};
export const COMMITTER = { name: BOT.name, email: `${BOT.id}+${BOT.name}@users.noreply.github.com` };

const REPO_RE = /^[A-Za-z0-9](-?[A-Za-z0-9]){0,38}\/[A-Za-z0-9._-]{1,100}$/;
export const REQUESTS_REPO = REPO_RE.test(process.env.REQUESTS_REPO ?? '')
  ? process.env.REQUESTS_REPO
  : 'textbookproject2026-alt/book-requests';
export const REQUESTS_BOOK = { slug: 'book-requests', content: { repo: REQUESTS_REPO } };

export const SHA_RE = /^[0-9a-f]{40}$/;

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const TOP_FILES = new Set(['index.md', 'glossary.md', 'chapter-sources.json']);
const TOP_DIRS = ['chapters/', 'assets/'];
export const MAX_PATH = 300;

/**
 * The only paths the author site may read or write: anything under chapters/ or
 * assets/, and exactly index.md, glossary.md and chapter-sources.json at the top.
 * No traversal, no empty or dot segments, no backslash, control character or
 * leading slash, and nothing GitHub would read differently from how it is written.
 */
export function isAuthorPath(path) {
  if (typeof path !== 'string' || !path || path.length > MAX_PATH) return false;
  if (/[\u0000-\u001f\u007f\\]/.test(path) || path.startsWith('/') || path.endsWith('/')) return false;
  if (path.normalize('NFC') !== path) return false;
  const parts = path.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.trim() !== p)) return false;
  if (TOP_FILES.has(path)) return true;
  return TOP_DIRS.some((d) => path.startsWith(d) && path.length > d.length);
}

const TEXT_EXT = /\.(md|markdown|json|txt|csv|bib|yml|yaml)$/i;
export const isTextPath = (path) => TEXT_EXT.test(path);
export const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');

/** git's blob id for these bytes: what GitHub will call the file once written. */
export function blobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/** Per login, per instance (see createRateLimiter's honest limitation). */
export const limits = {
  read: createRateLimiter(600, 60 * 60 * 1000, 'author-read'),
  // The editor autosaves to drafts (at most every 20 s while typing): a busy hour fits.
  write: createRateLimiter(240, 60 * 60 * 1000, 'author-write'),
  people: createRateLimiter(10, 60 * 60 * 1000, 'author-people'), // registry pull requests: few, and each one runs CI
};

function cors(res, origin, methods) {
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store');
}

/**
 * The origin and the signed-in author, or a response already sent (returns null).
 * Handles the CORS preflight. `methods` is what the endpoint answers.
 */
export async function authorise(req, res, methods) {
  res.setHeader('X-Registry-Version', BUNDLE.sha);
  res.setHeader('X-Function-Version', BUNDLE.function_sha ?? 'local');
  const page = PAGES.resolve(req.headers.origin);
  if (!page.ok) {
    console.warn(`author: origin rejected: ${req.headers.origin ?? '<none>'} (${page.reason})`);
    send(res, 403, { error: req.headers.origin ? 'origin not allowed' : 'origin required' });
    return null;
  }
  cors(res, page.origin, `${methods}, OPTIONS`);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return null;
  }
  if (!methods.split(', ').includes(req.method)) {
    res.setHeader('Allow', `${methods}, OPTIONS`);
    send(res, 405, { error: 'method not allowed' });
    return null;
  }
  // The write fallback: the member the Worker checked when it queued this write.
  if (platform.asserted) return { origin: page.origin, identity: platform.asserted.identity, tag: `${platform.asserted.tag} fallback` };
  const raw = req.headers.authorization;
  const header = Array.isArray(raw) ? raw[0] : raw;
  // A member signed in by email, through the author site's proxy (lib/member.mjs).
  if (typeof header === 'string' && header.startsWith('Member ')) {
    const url = new URL(req.url ?? '/', 'https://local.invalid');
    const endpoint = url.pathname.match(/\/api\/(author-[a-z-]+|maintainer\/test-books(?:\/[a-z0-9-]{1,80}\/remove)?)$/)?.[1] ?? (url.searchParams.get('route') ? `author-${url.searchParams.get('route')}` : '');
    let body = null;
    if (req.method !== 'GET') {
      try {
        body = parseBody(req);
      } catch {
        body = null;
      }
    }
    // The author site hashes JSON.stringify of the body and forwards exactly that text,
    // so the text as it came (rawBody, on the Worker) is the same bytes, unserialised.
    const bodyText = req.method === 'GET' ? '' : body === null ? '\u0000' : (req.rawBody ?? JSON.stringify(body));
    const book = bookOfRequest(req.method, url.searchParams, body);
    const binding = bindingOf({ method: req.method, endpoint, params: url.searchParams, bodyText, book });
    const asserted = endpoint ? await readAssertion(header.slice(7).trim(), binding) : null;
    if (!asserted || asserted.book !== book) {
      console.warn(`author: member assertion refused from ${page.origin}`);
      send(res, 401, { error: 'identity required', userMessage: 'Please sign in again.' });
      return null;
    }
    const identity = memberIdentity(asserted);
    return { origin: page.origin, identity, tag: `member=${identity.login}` };
  }
  // A GitHub identity token now only says whose it is (the author site's GitHub
  // sign-in, for members who haven't given an email yet): GET author-read?what=books.
  // Everything else goes through the author site, where access follows its database.
  const where = new URL(req.url ?? '/', 'https://local.invalid');
  const route = where.pathname.match(/\/api\/author-([a-z-]+)$/)?.[1] ?? where.searchParams.get('route');
  if (!LEGACY_BEARER.everywhere && !(req.method === 'GET' && route === 'read' && where.searchParams.get('what') === 'books')) {
    send(res, 401, { error: 'identity required', userMessage: 'Please sign in again on the author site.' });
    return null;
  }
  const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const identity = token && IDENTITY_SECRET ? readIdentity(IDENTITY_SECRET, token, page.origin) : null;
  if (!identity) {
    console.warn(`author: ${token ? 'identity invalid or for another origin' : 'no identity'} from ${page.origin}`);
    send(res, 401, { error: 'identity required', userMessage: 'Please sign in with GitHub again.' });
    return null;
  }
  return { origin: page.origin, identity, tag: `login=${identity.login}` };
}

/**
 * Tests only: the handler tests still sign in with a GitHub identity token, so they
 * switch this on. Nothing in production sets it.
 */
export const LEGACY_BEARER = { everywhere: false };

const lower = (s) => String(s).toLowerCase();

/** Books this login may work on: live or preview, with the login in `authors`. */
export function booksFor(identity) {
  // A member: exactly the books the author site asserted for this request.
  if (identity.member) return REGISTRY.books.filter((b) => b.status !== 'retired' && identity.books.includes(b.slug));
  const me = lower(identity.login);
  return REGISTRY.books.filter((b) => b.status !== 'retired' && (b.authors ?? []).some((a) => lower(a) === me));
}

/**
 * The book named by `slug`, if this author may work on it, else a response is sent
 * and null returned. The same answer for a book that doesn't exist, a retired book
 * and one they aren't an author of: which books exist is not the point here.
 */
export function bookFor(slug, auth, res) {
  const book = typeof slug === 'string' ? booksFor(auth.identity).find((b) => b.slug === slug) : undefined;
  if (!book) {
    console.warn(`author: @${auth.identity.login} is not an author of ${JSON.stringify(slug)}`);
    send(res, 403, { error: 'not an author of that book', userMessage: "Your account isn't one of this book's authors." });
    return null;
  }
  if (!book.content.drafts_branch || book.content.drafts_branch === book.content.live_branch) {
    send(res, 409, { error: 'no drafts branch', userMessage: 'This book has no drafts area separate from what readers see.' });
    return null;
  }
  return book;
}

/** "by @login via the author site": every write says who did it. */
export const byline = (identity) =>
  identity.member ? `by ${identity.name} (member ${identity.login}) via the author site` : `by @${identity.login} via the author site`;

/** The commit author for work an author sends. */
export const commitAuthor = (identity) => ({
  name: identity.name || identity.login,
  // A member's platform noreply address: a personal email never goes into git history.
  email: identity.member ? memberNoreply(identity.memberId) : noreplyEmail(identity),
});

// ---------------------------------------------------------------------------
// GitHub, as the App
// ---------------------------------------------------------------------------

export class GitHubError extends Error {
  constructor(what, status, userMessage) {
    super(`${what} failed (status ${status})`);
    this.status = status;
    if (userMessage) this.userMessage = userMessage;
  }
}

/** Refused with a message the author can act on, and nothing written. */
export class Refusal extends Error {
  constructor(status, error, userMessage, extra = {}) {
    super(error);
    Object.assign(this, { status, userMessage, extra });
  }
}

/** A clock for one request: each call gets min(perCall, what's left). */
export function budget(ms, perCall = 8000) {
  const deadline = Date.now() + ms;
  return () => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('github budget exhausted');
    return Math.min(perCall, left);
  };
}

/**
 * One App credential per endpoint module, downscoped per repository. Returns
 * `{ token, refused() }`, or throws a Refusal the author can read. Pass `used` (an
 * array) to collect every credential a request took, so a 401 can drop them all.
 */
export function appCredentials(permissions) {
  const credentials = createCredentials(process.env, permissions);
  return async function appToken(book, tag, used) {
    const c = await credentials.acquire(book, tag);
    if (!c.ok) {
      throw new Refusal(c.status, c.error, c.error.includes("isn't installed")
        ? "The author site isn't switched on for this book yet. Ask the platform's technical contact."
        : 'GitHub could not be reached just now. Please try again in a moment.');
    }
    if (c.kind !== 'app') {
      console.error(`credential=${c.kind} refused for the author site: only the App may act for an author ${tag}`);
      throw new Refusal(502, 'github: app credential unavailable',
        'GitHub could not be reached just now. Please try again in a moment.');
    }
    console.log(`credential=app for ${book.content.repo} ${tag}`);
    const out = { token: c.token, refused: () => credentials.refused(book, c) };
    used?.push(out);
    return out;
  };
}

/** A GitHub call that throws GitHubError on anything but `ok` (or an allowed status). */
export async function gh(pathname, token, left, { method = 'GET', body, accept, allow = [] } = {}) {
  const res = await githubFetch(pathname, { token, method, body, accept, timeoutMs: left() });
  if (res.ok || allow.includes(res.status)) return res;
  console.error(`github: ${method} ${pathname.split('?')[0]} returned ${res.status} — ${await detailOf(res)}`);
  throw new GitHubError(`${method} ${pathname.split('?')[0]}`, res.status);
}

/**
 * A GraphQL query on one repository: `query` takes $owner and $name, and selects
 * `repository(owner: $owner, name: $name)`. Asking for only the fields used keeps the
 * answer small: on the Worker, every 100 KB read from GitHub costs CPU.
 * -> data.repository; throws on any GraphQL error but NOT_FOUND, which is how GitHub
 * answers `file(path:)` for a path that isn't there (the field is null beside it).
 */
export async function graphqlRepo(repo, query, variables, token, left) {
  const [owner, name] = repo.split('/');
  const res = await gh('/graphql', token, left, { method: 'POST', body: { query, variables: { owner, name, ...variables } } });
  const out = await res.json();
  const errors = (out?.errors ?? []).filter((e) => e?.type !== 'NOT_FOUND');
  if (errors.length || !out?.data?.repository) throw new Error(`graphql: ${errors[0]?.message ?? 'no repository'}`);
  return out.data.repository;
}

export const ghJson = async (...args) => {
  const res = await gh(...args);
  return res.status === 204 ? null : res.json();
};

/** The drafts branch's head commit. */
export async function draftsHead(book, token, left) {
  const ref = await ghJson(`/repos/${book.content.repo}/git/ref/heads/${encodePath(book.content.drafts_branch)}`, token, left);
  const sha = ref?.object?.sha;
  if (typeof sha !== 'string') throw new Error('drafts ref returned no sha');
  return sha;
}

/**
 * The whole tree at a commit: { tree, files: Map<path, { sha, size, type }> }. A
 * truncated listing is refused: a partial one could hide a file a send would clobber.
 */
export async function treeAt(repo, commit, token, left) {
  const kept = await immutable(SHA_RE.test(commit) && `tree/${repo}/${commit}`, async () => {
    const c = await ghJson(`/repos/${repo}/git/commits/${commit}`, token, left);
    const treeSha = c?.tree?.sha;
    if (typeof treeSha !== 'string') throw new Error('commit returned no tree');
    return { tree: treeSha, files: [...(await filesIn(repo, treeSha, token, left))] };
  });
  return { tree: kept.tree, files: new Map(kept.files) };
}

/**
 * What a sha names never changes (a commit's tree, a blob): worked out once and kept in
 * this data centre's cache (Cache API, platform.edgeOrigin) for a day, so a book read
 * twice in a row (tree, then a file at the same commit; the probe every few hours) asks
 * GitHub once. No KV: its 1,000 writes a day would not cover every save. `name` false,
 * or no edge cache (node --test): worked out every time.
 */
export async function immutable(name, compute) {
  const cache = name && platform.edgeOrigin ? globalThis.caches?.default : null;
  const key = cache && new Request(`${platform.edgeOrigin}/__git/${name}`);
  if (key) {
    const hit = await cache.match(key).catch(() => null);
    if (hit) return hit.json();
  }
  const value = await compute();
  if (key) await cache.put(key, new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400' } })).catch(() => {});
  return value;
}

/** Every file under one tree (`prefix` put before each path): Map<path, { sha, size }>. */
export async function filesIn(repo, treeSha, token, left, prefix = '') {
  const t = await ghJson(`/repos/${repo}/git/trees/${treeSha}?recursive=1`, token, left);
  if (t?.truncated) throw new Refusal(413, 'tree truncated', 'This book is too large to be read in one go. Ask the technical contact.');
  const files = new Map();
  for (const e of t?.tree ?? []) {
    if (e?.type === 'blob' && typeof e.path === 'string') files.set(`${prefix}${e.path}`, { sha: e.sha, size: e.size ?? 0 });
  }
  return files;
}

/**
 * Several text blobs in one query, by sha: Map<sha, string>. A blob GitHub won't give
 * as text (binary, or truncated) is left out; read it with blobBytes.
 */
export async function blobTexts(repo, shas, token, left) {
  if (!shas.length) return new Map();
  if (!shas.every((sha) => /^[0-9a-f]{40}$/.test(sha))) throw new Error('blob texts: not a sha');
  const fields = shas.map((sha, i) => `b${i}: object(oid: "${sha}") { ... on Blob { isBinary isTruncated text } }`).join(' ');
  const r = await graphqlRepo(repo, `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`, {}, token, left);
  const out = new Map();
  shas.forEach((sha, i) => {
    const b = r[`b${i}`];
    if (b && !b.isBinary && !b.isTruncated && typeof b.text === 'string') out.set(sha, b.text);
  });
  return out;
}

/** A blob's bytes. */
export async function blobBytes(repo, sha, token, left) {
  // The raw bytes: no base64 to strip and decode (about 2 ms of CPU per MB).
  const res = await gh(`/repos/${repo}/git/blobs/${sha}`, token, left, { accept: 'application/vnd.github.raw' });
  return Buffer.from(await res.arrayBuffer());
}

/** A blob's first `n` bytes (fewer if it is shorter), without reading the rest. */
export async function blobStart(repo, sha, token, left, n) {
  const res = await gh(`/repos/${repo}/git/blobs/${sha}`, token, left, { accept: 'application/vnd.github.raw' });
  const reader = res.body.getReader();
  const chunks = [];
  let have = 0;
  while (have < n) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    have += value.length;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).subarray(0, n);
}

// ---------------------------------------------------------------------------
// The one send path: a commit on drafts, on top of the head the author read
// ---------------------------------------------------------------------------

const MAX_PATCH = 20_000;

/**
 * What changed on drafts between the author's base and the head now, for the
 * conflict view: the commits and files, each file with its patch (trimmed).
 */
export async function changesSince(book, base, head, token, left) {
  const c = await ghJson(`/repos/${book.content.repo}/compare/${base}...${head}`, token, left);
  return {
    head,
    commits: (c?.commits ?? []).slice(-40).map((x) => ({
      sha: x.sha,
      who: x.author?.login || x.commit?.author?.name || 'someone',
      when: x.commit?.author?.date ?? null,
      message: String(x.commit?.message ?? '').split('\n')[0],
      url: x.html_url ?? '',
    })),
    files: (c?.files ?? []).slice(0, 100).map((f) => ({
      path: f.filename,
      status: f.status,
      added: f.additions ?? 0,
      removed: f.deletions ?? 0,
      patch: typeof f.patch === 'string' ? (f.patch.length > MAX_PATCH ? `${f.patch.slice(0, MAX_PATCH)}\n… (trimmed)` : f.patch) : null,
    })),
  };
}

/** Nothing was written; the author is shown what moved (409 { conflict }). */
async function conflict(book, base, head, token, left, tag) {
  console.warn(`conflict: drafts moved from ${base.slice(0, 7)} to ${head.slice(0, 7)}; nothing written ${tag}`);
  let changes = { head, commits: [], files: [] };
  try {
    changes = await changesSince(book, base, head, token, left);
  } catch (err) {
    console.warn(`conflict: could not describe the change — ${err.message} ${tag}`);
  }
  return new Refusal(409, 'conflict', 'Something else changed the drafts area since you looked, so nothing was sent.', { conflict: changes });
}

/**
 * One commit on the drafts branch, whose parent is exactly `base`, then the branch
 * moved to it without force. If drafts is not at `base` (before, or by the time the
 * branch is moved) nothing is written and a 409 Refusal carries what moved.
 *
 * @param {object} o
 * @param {Array<{ path: string, bytes?: Buffer, blob?: string }>} o.writes
 *   bytes to upload, or `blob`, a sha already created in this repo
 * @param {string[]} o.deletes paths to remove (ignored if already absent)
 * @param {string | ((written: string[], deleted: string[]) => string)} o.message
 *   the subject line, or a function of what is actually being changed
 * @returns {{ sha, url, written: string[], deleted: string[] }}
 */
export async function commitToDrafts({ book, token, left, base, writes, deletes = [], message, identity, tag }) {
  const repo = book.content.repo;
  const paths = [...writes.map((w) => w.path), ...deletes];
  const { head, tree, oids } = await headAndPaths(repo, book.content.drafts_branch, paths, token, left);
  if (head !== base) throw await conflict(book, base, head, token, left, tag);

  const entries = [];
  const written = [];
  for (const w of writes) {
    const sha = w.blob ?? blobSha(w.bytes);
    if (oids.get(w.path) === sha) continue; // already exactly this
    const text = w.blob ? null : textOf(w.path, w.bytes);
    if (text !== null) {
      // Text goes inline in the tree: no blob call per file.
      entries.push({ path: w.path, mode: '100644', type: 'blob', content: text });
    } else {
      let blob = w.blob;
      if (!blob) {
        blob = (await fieldsOf(await gh(`/repos/${repo}/git/blobs`, token, left, {
          method: 'POST', body: blobJson(w.bytes.toString('base64')),
        }), ['sha'])).sha;
        if (blob !== sha) throw new Error(`blob for ${w.path} came back as ${blob}, expected ${sha}`);
      }
      entries.push({ path: w.path, mode: '100644', type: 'blob', sha: blob });
    }
    written.push(w.path);
  }
  const deleted = [];
  for (const path of deletes) {
    if (!oids.get(path)) continue;
    entries.push({ path, mode: '100644', type: 'blob', sha: null });
    deleted.push(path);
  }
  if (!entries.length) throw new Refusal(400, 'nothing to send', 'The drafts area already has exactly this, so there was nothing to send.');

  const subject = typeof message === 'function' ? message(written, deleted) : message;
  const newTree = await fieldsOf(await gh(`/repos/${repo}/git/trees`, token, left, { method: 'POST', body: { base_tree: tree, tree: entries } }), ['sha']);
  const now = new Date().toISOString();
  const commit = await fieldsOf(await gh(`/repos/${repo}/git/commits`, token, left, {
    method: 'POST',
    body: {
      message: `${subject}\n\nSent ${byline(identity)}.`,
      tree: newTree.sha,
      parents: [base],
      author: { ...commitAuthor(identity), date: now },
      committer: { ...COMMITTER, date: now },
    },
  }), ['sha']);
  const moved = await gh(`/repos/${repo}/git/refs/heads/${encodePath(book.content.drafts_branch)}`, token, left, {
    method: 'PATCH', body: { sha: commit.sha, force: false }, allow: [409, 422],
  });
  if (!moved.ok) {
    const now2 = await draftsHead(book, token, left);
    if (now2 !== base) throw await conflict(book, base, now2, token, left, tag);
    throw new GitHubError('move drafts', moved.status);
  }
  // The editor's copies of these pages (kept ahead) are out of date now.
  await forget(...[...written, ...deleted].map((p) => cacheKeys.source(repo, book.content.drafts_branch, p)));
  console.log(`sent ${commit.sha.slice(0, 7)} to ${repo}@${book.content.drafts_branch}: ${written.length} written, ${deleted.length} deleted ${tag}`);
  return { sha: commit.sha, url: `https://github.com/${repo}/commit/${commit.sha}`, written, deleted };
}

/** A text file's content for an inline tree entry, or null (keep a blob): by name, and valid UTF-8. */
const UTF8 = new TextDecoder('utf-8', { fatal: true });
function textOf(path, bytes) {
  if (!isTextPath(path)) return null;
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * One query for a write: a branch's head commit, its tree, and the blob id of each of
 * `paths` in it (absent: no entry), instead of the ref, the commit and the whole tree.
 * -> { head, tree, oids: Map<path, oid> }
 */
export async function headAndPaths(repo, branch, paths, token, left) {
  const fields = paths.map((_, i) => `p${i}: file(path: $p${i}) { oid }`).join(' ');
  const vars = paths.map((_, i) => `, $p${i}: String!`).join('');
  const r = await graphqlRepo(repo,
    `query($owner: String!, $name: String!, $ref: String!${vars}) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { oid ... on Commit { tree { oid } ${fields} } } } } }`,
    { ref: `refs/heads/${branch}`, ...Object.fromEntries(paths.map((p, i) => [`p${i}`, p])) }, token, left);
  const t = r.ref?.target;
  if (!t?.tree?.oid) throw new Error(`no ${branch} branch`);
  return { head: t.oid, tree: t.tree.oid, oids: new Map(paths.map((p, i) => [p, t[`p${i}`]?.oid ?? null])) };
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

/** Turn anything thrown in a handler into the response the author sees. */
const REFUSED = {
  403: 'GitHub refused this: the book’s app isn’t allowed to do it. Nothing was changed. Tell the maintainer.',
  404: 'GitHub no longer has this: it may have been dealt with already. Nothing was changed. Reload to see the list as it is now.',
  405: 'GitHub refused this because it no longer applies to the drafts as they are now. Nothing was changed. Reload and look again.',
  409: 'GitHub refused this because it changed meanwhile. Nothing was changed. Reload and look again.',
  422: 'GitHub refused this as it stands (a required check, or something that changed meanwhile). Nothing was changed. Reload and look again.',
};

export function fail(res, err, tag, refusedCredential) {
  if (err instanceof Refusal) {
    send(res, err.status, { error: err.message, userMessage: err.userMessage, ...err.extra });
    return;
  }
  if (err.status === 401 && refusedCredential) refusedCredential();
  console.error(`author: ${err.message} ${tag}`);
  // GitHub refusing (not failing): the same request would be refused again, so it is
  // answered as such, never as a 502 the page would retry through Actions.
  const words = err instanceof GitHubError && REFUSED[err.status];
  if (words) {
    send(res, 409, { error: `github: ${err.message}`, userMessage: err.userMessage ?? words });
    return;
  }
  send(res, 502, {
    error: `github: ${err.message}`,
    userMessage: err.userMessage ?? 'GitHub could not be reached just now. Nothing was changed. Please try again.',
  });
}

/** Query parameters of a GET. */
export const query = (req) => new URL(req.url ?? '/', 'https://local.invalid').searchParams;

/** A handler wrapper: nothing thrown reaches Vercel as an unlabelled 500. */
export function wrap(handle) {
  return async function handler(req, res) {
    try {
      await handle(req, res);
    } catch (err) {
      console.error('author unhandled:', err);
      if (!res.headersSent) send(res, 500, { error: 'unhandled server error' });
      else res.end();
    }
  };
}
