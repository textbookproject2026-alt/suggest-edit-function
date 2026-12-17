/**
 * /api/propose-edit — the in-site editor's back end ("Edit this page", and the
 * per-paragraph pencil). A reader's edit becomes a real pull request into the
 * book's drafts branch, opened by the GitHub App, so editors review it in the
 * Files changed tab like any other PR. Nothing reaches the live branch without a
 * human merge.
 *
 *   GET  ?path=<repo path>
 *     -> 200 { path, branch, sha, content, signIn }
 *        The page's source on the drafts branch (LF line endings), and the blob sha
 *        the edit will be based on. `signIn` says whether GitHub sign-in is on.
 *
 *   POST JSON {
 *     mode: "page" | "paragraph", path, baseSha,
 *     content                                   (page: the whole new file)
 *     startLine, original, replacement, paragraph?   (paragraph: 0-based first
 *                                                line of `original` at baseSha)
 *     summary                                   ("What did you change, and why?", 10-500
 *                                               characters; the editor requires it). It is
 *                                               the commit's subject (cut at 72), the PR
 *                                               title's tail and the PR body's Summary.
 *                                               Missing (a page built before it): the
 *                                               Summary says "(no summary given)".
 *     title, description                        (title: optional head of the PR title)
 *     urgent                                    (optional; only true counts: the label
 *                                               `urgent`, the authors emailed at once)
 *     identity                                  (from /api/github-auth), or
 *     name, email, website                      (anonymous, only with
 *                                               PROPOSE_EDIT_ANONYMOUS=on; website
 *                                               = honeypot)
 *   }
 *     -> 201 { prUrl }                          applied: a PR is open
 *     -> 201 { issueUrl, fallback: true }       the drafts branch moved under the
 *                                               reader and the edit no longer applies
 *                                               cleanly: their text is filed as an
 *                                               issue instead, so nothing is lost
 *     -> 4xx/5xx { error, userMessage? }        as suggest-edit: `error` is log
 *                                               material, `userMessage` safe to show
 *
 * The book comes from the Origin, against the registry, exactly as suggest-edit.
 * Signed in, the commit's author is the reader's GitHub account (its noreply
 * address), so the contribution counts on their profile and the contributors page.
 * Anonymous, the App is the author, the reader's name and masked email are in the
 * PR body, and the name alone (never the email) is in the commit as a
 * `Proposed-by:` trailer, which the book's Contributors page and page history read.
 * Anonymous proposals are off unless PROPOSE_EDIT_ANONYMOUS=on (5 Oct: editing
 * needs GitHub sign-in; readers without it use suggest-edit). Off, a POST without
 * an identity is a 401 and writes nothing.
 *
 * Needs the App's Contents and Pull requests permissions (README, "The App").
 */
import { createHash, randomBytes } from 'node:crypto';
import BUNDLE from '../registry/bundled.mjs';
import { validateRegistry, createResolver } from '../lib/registry.mjs';
import {
  EMAIL_RE, asString, clientIp, corsHeaders, createCredentials, createRateLimiter, detailOf,
  fence, fieldsOf, fileUrl, githubFetch, inlineCode, isJsonContentType, isSafePath, maskEmail,
  parseBody, resolveBook, send, sendLimited, withLabels,
  AUTHOR_SITE,
  mentionLines,
} from '../lib/common.mjs';
import { noreplyEmail, readIdentity, readIdentitySecret } from '../lib/identity.mjs';
import { notifyAuthors } from '../lib/member.mjs';
import { PLATFORM_OWNER } from '../lib/author-people.mjs';
import { ahead, cacheKeys, forget } from '../lib/kv-cache.mjs';

const REGISTRY = validateRegistry(BUNDLE.registry);
const RESOLVER = createResolver(REGISTRY);
/** Larger than the contents API would return as text (1 MB): the editor refuses it. */
const MAX_SOURCE_BYTES = 1024 * 1024;

const CREDENTIALS = createCredentials(process.env, {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write', // labels, and the fallback issue
});
const IDENTITY_SECRET = readIdentitySecret(process.env);
const SIGN_IN = Boolean(
  IDENTITY_SECRET && process.env.GITHUB_OAUTH_CLIENT_ID?.trim() && process.env.GITHUB_OAUTH_CLIENT_SECRET?.trim(),
);

const LABEL_DEFAULTS = {
  'proposed-edit': { color: '1d76db', description: 'Reader edit from the in-site editor' },
  'needs-triage': { color: 'fbca04', description: 'Not yet reviewed by an editor' },
  urgent: { color: 'b60205', description: 'A reader marked this urgent: the authors are emailed at once' },
};
/** The labels one proposal carries, and only their defaults (made on a missing-label 422). */
const labelsFor = (data) => {
  const labels = ['proposed-edit', 'needs-triage', ...(data.urgent ? ['urgent'] : [])];
  return { labels, defaults: Object.fromEntries(labels.map((l) => [l, LABEL_DEFAULTS[l]])) };
};

const MAX_CONTENT = 400_000; // characters; chapters are well under this
const MAX_BLOCK = 20_000;
const MAX_TITLE = 200;
const MAX_SUMMARY = 500;
const NO_SUMMARY = '(no summary given)';
const MAX_DESCRIPTION = 5000;
const MAX_NAME = 200;
const MAX_EMAIL = 254;
const MAX_ISSUE_DIFF = 60_000;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

// Every GitHub call in one request shares this, inside maxDuration (vercel.json, 25s).
const BUDGET_MS = 20_000;
const LABEL_BUDGET_MS = 2500;

// Writes: per signed-in login (a class on one network never shares a budget), counted
// only once a proposal validates; the book's authors and the maintainer are exempt.
// The anonymous path (off) falls back to the IP.
const writeLimited = createRateLimiter(100, 60 * 60 * 1000, 'propose-write');
const readLimited = createRateLimiter(300, 60 * 60 * 1000, 'propose-read');

/** The book's authors (registry) and the platform maintainer: never limited. */
const isExempt = (book, login) =>
  [...(book.authors ?? []), PLATFORM_OWNER].some((a) => String(a).toLowerCase() === login.toLowerCase());

const GENERIC = 'Something went wrong sending your edit. Please try again.';
// Setup problems a book owner has to fix (the App not installed, or its permissions
// not yet approved, on that book's repo): the reader is told plainly and pointed at
// the form that still works, instead of a generic "couldn't load".
const NOT_SET_UP =
  "Editing isn't switched on for this book yet. Please use “Suggest an edit” instead.";
const SIGN_IN_NEEDED = 'Please sign in with GitHub to propose an edit, or use “Suggest an edit” instead.';
const NO_BRANCH =
  "This book isn't set up to take edits yet (it has no drafts branch). Please use “Suggest an edit” instead.";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');
const toLf = (text) => text.replace(/\r\n/g, '\n');
const baseBranch = (book) => book.content.drafts_branch || book.content.live_branch;
const basename = (path) => path.split('/').pop().replace(/\.md$/, '');

class Conflict extends Error {}

/** The anonymous (name + email) path, kept but off by default. Read per request. */
const anonymousOn = () => process.env.PROPOSE_EDIT_ANONYMOUS?.trim() === 'on';

/** A clock for one request: each call gets min(8s, what's left). */
function budget(ms = BUDGET_MS) {
  const deadline = Date.now() + ms;
  return () => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('github budget exhausted');
    return Math.min(8000, left);
  };
}

async function gh(pathname, token, left, opts = {}) {
  return githubFetch(pathname, { token, timeoutMs: left(), ...opts });
}

async function fail(what, res) {
  console.error(`${what}: GitHub returned ${res.status} — ${await detailOf(res)}`);
  const err = new Error(`${what} failed (status ${res.status})`);
  err.status = res.status;
  return err;
}

// A write's one read: the branch's head commit and the file in it, together (so they
// always agree), with only the fields used.
const SOURCE_QUERY = `query($owner: String!, $name: String!, $ref: String!, $path: String!) {
  repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { oid ... on Commit {
    file(path: $path) { object { ... on Blob { oid byteSize isBinary isTruncated text } } } } } } } }`;

async function readSource(book, path, token, left, { readOnly = false } = {}) {
  const branch = baseBranch(book);
  if (!readOnly) {
    const [owner, name] = book.content.repo.split('/');
    const res = await gh('/graphql', token, left, {
      method: 'POST', body: { query: SOURCE_QUERY, variables: { owner, name, ref: `refs/heads/${branch}`, path } },
    });
    if (!res.ok) throw await fail('read source', res);
    const out = await res.json();
    // A path that isn't there is a NOT_FOUND error beside a null file: that is "missing".
    const errors = (out?.errors ?? []).filter((e) => e?.type !== 'NOT_FOUND');
    if (errors.length || !out?.data?.repository) throw new Error(`read source: ${errors[0]?.message ?? 'no repository'}`);
    const target = out.data.repository.ref?.target;
    if (!target) {
      const err = new Error(`read source: no ${branch} branch`);
      err.status = 404;
      err.userMessage = NO_BRANCH;
      throw err;
    }
    const commit = target.oid;
    const blob = target.file?.object;
    if (!blob?.oid || blob.isBinary) return { branch, commit, missing: true };
    if (blob.byteSize > MAX_SOURCE_BYTES || blob.isTruncated || typeof blob.text !== 'string') return { branch, commit, tooLarge: true };
    const raw = blob.text;
    return { branch, commit, sha: blob.oid, text: toLf(raw), crlf: raw.includes('\r\n') };
  }
  // The editor's GET: the raw file at the branch's name (no JSON or base64 to undo);
  // its blob sha is git's, computed here.
  const file = await gh(`/repos/${book.content.repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`, token, left, { accept: 'application/vnd.github.raw' });
  if (file.status === 404) {
    // A 404 is the file or the branch: only now ask which.
    const ref = await gh(`/repos/${book.content.repo}/git/ref/heads/${encodePath(branch)}`, token, left);
    if (ref.status === 404) {
      const err = await fail(`read ${branch} ref`, ref);
      err.userMessage = NO_BRANCH;
      throw err;
    }
    return { branch, missing: true };
  }
  if (!file.ok) throw await fail('read file', file);
  // A folder answers with its listing as JSON, raw or not: only a file is raw.
  if (!(file.headers.get('content-type') ?? '').startsWith('application/vnd.github.raw')) return { branch, missing: true };
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.length > MAX_SOURCE_BYTES) return { branch, tooLarge: true };
  const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return { branch, sha, text: toLf(bytes.toString('utf8')) };
}

/**
 * The new file, or a Conflict when the edit no longer applies where the reader
 * made it. Paragraph mode is exact on the reader's own snapshot (same blob sha:
 * the lines are where they saw them), and on a moved branch still applies when
 * the paragraph occurs exactly once.
 */
export function applyEdit(current, edit) {
  if (edit.mode === 'page') {
    if (current.sha !== edit.baseSha) throw new Conflict('the file changed since the editor opened');
    return toLf(edit.content);
  }
  const original = toLf(edit.original);
  const replacement = toLf(edit.replacement);
  if (current.sha === edit.baseSha) {
    const lines = current.text.split('\n');
    const n = original.split('\n').length;
    if (lines.slice(edit.startLine, edit.startLine + n).join('\n') === original) {
      lines.splice(edit.startLine, n, ...replacement.split('\n'));
      return lines.join('\n');
    }
  }
  const first = current.text.indexOf(original);
  if (first === -1 || current.text.indexOf(original, first + 1) !== -1) {
    throw new Conflict('the paragraph is no longer there exactly once');
  }
  return current.text.slice(0, first) + replacement + current.text.slice(first + original.length);
}

/** A readable line diff for an issue: the changed middle, after the common ends. */
export function lineDiff(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const out = [`@@ line ${start + 1} @@`];
  for (const l of a.slice(start, endA)) out.push(`-${l}`);
  for (const l of b.slice(start, endB)) out.push(`+${l}`);
  const text = out.join('\n');
  return text.length > MAX_ISSUE_DIFF ? `${text.slice(0, MAX_ISSUE_DIFF)}\n… (truncated)` : text;
}

/** One line, no control characters, at most 80 characters: safe as a git trailer value. */
export const trailerValue = (name) =>
  String(name).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);

function proposer(data) {
  return data.identity
    ? `@${data.identity.login} (signed in with GitHub)`
    : `${data.name ? inlineCode(data.name) : 'a reader'} (${inlineCode(maskEmail(data.email))})`;
}

function fenced(text, lang = 'text') {
  const f = fence(text);
  return [`${f}${lang}`, text, f];
}

/** At most `max` characters, cut at a word with an ellipsis: a commit subject, a PR title. */
export const cutAt = (text, max) => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

/** The PR's title: the editor's head ("Update chapter-03"), then the reader's summary. */
export const prTitle = (data) => (data.summary ? cutAt(`${data.title}: ${data.summary}`, 256) : data.title);

/** The commit message: the summary as its subject (cut at 72, in full below if cut), then the description. */
export function commitMessage(data) {
  const subject = data.summary ? cutAt(data.summary, 72) : data.title;
  return [
    subject,
    data.summary && subject !== data.summary ? data.summary : '',
    data.description,
    data.identity ? '' : 'Proposed by a reader with the in-site editor.',
    // The name they gave, as a trailer, so the book's build can credit it on the
    // Contributors page and in page history without asking GitHub. No name, no
    // trailer: "a reader" everywhere.
    data.identity || !trailerValue(data.name) ? '' : `Proposed-by: ${trailerValue(data.name)}`,
  ].filter(Boolean).join('\n\n');
}

/** The text a paragraph proposal replaced, as a short hash both ends can compute (sha-256 of the LF text, 16 hex). */
export const textKey = (text) => createHash('sha256').update(toLf(String(text)).trim()).digest('hex').slice(0, 16);

/**
 * The proposal's machine-readable block (an HTML comment, so it doesn't show): the
 * drafts commit the reader's edit was made on (the base the author site merges word
 * by word against), the page, and for one paragraph its number and the key of the
 * text it replaced (so the reader's editor can say a paragraph has pending changes).
 */
export function proposalBlock(base, data) {
  const block = { base, path: data.path, ...(data.mode === 'paragraph' ? { paragraph: data.paragraph ?? null, original: textKey(data.original) } : {}) };
  return `<!-- c4n-proposal ${JSON.stringify(block).replace(/--/g, '-\\u002d')} -->`;
}

/** The block back from a PR body, or null (proposals before 14 Nov 2026 have none). */
export function readProposalBlock(body) {
  const m = /<!-- c4n-proposal (\{.*?\}) -->/.exec(String(body ?? ''));
  try {
    return m ? JSON.parse(m[1]) : null;
  } catch {
    return null;
  }
}

function prBody(book, branch, data, base) {
  const parts = [
    '### Summary',
    '',
    ...fenced(data.summary || NO_SUMMARY),
    '',
    `**File:** [\`${data.path}\`](${fileUrl(book, data.path, branch)})`,
  ];
  if (data.mode === 'paragraph' && data.paragraph) parts.push(`**Where:** ¶${data.paragraph}`);
  if (data.description) parts.push('', '### Description', '', ...fenced(data.description));
  parts.push(...mentionLines(book, AUTHOR_SITE, data.identity?.login));
  parts.push(
    '',
    '---',
    '',
    `**Proposed by:** ${proposer(data)}`,
    '',
    `_proposed with the in-site editor. Review **Files changed**, then merge into \`${branch}\` or close._`,
  );
  if (base) parts.push('', proposalBlock(base, data));
  return parts.join('\n');
}

function issueBody(book, branch, data, diff) {
  const parts = [
    '### Summary',
    '',
    ...fenced(data.summary || NO_SUMMARY),
    '',
    `**File:** [\`${data.path}\`](${fileUrl(book, data.path, branch)})`,
    '',
    `The page changed on \`${branch}\` while the reader was editing, so their edit could not be applied automatically. Their change, against the version they edited:`,
    '',
    ...fenced(diff, 'diff'),
  ];
  if (data.description) parts.push('', '### Description', '', ...fenced(data.description));
  parts.push(...mentionLines(book, AUTHOR_SITE, data.identity?.login));
  parts.push('', '---', '', `**Proposed by:** ${proposer(data)}`, '', '_proposed with the in-site editor_');
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validate(body, origin) {
  const reject = (error, userMessage) => ({ ok: false, status: 400, error, userMessage });
  const mode = body.mode;
  if (mode !== 'page' && mode !== 'paragraph') return reject('validation: mode', GENERIC);

  const path = asString(body.path);
  if (!path || !isSafePath(path)) return reject('validation: path rejected', 'We could not tell which page this is.');
  const baseSha = asString(body.baseSha);
  if (!SHA_RE.test(baseSha)) return reject('validation: baseSha', GENERIC);

  const data = { mode, path, baseSha };
  // Urgent skips the authors' daily digest: only a literal true counts.
  if (body.urgent === true) data.urgent = true;
  if (mode === 'page') {
    if (typeof body.content !== 'string') return reject('validation: content missing', GENERIC);
    if (body.content.length > MAX_CONTENT) return reject('validation: content too long', 'That page is too long to send from here.');
    data.content = body.content;
  } else {
    const { startLine, original, replacement, paragraph } = body;
    if (!Number.isSafeInteger(startLine) || startLine < 0) return reject('validation: startLine', GENERIC);
    if (typeof original !== 'string' || !original.trim() || original.length > MAX_BLOCK) {
      return reject('validation: original', GENERIC);
    }
    if (typeof replacement !== 'string' || replacement.length > MAX_BLOCK) {
      return reject('validation: replacement', 'That paragraph is too long to send from here.');
    }
    Object.assign(data, { startLine, original, replacement });
    if (Number.isSafeInteger(paragraph) && paragraph > 0) data.paragraph = paragraph;
  }

  const title = asString(body.title).replace(/\s+/g, ' ');
  if (title.length > MAX_TITLE) return reject('validation: title too long', `Please keep the title under ${MAX_TITLE} characters.`);
  data.title = title || `Update ${basename(path)}`;
  const summary = asString(body.summary).replace(/\s+/g, ' ');
  if (summary.length > MAX_SUMMARY) {
    return reject('validation: summary too long', `Please keep the summary under ${MAX_SUMMARY} characters.`);
  }
  data.summary = summary;
  const description = asString(body.description);
  if (description.length > MAX_DESCRIPTION) {
    return reject('validation: description too long', `Please keep the description under ${MAX_DESCRIPTION} characters.`);
  }
  data.description = description;

  const identityToken = asString(body.identity);
  if (identityToken) {
    const identity = IDENTITY_SECRET ? readIdentity(IDENTITY_SECRET, identityToken, origin) : null;
    if (!identity) {
      return {
        ok: false,
        status: 401,
        error: 'identity invalid',
        userMessage: anonymousOn()
          ? 'Your GitHub sign-in has expired. Sign in again, or send it without signing in.'
          : 'Your GitHub sign-in has expired. Please sign in again.',
      };
    }
    data.identity = identity;
    return { ok: true, data };
  }
  if (!anonymousOn()) return { ok: false, status: 401, error: 'sign-in required', userMessage: SIGN_IN_NEEDED };

  const name = asString(body.name);
  const email = asString(body.email);
  if (name.length > MAX_NAME) return reject('validation: name too long', 'That name is too long — please shorten it.');
  if (!email) return reject('validation: email missing', 'Please include your email address.');
  if (email.length > MAX_EMAIL || !EMAIL_RE.test(email)) {
    return reject('validation: email malformed', 'That email address does not look right.');
  }
  Object.assign(data, { name, email });
  return { ok: true, data };
}

// ---------------------------------------------------------------------------
// Writing to GitHub
// ---------------------------------------------------------------------------

async function openPullRequest(book, token, left, current, newText, data, tag) {
  const repo = book.content.repo;
  const slug = basename(data.path).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'page';
  const branch = `proposed-edits/${slug}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;

  const ref = await gh(`/repos/${repo}/git/refs`, token, left, {
    method: 'POST',
    body: { ref: `refs/heads/${branch}`, sha: current.commit },
  });
  if (!ref.ok) throw await fail('create branch', ref);

  try {
    const out = current.crlf ? newText.replace(/\n/g, '\r\n') : newText;
    const message = commitMessage(data);
    const put = await gh(`/repos/${repo}/contents/${encodePath(data.path)}`, token, left, {
      method: 'PUT',
      body: {
        message,
        content: Buffer.from(out, 'utf8').toString('base64'),
        sha: current.sha,
        branch,
        ...(data.identity
          ? { author: { name: data.identity.name || data.identity.login, email: noreplyEmail(data.identity) } }
          : {}),
      },
    });
    if (put.status === 409) throw new Conflict('the file moved during the commit');
    if (!put.ok) throw await fail('commit', put);

    const pr = await gh(`/repos/${repo}/pulls`, token, left, {
      method: 'POST',
      body: { title: prTitle(data), head: branch, base: current.branch, body: prBody(book, current.branch, data, current.commit) },
    });
    if (!pr.ok) throw await fail('open pull request', pr);
    const opened = await fieldsOf(pr, ['html_url', 'number']);
    if (typeof opened.html_url !== 'string') throw new Error('pull request returned no url');
    if (!opened.html_url.toLowerCase().startsWith(`https://github.com/${repo.toLowerCase()}/pull/`)) {
      console.error(`ROUTING: pull request ${opened.html_url} opened outside ${repo} ${tag}`);
    }

    // Labels are cosmetic: never let them fail a PR that exists.
    try {
      const { labels, defaults } = labelsFor(data);
      const labelled = await withLabels(repo, token, defaults, () => gh(`/repos/${repo}/issues/${opened.number}/labels`, token, left, {
        method: 'POST',
        body: { labels },
      }), LABEL_BUDGET_MS);
      if (!labelled.ok) console.warn(`labels: GitHub returned ${labelled.status} ${tag}`);
    } catch (err) {
      console.warn(`labels: skipped — ${err.message} ${tag}`);
    }
    return opened.html_url;
  } catch (err) {
    // Don't leave an orphan branch behind a failed proposal.
    try {
      await githubFetch(`/repos/${repo}/git/refs/heads/${encodePath(branch)}`, { token, method: 'DELETE', timeoutMs: 3000 });
    } catch {
      console.warn(`cleanup: could not delete ${branch} ${tag}`);
    }
    throw err;
  }
}

async function fileFallbackIssue(book, token, left, current, data) {
  let before = null;
  const blob = await gh(`/repos/${book.content.repo}/git/blobs/${data.baseSha}`, token, left);
  if (blob.ok) {
    const b = await blob.json();
    if (b?.encoding === 'base64') before = toLf(Buffer.from(b.content, 'base64').toString('utf8'));
  }
  const diff =
    data.mode === 'paragraph'
      ? lineDiff(toLf(data.original), toLf(data.replacement))
      : lineDiff(before ?? current.text ?? '', toLf(data.content));

  const { labels, defaults } = labelsFor(data);
  const res = await withLabels(book.content.repo, token, defaults, () => gh(`/repos/${book.content.repo}/issues`, token, left, {
    method: 'POST',
    body: {
      title: `Proposed edit (needs a hand): ${data.path}`,
      body: issueBody(book, current.branch, data, diff),
      labels,
    },
  }), LABEL_BUDGET_MS);
  if (!res.ok) throw await fail('fallback issue', res);
  const issue = await fieldsOf(res, ['html_url']);
  if (!issue?.html_url) throw new Error('fallback issue returned no url');
  return issue.html_url;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * GET ?path=…&pending=1: the open proposals on this page, for the reader's editor
 * ("1 pending change on this paragraph"). Each is { paragraph, original, url }:
 * `original` the key of the text it replaced (textKey), or null for a proposal made
 * before the block existed (then only its ¶ number, from **Where:**). Never cached:
 * a reader who has just proposed reloads and opens the editor within the minute an
 * edge copy would last, and must see their own proposal (one GitHub call per open).
 */
async function pending(res, book, path, tag) {
  const credential = await CREDENTIALS.acquire(book, tag);
  if (!credential.ok) {
    send(res, 200, { pending: [] });
    return;
  }
  try {
    const list = await gh(`/repos/${book.content.repo}/pulls?state=open&base=${encodePath(baseBranch(book))}&per_page=100`, credential.token, budget(8_000));
    if (!list.ok) throw new Error(`pulls ${list.status}`);
    const out = [];
    for (const pr of await list.json()) {
      if (!(pr.labels ?? []).some((l) => l.name === 'proposed-edit')) continue;
      const block = readProposalBlock(pr.body);
      const file = block?.path ?? /^\*\*File:\*\* \[`([^`\n]+)`\]/m.exec(String(pr.body ?? ''))?.[1];
      if (file !== path) continue;
      const where = /^\*\*Where:\*\* ¶(\d+)/m.exec(String(pr.body ?? ''))?.[1];
      out.push({ paragraph: block ? block.paragraph ?? null : where ? Number(where) : null, original: block?.original ?? null, url: pr.html_url });
    }
    res.setHeader('Cache-Control', 'no-store');
    send(res, 200, { pending: out });
  } catch (err) {
    console.warn(`pending: ${err.message} ${tag}`);
    send(res, 200, { pending: [] }); // only a notice: never in the reader's way
  }
}

async function handleGet(req, res, book, tag) {
  const params = new URL(req.url ?? '/', 'https://local.invalid').searchParams;
  const path = asString(params.get('path'));
  if (!path || !isSafePath(path)) {
    send(res, 400, { error: 'validation: path rejected', userMessage: 'We could not tell which page this is.' });
    return;
  }
  if (params.get('pending') === '1') return pending(res, book, path, tag);
  // Kept ahead (scripts/refresh.mjs; a send to drafts forgets the pages it changed).
  const kept = await ahead(cacheKeys.source(book.content.repo, baseBranch(book), path), 0, null);
  if (kept) {
    res.setHeader('Cache-Control', 'no-store');
    send(res, 200, { path, branch: kept.branch, sha: kept.sha, content: kept.text, signIn: SIGN_IN });
    return;
  }
  // Only what asks GitHub counts against the limit.
  const ip = clientIp(req);
  const until = await readLimited(ip, Date.now());
  if (until) {
    sendLimited(res, until, 'Too many pages opened for editing from here in the last hour.');
    return;
  }
  const credential = await CREDENTIALS.acquire(book, tag);
  if (!credential.ok) {
    send(res, credential.status, { error: credential.error, userMessage: NOT_SET_UP });
    return;
  }
  try {
    const src = await readSource(book, path, credential.token, budget(12_000), { readOnly: true });
    if (src.missing) {
      send(res, 404, { error: 'source not found', userMessage: "We couldn't find this page's source." });
      return;
    }
    if (src.tooLarge) {
      send(res, 413, { error: 'source too large', userMessage: 'This page is too large to edit here.' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    send(res, 200, { path, branch: src.branch, sha: src.sha, content: src.text, signIn: SIGN_IN });
  } catch (err) {
    if (err.status === 401) CREDENTIALS.refused(book, credential);
    console.error(`read: ${err.message} ${tag}`);
    send(res, 502, { error: `github: ${err.message}`, ...(err.userMessage ? { userMessage: err.userMessage } : {}) });
  }
}

async function handlePost(req, res, book, origin, tag) {
  if (!isJsonContentType(req)) {
    send(res, 415, { error: 'unsupported content-type', userMessage: GENERIC });
    return;
  }
  let body;
  try {
    body = parseBody(req);
  } catch {
    send(res, 400, { error: 'body was not valid json', userMessage: GENERIC });
    return;
  }
  if (!body || typeof body !== 'object') {
    send(res, 400, { error: 'body was not a json object', userMessage: GENERIC });
    return;
  }

  const ip = clientIp(req);
  // Honeypot: only the anonymous form has the field. A bot gets a success shape.
  if (asString(body.website)) {
    console.warn(`honeypot: discarded proposal ${tag}`);
    send(res, 201, { prUrl: `https://github.com/${book.content.repo}/pulls` });
    return;
  }
  const result = validate(body, origin);
  if (!result.ok) {
    console.warn(`${result.error} ${tag}`);
    send(res, result.status, { error: result.error, userMessage: result.userMessage });
    return;
  }
  const { data } = result;

  if (!(data.identity && isExempt(book, data.identity.login))) {
    const who = data.identity ? `gh:${data.identity.login.toLowerCase()}` : `ip:${ip}`;
    const until = await writeLimited(who, Date.now());
    if (until) {
      console.warn(`rate limit: ${who} ${tag}`);
      sendLimited(res, until, "You've proposed a lot of edits in the last hour. Your text is still in the editor.");
      return;
    }
  }

  const credential = await CREDENTIALS.acquire(book, tag);
  if (!credential.ok) {
    send(res, credential.status, { error: credential.error, userMessage: NOT_SET_UP });
    return;
  }

  const left = budget();
  let current;
  try {
    current = await readSource(book, data.path, credential.token, left);
    if (current.missing || current.tooLarge) {
      send(res, 404, { error: 'source not found', userMessage: "We couldn't find this page's source any more." });
      return;
    }
    let newText;
    try {
      newText = applyEdit(current, data);
    } catch (err) {
      if (!(err instanceof Conflict)) throw err;
      console.warn(`conflict: ${err.message}; filing an issue ${tag}`);
      const issueUrl = await fileFallbackIssue(book, credential.token, left, current, data);
      console.log(`fallback issue for "${data.path}" — ${issueUrl} ${tag}`);
      await forget(...cacheKeys.lists(book.slug));
      await notifyAuthors(book.slug, issueUrl);
      send(res, 201, { issueUrl, fallback: true });
      return;
    }
    if (newText === current.text) {
      send(res, 400, { error: 'validation: no change', userMessage: "You haven't changed anything yet." });
      return;
    }
    try {
      const prUrl = await openPullRequest(book, credential.token, left, current, newText, data, tag);
      console.log(`opened ${prUrl} for "${data.path}" (${data.mode}, ${data.identity ? `@${data.identity.login}` : 'anonymous'}, credential=${credential.kind}) ${tag}`);
      await forget(...cacheKeys.lists(book.slug));
      await notifyAuthors(book.slug, prUrl);
      send(res, 201, { prUrl });
    } catch (err) {
      if (!(err instanceof Conflict)) throw err;
      console.warn(`conflict: ${err.message}; filing an issue ${tag}`);
      const issueUrl = await fileFallbackIssue(book, credential.token, left, current, data);
      await forget(...cacheKeys.lists(book.slug));
      await notifyAuthors(book.slug, issueUrl);
      send(res, 201, { issueUrl, fallback: true });
    }
  } catch (err) {
    if (err.status === 401) CREDENTIALS.refused(book, credential);
    console.error(`github: ${err.message} ${tag}`);
    send(res, 502, { error: `github: ${err.message}`, ...(err.userMessage ? { userMessage: err.userMessage } : {}) });
  }
}

async function handle(req, res) {
  res.setHeader('X-Registry-Version', BUNDLE.sha);
  res.setHeader('X-Function-Version', BUNDLE.function_sha ?? 'local');
  const resolution = resolveBook(RESOLVER, req.headers.origin);
  if (!resolution.ok) {
    console.warn(resolution.log);
    send(res, 403, { error: resolution.error });
    return;
  }
  const { book, origin } = resolution;
  const tag = `book=${book.slug}`;
  corsHeaders(res, origin, 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method === 'GET') return handleGet(req, res, book, tag);
  if (req.method === 'POST') return handlePost(req, res, book, origin, tag);
  res.setHeader('Allow', 'GET, POST, OPTIONS');
  send(res, 405, { error: 'method not allowed' });
}

export default async function handler(req, res) {
  try {
    await handle(req, res);
  } catch (err) {
    console.error('unhandled:', err);
    if (!res.headersSent) send(res, 500, { error: 'unhandled server error' });
    else res.end();
  }
}
