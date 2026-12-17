/**
 * The uptime probe (16 Dec 2026). Every 15 minutes, from the five-minute jobs (no cron of
 * its own: the free plan allows five per account), it does what an author's first minute
 * does, as the "Uptime probe" member (test-proof-of-concept only, no email, no GitHub;
 * its session is the PROBE_SESSION secret): /api/me, the book list, one chapter read,
 * then the portal and one book page. Each step is timed; /api/health shows the last run.
 *
 * Two bad runs in a row (a step over the threshold, an error status or no answer) email
 * the maintainer once; while it stays bad, again after 6 hours at the earliest; one
 * "back to normal" email when it recovers. It goes to the email on the maintainer's
 * author-site member record (MAINTAINER_MEMBER_IDS' first id, read from the author site's
 * D1, MEMBERS): through Resend when this Worker has RESEND_API_KEY and MAIL_FROM, else
 * through book-requests' probe-alert workflow (a repository_dispatch by the App, as
 * lint-job's), which has the platform's Resend key.
 */
import { REQUESTS_BOOK, REQUESTS_REPO, appCredentials, budget, ghJson } from '../lib/author.mjs';

const AUTHOR = 'https://author.confused4now.org';
const BOOK = 'test-proof-of-concept';
export const STEPS = {
  me: `${AUTHOR}/api/me`,
  books: `${AUTHOR}/fn/author-read?what=books`,
  // As the editor opens a chapter: the drafts' tree (its head), then the file at that head.
  chapter: `${AUTHOR}/fn/author-read?what=tree&book=${BOOK}`,
  portal: 'https://confused4now.org/',
  book: `https://${BOOK}.confused4now.org/chapters/chapter-01`,
};
export const EVERY_MS = 15 * 60_000;
const SLACK_MS = 90_000; // the jobs run every ~5 minutes, never exactly on time
const STEP_TIMEOUT_MS = 20_000;
const CHAPTER = 'chapters%2Fchapter-01.md';
const REPEAT_MS = 6 * 3_600_000;

/** A step: its time and status (0: no answer). The body is read, so the time is the whole answer. */
async function step(url, headers, fetchImpl) {
  let t = Date.now();
  try {
    const get = (u) => fetchImpl(u, { headers, redirect: 'manual', signal: AbortSignal.timeout(STEP_TIMEOUT_MS) });
    let res = await get(url);
    if (url === STEPS.chapter && res.status === 200) {
      // The tree only finds the head; the step's time is the chapter read itself.
      const head = (await res.json().catch(() => ({}))).head;
      t = Date.now();
      res = await get(`${AUTHOR}/fn/author-read?what=file&book=${BOOK}&path=${CHAPTER}&ref=${encodeURIComponent(head ?? '')}`);
    }
    await res.arrayBuffer();
    return { ms: Date.now() - t, status: res.status };
  } catch {
    return { ms: Date.now() - t, status: 0 };
  }
}

const bad = (s, slowMs) => !(s.status >= 200 && s.status < 400) || s.ms > slowMs;

/** One run, if one is due: the steps, the row, and an email when the state changes. Returns a one-line detail. */
export async function probe(env, { now = Date.now(), fetchImpl = fetch, mail = sendMail } = {}) {
  if (!env.PROBE_SESSION) return 'probe: no PROBE_SESSION';
  const last = await env.DB.prepare('SELECT at, bad_runs, alerted_at, alert_open FROM probe WHERE id = 1').first();
  if (last && now - last.at < EVERY_MS - SLACK_MS) return 'probe: not due';
  const slowMs = Number(env.PROBE_SLOW_MS) > 0 ? Number(env.PROBE_SLOW_MS) : 3000;
  const author = { cookie: `__Host-tb_session=${env.PROBE_SESSION}`, 'x-author-site': '1', origin: AUTHOR, 'user-agent': 'c4n-uptime-probe' };
  const steps = {};
  for (const [name, url] of Object.entries(STEPS)) {
    steps[name] = await step(url, url.startsWith(AUTHOR) ? author : { 'user-agent': 'c4n-uptime-probe' }, fetchImpl);
  }
  const ms = Date.now() - now;
  const failing = Object.entries(steps).filter(([, s]) => bad(s, slowMs)).map(([n, s]) => `${n} ${s.status || 'no answer'} in ${s.ms} ms`);
  const badRuns = failing.length ? (last?.bad_runs ?? 0) + 1 : 0;
  let alertedAt = last?.alerted_at ?? null;
  let open = last?.alert_open ?? 0;
  let sent = '';
  try {
    if (badRuns >= 2 && (!open || now - alertedAt >= REPEAT_MS)) {
      await mail(env, 'Confused for Now: the author site is slow or failing', [
        `The uptime probe has found a problem on ${badRuns} runs in a row (every 15 minutes; a step counts as bad over ${slowMs} ms, or with an error).`,
        `This run: ${failing.join('; ')}.`,
        'Live status: https://api.confused4now.org/api/health (probe). You get this at most every 6 hours while it lasts, and one email when it is back to normal.',
      ]);
      alertedAt = now;
      open = 1;
      sent = ' alert sent';
    } else if (!failing.length && open) {
      await mail(env, 'Confused for Now: the author site is back to normal', [
        `Every step of the uptime probe answered under ${slowMs} ms again.`,
        `This run: ${Object.entries(steps).map(([n, s]) => `${n} ${s.ms} ms`).join(', ')}.`,
      ]);
      open = 0;
      alertedAt = null;
      sent = ' recovery sent';
    }
  } catch (err) {
    sent = ` mail failed (${err.message})`; // tried again next run: the state is not moved on
  }
  await env.DB.prepare(`INSERT INTO probe (id, at, ok, ms, steps, bad_runs, alerted_at, alert_open) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)
    ON CONFLICT (id) DO UPDATE SET at = ?1, ok = ?2, ms = ?3, steps = ?4, bad_runs = ?5, alerted_at = ?6, alert_open = ?7`)
    .bind(now, failing.length ? 0 : 1, ms, JSON.stringify(steps), badRuns, alertedAt, open).run();
  return `probe: ${failing.length ? `bad (${failing.join('; ')})` : 'ok'} ${ms} ms${sent}`;
}

/** The probe's part of /api/health. */
export async function probeHealth(db) {
  const row = await db.prepare('SELECT at, ok, ms, steps FROM probe WHERE id = 1').first().catch(() => null);
  if (!row) return null;
  return { last: new Date(row.at).toISOString(), ok: !!row.ok, steps: JSON.parse(row.steps), ms: row.ms };
}

/** One plain email to the maintainer. Throws if it can't be sent (or handed to book-requests). */
const requestsToken = appCredentials({ contents: 'write' });
async function sendMail(env, subject, lines) {
  if (!env.MEMBERS) throw new Error('mail not configured');
  const id = String(env.MAINTAINER_MEMBER_IDS ?? '').split(',')[0].trim();
  const to = (await env.MEMBERS.prepare('SELECT email FROM members WHERE id = ?1').bind(id).first())?.email;
  if (!to) throw new Error('no maintainer email');
  const text = lines.join('\n\n');
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
    const { token } = await requestsToken(REQUESTS_BOOK, 'probe');
    await ghJson(`/repos/${REQUESTS_REPO}/dispatches`, token, budget(10_000), {
      method: 'POST', body: { event_type: 'probe-alert', client_payload: { to, subject, text } },
    });
    return;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text }),
  });
  if (!res.ok) throw new Error(`Resend answered ${res.status}`);
}
