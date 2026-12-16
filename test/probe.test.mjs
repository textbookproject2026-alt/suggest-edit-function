/**
 * The uptime probe (worker/probe.mjs): due every 15 minutes, two bad runs in a row email
 * once, no repeat for 6 hours while it stays bad, one "back to normal"; /api/health shows
 * the last run and lastDay.slow.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeD1 } from './fake-d1.mjs';

const { probe, STEPS } = await import('../worker/probe.mjs');
const { health, event } = await import('../worker/writes.mjs');

const MIN = 60_000;
function world() {
  const db = fakeD1();
  const sent = [];
  let answer = () => ({ status: 200, delay: 5 });
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers });
    const a = answer(url);
    if (a.status === 0) throw new Error('timeout');
    return { status: a.status, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({ head: 'a'.repeat(40) }) };
  };
  const env = { DB: db, PROBE_SESSION: 'p'.repeat(43) };
  const run = (now, slow) => probe(slow ? { ...env, PROBE_SLOW_MS: slow } : env, { now, fetchImpl, mail: async (_, subject) => { sent.push(subject); } });
  return { db, sent, seen, run, set: (f) => { answer = f; } };
}

test('the probe: every step as the probe member, due every 15 minutes', async () => {
  const w = world();
  assert.match(await w.run(0), /^probe: ok/);
  const urls = Object.values(STEPS);
  // The chapter: the tree, then the file at its head, as the editor reads it.
  urls.splice(3, 0, `https://author.confused4now.org/fn/author-read?what=file&book=test-proof-of-concept&path=chapters%2Fchapter-01.md&ref=${'a'.repeat(40)}`);
  assert.deepEqual(w.seen.map((s) => s.url), urls);
  const me = w.seen[0].headers;
  assert.equal(me.cookie, `__Host-tb_session=${'p'.repeat(43)}`);
  assert.equal(me['x-author-site'], '1');
  assert.equal(w.seen[4].headers.cookie, undefined, 'the session goes to the author site only');
  assert.equal(await w.run(5 * MIN), 'probe: not due');
  assert.match(await w.run(14 * MIN), /^probe: ok/, 'due a little early: the jobs are never exactly on time');
  assert.equal(await probe({ DB: w.db }), 'probe: no PROBE_SESSION');
});

test('alerts: once after two bad runs, not again for 6 hours, one "back to normal"', async () => {
  const w = world();
  let t = 0;
  const next = () => w.run((t += 15 * MIN));
  w.set((url) => (url.includes('what=books') ? { status: 502 } : { status: 200 }));
  assert.match(await next(), /bad \(books 502/);
  assert.deepEqual(w.sent, [], 'one bad run is not enough');
  assert.match(await next(), /alert sent/);
  for (let i = 0; i < 20; i++) await next(); // 5 hours more, still bad
  assert.equal(w.sent.length, 1);
  for (let i = 0; i < 4; i++) await next(); // past 6 hours
  assert.equal(w.sent.length, 2, 'again after 6 hours while it stays bad');
  w.set(() => ({ status: 200 }));
  assert.match(await next(), /recovery sent/);
  await next();
  assert.deepEqual(w.sent, ['Confused for Now: the author site is slow or failing', 'Confused for Now: the author site is slow or failing', 'Confused for Now: the author site is back to normal']);
  // No answer at all counts as bad too; one good run between two bad ones starts again.
  w.set((url) => (url.includes('confused4now.org/') && !url.includes('author.') ? { status: 0 } : { status: 200 }));
  await next();
  w.set(() => ({ status: 200 }));
  await next();
  w.set((url) => (url.includes('confused4now.org/') && !url.includes('author.') ? { status: 0 } : { status: 200 }));
  await next();
  assert.equal(w.sent.length, 3);
});

test('the threshold: PROBE_SLOW_MS (default 3 s) makes a slow answer bad', async () => {
  const w = world();
  assert.match(await w.run(0, '1'), /^probe: ok|bad/); // a fake answer can take 0 ms
  const real = Date.now;
  let clock = 0;
  Date.now = () => (clock += 2);
  try {
    assert.match(await w.run(20 * MIN, '1'), /^probe: bad/);
  } finally {
    Date.now = real;
  }
});

test('/api/health: the probe and lastDay.slow', async () => {
  const w = world();
  let h = await (await health(w.db)).json();
  assert.equal(h.probe, null);
  assert.equal(h.lastDay.slow, 0);
  await w.run(Date.now());
  await event(w.db, 'slow', '/api/author-read[books]', '200 worker;dur=3200, subrequests;dur=3100;desc="2"');
  h = await (await health(w.db)).json();
  assert.equal(h.probe.ok, true);
  assert.deepEqual(Object.keys(h.probe.steps), ['me', 'books', 'chapter', 'portal', 'book']);
  assert.equal(typeof h.probe.ms, 'number');
  assert.match(h.probe.last, /^\d{4}-\d\d-\d\dT/);
  assert.equal(h.lastDay.slow, 1);
  assert.equal(h.ok, true, 'a slow request alone does not fail the health check');
});
