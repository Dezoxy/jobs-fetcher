// The Azure entry (scripts/cloud-run.mjs): refresh runs scripts/v2/run.mjs and
// backup exports D1. The v1 path is retired, so neither depends on JOBS_DATA_PLANE.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main, refreshD1, v2Env, CV_FILES } from '../cloud-run.mjs';
import { checkBackupAge } from './backup.mjs';

const SECRETS = { EMPLOYEE_CV_SSH_KEY: 'cv-key', JOBS_DASHBOARD_SSH_KEY: 'dash-key', JOBS_TRACKER_CLIENT_SECRET: 'tr',
  JOBS_TRACKER_CLIENT_ID: 'tid', JOBS_CLOUD_ACCOUNT_URL: 'https://x.blob.core.windows.net',
  JOBS_CLOUD_CODEX_AUTH_SECRET_URL: 'https://v.vault.azure.net/secrets/jobs-codex-auth', JOBS_CLOUD_IDENTITY_CLIENT_ID: 'runner-id',
  IDENTITY_ENDPOINT: 'endpoint', IDENTITY_HEADER: 'identity-secret', OPENAI_API_KEY: 'unwanted' };
const V2 = { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'cf', JOBS_D1_ID: 'j', TRACKER_D1_ID: 't',
  SNAPSHOT_KV_ID: 'k', TELEGRAM_BOT_TOKEN: 'tg', TELEGRAM_CHAT_ID: '1', JOBS_REFRESH_NOTIFY_ENABLED: 'true',
  JOBS_REFRESH_MODEL: 'gpt-x' };

// A login store that records the round trip instead of calling Key Vault.
function fakeLogin() {
  const seen = { order: [] };
  return { seen,
    async restore(env, codexHome) { seen.order.push('restore'); seen.home = codexHome; fs.mkdirSync(codexHome, { recursive: true }); return { value: '{}', version: 'v1' }; },
    async store(env, codexHome, restored) { seen.order.push('store'); seen.stored = { codexHome, restored, exists: fs.existsSync(codexHome) }; return 'unchanged'; } };
}

test('refreshD1: restores the Codex login, fetches the CV files, runs v2 with an allowlisted env, stores the login back', async () => {
  const cvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-cv-'));
  const calls = []; const login = fakeLogin();
  let runEnv;
  const command = async (cmd, args, opts) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'git' && args[0] === 'show') return { code: 0, output: `content of ${args[1]}` };
    if (cmd === 'node') { runEnv = opts.env; login.seen.order.push('run'); assert.equal(opts.allowFailure, true); return { code: 8, output: '' }; }
    if (cmd === 'git' && args[0] === 'clone') { fs.mkdirSync(args.at(-1), { recursive: true }); assert.match(opts.env.GIT_SSH_COMMAND, /cv\.key/); }
    return { code: 0, output: '' };
  };
  try {
    const removalLimitSlot = '2026-12-08T13:00:00.000Z';
    assert.equal(await refreshD1({ ...V2, ...SECRETS, JOBS_DATA_PLANE: 'd1', JOBS_REFRESH_REMOVAL_LIMIT_SLOT: removalLimitSlot }, { command, cvDir, login }), 8);
    for (const name of CV_FILES) assert.equal(fs.readFileSync(path.join(cvDir, name), 'utf8'), `content of HEAD:${name}`);
    assert.ok(calls.some(c => c.includes('employee-cv.git')));
    assert.equal(calls.some(c => c.includes('jobs-dashboard.git')), false); // no repo clone, no verifyCode
    assert.match(calls.at(-1), /^node .*scripts\/v2\/run\.mjs$/);
    for (const k of Object.keys(SECRETS)) assert.equal(runEnv[k], undefined, `${k} must not reach run.mjs`);
    assert.equal(runEnv.CLOUDFLARE_API_TOKEN, 'cf');
    assert.equal(runEnv.TELEGRAM_BOT_TOKEN, 'tg');
    assert.equal(runEnv.JOBS_EMPLOYEE_CV_ROOT, cvDir);
    assert.equal(runEnv.JOBS_DATA_PLANE, undefined);
    // The judge finds the login through CODEX_HOME; the vault and the identity stay with the parent.
    assert.equal(runEnv.CODEX_HOME, login.seen.home);
    assert.equal(runEnv.JOBS_REFRESH_MODEL, 'gpt-x');
    assert.equal(runEnv.JOBS_REFRESH_REMOVAL_LIMIT_SLOT, removalLimitSlot);
    assert.deepEqual(login.seen.order, ['restore', 'run', 'store']);
    assert.deepEqual(login.seen.stored, { codexHome: login.seen.home, restored: { value: '{}', version: 'v1' }, exists: true });
    assert.equal(fs.existsSync(login.seen.home), false, 'the login directory is removed after the run');
  } finally { fs.rmSync(cvDir, { recursive: true, force: true }); }
});

test('refreshD1 refuses without the CV key, and enabled notification without Telegram credentials', async () => {
  await assert.rejects(refreshD1({ ...V2 }, { command: async () => ({ code: 0, output: '' }) }), /employee-cv deploy key/);
  await assert.rejects(refreshD1({ ...V2, TELEGRAM_BOT_TOKEN: undefined, EMPLOYEE_CV_SSH_KEY: 'k' }, { command: async () => ({ code: 0, output: '' }) }), /Telegram/);
});

test('refreshD1 without a Codex login fails before anything runs, and stores nothing', async () => {
  const login = fakeLogin(); let ran = 0;
  login.restore = async () => { throw new Error('Codex login unavailable'); };
  await assert.rejects(refreshD1({ ...V2, EMPLOYEE_CV_SSH_KEY: 'k' }, { command: async () => { ran++; return { code: 0, output: '' }; }, login }),
    /Codex login unavailable/);
  assert.equal(ran, 0);
  assert.deepEqual(login.seen.order, []);
});

test('refreshD1 stores the login back even when the run throws', async () => {
  const login = fakeLogin();
  const command = async cmd => { if (cmd === 'git') throw new Error('git failed (exit 128)'); return { code: 0, output: '' }; };
  await assert.rejects(refreshD1({ ...V2, EMPLOYEE_CV_SSH_KEY: 'k' }, { command, login }), /git failed/);
  assert.deepEqual(login.seen.order, ['restore', 'store']);
});

test('cloud-run refresh always takes the v2 path; unknown and retired v1 commands fail', async () => {
  let called = 0;
  let checked = 0;
  const deps = { refreshD1: async () => { called++; return 8; }, checkBackupAge: async () => { checked++; } };
  assert.equal(await main(['refresh'], { ...V2, JOBS_DATA_PLANE: 'd1' }, deps), 8);
  assert.equal(await main([], { ...V2 }, deps), 8);
  assert.equal(called, 2);
  assert.equal(checked, 2);
  for (const mode of ['seed', 'reconcile', 'export', 'publish']) {
    await assert.rejects(main([mode, '--operator-login'], { ...V2 }, deps), /Unknown cloud command/);
  }
  assert.equal(called, 2);
});

test('cloud-run rejects a mismatched override before checking backup age or starting refresh', async () => {
  const unexpected = () => assert.fail('cloud-run started work with a mismatched override');
  await assert.rejects(main(['refresh'], { ...V2, JOBS_REFRESH_REMOVAL_LIMIT_SLOT: '' },
    { refreshD1: unexpected, checkBackupAge: unexpected }), /JOBS_REFRESH_REMOVAL_LIMIT_SLOT must exactly match/);
});

test('cloud-run backup exports D1 into the backup container, with the operator login only when asked', async () => {
  const seen = [];
  const deps = { backupContainer: async (env, operator) => { seen.push(operator); throw new Error('container reached'); } };
  await assert.rejects(main(['backup'], { ...V2 }, deps), /container reached/);
  await assert.rejects(main(['backup', '--operator-login'], { ...V2 }, deps), /container reached/);
  assert.deepEqual(seen, [false, true]);
});

test('v2Env passes the image\'s ENGINE_VERSION through to the run note', () => {
  assert.equal(v2Env({ ENGINE_VERSION: '2026.11.3' }).ENGINE_VERSION, '2026.11.3');
});

test('v2Env is an allowlist', () => {
  assert.deepEqual(Object.keys(v2Env({ PATH: '/bin', CLOUDFLARE_API_TOKEN: 'x', EMPLOYEE_CV_SSH_KEY: 'k', RANDOM: 'r' })).sort(), ['CLOUDFLARE_API_TOKEN', 'PATH']);
});

test('the backup age check logs one failure line when the marker is old, missing or unreadable, and never throws', async () => {
  const now = new Date('2026-11-30T13:00:00Z');
  const run = async query => { const lines = []; await checkBackupAge({}, { cf: { query }, now, log: l => lines.push(l) }); return lines; };
  const at = value => async () => [{ value }];
  assert.deepEqual(await run(at('2026-11-30T04:15:30.000Z')), []);
  for (const query of [at('2026-11-29T04:15:30.000Z'), at('garbage'), async () => [], async () => { throw new Error('secret detail'); }]) {
    const lines = await run(query);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^cloud_job event=failure job=backup reason=backup_(stale|check_failed)/);
    assert.doesNotMatch(lines[0], /secret detail/);
  }
});

test('the backup age check without Cloudflare configuration reports a failure instead of throwing', async () => {
  const lines = [];
  await checkBackupAge({}, { log: l => lines.push(l) });
  assert.deepEqual(lines, ['cloud_job event=failure job=backup reason=backup_check_failed']);
});

test('only an opted-in runner gets API credentials, never the CLI or collector children', async () => {
  const { childEnv } = await import('./run.mjs');
  const { codexEnv } = await import('../codex-cli.mjs');
  const env = { ...V2, ...SECRETS };
  for (const flag of [undefined, 'false', 'yes', '1']) {
    assert.equal(v2Env({ ...env, JOBS_JUDGE_API_FALLBACK_ENABLED: flag }).OPENAI_API_KEY, undefined);
  }
  const enabled = v2Env({ ...env, JOBS_JUDGE_API_FALLBACK_ENABLED: 'true' });
  assert.equal(enabled.OPENAI_API_KEY, env.OPENAI_API_KEY);
  assert.equal(childEnv(enabled).OPENAI_API_KEY, undefined);
  assert.equal(codexEnv(enabled).OPENAI_API_KEY, undefined);
});
