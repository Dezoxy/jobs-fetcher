// The Codex login round trip (scripts/codex-auth.mjs) against a fake vault.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { restoreCodexLogin, storeCodexLogin } from './codex-auth.mjs';

const URL = 'https://jobs-vault.vault.azure.net/secrets/jobs-codex-auth';
const env = { JOBS_CLOUD_CODEX_AUTH_SECRET_URL: URL, JOBS_CLOUD_IDENTITY_CLIENT_ID: 'runner-id' };
const LOGIN = JSON.stringify({ tokens: { refresh_token: 'SECRET_REFRESH_1' } });
const REFRESHED = JSON.stringify({ tokens: { refresh_token: 'SECRET_REFRESH_2' } });

// One secret with versions; `fail` makes a method return that HTTP status.
function fakeVault(value = LOGIN, fail = {}) {
  const versions = [value]; const requests = [];
  const credential = { async getToken(scope, options) {
    assert.equal(scope, 'https://vault.azure.net/.default'); assert.ok(options.abortSignal); return { token: 'mi-token' };
  } };
  const request = async (url, init) => {
    requests.push(init.method);
    assert.equal(url, `${URL}?api-version=7.4`);
    assert.equal(init.headers.authorization, 'Bearer mi-token');
    if (fail[init.method]) return { ok: false, status: fail[init.method], json: async () => ({ error: 'SECRET_BODY' }) };
    if (init.method === 'PUT') versions.push(JSON.parse(init.body).value);
    return { ok: true, status: 200, json: async () => ({ value: versions.at(-1), id: `${URL}/v${versions.length}` }) };
  };
  return { deps: { credential, request }, versions, requests };
}

async function home(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jobs-codex-auth-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return path.join(root, 'codex');
}

test('restore writes a private auth.json and remembers the version it came from', async t => {
  const vault = fakeVault(); const dir = await home(t);
  const restored = await restoreCodexLogin(env, dir, vault.deps);
  assert.deepEqual(restored, { value: LOGIN, version: `${URL}/v1` });
  assert.equal(await fs.readFile(path.join(dir, 'auth.json'), 'utf8'), LOGIN);
  assert.equal((await fs.stat(path.join(dir, 'auth.json'))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
});

test('restore fails closed, without quoting the vault response or the secret', async t => {
  const dir = await home(t);
  for (const [vault, vars] of [[fakeVault(LOGIN, { GET: 403 }), env], [fakeVault('not json'), env], [fakeVault('[]'), env],
    [fakeVault(), { ...env, JOBS_CLOUD_CODEX_AUTH_SECRET_URL: 'https://attacker.test/secrets/x' }], [fakeVault(), {}]]) {
    await assert.rejects(restoreCodexLogin(vars, dir, vault.deps), error => /^Codex login/.test(error.message) &&
      !/SECRET|403|attacker/.test(error.message));
  }
  await assert.rejects(fs.stat(dir), 'nothing is written when there is no login');
});

test('an untouched login is not written back; a refreshed one becomes a new secret version', async t => {
  const vault = fakeVault(); const dir = await home(t); const logs = [];
  const restored = await restoreCodexLogin(env, dir, vault.deps);
  assert.equal(await storeCodexLogin(env, dir, restored, vault.deps, line => logs.push(line)), 'unchanged');
  assert.deepEqual(vault.requests, ['GET']);
  await fs.writeFile(path.join(dir, 'auth.json'), REFRESHED);
  assert.equal(await storeCodexLogin(env, dir, restored, vault.deps, line => logs.push(line)), 'stored');
  assert.deepEqual(vault.versions, [LOGIN, REFRESHED]);
  assert.deepEqual(logs, ['codex_login event=unchanged', 'codex_login event=stored']);
});

test('a login stored by someone else during the run is kept, not overwritten', async t => {
  const vault = fakeVault(); const dir = await home(t); const logs = [];
  const restored = await restoreCodexLogin(env, dir, vault.deps);
  vault.versions.push('{"reseeded":true}');
  await fs.writeFile(path.join(dir, 'auth.json'), REFRESHED);
  assert.equal(await storeCodexLogin(env, dir, restored, vault.deps, line => logs.push(line)), 'conflict');
  assert.deepEqual(vault.versions, [LOGIN, '{"reseeded":true}']);
  assert.deepEqual(logs, ['codex_login event=conflict']);
});

test('a lost refresh is a job failure line that never throws or quotes the login', async t => {
  const logs = []; const log = line => logs.push(line);
  for (const mutate of [
    async (dir, vault) => { await fs.writeFile(path.join(dir, 'auth.json'), REFRESHED); vault.deps.request = fakeVault(LOGIN, { GET: 200, PUT: 403 }).deps.request; },
    async dir => fs.writeFile(path.join(dir, 'auth.json'), 'truncated {'),
    async dir => fs.writeFile(path.join(dir, 'auth.json'), JSON.stringify({ pad: 'x'.repeat(25000) })),
    async dir => fs.rm(path.join(dir, 'auth.json')),
  ]) {
    const vault = fakeVault(); const dir = await home(t);
    const restored = await restoreCodexLogin(env, dir, vault.deps);
    await mutate(dir, vault);
    assert.equal(await storeCodexLogin(env, dir, restored, vault.deps, log), 'failed');
    assert.deepEqual(vault.versions, [LOGIN]);
  }
  assert.deepEqual([...new Set(logs)], ['cloud_job event=failure job=refresh reason=codex_login_not_stored']);
});
