// Shared Codex CLI plumbing: `codex exec` on the ChatGPT subscription login in
// CODEX_HOME, an allowlisted child environment, and the JSONL event stream
// reduced to one result. Used by the v2 judge (v2/judge.mjs).
import { spawn } from 'node:child_process';

export const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

// The agent receives no Azure identity access, tracker credentials, API keys or
// provider routing. The login in CODEX_HOME is the only thing that can pay for a
// call, so an inherited OPENAI_API_KEY can never switch billing silently.
export function codexEnv(env) {
  const names = ['PATH', 'HOME', 'LANG', 'CODEX_HOME'];
  return Object.fromEntries(names.filter(name => env[name] !== undefined).map(name => [name, env[name]]));
}

// `codex exec --json` prints one event per line. The answer is the last
// agent_message, turn.completed carries usage, and turn.failed carries the
// provider error, which is kept only to classify the failure and never logged.
// Plain `error` events are retries and notices: the turn can still complete.
export function parseEvents(output) {
  const result = { completed: false, text: null, usage: null, error: null };
  for (const line of output.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'item.completed' && event.item?.type === 'agent_message' &&
        typeof event.item.text === 'string') result.text = event.item.text;
    else if (event?.type === 'turn.completed') { result.completed = true; result.usage = event.usage ?? null; }
    else if (event?.type === 'turn.failed') result.error = String(event.error?.message ?? 'turn failed');
  }
  if (result.error !== null || result.text === null) result.completed = false;
  return result;
}

// `input` is the prompt, written to stdin (the judge passes untrusted ad text
// this way, never in argv: Linux caps one argv string at 128 KiB). `timeoutMs` 0 = no limit.
export async function invokeCodex(args, env, cwd, { input = '', timeoutMs = 0 } = {}) {
  const child = spawn('codex', ['exec', ...args, '--json', '-'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {}); child.stdin.end(input);
  let output = ''; let oversized = false;
  child.stdout.on('data', bytes => {
    if (oversized) return;
    output += bytes;
    if (output.length > MAX_OUTPUT_BYTES) { oversized = true; output = ''; child.kill('SIGTERM'); }
  });
  child.stderr.resume(); // Never echo token-bearing HTTP errors.
  const timer = timeoutMs > 0 ? setTimeout(() => child.kill('SIGTERM'), timeoutMs) : null;
  const code = await new Promise(resolve => {
    child.once('error', () => resolve(70)); child.once('close', code => resolve(code ?? 70));
  });
  if (timer) clearTimeout(timer);
  return { code, result: oversized ? null : parseEvents(output) };
}

// `auth` means the stored login stopped working: log in again and store it
// (docs/azure-migration.md "Codex login"). The 401 text was observed with
// codex-cli 0.172.0; the usage-limit wording is a best-effort match.
export function failureReason(code, result) {
  const error = result?.error ?? '';
  return /\b401\b|unauthorized|logged out|sign in again|refresh token/i.test(error) ? 'auth' :
    /usage limit|rate limit|quota|\b429\b/i.test(error) ? 'usage_limit' :
    code !== 0 ? 'cli_exit' : error ? 'cli_error_result' : 'invalid_output';
}

// The subscription reports tokens, not a price.
export const usageFields = result => {
  const number = value => Number.isFinite(value) && value >= 0 ? value : 0;
  return `input_tokens=${number(result?.usage?.input_tokens)} output_tokens=${number(result?.usage?.output_tokens)}`;
};
