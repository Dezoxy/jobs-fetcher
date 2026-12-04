// The ChatGPT login behind `codex exec` is a file the CLI rewrites whenever it
// refreshes its tokens; there is no long-lived subscription token. It is kept as
// one Key Vault secret: each refresh restores it into a private CODEX_HOME and,
// when the CLI changed it, stores it back as a new secret version.
//
// One login belongs to one job. A second copy that refreshes first leaves this
// one holding a spent refresh token. Seeding and recovery: docs/azure-migration.md
// "Codex login".
import fs from 'node:fs/promises';
import path from 'node:path';

const SECRET_URL = /^https:\/\/[a-z0-9-]{3,24}\.vault\.azure\.net\/secrets\/[a-zA-Z0-9-]{1,127}$/;
const MAX_BYTES = 24000; // a Key Vault secret holds 25 KB

const isLogin = text => {
  try { const value = JSON.parse(text); return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
  catch { return false; }
};

// → call(method, body): one Key Vault request as the job's managed identity.
// Errors carry the HTTP status only, never a response body.
async function vault(env, { credential, request = fetch } = {}) {
  const url = env.JOBS_CLOUD_CODEX_AUTH_SECRET_URL;
  if (!SECRET_URL.test(url ?? '')) throw new Error('invalid secret URL');
  if (!credential) {
    const { ManagedIdentityCredential } = await import('@azure/identity');
    credential = new ManagedIdentityCredential({ clientId: env.JOBS_CLOUD_IDENTITY_CLIENT_ID });
  }
  return async (method, body) => {
    const signal = AbortSignal.timeout(30000);
    const { token } = await credential.getToken('https://vault.azure.net/.default', { abortSignal: signal });
    const response = await request(`${url}?api-version=7.4`, { method, signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new Error(`vault status ${response.status}`);
    return response.json();
  };
}

/** Writes auth.json into a new private `codexHome`. → what was restored, for storeCodexLogin. Throws when there is no usable login. */
export async function restoreCodexLogin(env, codexHome, deps) {
  let secret;
  try { secret = await (await vault(env, deps))('GET'); } catch { throw new Error('Codex login unavailable'); }
  if (!isLogin(secret?.value)) throw new Error('Codex login in the vault is not a login file');
  await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(codexHome, 'auth.json'), secret.value, { mode: 0o600 });
  return { value: secret.value, version: secret.id };
}

/**
 * Stores auth.json back when the CLI refreshed it. → 'unchanged' | 'stored' |
 * 'conflict' | 'failed'. Never throws: the run's own exit code stands. A
 * 'failed' store loses the refreshed tokens, so it logs as a job failure.
 */
export async function storeCodexLogin(env, codexHome, restored, deps, log = console.log) {
  let outcome = 'failed';
  try {
    const value = await fs.readFile(path.join(codexHome, 'auth.json'), 'utf8');
    if (value === restored.value) outcome = 'unchanged';
    else if (isLogin(value) && Buffer.byteLength(value) <= MAX_BYTES) {
      const call = await vault(env, deps);
      // Someone stored a login after this run started (a reseed, or an overlapping
      // run). Theirs is at least as fresh, and overwriting it could bury a reseed.
      if ((await call('GET')).id !== restored.version) outcome = 'conflict';
      else { await call('PUT', { value, contentType: 'application/json' }); outcome = 'stored'; }
    }
  } catch { /* outcome stays 'failed'; the cause may quote a token */ }
  log(outcome === 'failed' ? 'cloud_job event=failure job=refresh reason=codex_login_not_stored' :
    `codex_login event=${outcome}`);
  return outcome;
}
