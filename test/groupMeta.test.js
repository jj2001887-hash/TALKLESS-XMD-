'use strict';

// groupMeta — in-flight dedupe behind the reply-speed work.
// No stubs needed: the module is pure (caller owns the in-flight map).

const test = require('node:test');
const assert = require('node:assert/strict');

const { createInflightDedupe } = require('../talkless/utils/groupMeta');

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('createInflightDedupe: concurrent callers share one fetch', async () => {
  const dedupe = createInflightDedupe();
  let calls = 0;
  const fetch = async () => { calls++; await sleep(20); return { ok: calls }; };
  const [a, b, c] = await Promise.all([dedupe('g1', fetch), dedupe('g1', fetch), dedupe('g1', fetch)]);
  assert.equal(calls, 1, 'one underlying fetch for three concurrent callers');
  assert.deepEqual([a, b, c], [{ ok: 1 }, { ok: 1 }, { ok: 1 }]);
  // Different keys are independent.
  const d = await dedupe('g2', fetch);
  assert.equal(calls, 2);
  assert.deepEqual(d, { ok: 2 });
  // After settling, a new call re-fetches instead of reusing the old promise.
  const e = await dedupe('g1', fetch);
  assert.equal(calls, 3);
  assert.deepEqual(e, { ok: 3 });
});

test('createInflightDedupe: a rejection propagates and clears the slot', async () => {
  const dedupe = createInflightDedupe();
  let calls = 0;
  const boom = async () => { calls++; await sleep(10); throw new Error('meta boom'); };
  await assert.rejects(dedupe('g1', boom), /meta boom/);
  await assert.rejects(dedupe('g1', boom), /meta boom/);
  assert.equal(calls, 2, 'failed fetch is not cached — the next call retries');
});
