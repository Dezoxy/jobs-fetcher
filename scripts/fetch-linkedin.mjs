#!/usr/bin/env node
// Sessionless LinkedIn job collector — the replacement for the Playwright
// browse step (Phase 2b), retired 2026-08-29.
//
//   node scripts/fetch-linkedin.mjs [-o <out>]
//     out = .cache/browser-latest.json   (unchanged: the browse step's contract)
//
// WHY THIS EXISTS
// ---------------
// Until 2026-08-29 the LinkedIn channel was the only source that needed a
// session, and it cost the whole browser apparatus: a logged-in Chromium, a
// Playwright MCP server, a second `claude --print` invocation, the auth
// gate (exit 7) and the browser-degradation alert (exit 8). docs/refresh-
// task.md's rule — "No curl/wget/requests fallback for anything with a
// session — the LinkedIn alerts feed stays in the browser" — was written on
// 2026-07-28 and was correct then. It rests on a premise that no longer
// holds: LinkedIn serves the same ads unauthenticated through its guest
// endpoints.
//
//   /jobs-guest/jobs/api/seeMoreJobPostings/search   discovery (this file)
//   /jobs-guest/jobs/api/jobPosting/<id>             detail (not used here)
//
// Probed 2026-08-29 from the homelab egress: no cookie, no Authorization,
// not even a User-Agent required; 14 sequential requests returned 200 with
// no 429. Each card carries id, title, company, location and datetime as
// structured markup.
//
// THE TITLE IS THE POINT, NOT THE SAVED CHROMIUM
// ----------------------------------------------
// scripts/filter-browser.mjs documents a nine-day outage (2026-08-12 to
// 08-21) in which rows arrived carrying only id/url/text. judgeLinkedIn("")
// returns "keep" for every row, so both vetoes went quiet while the ledger
// kept working — indistinguishable from a clean feed — and 21 of 41 rows
// that should have been dropped reached the merge agent.
//
// That failure is structural to an LLM reading a rendered card: the title is
// whatever the agent chose to extract. Here it comes from the card's own
// <h3 class="base-search-card__title">. The bug class is gone, not merely
// less likely — which is why `titled` should equal `kept` on every run now.
//
// KEYWORDS ARE MEASURED, NOT GUESSED
// ----------------------------------
// Derived 2026-08-29 from 548 LinkedIn rows and the 505 "Nem érdekel"
// verdicts in the dashboard tracker. The ignore base rate is 92%, so a
// keyword only earns its place by beating that, or by covering rows that
// survived triage. Findings that shaped the list below:
//
//   - Bare "engineer" is unusable: page 1 returns Hardware Engineer,
//     Mechanical Engineer, EPLAN, Verification Engineer. It is refined into
//     an OR group instead.
//   - NOT is silently ignored by the endpoint. "engineer NOT (sales OR
//     analyst)" returned *more* mechanical-engineering rows, not fewer, so
//     exclusion has to happen downstream in vetoes.mjs — never in the query.
//   - OR groups and quoted phrases both work, and match Hungarian titles
//     too ("Platformmérnök" came back for `platform engineer`).
//   - security is dropped: 49 rows, 100% ignored, 0 survivors — despite
//     Security sitting in PRIORITY_CATEGORIES (public/app.js) and the
//     "security/IAM gap" direction in fetch-sources.mjs. The strategy and
//     the revealed preference disagree; until that is resolved, the query
//     is off. `iam` never matched a single row and is gone with it.
//   - consultant / analyst / sap / administrator / system engineer:
//     195 rows, 0 survivors between them. Never queried.
export const LINKEDIN_QUERIES = [
  "(devops OR platform OR cloud OR infrastructure) engineer",
  // ONE bare query for the whole architect family, 2026-09-11. It replaces the
  // six quoted phrases (solution / cloud / enterprise / system architect from
  // 2026-09-01, platform / technical architect from 09-02) because their
  // premise no longer holds: the guest endpoint ignores the quotes. Measured
  // 2026-09-11 in the 24h window, quoted and unquoted "solution architect"
  // shared 95 of 100 ids; "solution", "system" and "technical architect"
  // overlapped 81-85 ids pairwise and all three capped at 100 around the same
  // 9 architect titles. The rest was body-text noise (Senior Software Engineer,
  // Senior Cisco Network Engineer, SAP FI Consultant). Splitting further
  // cannot help when every phrase returns the same pool.
  //
  // Historical 2026-09-11 ranking/window measurements:
  // Title matches rank first: bare `architect` over 24h put its architect
  // titles at positions 0-8 of 100, and the one tail hit, at 87, was a
  // building-design role. Over 24h it found every architect title the six
  // phrases had found; over 12h it returns ~55 rows, under the ceiling. It
  // still covers the two misses that motivated the 09-02 phrases, "IT
  // infrastruktúra platform architect" (MBH) and "HCI AI & Automation
  // Technical Architect" (Stefanini).
  "architect",
  "devops",
  "(ai OR genai OR llm) engineer",
  // Bare "azure" and "aws" behaved exactly like bare "engineer": they are
  // technology mentions in the body, not role names, so they capped at 100
  // in BOTH windows while scoring 89-90% noise with one survivor each.
  // Qualified the same way, this single query replaces both and returns
  // only role matches (it also catches Hungarian titles: "Platformmérnök
  // (Azure)", "Infrastruktúra-mérnök (Azure)").
  "(azure OR aws OR gcp) (engineer OR architect OR devops)",
  // Deliberate blind-spot probe, not a measured winner. SRE scored 0
  // survivors out of 10 rows — but every historical row came in through
  // the old alerts, so "never kept" and "never shown" are indistinguishable
  // in that data. This query is how we find out which one it was. Drop it
  // if it is still contributing nothing in a month.
  "(site reliability OR sre)",
];

// Daily discovery covers 26 hours: a 24-hour interval plus two hours of
// overlap for normal startup/collection delays. This does not recover a
// wholly missed day. Existing ads are checked by check-liveness.mjs.
//
// The previous 12-hour window reduced query caps, but would leave half a day
// unseen at daily cadence. LinkedIn's 100-result ceiling and ignored quotes
// remain provider limits; retain cap/paging detection and exit 5 rather than
// claiming complete coverage. Broad queries capped at 24h in September.
export const LOOKBACK_HOURS = 26;
const TIME_WINDOWS = [`r${LOOKBACK_HOURS * 3600}`];
const LOCATION = "Budapest, Hungary";

// 10 cards/page; start=100 returns 0, so 100 is the endpoint's hard ceiling
// per query — the same shape as Profession's 15-item RSS cap, and the same
// mitigation: many narrow queries rather than one broad one. A cap that cut
// off title matches is a genuine defect (see TIME_WINDOWS) and exits non-zero
// while preserving collected rows; one that cut off only the body-text tail
// does not (see titleMatcher).
const PAGE_SIZE = 10;
const MAX_START = 90;
// A capped query whose last title match sits before this position lost only its
// tail (see titleMatcher): the last three pages held no ad the query names.
const TAIL_START = MAX_START + PAGE_SIZE - 3 * PAGE_SIZE;
// Pacing and 429 handling. On 2026-11-25 three of six queries still failed with
// HTTP 429 after 4.8 s and 9.6 s waits from Azure's egress, so pages are spaced
// further apart, a page retries with exponential backoff (or the server's
// Retry-After), and a query that still fails is resumed once, from the page it
// stopped at, after a cooldown. Worst case adds about ten minutes to a run.
const DELAY_MS = 2500;          // between pages, plus jitter
const QUERY_DELAY_MS = 5000;    // between queries
const MAX_RETRIES = 4;          // attempts per page
const BACKOFF_MS = 5000;        // 5, 10, 20 s (+ jitter) unless Retry-After says otherwise
const MAX_BACKOFF_MS = 60_000;
const COOLDOWN_MS = 90_000;     // before the one resume pass over failed queries
// Hard ceiling for the whole collection. The Container Apps job has a 50-minute
// replica timeout shared with the Codex judge (10-minute batches), and every
// query failing every retry would otherwise spend about 30 minutes waiting.
// A page in flight when the budget runs out still finishes its retries (at most
// about 3 minutes), so the step ends within roughly 15 minutes.
const BUDGET_MS = 12 * 60_000;

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = path.join(ROOT, ".cache");
const BASE = "https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const decode = (s) => s
  .replace(/<[^>]+>/g, "")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\s+/g, " ").trim();

const field = (card, re) => { const m = card.match(re); return m ? decode(m[1]) : ""; };

// One <li> per card. Splitting on <li> is safe here because the guest
// endpoint returns a bare card list, not a full page.
export function parseCards(html) {
  return html.split("<li>").slice(1).map((c) => ({
    jobId: field(c, /data-entity-urn="urn:li:jobPosting:(\d+)"/),
    title: field(c, /base-search-card__title"[^>]*>([\s\S]*?)<\/h3>/),
    company: field(c, /base-search-card__subtitle"[^>]*>([\s\S]*?)<\/h4>/),
    location: field(c, /job-search-card__location"[^>]*>([\s\S]*?)<\/span>/),
    posted: field(c, /datetime="([^"]+)"/),
  })).filter((r) => r.jobId && r.title);
}

const jitter = (ms, random = Math.random) => ms + Math.floor(random() * 1000);

/**
 * Does a card's title name what the query asks for? Parenthesised OR groups are
 * alternatives, everything else must be present, and a term must start a word.
 *
 * The endpoint ranks title matches first and fills the rest of the 100 with ads
 * that only mention the term in their body. Measured 2026-09-11 (`architect`:
 * title matches at positions 0-8 of 100) and again 2026-12-04 (8 title matches,
 * all within positions 0-17 of 94; `devops`: positions 0-6 of the first 20).
 * So the position of the last title match says what a cap cut off: body-text
 * padding when the matches ended long before the ceiling, wanted ads when they
 * ran up to it. A Hungarian title the endpoint matched semantically
 * ("Platformmérnök") does not count here, which errs towards the padding
 * reading; a query with no title match at all stays a full cap for that reason.
 */
export function titleMatcher(q) {
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const factors = [...q.matchAll(/\(([^)]*)\)|(\S+)/g)]
    .map((m) => (m[1] ?? m[2]).split(/\s+OR\s+/).map((s) => s.trim()).filter(Boolean))
    .filter((alternatives) => alternatives.length)
    .map((alternatives) => new RegExp(`(?<!\\p{L})(?:${alternatives.map(escape).join("|")})`, "iu"));
  return (title) => factors.length > 0 && factors.every((re) => re.test(title ?? ""));
}

/** Wait before retry `attempt` (1-based): Retry-After seconds if given, else exponential. */
export function backoffMs(attempt, retryAfter, random = Math.random) {
  const seconds = Number(retryAfter);
  if (retryAfter != null && retryAfter !== "" && Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_BACKOFF_MS);
  }
  return jitter(Math.min(BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS), random);
}

/**
 * GET with retries for the failures a pause can fix: 429, 5xx and network
 * errors. Any other status fails at once. Returns the body of a 200.
 */
export async function fetchWithRetry(url, { fetchImpl = fetch, pause = sleep, random = Math.random,
  onRetry = (why, ms) => console.error(`  .. ${why}, retrying in ${Math.round(ms / 1000)} s`) } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res = null, error = null;
    try {
      res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
      if (res.status === 200) return await res.text();
    } catch (e) {
      error = e;
    }
    const retryable = !res || res.status === 429 || res.status >= 500;
    if (!retryable || attempt === MAX_RETRIES) throw error ?? new Error(`HTTP ${res.status}`);
    const ms = backoffMs(attempt, res?.headers?.get("retry-after"), random);
    onRetry(res ? `HTTP ${res.status}` : error.message, ms);
    await pause(ms);
  }
}

async function getPage(keywords, window, start) {
  const url = `${BASE}?keywords=${encodeURIComponent(keywords)}` +
    `&location=${encodeURIComponent(LOCATION)}&f_TPR=${window}&start=${start}`;
  return parseCards(await fetchWithRetry(url));
}

export async function collectLinkedIn({ queries = LINKEDIN_QUERIES, fetchPage = getPage,
  pause = sleep, now = () => new Date() } = {}) {
  const rows = new Map();   // jobId -> row, deduped across queries and windows
  const perQuery = [];
  const failures = [];
  // A capped query is a query that silently dropped results. Never let that
  // pass as "covered everything" — it is reported per query and in the file.
  const truncated = [];

  // One entry per query and window. `next` is the first page not yet fetched,
  // so the resume pass continues where a failure stopped the query.
  // `ids` holds the distinct ids THIS query returned. `fresh` cannot stand in for
  // it: it also excludes ids an earlier query already collected, so a query
  // overlapping a previous one looks like page 1 repeating when it is not. On
  // 2026-09-11 "system architect" and "technical architect" each paged through
  // 100 distinct ids, showed fresh=5 and fresh=3, and were reported PAGING BROKEN.
  const entries = [];
  const startedAt = now().getTime();
  const overBudget = () => now().getTime() - startedAt > BUDGET_MS;
  const runQuery = async (entry) => {
    try {
      for (let start = entry.next; start <= MAX_START; start += PAGE_SIZE) {
        if (overBudget()) throw new Error(`time budget of ${BUDGET_MS / 60_000} min exhausted`);
        const cards = await fetchPage(entry.q, entry.window, start);
        entry.next = start + PAGE_SIZE;
        if (cards.length === 0) return;            // exhausted this query
        entry.got += cards.length;
        if (start === MAX_START && cards.length === PAGE_SIZE) entry.hitCeiling = true;
        for (const [i, c] of cards.entries()) {
          entry.ids.add(c.jobId);
          if (entry.matches(c.title)) entry.lastMatch = start + i;
          if (rows.has(c.jobId)) continue;
          entry.fresh++;
          rows.set(c.jobId, {
            id: `li-${c.jobId}`,
            url: `https://www.linkedin.com/jobs/view/${c.jobId}/`,
            // The role line ONLY — no company, no location, no "Promoted".
            // docs/refresh-task.md's Output block requires exactly this, and
            // vetoes.mjs is calibrated on 764 hand-judged titles.
            title: c.title,
            text: [c.title, c.company, c.location, c.posted].filter(Boolean).join(" · "),
            company: c.company || null,
            location: c.location || null,
            postedAt: c.posted || null,
          });
        }
        if (cards.length < PAGE_SIZE) return;      // last page
        await pause(jitter(DELAY_MS));
      }
    } catch (e) {
      entry.error = e.message;
    }
  };

  for (const q of queries) {
    for (const window of TIME_WINDOWS) {
      const entry = { q, window, next: 0, got: 0, fresh: 0, hitCeiling: false, ids: new Set(), error: null,
        matches: titleMatcher(q), lastMatch: -1 };
      entries.push(entry);
      await runQuery(entry);
      await pause(jitter(QUERY_DELAY_MS));
    }
  }

  // A rate limit that outlasted the per-page backoff usually clears within a
  // minute or two: resume each failed query once, from the page it stopped at.
  const failedFirstPass = entries.filter((e) => e.error);
  if (failedFirstPass.length && !overBudget()) {
    console.error(`  .. ${failedFirstPass.length} quer${failedFirstPass.length === 1 ? "y" : "ies"} failed; ` +
      `resuming after ${COOLDOWN_MS / 1000} s`);
    await pause(COOLDOWN_MS);
    for (const entry of failedFirstPass) {
      entry.error = null;
      entry.resumed = true;
      await runQuery(entry);
      await pause(jitter(QUERY_DELAY_MS));
    }
  }

  for (const { q, window, got, fresh, hitCeiling, ids, error, resumed, lastMatch } of entries) {
    if (error) failures.push(`${q} [${window}]: ${error}`);
    // A cap is severe when it cut off ads the query names: the discovery pass is
    // the only search pass, so such an ad is dropped here (LinkedIn's alert
    // e-mails, ADR 6, are the one other way in). Until 2026-12-04 every cap
    // counted as that, and the alert fired on most busy weekdays (11-26, 11-27,
    // 12-03, 12-04) for `architect`, whose title matches end near position 20.
    // A cap whose last title match sits before TAIL_START lost body-text padding
    // only: it is recorded per query (`tailOnly`) and is not a coverage failure.
    // A severe ceiling hit has two very different causes and they need different
    // fixes, so name which one this is instead of making a human diff the log.
    //
    // If `start=` were ever ignored, every page would return page 1 again: the
    // loop never sees a short page, runs to MAX_START, and reports got=100 with
    // at most 10 distinct ids (`ids`, not fresh; see above). A genuine cap
    // looks nothing like that: it accumulates distinct ids the whole way down.
    // This is the check the retired browse step needed a
    // row-count threshold to approximate, and it is exact rather than
    // statistical, which is why refresh-run.sh's JOBS_REFRESH_BROWSE_MIN_ROWS
    // no longer has to carry it (see the note there).
    const paging = ids.size <= PAGE_SIZE && got >= MAX_START + PAGE_SIZE;
    const tailOnly = hitCeiling && !paging && lastMatch >= 0 && lastMatch < TAIL_START;
    if (hitCeiling && !tailOnly) truncated.push({ q, window, paging });
    perQuery.push({ q, window, got, fresh, hitCeiling, ...(tailOnly ? { tailOnly: true } : {}),
      ...(resumed ? { resumed: true } : {}) });
  }

  const allFailed = failures.length === queries.length * TIME_WINDOWS.length;
  const auth = rows.size === 0 || allFailed
    ? { linkedin: { state: "undetermined", reason: failures.length
        ? `guest search coverage degraded: ${failures[0]}`
        : "guest search returned zero rows across all queries" } }
    : { linkedin: { state: "ok" } };
  return { document: {
    collectedAt: now().toISOString(),
    lookbackHours: LOOKBACK_HOURS,
    auth,
    linkedinAlerts: [...rows.values()],
    queries: perQuery,
    truncatedQueries: truncated,
    queryFailures: failures,
  }, exitCode: allFailed ? 4 : truncated.length || failures.length ? 5 : 0 };
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && argv[0] === '--help') {
    console.log('fetch-linkedin.mjs [-o FILE] — daily discovery, 26-hour lookback; exits 4 on total failure, 5 on partial coverage or a cap that cut off title matches');
    return 0;
  }
  if (argv.length && (argv.length !== 2 || argv[0] !== '-o' || !argv[1])) throw new Error('Expected -o FILE or --help');
  const out = argv[1] ?? path.join(CACHE, 'browser-latest.json');
  const { document, exitCode } = await collectLinkedIn();
  const { linkedinAlerts, auth, queries: perQuery, truncatedQueries: truncated, queryFailures: failures } = document;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(document, null, 2) + "\n");
  console.log(
    `fetch-linkedin: queries=${LINKEDIN_QUERIES.length}x${TIME_WINDOWS.length} ` +
    `rows=${linkedinAlerts.length} lookback_hours=${LOOKBACK_HOURS} state=${auth.linkedin.state}` +
    (truncated.length ? ` truncated=${truncated.length}` : "") +
    (perQuery.some((query) => query.tailOnly) ? ` tail_capped=${perQuery.filter((query) => query.tailOnly).length}` : "") +
    (failures.length ? ` failed=${failures.length}` : ""));
  for (const { q, window, got, fresh, hitCeiling, tailOnly } of perQuery) {
    console.log(`  ${String(got).padStart(3)} seen ${String(fresh).padStart(3)} new  ` +
      `[${window}] ${q}${tailOnly ? "  <-- capped, tail only" : hitCeiling ? "  <-- CAPPED" : ""}`);
  }
  for (const t of truncated) {
    if (t.paging) {
      console.error(
        `  !! PAGING BROKEN: ${t.q} [${t.window}] — ran to ${MAX_START + PAGE_SIZE} ` +
        `results but almost none were new, which is what page 1 repeating looks ` +
        `like. The start= parameter is being ignored; this run collected roughly ` +
        `one page per query.`);
    } else {
      console.error(
        `  !! capped at ${MAX_START + PAGE_SIZE}: ${t.q} [${t.window}] — ads ` +
        `published inside the window were dropped and nothing downstream will ` +
        `ever see them. Narrow this query. Splitting it alone may not help: the ` +
        `endpoint ignores quotes (see the notes on LINKEDIN_QUERIES and TIME_WINDOWS).`);
    }
  }
  for (const f of failures) console.error(`  !! ${f}`);

  // Partial query failures remain usable but now trigger the same degraded
  // collection alert as caps, even when the surviving row count exceeds 15.
  return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(`fetch-linkedin: ${error.message}`); process.exitCode = 4;
  });
}
