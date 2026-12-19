/**
 * c4n-api: the same handlers as the Vercel function (api/, author/), served by one
 * Cloudflare Worker at api.confused4now.org. This file only adapts a Fetch Request to
 * the Node-style req/res the handlers were written for (Vercel's helpers: res.status,
 * res.json, a parsed JSON body) and does vercel.json's two rewrites. Everything else,
 * paths, shapes, headers, CORS, limits, errors, is the handlers' own.
 *
 * Bindings: TOKENS (KV, installation tokens) and DB (D1: rate limits, and each write's
 * key, answer and fallback, worker/writes.mjs), handed to the handlers through
 * lib/platform.mjs. Secrets and vars arrive as process.env
 * (nodejs_compat), which the handlers read at import, as on Vercel.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { platform } from '../lib/platform.mjs';
import { serve } from './adapter.mjs';
import { CPU_LIVE, EVERY_FIVE, backstop, event, health, isWrite, refreshIfStale, startCpuLive, sweep, write, writeStatus } from './writes.mjs';
import { probe } from './probe.mjs';
import { nudgeDigests } from '../lib/member.mjs';

// Every route is imported here, up front. Cloudflare evaluates this before the first
// request and doesn't count it in any request's CPU time (measured 11 Oct: a fresh
// isolate's first request costs 1 ms either way); loading a route on its first
// request instead put 2-8 ms of evaluation into that request.
import author from '../api/author.js';
import githubAuth from '../api/github-auth.js';
import maintainer from '../api/maintainer.js';
import pageRevision from '../api/page-revision.js';
import proposeEdit from '../api/propose-edit.js';
import requestBook from '../api/request-book.js';
import suggestEdit from '../api/suggest-edit.js';

const ROUTES = {
  '/api/suggest-edit': suggestEdit,
  '/api/propose-edit': proposeEdit,
  '/api/page-revision': pageRevision,
  '/api/github-auth': githubAuth,
  '/api/request-book': requestBook,
  '/api/author': author,
};

// Subrequests per request (the free plan allows 50), logged with each request so
// worker.yml's measurement and Workers Logs can see them beside CPU time.
const counter = new AsyncLocalStorage();
// The first request an isolate serves pays for any lazy start-up work: logged as cold=1
// so CPU can be measured cold and warm separately (scripts/cpu-summary.mjs).
let cold = true;
// Routes this isolate has served: the first request of each logs load=1 (its code runs
// for the first time, unoptimised), the rest load=0.
const loaded = new Set();
// /api/health is polled: its answer (four D1 reads, up to 9–12 ms CPU live) is kept a
// minute in the Cache API, which every isolate in a data centre shares (a memory cache
// missed: polls 10 s apart met a different isolate each time). Not in KV: a write every
// minute or few would take much of the free plan's 1,000 writes a day.
const HEALTH_S = 60;

const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => {
  const store = counter.getStore();
  if (!store) return realFetch(...args);
  store.n += 1;
  // Time spent waiting on subrequests (GitHub, KV over HTTP…), for Server-Timing.
  const t = Date.now();
  return realFetch(...args).finally(() => { store.ms += Date.now() - t; });
};
/** An author request slower than this is logged as a "slow" event (/api/health lastDay.slow). */
const SLOW_MS = 3000;

// Vercel's CDN: a GET answered 200 with `s-maxage=N` is served from the edge for N
// seconds without running the function (history 90 s, revisions up to a year), and
// the browser never sees s-maxage. The same here with the Cache API, per data centre.
// The key carries the Origin, since CORS headers depend on it.
function cacheKey(request) {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  url.searchParams.set('__origin', request.headers.get('origin') ?? '');
  return new Request(url.toString());
}

async function keep(key, response) {
  const sMaxAge = /(?:^|,)\s*s-maxage=(\d+)/.exec(response.headers.get('cache-control') ?? '')?.[1];
  if (response.status !== 200 || !sMaxAge || response.headers.has('set-cookie')) return;
  const copy = new Response(response.body, response);
  copy.headers.set('Cache-Control', `public, max-age=${sMaxAge}`);
  copy.headers.set('X-Edge-Cache-Control', response.headers.get('cache-control'));
  await caches.default.put(key, copy);
}

/** What the browser sees: no s-maxage, and `public, max-age=0, must-revalidate` when unset (Vercel's default, kept). */
function forClient(response, version) {
  const out = new Response(response.body, response);
  // Which deployed version answered (scripts/measure-load.mjs waits for a new one).
  if (version) out.headers.set('X-Worker-Version', version);
  const cc = out.headers.get('x-edge-cache-control') ?? out.headers.get('cache-control');
  out.headers.delete('x-edge-cache-control');
  if (!cc) out.headers.set('Cache-Control', 'public, max-age=0, must-revalidate');
  else out.headers.set('Cache-Control', cc.split(',').map((d) => d.trim()).filter((d) => !/^s-maxage=/i.test(d)).join(', '));
  return out;
}

/** vercel.json's rewrites: the handler sees the rewritten URL, as on Vercel. */
export function route(url) {
  if (url.pathname === '/api/history') {
    url.pathname = '/api/page-revision';
    url.searchParams.set('mode', 'open');
  }
  // The maintainer's test books (api/maintainer.js): /api/maintainer/test-books[/<slug>/remove].
  if (url.pathname.startsWith('/api/maintainer/')) return maintainer;
  const name = url.pathname.match(/^\/api\/author-([a-z-]+)$/)?.[1];
  if (name) {
    url.pathname = '/api/author';
    url.searchParams.set('route', name);
  }
  return ROUTES[url.pathname] ?? null;
}

export default {
  async fetch(request, env, ctx) {
    const wasCold = cold;
    cold = false;
    platform.kv = env.TOKENS ?? null;
    platform.cache = env.CACHE ?? null;
    platform.db = env.DB ?? null;
    platform.cpuCapped = true;

    const url = new URL(request.url);
    platform.edgeOrigin = globalThis.caches?.default ? url.origin : null;
    // Writes (worker/writes.mjs): their fallback's answers, and the health check.
    if (url.pathname === '/api/write-status' && env.DB) return forClient(await writeStatus(url, env.DB), env.VERSION?.id);
    if (url.pathname === '/api/health' && env.DB) {
      const edge = globalThis.caches?.default; // none under node --test
      const key = new Request(`${url.origin}/api/health`);
      const hit = await edge?.match(key);
      if (hit) {
        const out = forClient(hit, env.VERSION?.id);
        out.headers.set('Cache-Control', 'no-store');
        return out;
      }
      const answer = await health(env.DB);
      const copy = new Response(answer.body, answer);
      copy.headers.set('Cache-Control', `public, max-age=${HEALTH_S}`);
      if (edge) ctx.waitUntil(edge.put(key, copy.clone()));
      copy.headers.set('Cache-Control', 'no-store');
      return forClient(copy, env.VERSION?.id);
    }
    const asSent = new URL(request.url);
    const handler = route(url);
    if (!handler) {
      // As Vercel's own 404 for a path with no function. Logged too: as an isolate's
      // first request it is the cost of starting the isolate alone (measure-load.mjs).
      console.log(`c4n-api ${request.method} ${url.pathname} 404 subrequests=0 cold=${wasCold ? 1 : 0} load=0`);
      return forClient(new Response('The page could not be found\n\nNOT_FOUND\n', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }), env.VERSION?.id);
    }
    const path = new URL(request.url).pathname; // before the rewrites
    // Which kind of request, for the CPU summary: page-revision[shas], author-read[publish]…
    const sp = new URL(request.url).searchParams;
    const kind = ['what', 'mode', 'action', 'shas', 'base', 'sha', 'declined', 'path', 'id'].find((k) => sp.has(k));
    const value = ['what', 'mode', 'action'].includes(kind) ? sp.get(kind) : kind;
    const label = kind ? `${path}[${/^[a-z-]{1,24}$/.test(value) ? value : 'other'}]` : path;
    const key = cacheKey(request);
    const hit = key && (await caches.default.match(key));
    if (hit) {
      console.log(`c4n-api ${request.method} ${label} ${hit.status} subrequests=0 cold=${wasCold ? 1 : 0} cache=hit`);
      return forClient(hit, env.VERSION?.id);
    }

    const store = { n: 0, ms: 0 };
    const t0 = Date.now();
    const load = !loaded.has(path);
    loaded.add(path);
    const run = () => counter.run(store, () => serve(handler, request, url));
    const response = isWrite(request.method, path) ? await write(request, path, asSent, env.DB, run) : await run();
    const timing = `worker;dur=${Date.now() - t0}, subrequests;dur=${store.ms};desc="${store.n}"`;
    console.log(`c4n-api ${request.method} ${label} ${response.status} subrequests=${store.n} cold=${wasCold ? 1 : 0} load=${load ? 1 : 0} ${timing}`);
    if (Date.now() - t0 > SLOW_MS && /^\/api\/(author-|maintainer\/)/.test(path) && env.DB) ctx.waitUntil(event(env.DB, 'slow', label, `${response.status} ${timing}`));
    if (key) ctx.waitUntil(keep(key, response.clone()));
    const out = forClient(response, env.VERSION?.id);
    out.headers.set('Server-Timing', timing);
    return out;
  },

  /**
   * Cloudflare's own cron: the five-minute jobs (periodic) and, daily, dropping rate-limit windows that have closed and old
   * write answers and events. On 13 Oct Cloudflare never ran either five-minute schedule (*\/5, 1-59/5), so build-nudge's
   * 15-minute cron runs periodic() too, through the Jobs entrypoint (worker/main.mjs).
   */
  async scheduled(event, env) {
    if (event.cron === EVERY_FIVE) return periodic(env, event.cron);
    if (event.cron === CPU_LIVE) return recorded(env, event.cron, () => startCpuLive());
    await recorded(env, event.cron, async () => {
      // Closed windows, and any key that isn't hashed (none since 0004: lib/common.mjs hashKey).
      await env.DB.prepare("DELETE FROM hits WHERE until < ?1 OR k NOT LIKE '%:h:%'").bind(Date.now()).run();
      await sweep(env.DB);
      return 'swept';
    });
  },
};

// Two callers at most a few minutes apart (Cloudflare's cron, build-nudge's) run the jobs once.
const JOBS_GAP_MS = 4 * 60_000;

/**
 * The five-minute jobs: the write fallback's backstop, and refresh.yml when its heartbeat
 * is stale. Idempotent: a call within JOBS_GAP_MS of the last run is skipped, claimed in
 * D1 (cron_runs row "jobs"), so a double run is harmless. Each call is recorded under its
 * caller (`source`), each run under "jobs", both shown on /api/health.
 */
export async function periodic(env, source) {
  return recorded(env, source, async () => {
    const now = Date.now();
    const claimed = await env.DB.prepare(`INSERT INTO cron_runs (cron, started, finished, detail) VALUES ('jobs', ?1, ?1, ?3)
      ON CONFLICT (cron) DO UPDATE SET started = ?1, finished = ?1, detail = ?3 WHERE cron_runs.started <= ?2 RETURNING cron`)
      .bind(now, now - JOBS_GAP_MS, `running, for ${source}`).first();
    if (!claimed) return 'skipped: the jobs ran under 4 minutes ago';
    const detail = await recorded(env, 'jobs', async () => {
      // Yesterday's rate-limit salt goes within five minutes of 00:00 UTC (lib/common.mjs hashKey).
      await env.DB.prepare('DELETE FROM salts WHERE day < ?1').bind(Math.floor(now / 86_400_000)).run();
      const n = await backstop(env.DB);
      if (n) console.log(`backstop: ${n} write(s) waiting, write-fallback started`);
      const refresh = await refreshIfStale(env.CACHE).catch((err) => console.error(`refresh: not started (${err?.message})`));
      if (refresh) console.log('refresh: heartbeat stale, refresh started');
      const probed = await probe(env).catch((err) => `probe: error ${err?.message}`);
      console.log(probed);
      const digest = await nudgeDigests(env);
      if (digest !== 'digest: off') console.log(digest);
      return `waiting=${n} refresh=${refresh ? 'started' : 'no'} ${probed}${digest === 'digest: off' ? '' : ` ${digest}`} (${source})`;
    }, now);
    return detail;
  });
}

/** Runs `job` (it returns a one-line detail), logging its start and end and recording it in D1 under `name`. */
async function recorded(env, name, job, started = Date.now()) {
  platform.kv = env.TOKENS ?? null;
  platform.cache = env.CACHE ?? null;
  platform.db = env.DB ?? null;
  console.log(`cron ${name} start`);
  let detail = '';
  try {
    detail = await job();
    return detail;
  } catch (err) {
    detail = `error: ${err?.message}`;
    throw err;
  } finally {
    try {
      await env.DB.prepare(`INSERT INTO cron_runs (cron, started, finished, detail) VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT (cron) DO UPDATE SET started = ?2, finished = ?3, detail = ?4`)
        .bind(name, started, Date.now(), String(detail).slice(0, 300)).run();
    } catch (err) {
      console.error(`cron run not recorded: ${err?.message}`);
    }
    console.log(`cron ${name} end ${Date.now() - started}ms ${detail}`);
  }
}
