# 10. Judge with Codex on the ChatGPT subscription login

Date: 2026-12-03

## Status

Accepted

Amends [4. Judge with a tool-less JSON-schema Claude call, merge in code](0004-tool-less-json-schema-judge.md):
the judge contract stays, the model, CLI and authentication change.

## Context

The owner moved from Claude to Codex. The judge and the run summary were one
`claude --print` call each, on a Claude subscription token, with an optional
Claude API fallback through workload identity federation.

Codex differs in the one place that matters for a scheduled job. Claude Code
had a long-lived, read-only OAuth token that fitted an environment variable.
Codex's ChatGPT login is a file, `auth.json`, which the CLI rewrites whenever
it refreshes its tokens. A copy that is never written back stops working, and
two copies of one login invalidate each other.

## Decision drivers

- Keep ADR 4's contract: no tools, a JSON schema, ad text as data on stdin,
  every verdict validated in code.
- No pay-per-token billing; the subscription pays.
- No stored API key, as before.
- No new Azure resource for a few kilobytes of state.

## Considered options

1. `codex exec` on the subscription login, kept in Key Vault and written back.
2. The same, plus an OpenAI API fallback through workload identity federation.
3. API only.
4. The login on an Azure Files share mounted as `CODEX_HOME`.

## Decision

Option 1.

- `scripts/v2/judge.mjs` runs one `codex exec` per batch: read-only sandbox, no
  user config or rules, an ephemeral session, web search off, and every feature
  that lets the agent act disabled by name (`DISABLED_FEATURES`). The prompt is
  the developer message, the schema goes in a file (`--output-schema`), and
  the candidates stay on stdin. `scripts/codex-cli.mjs` reduces the JSONL
  event stream to one result.
- The model is `gpt-6.3-astra` (`JOBS_REFRESH_MODEL`), at medium effort for judging and summaries.
- The login is the vault secret `jobs-codex-auth`. `scripts/codex-auth.mjs`
  restores it into a private per-run `CODEX_HOME` and stores a changed file
  back as a new version, only if the vault still holds the version the run
  started from. The runner identity gets Key Vault Secrets Officer on that one
  secret.
- There is no fallback. The Claude CLI, the federation code and their
  Terraform gates are removed. Terraform now rejects `OPENAI_API_KEY`,
  `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN` in `secret_names`.

Option 2 was rejected for now: it brings back a second billing path and the
federation setup for a job whose failure costs one day of unjudged candidates.
Option 3 gives up the subscription. Option 4 needs a storage account key, which
the stack has avoided so far.

## Consequences

- The vault now holds a credential for the whole ChatGPT account, not a token
  limited to model calls, and the runner can write it (threat model T-14).
- When the login expires or a refresh is lost, the judge fails with
  `reason=auth` and stays failed until the owner logs in again
  ([Codex login](../../azure-migration.md#codex-login)). Runs finish degraded
  (exit 8), the failure alert fires, and unjudged candidates are retried.
- A run killed after the CLI refreshed the login, and before the store, loses
  that refresh. Accepted: refreshes are rare and a run rarely hits its timeout.
- An unknown `--disable` name is a hard error in the CLI, so a renamed feature
  fails every call. CI checks the names against the pinned CLI in the image.
- The run log reports tokens only; the subscription reports no cost.
- The runner's child processes no longer receive the managed-identity endpoint,
  which only the federation exchange needed.
- This change is not image-only, so `azure_release_guard.py` refuses the
  automatic deploy. Seed the login, then apply the plan by hand once.
- Ad text, the owner profile, target roles and salary benchmarks are now
  processed by OpenAI under the ChatGPT terms instead of Anthropic's.
