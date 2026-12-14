// The shared codex-cli.mjs pieces the v2 judge uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexEnv, failureReason, invokeCodex, MAX_OUTPUT_BYTES, parseEvents, usageFields } from './codex-cli.mjs';

const line = event => JSON.stringify(event);
const answered = [
  line({ type: 'thread.started', thread_id: 't' }), line({ type: 'turn.started' }),
  line({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: '{"n":1}' } }),
  line({ type: 'turn.completed', usage: { input_tokens: 26848, cached_input_tokens: 0, output_tokens: 274 } }),
].join('\n');

test('the agent env is an allowlist: the login directory, never an API key, identity or other secret', () => {
  const child = codexEnv({ PATH: '/bin', HOME: '/private', LANG: 'C.UTF-8', CODEX_HOME: '/private/codex',
    OPENAI_API_KEY: 'unwanted', CODEX_API_KEY: 'unwanted', CODEX_ACCESS_TOKEN: 'unwanted', OPENAI_BASE_URL: 'https://attacker.test',
    IDENTITY_ENDPOINT: 'endpoint', IDENTITY_HEADER: 'identity-secret', JOBS_CLOUD_CODEX_AUTH_SECRET_URL: 'vault',
    JOBS_TRACKER_CLIENT_SECRET: 'tracker-secret', TELEGRAM_BOT_TOKEN: 'bot', EMPLOYEE_CV_SSH_KEY: 'key' });
  assert.deepEqual(child, { PATH: '/bin', HOME: '/private', LANG: 'C.UTF-8', CODEX_HOME: '/private/codex' });
  assert.deepEqual(codexEnv({ PATH: '/bin' }), { PATH: '/bin' });
});

test('parseEvents: the last agent message is the answer and turn.completed carries usage', () => {
  assert.deepEqual(parseEvents(answered), { completed: true, text: '{"n":1}',
    usage: { input_tokens: 26848, cached_input_tokens: 0, output_tokens: 274 }, error: null });
  // Retries and notices are `error` events on a turn that still completes.
  const noisy = [line({ type: 'error', message: 'Reconnecting... 2/5' }),
    line({ type: 'item.completed', item: { type: 'error', message: 'Exceeded skills context budget.' } }), 'not json', answered].join('\n');
  assert.equal(parseEvents(noisy).completed, true);
  assert.equal(parseEvents(noisy).text, '{"n":1}');
});

test('parseEvents: a failed turn, a missing answer and empty output are not completed', () => {
  const failed = parseEvents([answered, line({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } })].join('\n'));
  assert.equal(failed.completed, false);
  assert.equal(failed.error, 'unexpected status 401 Unauthorized');
  assert.equal(parseEvents(line({ type: 'turn.completed', usage: {} })).completed, false);
  assert.deepEqual(parseEvents(''), { completed: false, text: null, usage: null, error: null });
});

test('failures are classified; an expired login is its own reason', () => {
  assert.equal(failureReason(1, { error: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' }), 'auth');
  assert.equal(failureReason(1, { error: 'Your refresh token was already used' }), 'auth');
  assert.equal(failureReason(1, { error: "You've hit your usage limit" }), 'usage_limit');
  assert.equal(failureReason(1, { error: 'unexpected status 429 Too Many Requests' }), 'usage_limit');
  assert.equal(failureReason(2, { error: null }), 'cli_exit');
  assert.equal(failureReason(70, null), 'cli_exit');
  assert.equal(failureReason(0, { error: 'stream closed' }), 'cli_error_result');
  assert.equal(failureReason(0, { error: null }), 'invalid_output');
});

test('usage is tokens only: the subscription reports no price', () => {
  assert.equal(usageFields(parseEvents(answered)), 'input_tokens=26848 output_tokens=274');
  assert.equal(usageFields(null), 'input_tokens=0 output_tokens=0');
  assert.equal(usageFields({ usage: { input_tokens: -1, output_tokens: 'x' } }), 'input_tokens=0 output_tokens=0');
});

test('real subprocess: `codex exec … --json -`, prompt on stdin, stderr never echoed', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'jobs-codex-cli-test-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'bin'); await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'codex'), `#!/bin/sh
echo "SECRET" >&2
printf '%s' "$*" > argv.txt
cat > stdin.txt
echo '{"type":"item.completed","item":{"type":"agent_message","text":"judged"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":3,"output_tokens":1}}'
`, { mode: 0o700 });
  const actual = await invokeCodex(['--model', 'gpt-6.3-astra'], { PATH: `${bin}:/bin:/usr/bin` }, cwd, { input: 'the prompt' });
  assert.equal(actual.code, 0);
  assert.equal(actual.result.completed, true);
  assert.equal(actual.result.text, 'judged');
  assert.equal(await fs.readFile(path.join(cwd, 'argv.txt'), 'utf8'), 'exec --model gpt-6.3-astra --json -');
  assert.equal(await fs.readFile(path.join(cwd, 'stdin.txt'), 'utf8'), 'the prompt');
});

test('a missing binary is a failed call, not a throw', async () => {
  const actual = await invokeCodex([], { PATH: '/nonexistent' }, os.tmpdir(), { input: 'x' });
  assert.equal(actual.code, 70);
  assert.equal(actual.result.completed, false);
  assert.equal(actual.result.allowanceExhausted, false);
});

test('only a clean failed CLI process with a terminal allowance event authorizes fallback', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'jobs-codex-allowance-test-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const cli = path.join(cwd, 'codex');
  const env = { PATH: cwd };
  const run = async (script, timeoutMs = 0) => {
    await fs.writeFile(cli, `#!${process.execPath}\n${script}\n`, { mode: 0o700 });
    return invokeCodex([], env, cwd, { timeoutMs });
  };
  const message = 'You’ve hit your usage limit. Try again at Jan 2nd, 2027 9:05 AM.';
  const failed = text => line({ type: 'turn.failed', error: { message: text } });
  const terminal = failed(message);
  const matchingError = line({ type: 'error', message });
  const clean = [
    line({ type: 'thread.started', thread_id: 't' }),
    line({ type: 'turn.started' }),
    matchingError,
    terminal,
  ].join('\n');
  const split = Buffer.from(clean).indexOf(Buffer.from('’')) + 1;
  const left = Buffer.from(clean).subarray(0, split).toString('base64');
  const right = Buffer.from(clean).subarray(split).toString('base64');
  const confirmed = await run(`
    process.exitCode = 1;
    process.stdout.write(Buffer.from('${left}', 'base64'));
    setTimeout(() => process.stdout.write(Buffer.from('${right}', 'base64')), 30);
  `);
  assert.equal(confirmed.result.allowanceExhausted, true);
  assert.equal(failureReason(confirmed.code, confirmed.result), 'usage_limit');

  const writeAndExit = (output, exitCode = 1) =>
    `process.stdout.write(${JSON.stringify(output)}); process.exitCode = ${exitCode};`;
  for (const [label, output, exitCode, reason] of [
    ['successful process', clean, 0, 'usage_limit'],
    ['retry only', matchingError, 1, 'cli_exit'],
    ['malformed JSONL', `bad json\n${terminal}`, 1, 'usage_limit'],
    ['completed turn', `${answered}\n${terminal}`, 1, 'usage_limit'],
    ['mixed errors', `${line({ type: 'error', message: '429 Too Many Requests' })}\n${terminal}`, 1, 'usage_limit'],
    ['unauthorized', failed('401 Unauthorized'), 1, 'auth'],
    ['rate limited', failed('429 Too Many Requests'), 1, 'usage_limit'],
    ['duplicate terminal event', `${terminal}\n${terminal}`, 1, 'usage_limit'],
    ['non-terminal failure event', `${terminal}\n${matchingError}`, 1, 'usage_limit'],
    ['unknown event', `${line({ type: 'unknown' })}\n${terminal}`, 1, 'usage_limit'],
    ['embedded match', failed(`request failed: ${message}`), 1, 'usage_limit'],
    ['suffixed match', failed(`${message}\n`), 1, 'usage_limit'],
  ]) {
    const actual = await run(writeAndExit(output, exitCode));
    assert.equal(actual.result.allowanceExhausted, false, label);
    assert.equal(failureReason(actual.code, actual.result), reason, label);
  }

  const timeout = await run(`
    process.on('SIGTERM', () => process.exit(1));
    process.stdout.write(${JSON.stringify(clean)});
    setInterval(() => {}, 100);
  `, 500);
  assert.equal(timeout.code, 1);
  assert.equal(timeout.result.allowanceExhausted, false);

  const oversized = await run(`
    process.stdout.write(Buffer.alloc(${MAX_OUTPUT_BYTES + 1}, 32));
    ${writeAndExit(terminal)}
  `);
  assert.equal(oversized.result, null);
});
