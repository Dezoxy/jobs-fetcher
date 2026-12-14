// The same developer prompt, delimited input and strict schema as the Codex call.
// No tools, redirects or retries. Never propagate response bodies or provider errors.
const ENDPOINT = 'https://api.openai.com/v1/chat/completions';

export async function requestStructured({ key, body, timeoutMs, fetchImpl = globalThis.fetch }) {
  const response = await fetchImpl(ENDPOINT, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body,
  });
  if (response.status !== 200) return null;
  const { choices } = await response.json();
  if (!Array.isArray(choices) || choices.length !== 1) return null;
  const [{ finish_reason: finish, message }] = choices;
  if (finish !== 'stop' || message?.refusal || typeof message?.content !== 'string') return null;
  const parsed = JSON.parse(message.content);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

export function structuredBody({ event, systemPrompt, input, schema, model, effort }) {
  if (model !== 'gpt-6.3-astra' || effort !== 'medium') return null;
  const maxTokens = event === 'judge' ? 32768 : 8192;
  const body = JSON.stringify({
    model, reasoning_effort: effort, store: false, service_tier: 'default',
    messages: [{ role: 'developer', content: systemPrompt }, { role: 'user', content: input }],
    response_format: { type: 'json_schema', json_schema: { name: event, strict: true, schema } },
    max_completion_tokens: maxTokens,
  });
  // Include schema and framing. Long-context Astra cache writes cost $20/M at
  // the default 30-minute retention, and output costs $60/M. Allow one input
  // token per UTF-8 byte and round up.
  const bytes = Buffer.byteLength(body);
  if (bytes > 400000) return null;
  const inputTokens = bytes + 2048;
  const cents = Math.ceil((20 * inputTokens + 60 * maxTokens) / 10_000);
  return { body, cents };
}

const MONTHLY_CENTS = 10_000;

// These markers survive a failed refresh and are included in the tracker backup.
// The key deliberately excludes the attempt month: retrying the same scheduled
// batch in a later month cannot pay twice. Only a returned insert authorizes I/O.
const CLAIM = `
  INSERT INTO meta (key, value)
  SELECT ?, ?
  WHERE (SELECT COALESCE(SUM(json_extract(value, '$.cents')), 0)
         FROM meta WHERE key GLOB 'jobs-api:*' AND json_extract(value, '$.month') = ?) + ? <= ?
  ON CONFLICT(key) DO NOTHING RETURNING key`;

export function createFallback({ cf, slot, env, log = console.log, fetchImpl, clock = () => new Date() }) {
  if (!cf || !slot || !env.OPENAI_API_KEY?.trim()) return undefined;
  return async call => {
    const { event, batch, timeoutMs } = call;
    if (event !== 'judge' || env.JOBS_JUDGE_API_FALLBACK_ENABLED !== 'true' ||
        !Number.isSafeInteger(batch) || batch < 1) return null;
    const request = structuredBody(call);
    if (!request) {
      log(`${event} event=api_skipped reason=unreviewed_settings_or_size`);
      return null;
    }
    const { body, cents } = request;
    const month = clock().toISOString().slice(0, 7);
    const key = `jobs-api:${slot}:${event}:${batch}`;
    const rows = await cf.query('tracker', CLAIM,
      [key, JSON.stringify({ month, cents }), month, cents, MONTHLY_CENTS]);
    if (rows.length !== 1 || rows[0].key !== key || clock().toISOString().slice(0, 7) !== month) {
      log(`${event} event=api_skipped reason=reservation_unavailable`);
      return null;
    }
    log(`${event} event=api_reserved batch=${batch} month=${month} cents=${cents}`);
    const payload = await requestStructured({ key: env.OPENAI_API_KEY, body, timeoutMs, fetchImpl });
    log(`${event} event=${payload ? 'api_response' : 'api_failure'} batch=${batch}`);
    return payload;
  };
}
