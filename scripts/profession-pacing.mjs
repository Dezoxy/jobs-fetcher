export const PROFESSION_GROUPS = 2;

const SPACING_MS = 1500;
const BUDGET_MS = 8 * 60 * 1000;
const MAX_RETRIES = 2;
const MAX_CONSECUTIVE_429 = 6;
const MAX_BACKOFF_MS = 15000;

export function createCoverage() {
  return {
    units: 0, failed: 0, skipped: 0, requests: 0, retries: 0, http429: 0,
    serverErrors: 0, timeouts: 0, cooldownMs: 0, durationMs: 0,
  };
}

export function recordStatus(coverage, status) {
  if (status === 429) coverage.http429++;
  if (status >= 500 && status <= 599) coverage.serverErrors++;
}

export function transportError(error, coverage) {
  if (error.name === "TimeoutError" || error.code === "ETIMEDOUT") {
    coverage.timeouts++;
    return new Error("request timed out");
  }
  const code = /^[A-Z0-9_]+$/.test(error.code ?? "") ? ` (${error.code})` : "";
  return new Error(`request failed${code}`);
}

export function retryAfterMs(value, now) {
  if (typeof value !== "string") return null;
  const header = value.trim();
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  if (!/^[A-Za-z]{3,9}, |^[A-Za-z]{3} [A-Za-z]{3} /.test(header)) return null;
  const parsed = Date.parse(header);
  return Number.isNaN(parsed) ? null : Math.max(0, parsed - now);
}

export function createProfessionPacer(coverage, {
  now = () => performance.now(),
  wallNow = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
  budgetMs = BUDGET_MS,
} = {}) {
  const started = now();
  const deadline = started + budgetMs;
  let nextStart = started;
  let cooldownStarted = started;
  let cooldownUntil = started;
  let consecutive429 = 0;
  let stopReason;
  let queue = Promise.resolve();

  function stop(reason) {
    stopReason ??= reason;
    return new Error(stopReason);
  }

  // Serialize access to the clock. Requests themselves may overlap.
  function admit(earliest, isRetry) {
    const turn = queue.then(async () => {
      while (true) {
        if (stopReason) throw stop(stopReason);
        const current = now();
        const ready = Math.max(nextStart, cooldownUntil, earliest);
        if (current >= deadline || ready >= deadline) {
          throw stop("Profession request budget exhausted");
        }
        if (ready <= current) {
          nextStart = current + SPACING_MS;
          coverage.requests++;
          if (isRetry) coverage.retries++;
          return Math.max(1, Math.floor(deadline - current));
        }
        await sleep(ready - current);
        coverage.cooldownMs += Math.max(0, Math.min(now(), cooldownUntil) - Math.max(current, cooldownStarted));
      }
    });
    queue = turn.catch(() => {});
    return turn;
  }

  async function get(url, request) {
    let earliest = started;
    for (let attempt = 0; ; attempt++) {
      const backoff = Math.min(MAX_BACKOFF_MS, 2000 * 2 ** attempt + Math.floor(random() * 1000));
      let retry = attempt > 0;
      let response;
      let error;
      try {
        response = await request(url, async () => {
          const remainingMs = await admit(earliest, retry);
          retry = false; // Redirects share the same pacing as page requests.
          return remainingMs;
        });
      } catch (failure) {
        if (stopReason && failure.message === stopReason) throw failure;
        error = transportError(failure, coverage);
      }

      if (response) {
        const { status, headers, text } = response;
        recordStatus(coverage, status);
        if (status === 404 || (status >= 200 && status <= 299)) {
          consecutive429 = 0;
          return status === 404 ? null : text;
        }
        error = new Error(`HTTP ${status}`);
        if (status !== 429 && (status < 500 || status > 599)) throw error;

        const retryAfter = retryAfterMs(headers["retry-after"], wallNow());
        if (status === 429 || retryAfter !== null) {
          const current = now();
          if (cooldownUntil <= current) cooldownStarted = current;
          cooldownUntil = Math.max(cooldownUntil, current + Math.max(backoff, retryAfter ?? 0));
        }
        if (status === 429 && ++consecutive429 >= MAX_CONSECUTIVE_429) {
          throw stop("Profession stopped after sustained HTTP 429 responses");
        }
      }
      if (attempt === MAX_RETRIES) throw error;
      earliest = now() + backoff;
    }
  }

  return { get, stopped: () => stopReason, durationMs: () => Math.round(now() - started) };
}
