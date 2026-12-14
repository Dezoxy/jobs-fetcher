// Shared Codex CLI plumbing: `codex exec` on the ChatGPT subscription login in
// CODEX_HOME, an allowlisted child environment, and the JSONL event stream
// reduced to one result. Used by the v2 judge (v2/judge.mjs).
import { spawn } from 'node:child_process';
import { isUtf8 } from 'node:buffer';

export const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

// Fixed personal-plan messages from UsageLimitReachedError in Codex CLI 0.175.0.
const RESET_TIME = '(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ' +
  '(?:[1-9]|[12][0-9]|3[01])(?:st|nd|rd|th), [0-9]{4} )?(?:[1-9]|1[0-2]):[0-5][0-9] [AP]M';
const ALLOWANCE_EXHAUSTED = new RegExp(
  String.raw`^You’ve hit your usage limit\. (?:Try again|` +
  String.raw`(?:Upgrade to Pro \(https://chatgpt\.com/explore/pro\), visit|Visit) ` +
  String.raw`https://chatgpt\.com/settings/usage to purchase more credits or try again|` +
  String.raw`Upgrade to Plus to continue using Codex \(https://chatgpt\.com/explore/plus\), or try again)` +
  String.raw` (?:later|at ${RESET_TIME})\.(?![\s\S])`,
);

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

function confirmedAllowanceExhaustion(output, error) {
  if (!ALLOWANCE_EXHAUSTED.test(error)) return false;
  let failed = false;
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { return false; }
    if (failed || !event || typeof event !== 'object' || Array.isArray(event)) return false;
    switch (event.type) {
      case 'turn.failed':
        if (event.error?.message !== error) return false;
        failed = true;
        break;
      case 'error':
        if (event.message !== error) return false;
        break;
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        if (typeof event.item?.id !== 'string' || typeof event.item.type !== 'string' ||
            event.item.type === 'error') return false;
        break;
      case 'thread.started':
        if (typeof event.thread_id !== 'string') return false;
        break;
      case 'turn.started':
        break;
      default:
        return false;
    }
  }
  return failed;
}

// `input` is the prompt, written to stdin (the judge passes untrusted ad text
// this way, never in argv: Linux caps one argv string at 128 KiB). `timeoutMs` 0 = no limit.
export async function invokeCodex(args, env, cwd, { input = '', timeoutMs = 0 } = {}) {
  const child = spawn('codex', ['exec', ...args, '--json', '-'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {}); child.stdin.end(input);
  const chunks = [];
  let outputBytes = 0;
  let oversized = false;
  child.stdout.on('data', bytes => {
    if (oversized) return;
    outputBytes += bytes.length;
    if (outputBytes > MAX_OUTPUT_BYTES) {
      oversized = true;
      chunks.length = 0;
      child.kill('SIGTERM');
    } else {
      chunks.push(bytes);
    }
  });
  child.stderr.resume(); // Never echo token-bearing HTTP errors.
  let timedOut = false;
  const timer = timeoutMs > 0 ? setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
  }, timeoutMs) : null;
  const exitCode = await new Promise(resolve => {
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  if (timer) clearTimeout(timer);
  const code = exitCode ?? 70;
  if (oversized) return { code, result: null };
  const bytes = Buffer.concat(chunks, outputBytes);
  const output = bytes.toString('utf8');
  const result = parseEvents(output);
  result.allowanceExhausted = !timedOut && exitCode > 0 &&
    confirmedAllowanceExhaustion(output, result.error) && isUtf8(bytes);
  return { code, result };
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
