# Collection diagnostics

The v2 refresh runner emits one `v2_run event=source_health` record per source after collection returns. The `slot` is the UTC refresh slot. Each record uses a fixed source name and aggregate values.

| Field | Meaning |
| --- | --- |
| `queries_scheduled`, `queries_attempted`, `queries_completed` | Collector work units scheduled, started, and returned without a reported failure. A work unit is a Profession query group, a NoFluff category, a LinkedIn query and time-window pair, or an Indeed query. |
| `queries_failed`, `queries_skipped`, `queries_truncated` | Attempted units with a final failure, omitted units, and reported results-page caps. A completed query can have a reported truncation. |
| `major` | `1` when more than 25% of scheduled units failed or were skipped, otherwise `0`. Check the query counts for evidence of coverage when `major=0`. |
| `rows` | Rows in the collector's output file. The Profession and NoFluff file reflects the collector's in-process filters. LinkedIn and Indeed counts come from their pre-filter files. |
| `requests`, `retries`, `http_429`, `http_5xx`, `timeouts`, `cooldown_ms` | Transport counters and cumulative cooldown, when reported by the collector. |
| `query_retries` | LinkedIn queries resumed after the first pass failed. |
| `duration_ms` | Source duration when available, calculated across the fetch child for LinkedIn and Indeed. |

A value of `unknown` indicates that the collector supplied no usable metric. A numeric zero indicates a reported zero or zero derived from available counts. For example, LinkedIn and Indeed do not expose HTTP status totals through their output files. JobSpy can fail to initialize before attempting a query, leaving coverage unquantified.

The runner also emits these events.

- `child_finished` includes the configured child name, exit code and elapsed duration. The shared Profession/NoFluff fetch duration is available here.
- `collection` includes the merged candidate count, elapsed time and collector outcome before evaluation and persistence.
- `evaluation` includes fresh candidates, missing ad text, unjudged candidates, and whether the Codex subscription reported confirmed allowance exhaustion. `allowance_unrecovered=1` means a confirmed exhaustion did not receive a successful fallback response. Generic rate-limit errors leave both exhaustion fields at zero.
- `finished` includes exit status, total elapsed time, collection status, KV publication status and delivery outcome. A publication state of `healing` or `started` at a failed exit identifies an incomplete KV attempt. Delivery uses `sent`, `failed`, `unconfirmed`, `disabled`, `skipped`, `error` or `unknown` as applicable.

Child stdout and stderr stay out of Azure logs. Collector documents and the dashboard run note still carry the existing details available through their normal paths. For an alert on Profession coverage, match `event=source_health source=Profession major=1` and group on `slot`.
