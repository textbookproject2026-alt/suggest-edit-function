// lib/author.mjs immutable(): what a sha names, kept in the data centre's cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { immutable } from '../lib/author.mjs';
import { platform } from '../lib/platform.mjs';

test('immutable: worked out once per key with an edge cache, every time without one', async () => {
  const store = new Map();
  globalThis.caches = { default: {
    match: async (req) => (store.has(req.url) ? new Response(store.get(req.url)) : undefined),
    put: async (req, res) => void store.set(req.url, await res.text()),
  } };
  let n = 0;
  const compute = async () => ({ n: ++n });
  try {
    platform.edgeOrigin = 'https://api.example';
    assert.deepEqual(await immutable('tree/o/r/abc', compute), { n: 1 });
    assert.deepEqual(await immutable('tree/o/r/abc', compute), { n: 1 }, 'from the cache');
    assert.ok(store.has('https://api.example/__git/tree/o/r/abc'));
    assert.deepEqual(await immutable(false, compute), { n: 2 }, 'no key: not kept');
    platform.edgeOrigin = null;
    assert.deepEqual(await immutable('tree/o/r/abc', compute), { n: 3 }, 'no edge: worked out');
  } finally {
    delete globalThis.caches;
    platform.edgeOrigin = null;
  }
});
