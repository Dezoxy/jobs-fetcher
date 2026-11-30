// Nightly backup of both D1 databases to the existing Azure backup account
// (docs/architecture-v2.md: "plus a nightly export to the Azure backup account").
//
// Called by `cloud-run.mjs backup`. Same upload rules as the retired v1 backup: a new immutable blob backups/<iso>-<sha256>.json written with
// If-None-Match: *, then read back and checksum-verified.
//
// Bundle: { schema: 2, exportedAt, databases: { 'jobs-data': {table: rows},
//           'jobs-tracker': { tracker: rows, meta: rows } } } — rows exactly as D1 returns them,
// so a restore is INSERTs of the same columns.
import { createHash } from 'node:crypto';
import { dumpDatabase } from './store.mjs';
import { configFromEnv, createCloudflare } from './d1.mjs';

export const BACKUP_MAX_BYTES = 32 * 1024 * 1024;
// Tracker-database marker: when the last verified backup finished. A backup that
// never starts logs nothing, so `refresh` reads this and reports it instead.
const LAST_BACKUP_KEY = 'last_backup_at';
const BACKUP_MAX_AGE_MS = 26 * 60 * 60 * 1000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function buildBundle(cf, now = new Date()) {
  const jobsData = await dumpDatabase(cf, 'jobs');
  const tracker = await dumpDatabase(cf, 'tracker');
  if (!jobsData.jobs.length) throw new Error('D1 jobs table is empty — refusing to back up nothing');
  const bundle = Buffer.from(JSON.stringify({ schema: 2, exportedAt: now.toISOString(),
    databases: { 'jobs-data': jobsData, 'jobs-tracker': tracker } }));
  if (bundle.length > BACKUP_MAX_BYTES) throw new Error('Backup bundle exceeds 32 MB');
  return { bundle, counts: Object.fromEntries([...Object.entries(jobsData), ...Object.entries(tracker)].map(([t, rows]) => [t, rows.length])) };
}

/**
 * `container` is an @azure/storage-blob ContainerClient for the backup
 * container (cloud-run.mjs builds it with the backup writer's managed identity).
 */
export async function uploadBundle(container, bundle, now = new Date()) {
  const target = container.getBlockBlobClient(`backups/${now.toISOString()}-${sha256(bundle)}.json`);
  await target.uploadData(bundle, { conditions: { ifNoneMatch: '*' }, abortSignal: AbortSignal.timeout(15000) });
  const verified = await target.downloadToBuffer(0, bundle.length, { abortSignal: AbortSignal.timeout(15000) });
  if (verified.length !== bundle.length || sha256(verified) !== sha256(bundle)) throw new Error('Backup verification failed');
  return target.name;
}

export async function backupD1(env, container, { cf = createCloudflare(configFromEnv(env)), now = new Date() } = {}) {
  const { bundle, counts } = await buildBundle(cf, now);
  await uploadBundle(container, bundle, now);
  await cf.query('tracker', 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    [LAST_BACKUP_KEY, now.toISOString()]);
  console.log(`cloud_job event=success job=backup source=d1 bytes=${bundle.length} ` +
    Object.entries(counts).map(([t, n]) => `${t}=${n}`).join(' '));
}

/**
 * Logs the failure line the Azure `failures` alert reads when the last backup is
 * older than 26 hours, or cannot be proven recent. Never throws: a stale backup
 * must not stop the refresh that noticed it.
 */
export async function checkBackupAge(env, { cf, now = new Date(), log = console.error } = {}) {
  try {
    const client = cf ?? createCloudflare(configFromEnv(env));
    const [row] = await client.query('tracker', 'SELECT value FROM meta WHERE key = ?', [LAST_BACKUP_KEY]);
    // A missing or unreadable marker gives NaN, which is not <= the limit either.
    if (!(now - Date.parse(row?.value) <= BACKUP_MAX_AGE_MS)) {
      log(`cloud_job event=failure job=backup reason=backup_stale last_success=${row ? row.value : 'never'}`);
    }
  } catch {
    log('cloud_job event=failure job=backup reason=backup_check_failed');
  }
}
