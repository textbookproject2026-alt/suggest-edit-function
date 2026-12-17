/**
 * Members who sign in on the author site by email (batch 2b). The author site's own
 * backend (Cloudflare Pages Functions, D1) holds who is on each book and their
 * sessions; for each request it proxies here, it writes a one-minute, single-use
 * assertion bound to that exact request and sends only its id:
 *
 *   Authorization: Member <id>
 *
 * This reads it back from the author site over HTTPS, once, with the binding it
 * computes itself from the request it received (method, endpoint, query, a hash
 * of the body, the book). The author site answers only if the id is unused,
 * unexpired, the binding matches and the member is still on that book, and marks
 * it used. There is no shared secret: the trust is in the hard-coded origin below
 * and in TLS.
 *
 * Since 16 Dec 2026 the author site sends a signed assertion instead, checked here with
 * no round trip (the read-back stalled now and then, and every author call waited on it):
 *
 *   Authorization: Member v2.<payload>.<sig>
 *
 * payload = base64url JSON { id, name, github, book, books, binding, exp (ms) }, sig =
 * base64url HMAC-SHA-256(payload) with ASSERTION_SECRET, which only the author site and
 * this Worker hold. It is good for a minute and for exactly the request it was made for
 * (the binding), as before; it is no longer single-use.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** The only place an assertion is read back from. Never taken from a request. */
export const AUTHOR_SITE_ORIGIN = 'https://author.confused4now.org';
const READBACK_TIMEOUT_MS = 5000;

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The query, without the router's own `route`, sorted, as the author site writes it. */
export function canonicalQuery(params) {
  return [...params]
    .filter(([k]) => k !== 'route')
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

/**
 * The request's binding: what the assertion was written for. `bodyText` is the
 * body as JSON.stringify writes the parsed body ("" for GET); the author site
 * forwards exactly that text, so both sides hash the same bytes.
 */
export function bindingOf({ method, endpoint, params, bodyText, book }) {
  return sha256([method.toUpperCase(), `/api/${endpoint}`, canonicalQuery(params), sha256(bodyText), book].join('\n'));
}

/** Which book a request is for, by the same rule the author site's proxy uses. */
export function bookOfRequest(method, params, body) {
  if (method === 'GET') return params.get('book') ?? '';
  const b = body && typeof body === 'object' ? body.book : undefined;
  return typeof b === 'string' ? b : '';
}

const ID_RE = /^[A-Za-z0-9_-]{20,100}$/;

/** A member as the author site states it, checked; null if anything is off. */
function asserted(out) {
  const m = out?.member;
  if (!m || !/^[0-9a-f]{10}$/.test(m.id ?? '') || typeof m.name !== 'string' || !Array.isArray(out.books)) return null;
  return { member: { id: m.id, name: m.name.slice(0, 80), github: typeof m.github === 'string' ? m.github : null }, book: String(out.book ?? ''), books: out.books.filter((b) => typeof b === 'string') };
}

const V2_RE = /^v2\.([A-Za-z0-9_-]{10,8000})\.([A-Za-z0-9_-]{43})$/;

/** A signed (v2) assertion for this request's binding: { member, book, books } or null. No fetch. */
export function readSigned(token, binding, secret = process.env.ASSERTION_SECRET, now = Date.now()) {
  const m = V2_RE.exec(token);
  if (!m || !secret) return null;
  const want = createHmac('sha256', secret).update(m[1]).digest();
  const got = Buffer.from(m[2], 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let p;
  try {
    p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof p?.exp !== 'number' || p.exp < now || p.exp > now + 120_000) return null;
  if (typeof p.binding !== 'string' || p.binding !== binding) return null;
  return asserted({ member: { id: p.id, name: p.name, github: p.github }, book: p.book, books: p.books });
}

/**
 * The member behind `Authorization: Member <token>`, or null.
 * -> { member: { id, name, github }, book, books }
 */
export async function readAssertion(token, binding, fetchImpl = fetch) {
  if (!/^[0-9a-f]{64}$/.test(binding)) return null;
  if (token.startsWith('v2.')) return readSigned(token, binding);
  // TODO(2027-01-06): remove the read-back below (and AUTHOR_SITE_ORIGIN's use here, the
  // author site's /api/internal/assertion and its assertions table) once no author-site
  // release sends an assertion id: since 16 Dec 2026 it signs them (v2).
  const id = token;
  if (!ID_RE.test(id)) return null;
  let res;
  try {
    res = await fetchImpl(`${AUTHOR_SITE_ORIGIN}/api/internal/assertion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, binding }),
      redirect: 'manual',
      signal: AbortSignal.timeout(READBACK_TIMEOUT_MS),
    });
  } catch (err) {
    console.error(`member: assertion read-back failed: ${err.message}`);
    return null;
  }
  if (!res.ok) return null;
  return asserted(await res.json().catch(() => null));
}

/** The identity the author endpoints use for a member. Only the asserted books count. */
export const memberIdentity = ({ member, books }) => ({
  login: `m-${member.id}`,
  id: 0,
  name: member.name,
  member: true,
  memberId: member.id,
  github: member.github,
  books,
});

/** A member's address in git history: never their own email. */
export const memberNoreply = (memberId) => `m-${memberId}@users.noreply.confused4now.org`;

/**
 * Tells the author site a reader just sent something on a book, so members who want
 * them get an email (batch 2b). The author site reads the item back through this
 * function (mode=item) before it sends anything, so this carries only the book and
 * the number. Best effort: never holds up or fails the reader's request for long.
 */
export async function notifyAuthors(slug, htmlUrl, fetchImpl = fetch) {
  const number = Number(/\/(?:issues|pull)\/(\d+)$/.exec(String(htmlUrl ?? ''))?.[1]);
  if (!Number.isInteger(number)) return;
  try {
    await fetchImpl(`${AUTHOR_SITE_ORIGIN}/api/internal/notify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ book: slug, number }),
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    });
  } catch (err) {
    console.warn(`notify: ${err.message} book=${slug} #${number}`);
  }
}

/**
 * The five-minute jobs ask the author site to send any reader-item digests that are due
 * (its api/internal/digest.js: no secret, once a day per member, nothing before its
 * DIGEST_HOUR). Only with DIGEST = "on" (wrangler.toml). Never throws: a one-line detail.
 */
export async function nudgeDigests(env, fetchImpl = fetch) {
  if (env?.DIGEST !== 'on') return 'digest: off';
  try {
    const res = await fetchImpl(`${AUTHOR_SITE_ORIGIN}/api/internal/digest`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return `digest: HTTP ${res.status}`;
    const r = await res.json().catch(() => ({}));
    return r.why ? `digest: ${r.why}` : `digest: sent ${Number(r.sent) || 0} of ${Number(r.due) || 0} due`;
  } catch (err) {
    return `digest: error ${err?.message}`;
  }
}
