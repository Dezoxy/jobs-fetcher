# Azure migration and recovery

Owner: Toom. Prepared and cut over 2026-10-09. Azure owns production refreshes;
the homelab timer is disabled. See the [cutover record](azure-cutover-2026-10-09.md).
The [migration plan](azure-migration-plan.md) records scope, cost and measured
memory evidence. This runbook describes the implemented operator commands.
Use the [collection diagnostics](collection-diagnostics.md) to distinguish source coverage, evaluation, publication and delivery outcomes.
Nothing here authorizes billed-resource creation, secret copying or cutover.

> **v1 retired on 2026-11-25 (cutover step 4).** The refresh now runs the v2 runner on D1 ([architecture v2](architecture-v2.md)). Sections below that describe the Blob state machine, git publishing, `seed`/`export`/`reconcile`, `refresh-run.sh`, `claude-merge.mjs` or the dashboard deploy key are historical; that code is gone from `main` and only `refresh` and `backup` remain. The v1 state account `sttoomjobsweu` (container `jobs-state`) was deleted the same day after a private, checksummed archive of its 33 current blobs.

## Prepared application

[Dockerfile](../Dockerfile) builds a non-root Linux/amd64 image through
[`scripts/build-image.sh`](../scripts/build-image.sh). Tool pins live in
[`runtime/versions.env`](../runtime/versions.env); Azure SDK dependencies are
exact versions in package.json/package-lock.json. The judge runs the pinned
Codex CLI on the ChatGPT subscription login: `gpt-6.3-astra` at medium effort.

Both Azure jobs take their model and effort from [main.tf](../infra/azure/main.tf).
The tracked settings override private `app_env` entries, including the optional
`JOBS_REFRESH_JUDGE_EFFORT` when supplied. Use the
[operator plan procedure](azure-image-deployment.md) for a model change.
The automatic deployment guard accepts only image changes.

The [cloud runner](../scripts/cloud-run.mjs) clones dashboard main into a private
session and verifies every executable script, package manifest and refresh
instruction against the image. Data-only commits can advance independently;
code changes require a matching reviewed release. GitHub host keys are pinned.
Only judge-profile.md, target-roles.md and salary-benchmarks.md are exported from employee-cv;
its temporary Git object store is removed before the merge starts.

The existing refresh script performs collection/merge/validation with its own
publication and notification disabled. The parent checkpoints `ready`, commits
only the two data files, checkpoints the Git bundle as `committed`, and confirms
remote acceptance before checkpointing `published`. The prepared Telegram
message is one bounded message from the existing formatter. `sending` is saved
before the API request; a confirmed message ID leads to `completed`. Uncertainty
blocks automatic resend. Completed UTC slots suppress duplicate execution.
An exit 8 still preserves the successful publication and emits a degraded-source
alert. Git acceptance does not prove Cloudflare deployment.

Cloud state (`scripts/cloud-state.mjs`, removed) used a renewable 60-second Blob lease,
immutable checksum-verified JSON bundles, an ETag-conditional manifest update,
and an explicit four-file allowlist plus pending commit/delivery metadata.
Missing/corrupt state fails closed. Bundles are bounded to 32 MiB. A watchdog
kills child process groups on lease loss or the 35-minute active-work deadline.
The platform allows 50 minutes including lease wait and finalization, with no
platform retries. Ordinary refreshes retain the current/previous bundle and
prune other bundles older than seven days under the lease.

The refresh subprocess excludes the deploy key, the vault and managed identity
access. The Codex subprocess receives only its login directory. This is
environment hygiene, not a separate operating-system security boundary: the
parent, the collectors and the judge run as the same container user.

## Codex login

The judge runs `codex exec` on the owner's ChatGPT subscription
([ADR 10](architecture/decisions/0010-codex-judge-on-subscription-login.md)).
Codex has no long-lived subscription token: the login is a file, `auth.json`,
which the CLI rewrites whenever it refreshes its tokens. The refresh job keeps it
as one Key Vault secret, `jobs-codex-auth` (`codex_auth_secret_name`):

1. `cloud-run.mjs` reads the secret with the runner identity and writes it into
   a private per-run `CODEX_HOME`.
2. The judge's `codex` process receives `PATH`, `HOME`, `LANG` and `CODEX_HOME`
   and nothing else. No API key can reach it, so a call cannot move to paid API
   billing. Terraform also rejects `OPENAI_API_KEY`, `CODEX_API_KEY` and
   `CODEX_ACCESS_TOKEN` in `secret_names`.
3. After the run, a changed `auth.json` is stored back as a new secret version,
   but only when the vault still holds the version the run started from.

Authentication failures never use the API. When the login stops working the judge logs
`reason=auth`, the run finishes degraded (exit 8), the new candidates wait for
the next run and the failure alert fires. `codex_login event=stored` marks a
refresh that was saved. `reason=codex_login_not_stored` means a refreshed login
was lost, and the next run will most likely need a new one. Judge lines record
model, exit and input/output tokens; the subscription reports no cost.

This login is a credential for the whole ChatGPT account, not only for model
calls. It belongs to this job alone: never put the `auth.json` of another
machine or job in the vault, because whichever copy refreshes first invalidates
the other.

### Seed or replace the login

On a trusted machine, with a login nothing else uses:

```bash
export CODEX_HOME="$(mktemp -d)"
codex login --device-auth -c cli_auth_credentials_store=file
az keyvault secret set --vault-name JOBS_VAULT --name jobs-codex-auth \
  --file "$CODEX_HOME/auth.json" --content-type application/json --output none
rm -rf "$CODEX_HOME"; unset CODEX_HOME
```

Do this before `jobs_enabled`, and again whenever a run reports `reason=auth`.
Storing a new version while a refresh is running is safe: that run keeps yours.
Adding the login and its role assignment is not an image-only change, so the
automatic deploy refuses it; apply that plan once by hand.

## Allowance fallback

Production remains subscription-only under ADR 10. The optional candidate
judge requires `JOBS_JUDGE_API_FALLBACK_ENABLED=true` and `OPENAI_API_KEY`.
The key is excluded from Codex, collectors, validation and notification
subprocesses. Terraform still blocks its injection. Activation requires a
separate decision on credentials and private data processing. The original
request can contain the judge profile, target roles, salary benchmarks and
advertisements. Check provider pricing and retention before enabling it.

Only confirmed allowance exhaustion on the pinned CLI can trigger a paid
attempt. Generic quota errors, HTTP 429, authentication failures, refusals,
timeouts and malformed output do not qualify. The request keeps GPT-6.3 Astra
at medium effort, strict structured output, no tools and `store: false`.
A model or effort change blocks fallback pending pricing review. Requests
over 400,000 serialized UTF-8 bytes are skipped without truncation.

The fetcher reserves up to $100 per UTC calendar month independently of
other applications. It estimates one input token per request byte plus
2,048 for framing, and budgets 32,768 completion tokens for a judge batch.
It rounds up to cents using [long-context Astra rates](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
of $20 per million cache-write tokens at the default 30-minute retention and
$60 per million output tokens.
This ledger cannot see actual provider credits, renewal dates or other usage.

A single conditional insert into `jobs-tracker.meta` claims each refresh slot,
operation and batch before the network call. The `jobs-api:` markers store
only the UTC month and cents. An ambiguous write or a month change during
the write blocks sending. Timeouts consume the reservation. Retrying the
same slot cannot reuse a reserved batch number, even if candidates change.
The next slot can retry unjudged candidates. The nightly tracker backup
includes these markers. Keep fallback off after restoring older data until
you reconcile any later reservations with provider usage.


## Checks and release

```bash
npm ci --ignore-scripts
npm run check
npm test
python3 -m unittest discover -s tests -p 'test_*.py'
node scripts/check-cloud-docs.mjs
scripts/build-image.sh --tag jobs-dashboard-ci
terraform -chdir=infra/azure init -backend=false -input=false -lockfile=readonly
terraform -chdir=infra/azure validate
terraform -chdir=infra/azure test
```

`azure-application.yml` additionally runs the real Blob SDK against a pinned
local Azurite container. `--skipApiVersionCheck` is confined to that emulator:
the installed SDK uses a newer API header, while these lease/blob operations
are supported. This is no substitute for an Azure pilot.

Preparation verification on 2026-10-09: 33 Node tests including the real Blob
SDK/emulator test, four offline secret-migration tests, four mocked Terraform
gate plans, Terraform validation/formatting, shell/workflow checks and Linux/amd64
image build passed. A non-root image smoke test passed under 0.5 CPU / 1 GiB
with network disabled; it did not run a full AI refresh. The homelab dry run
passed. Its full CI passed in a clean snapshot because the original checkout's
documentation scan descends into pre-existing cached worktrees/dependency docs.
Cloud identity, image pull, actual alert schema and one isolated full refresh
were subsequently verified during cutover; the cutover record records runtime
measurements and production evidence.

After a reviewed application PR is merged, the
[automatic release workflow](../.github/workflows/auto-release.yml) validates it,
creates the next CalVer version (`vYYYY.M.N`) and publishes the private GHCR image;
Renovate then bumps [image.auto.tfvars.json](../infra/azure/image.auto.tfvars.json)
in an automerged PR, which deploys through [GitHub OIDC](azure-image-deployment.md). Only refresh-image
input changes trigger this chain; data, UI, Terraform and general documentation
changes do not create a container release. UI changes deploy through Workers
Builds. Keep `image` out of private Terraform input files so it cannot override
the committed pin. Explicit version tags and manually reviewed digest-pin merges
remain available for operator releases and rollback.

## Foundation: no jobs

The [2026-10-09 foundation record](azure-foundation-2026-10-09.md) tracks the
provisioned resource names and live verification for this deployment.

Select the existing subscription explicitly. Review current Azure inventory
before choosing globally unique names. Runtime, backup and backend use separate
resource groups/accounts in West Europe. The Blob endpoints are publicly
network-reachable but require Entra authentication; anonymous blob access and
Shared Key are disabled. No private endpoint/NAT gateway is added at this scale.
EU resources store job/application history; GitHub, Cloudflare, OpenAI and
Telegram are external processors.

Bootstrap a separate remote Terraform backend only after explicit authorization.
The reviewed backend must have a private `terraform-state` container, Shared Key
disabled, versioning and deletion retention enabled, a `CanNotDelete` lock, and
operator `Storage Blob Data Contributor` access. Register the necessary resource
providers deliberately; the provider will not auto-register them. The runner
has no backend permissions. Do not initialize a second empty state over an
existing deployment.

Copy [backend.hcl.example](../infra/azure/backend.hcl.example) and
[production.auto.tfvars.example](../infra/azure/production.auto.tfvars.example)
to their ignored private counterparts. Fill in subscription, unique names,
recipient and billing-month start. Keep `jobs_enabled`,
`schedules_enabled`, `migration_release_verified` and
`vm_publisher_paused` false. No secret values belong in either file.

```bash
terraform -chdir=infra/azure init -backend-config=backend.hcl
terraform -chdir=infra/azure plan -out=foundation.tfplan
terraform -chdir=infra/azure show foundation.tfplan
# Explicit authorization is required before the following billed apply.
terraform -chdir=infra/azure apply foundation.tfplan
```

Review a saved local plan from merged code and apply that exact file. Plans are
sensitive and ignored. The stack creates state/backup storage, dedicated vault,
identities, Consumption environment, logs and a five-unit
monthly budget across the three resource groups. The amount is in subscription
billing currency. The budget tracks spending with email notifications disabled.
No job resource exists until explicitly enabled.

## Credentials and historical pilot

Review [secret-migration.json](../infra/azure/secret-migration.json) against current
Key Vault metadata and VM key paths. The dedicated vault receives copied values;
the original source copies were retired after cutover. The copy tool preserves
tags and validity metadata,
preflights conflicts and never prints values:

```bash
python3 scripts/migrate-azure-secrets.py --subscription SUBSCRIPTION_ID --target-vault JOBS_VAULT
# After explicit secret-copy authorization:
python3 scripts/migrate-azure-secrets.py --subscription SUBSCRIPTION_ID --target-vault JOBS_VAULT --apply
python3 scripts/migrate-azure-secrets.py --subscription SUBSCRIPTION_ID --target-vault JOBS_VAULT --verify
```

Import the two existing private SSH keys through protected local files using
`az keyvault secret set --file PRIVATE_FILE --output none`, preserving the
`folder=jobs-refresh` and appropriate `envvar` tags on each version. The image is
public and needs no registry credential (ADR 9). Verify all
referenced secrets before enabling jobs; Manual jobs can resolve secrets during creation.
Never print key/token values or put them in Terraform arguments.
The judge's login is seeded separately ([Codex login](#codex-login)).

The migration used a Manual pilot with a separate identity, read-only dashboard
key and `jobs-pilot` state container. Its completed validation is recorded in
[azure-cutover-2026-10-09.md](azure-cutover-2026-10-09.md). At the owner's request,
the pilot was retired on 2026-10-09: its job, identity, state container, access
roles, GitHub deploy key and vault secret are removed. Four historical state
blobs were archived privately before container removal. The current Terraform
stack has only production refresh and backup jobs; it has no pilot enable flag.

The original migration validation criteria were:

Complete at least three representative runs at the selected allocation. Capture
real RAM/elapsed time, source egress, OAuth/model behavior, collection degradation
and cold checkout/state overhead. Require no OOM and completion within 35 minutes.
Exercise crash recovery, lease fencing and restore using fixtures and separate
test destinations. Delivery testing uses offline mocks until an explicitly
authorized test destination is prepared. Never use the production chat as a test.

## Production handoff

Follow the homelab handoff runbook (private homelab repository).
Pause future timer firings through a reviewed/merged/deployed configuration
change, then wait for the active refresh to finish. Keep the checkout, cache,
keys and configuration. Resolve unpushed/divergent or uncommitted data first.

Inside the existing VM refresh container, using the newly merged application
scripts and a private export mount:

```bash
node scripts/cloud-export-local.mjs /data/jobs-dashboard /PRIVATE_EXPORT/state.json
```

The export fetches main and requires exact HEAD equality and clean data before
copying the four allowlisted state files. Preserve a separate full-cache export
for historical investigation. Verify GitHub commit, ledger relationships,
counters, firstSeen and saved/application history. Do not log private exports.

Set operator Blob configuration to production container `jobs-state` and namespace
`production`, and seed the final state once. A second seed refuses overwrite.
Enable production jobs as Manual with `jobs_enabled=true`, configure
`JOBS_REFRESH_PUBLISH=true` and `JOBS_REFRESH_NOTIFY_ENABLED=true` in `app_env`,
and attest `vm_publisher_paused=true` and `migration_release_verified=true` after
the pilot/handoff checks. These gates apply to Manual publication too.
Review/apply the saved plan only after explicit authorization.

Run one production refresh and backup. Verify GitHub acceptance, eventual
Cloudflare data propagation, tracker/history integrity and intended Telegram
delivery. Verify backup integrity and an isolated restore. Then authorize a plan
with `schedules_enabled=true`; refresh is `0 13 * * *` UTC, backup
`15 4 * * *` UTC. Verify live cron settings and the job signals in Azure Log Analytics.
Observe seven days before the separate homelab retirement PR/deploy.

## Job alert cutover to Grafana

Grafana on the Mac mini delivers refresh and backup alerts. Azure Container Apps
continues to send console and system logs to the jobs Log Analytics workspace.
The Azure monthly budget remains visible in Cost Management. Both email
notifications, at 80% and 100% of actual spend, are disabled.

Before applying the Azure change, verify the Grafana queries return current data
for both jobs, exercise failure and recovery with known events or test fixtures,
and confirm delivery through the configured notification route. Check these
signals against the live log schema:

| Signal | What to verify |
| --- | --- |
| Refresh exit | `cloud_job event=v2_refresh_exit job=refresh code=8` means degraded collection. Other nonzero codes indicate a failed refresh. |
| Application errors | `cloud_job event=failure job=refresh` includes launch exceptions and Codex login persistence failures. `cloud_job event=failure job=backup` includes job exceptions, `backup_stale` and `backup_check_failed`. The latter two can appear in the refresh job's logs. |
| Container Apps system errors | For both jobs, verify `Type_s == "Error"` and the reasons `ContainerCrashing`, `ErrImagePull`, `ImagePullBackOff`, `JobExecutionFailed` and `BackoffLimitExceeded`. These can surface before the application emits logs. |
| Backup success | `cloud_job event=success job=backup` follows the Blob upload, read-back verification and D1 last-success marker update. |

A refresh that never starts emits no application failure event. The backup age
check depends on the next refresh starting.

Use the reviewed operator plan path with the existing production backend and
variables. Schedule the change outside the image deployment workflow and
coordinate the merge and apply to minimize the period when the image-only
workflow can reject a plan containing these deletions.

```bash
terraform -chdir=infra/azure plan -out=job-alert-cutover.tfplan
terraform -chdir=infra/azure show job-alert-cutover.tfplan
# Apply only after Grafana delivery is verified and the plan is authorized.
terraform -chdir=infra/azure apply job-alert-cutover.tfplan
```

The expected plan deletes
`azurerm_monitor_scheduled_query_rules_alert_v2.jobs["failures"]` and
`azurerm_monitor_action_group.owner`, and updates
`azurerm_consumption_budget_subscription.jobs` in place to disable both
notifications. The operator needs write access to the existing budget. Stop if
the plan includes any other resource change. After apply, verify the Azure
rule and action group are gone, both budget notifications are disabled, the
next scheduled executions reach Log Analytics and Grafana, and the image
deployment workflow passes its plan guard.

## Daily refresh configuration

The desired production schedule is one refresh at **13:00 UTC daily** (`0 13 * * *`),
which is 14:00 in Hungary in winter and 15:00 in summer. Backup remains at
`15 4 * * *` UTC. Dashboard stale indicators use a **26-hour** limit, allowing the
daily interval plus two hours. The refresh also checks the backup age and logs a
backup failure event if the last verified backup is over 26 hours old, missing
or unreadable.

The cloud runner uses the most recent 13:00 UTC slot as its durable completion
key. Runs before 13:00 belong to the previous day's slot; delayed executions and
manual retries after 13:00 reuse that day's slot. Completed slots cannot refresh
again. Existing ready/committed/sending states retain their original slot and
are recovered before a new merge; no state schema or cache reset is required.
A completed old 13:00/19:00 slot also prevents a duplicate refresh of that day.

For an approved retry of an uncommitted slot, set
`JOBS_REFRESH_REMOVAL_LIMIT_SLOT` only in that manual execution's container
template override. Supply the original slot in exact UTC ISO format, for example
`2026-12-08T13:00:00.000Z`. The current refresh slot must match exactly. The
execution then allows up to 100 deletions and up to 100 known rows marked dead,
counted separately. Leave the scheduled job template and Terraform settings
without this variable so scheduled runs retain the normal percentage-based guard.
Look for `v2_run event=removal_limit_override`, then `event=committed` and
`event=published` for the same slot.

LinkedIn discovery uses **26 hours** (`f_TPR=r93600`), with job-ID deduplication
across queries and the merge's existing IDs/history preservation. This closes
the systematic gap a 12-hour lookback would leave on daily runs. It does not
recover an entirely missed day and cannot remove LinkedIn's 100-result query
ceiling. Caps that cut off title matches, repeated-page regressions and partial
query failures retain usable rows but exit 5, becoming collection exit 8 after
validation/publication. Since 2026-12-04 a cap whose last title match sits before
the last three result pages counts as having lost only body-text matches: it is
recorded per query (`tailOnly`, log field `tail_capped`) and exits 0. Total
query failure exits 4 and blocks the refresh. Saved discovery diagnostics include
`lookbackHours`, `queryFailures` and `truncatedQueries`; the filter preserves them
for the merge to include coverage problems in the run summary. The collapse threshold
remains 15; a larger row count does not override coverage failures.

Missing-source warnings require three daily runs **and** at least three UTC
calendar days since `lastSeen`, preserving the prior approximate three-day
warning period without rewriting legacy counters. The 14-day archive rule,
liveness checks, source selection and merge models stay the same. One daily
merge replaces four scheduled merge opportunities; this reduces scheduled calls
by 75%, not necessarily total tokens/cost by 75%, because each daily run can
contain more candidates and API fallback may retry.

### Roll out the daily schedule

1. Merge the reviewed PR and wait for the release image and tracked digest pin.
   The image-only automatic deployment guard rejects the schedule and alert
   changes in this rollout. Use the operator apply path; do not weaken the guard.
2. From main, create and review a fresh Terraform plan using the current
   production configuration and released image pin. Expected changes are the
   refresh cron and new image on both jobs if still pending.
   Backup cron, identities, secret references, resources and federation settings
   must remain unchanged. Obtain explicit authorization before applying.
3. Wait for refresh and backup executions to be idle, then apply the reviewed
   plan together so the runner's daily slot and Azure's schedule agree. Avoid
   an in-flight execution and the next scheduled start. No namespace reseed or
   counter migration is needed. The schedule is defined in code; no new GitHub
   configuration variable is required.
4. Read back the live refresh/backup cron expressions. At the
   first 13:00 UTC execution verify collection diagnostics, validation, completed
   state, publication and intended notification. A skipped
   completed slot is not proof that a new refresh succeeded.

## Recovery

Disable cloud schedules before operator recovery and wait for active executions
to finish. Export state to a new private path with
`node scripts/cloud-run.mjs export PRIVATE_OUTPUT --operator-login`. The runner
resumes prepared data or a saved Git bundle before another merge; it refuses
history divergence and never force-pushes or rebases pending work.

Telegram delivery never blocks a refresh and needs no operator (owner
decision 2026-11-22: a missed message is acceptable, the data is on the
dashboard). Each send resolves within its run and the success line reports it:

- `delivery=sent`: Telegram confirmed a message ID.
- `delivery=failed`: the request provably never left the container
  (`cause=` `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `ENETUNREACH`,
  `EHOSTUNREACH`, `UND_ERR_CONNECT_TIMEOUT`) on all three attempts, 30 s apart.
- `delivery=unconfirmed`: any other error (timeout, reset, HTTP error). It may
  have been delivered and is assumed so; it is never resent.

Each failed attempt logs `event=telegram_error` with the error class, cause
code, HTTP status and attempt number. A send interrupted by a crash or kill
leaves `phase=sending`; the next execution logs `event=telegram_assumed`,
records it `unconfirmed` and continues. Between those two points an operator may
still override with
`node scripts/cloud-run.mjs reconcile sent|unsent TARGET_COMMIT --operator-login`;
`unsent` makes the next execution resend instead of collecting.

The backup job reads immutable production state and exports the Access-protected
tracker. Its identity can read runtime blobs and write the independent backup
account, but cannot modify runtime state and receives no Git/OAuth/Telegram
credentials. Each copied bundle is read back and checksum-verified. Recovery
copies expire after 30 days; ordinary refresh cannot access that account.

Download a reviewed backup privately, verify its digest against its blob name,
then extract it offline with
`node scripts/cloud-restore-backup.mjs PRIVATE_BACKUP NEW_PRIVATE_DIRECTORY`.
This produces `state.json` and `tracker.json` without modifying production.
Seed a new isolated state container/namespace and prove restoration there first.
For production replacement, explicitly authorize a configuration change to that
verified recovery container, preserving the damaged original for investigation.
Review tracker history before importing it through the existing authenticated
tracker API; recovery never silently overwrites newer application history.

No VM fallback starts automatically. Keep exactly one publisher and one sender.
