import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { createCoverage, createProfessionPacer, retryAfterMs } from "./profession-pacing.mjs";

const EPOCH = Date.parse("Mon, 14 Dec 2026 10:00:00 GMT");
const response = (status, headers = {}) => ({ status, headers, text: "listing" });

function setup(budgetMs) {
  const coverage = createCoverage();
  let time = 0;
  const pacer = createProfessionPacer(coverage, {
    now: () => time,
    wallNow: () => EPOCH + time,
    sleep: async (ms) => {
      await setImmediate();
      time += ms;
    },
    random: () => 0,
    budgetMs,
  });
  const starts = [];
  const request = (...responses) => async (url, admit) => {
    await admit();
    starts.push({ url, time });
    const result = responses.shift();
    if (result instanceof Error) throw result;
    assert.ok(result, "unexpected request");
    return result;
  };
  return { coverage, pacer, starts, request };
}

test("Retry-After accepts seconds and HTTP dates", () => {
  assert.equal(retryAfterMs("12", EPOCH), 12000);
  assert.equal(retryAfterMs("Mon, 14 Dec 2026 10:00:15 GMT", EPOCH), 15000);
  assert.equal(retryAfterMs("Monday, 14-Dec-26 10:00:15 GMT", EPOCH), 15000);
  assert.equal(retryAfterMs("Mon, 14 Dec 2026 09:59:59 GMT", EPOCH), 0);
  assert.equal(retryAfterMs("-2", EPOCH), null);
  assert.equal(retryAfterMs("invalid", EPOCH), null);
  assert.equal(retryAfterMs(undefined, EPOCH), null);
});

test("groups, later pages and redirects share spacing", async () => {
  const { pacer, coverage, starts, request } = setup();
  const redirected = async (url, admit) => {
    await request(response(302))(url, admit);
    return request(response(200))("redirect", admit);
  };
  await Promise.all([
    pacer.get("first", redirected),
    pacer.get("second", request(response(200))),
  ]);
  assert.equal(await pacer.get("next page", request(response(404))), null);
  assert.deepEqual(starts.map(({ time }) => time), [0, 1500, 3000, 4500]);
  assert.equal(coverage.requests, 4);
  assert.equal(coverage.retries, 0);
});

test("Retry-After delays another group and the retry", async () => {
  const { pacer, coverage, starts, request } = setup();
  // Wait for the first 429 to be processed before adding the other group.
  let retryQueued;
  const queued = new Promise((resolve) => { retryQueued = resolve; });
  let attempts = 0;
  const send = request(response(429, { "retry-after": "9" }), response(200));
  const first = pacer.get("first", (url, admit) => {
    if (++attempts === 2) retryQueued();
    return send(url, admit);
  });
  await queued;
  await Promise.all([first, pacer.get("second", request(response(200)))]);
  assert.deepEqual(starts.map(({ time }) => time), [0, 9000, 10500]);
  assert.equal(coverage.http429, 1);
  assert.equal(coverage.cooldownMs, 9000);
  assert.equal(coverage.retries, 1);
});

test("backs off on server errors and transport timeouts", async () => {
  const { pacer, coverage, starts, request } = setup();
  const timeout = Object.assign(new Error("hidden input"), { name: "TimeoutError" });
  await pacer.get("listing", request(response(500), timeout, response(200)));
  assert.deepEqual(starts.map(({ time }) => time), [0, 2000, 6000]);
  assert.equal(coverage.serverErrors, 1);
  assert.equal(coverage.timeouts, 1);
  assert.equal(coverage.retries, 2);
});

test("a permanent failure is URL-free and is never retried", async () => {
  const { pacer, coverage, request } = setup();
  await assert.rejects(pacer.get("https://example.test/hidden", request(response(403))), {
    message: "HTTP 403",
  });
  assert.equal(coverage.requests, 1);
  assert.equal(coverage.retries, 0);
});

test("stops scheduling after sustained throttling", async () => {
  const { pacer, coverage, request } = setup();
  const throttle = () => request(response(429), response(429), response(429));
  await assert.rejects(pacer.get("first", throttle()), /HTTP 429/);
  await assert.rejects(pacer.get("second", throttle()), /sustained HTTP 429/);
  await assert.rejects(pacer.get("third", request()), /sustained HTTP 429/);
  assert.equal(coverage.http429, 6);
  assert.equal(coverage.requests, 6);
});

test("a Retry-After beyond the deadline stops promptly", async () => {
  const { pacer, coverage, request } = setup(4500);
  await pacer.get("earlier page", request(response(200)));
  await assert.rejects(pacer.get("later page", request(response(429, { "retry-after": "60" }))), /budget exhausted/);
  assert.equal(coverage.requests, 2);
  assert.equal(coverage.retries, 0);
  assert.equal(pacer.durationMs(), 1500);
});
