import test from 'node:test';
import assert from 'node:assert/strict';
import { createFallback, structuredBody } from './allowance-api.mjs';
import { createSqliteD1, hasSqlite } from './sqlite-d1.testkit.mjs';

const opts = { skip: !hasSqlite && 'sqlite3 CLI not available' };
const slot = '2026-12-31T13:00:00.000Z';
const january = '2027-01-01T00:00:00.000Z';
const call = {
  event: 'judge', batch: 1, model: 'gpt-6.3-astra', effort: 'medium', schema: {},
  input: 'x', systemPrompt: 'test', timeoutMs: 1000,
};
const { cents } = structuredBody(call);
const env = { JOBS_JUDGE_API_FALLBACK_ENABLED: 'true', OPENAI_API_KEY: 'test-key' };
const key = (batch, at = slot) => `jobs-api:${at}:judge:${batch}`;
const payload = { verdicts: [] };

function fixture(t) {
  const cf = createSqliteD1();
  t.after(() => cf.cleanup());
  const state = { now: slot, fetches: 0 };
  const makeFallback = (fetchImpl = async () => ({
    status: 200,
    json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }] }),
  })) => createFallback({
    cf, slot, env, log() {}, clock: () => new Date(state.now),
    fetchImpl: (...args) => { state.fetches++; return fetchImpl(...args); },
  });
  const seed = (id, month, amount) => cf.query(
    'tracker', 'INSERT INTO meta (key, value) VALUES (?, ?)', [id, JSON.stringify({ month, cents: amount })],
  );
  const reservation = async batch => {
    const [row] = await cf.query('tracker', 'SELECT value FROM meta WHERE key = ?', [key(batch)]);
    return row ? JSON.parse(row.value) : null;
  };
  return { cf, state, makeFallback, seed, reservation };
}

function afterInsert(cf, act) {
  const query = cf.query.bind(cf);
  cf.query = async (db, sql, params) => {
    const rows = await query(db, sql, params);
    if (db === 'tracker' && /\bINSERT\b/i.test(sql) && rows.length === 1) act();
    return rows;
  };
}

test('the monthly budget admits a reservation at exactly $100 and rejects the next call', opts, async t => {
  const { state, makeFallback, seed, reservation } = fixture(t);
  await seed(key(1, '2026-11-30T13:00:00.000Z'), '2026-11', 10_000);
  await seed(key(9), '2026-12', 10_000 - cents);
  const fallback = makeFallback();
  assert.deepEqual(await fallback(call), payload);
  assert.deepEqual(await reservation(1), { month: '2026-12', cents });
  assert.equal(await fallback({ ...call, batch: 2 }), null);
  assert.equal(await reservation(2), null);
  assert.equal(state.fetches, 1);
});

test('retrying the same slot and batch in a new month cannot spend again', opts, async t => {
  const { state, makeFallback, reservation } = fixture(t);
  assert.deepEqual(await makeFallback()(call), payload);
  state.now = january;
  assert.equal(await makeFallback()(call), null);
  assert.deepEqual(await reservation(1), { month: '2026-12', cents });
  assert.equal(state.fetches, 1);
});

test('a committed reservation with a lost write response blocks retry', opts, async t => {
  const { cf, state, makeFallback, reservation } = fixture(t);
  let throwOnce = true;
  afterInsert(cf, () => {
    if (throwOnce) {
      throwOnce = false;
      throw new Error('injected loss of write response');
    }
  });
  await assert.rejects(() => makeFallback()(call), /injected loss of write response/);
  assert.deepEqual(await reservation(1), { month: '2026-12', cents });
  assert.equal(await makeFallback()(call), null);
  assert.equal(state.fetches, 0);
});

test('a reservation crossing the UTC month boundary does not authorize an API request', opts, async t => {
  const { cf, state, makeFallback, reservation } = fixture(t);
  afterInsert(cf, () => { state.now = january; });
  assert.equal(await makeFallback()(call), null);
  assert.equal(state.now, january);
  assert.deepEqual(await reservation(1), { month: '2026-12', cents });
  assert.equal(state.fetches, 0);
});

test('an aborted API request keeps its reservation and blocks a repeat of that call', opts, async t => {
  const { state, makeFallback, reservation } = fixture(t);
  const fallback = makeFallback(async (_url, { signal }) => {
    // AbortSignal.timeout uses an unref'ed timer. Keep the event loop alive until it fires.
    const keepAlive = setTimeout(() => {}, 1_000);
    try {
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    } finally {
      clearTimeout(keepAlive);
    }
  });
  await assert.rejects(() => fallback({ ...call, timeoutMs: 5 }), { name: 'TimeoutError' });
  assert.deepEqual(await reservation(1), { month: '2026-12', cents });
  assert.equal(await makeFallback()(call), null);
  assert.equal(state.fetches, 1);
});
