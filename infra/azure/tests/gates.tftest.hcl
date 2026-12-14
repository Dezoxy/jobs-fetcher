mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = { tenant_id = "22222222-2222-2222-2222-222222222222" }
  }
}

variables {
  subscription_id             = "11111111-1111-1111-1111-111111111111"
  backup_storage_account_name = "jobsbackuptest"
  key_vault_name              = "jobs-vault-test"
  alert_email                 = "test@example.com"
  budget_start_date           = "2026-10-01T00:00:00Z"
  secret_names = {
    EMPLOYEE_CV_SSH_KEY        = "cv-read"
    JOBS_TRACKER_CLIENT_ID     = "tracker-id"
    JOBS_TRACKER_CLIENT_SECRET = "tracker-secret"
    TELEGRAM_BOT_TOKEN         = "telegram-bot"
    TELEGRAM_CHAT_ID           = "telegram-chat"
  }
}

run "foundation_has_no_jobs" {
  command = plan
  assert {
    condition     = length(azurerm_container_app_job.jobs) == 0
    error_message = "Foundation must create no executable jobs."
  }
}

run "manual_jobs_keep_backup_access_separate" {
  command = plan
  variables {
    jobs_enabled = true
    image        = "ghcr.io/dezoxy/jobs-fetcher@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
  assert {
    condition     = length(azurerm_container_app_job.jobs) == 2 && alltrue([for job in azurerm_container_app_job.jobs : length(job.manual_trigger_config) == 1 && length(job.schedule_trigger_config) == 0])
    error_message = "Jobs must remain Manual until schedules are explicitly enabled."
  }
  assert {
    condition     = alltrue([for job in azurerm_container_app_job.jobs : length(setintersection(toset([for e in job.template[0].container[0].env : e.name]), toset(["JOBS_CLOUD_ACCOUNT_URL", "JOBS_CLOUD_CONTAINER", "JOBS_CLOUD_NAMESPACE"]))) == 0])
    error_message = "The retired v1 Blob state configuration must not reach either job."
  }
  assert {
    condition     = !contains([for e in azurerm_container_app_job.jobs["refresh"].template[0].container[0].env : e.name], "JOBS_REFRESH_JUDGE_EFFORT")
    error_message = "When app_env omits the judge effort, the refresh job must keep using the merge effort fallback."
  }
}

run "backup_gets_cloudflare_token_only_when_mapped" {
  command = plan
  variables {
    jobs_enabled = true
    image        = "ghcr.io/dezoxy/jobs-fetcher@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    secret_names = {
      EMPLOYEE_CV_SSH_KEY        = "cv-read"
      JOBS_TRACKER_CLIENT_ID     = "tracker-id"
      JOBS_TRACKER_CLIENT_SECRET = "tracker-secret"
      TELEGRAM_BOT_TOKEN         = "telegram-bot"
      TELEGRAM_CHAT_ID           = "telegram-chat"
      CLOUDFLARE_API_TOKEN       = "cloudflare"
    }
  }
  assert {
    condition     = toset([for e in azurerm_container_app_job.jobs["backup"].template[0].container[0].env : e.name if e.secret_name != null]) == toset(["JOBS_TRACKER_CLIENT_ID", "JOBS_TRACKER_CLIENT_SECRET", "CLOUDFLARE_API_TOKEN"])
    error_message = "Backup reads only the tracker and Cloudflare secrets; never Telegram or deploy keys."
  }
  assert {
    condition     = contains([for e in azurerm_container_app_job.jobs["refresh"].template[0].container[0].env : e.name], "CLOUDFLARE_API_TOKEN")
    error_message = "The v2 refresh needs the Cloudflare token."
  }
  assert {
    condition     = toset(keys(azurerm_role_assignment.backup_secrets)) == toset(["JOBS_TRACKER_CLIENT_ID", "JOBS_TRACKER_CLIENT_SECRET", "CLOUDFLARE_API_TOKEN"])
    error_message = "Backup identity gets per-secret access to exactly its secrets."
  }
}

run "backup_without_cloudflare_mapping_is_unchanged" {
  command = plan
  variables {
    jobs_enabled = true
    image        = "ghcr.io/dezoxy/jobs-fetcher@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
  assert {
    condition     = toset(keys(azurerm_role_assignment.backup_secrets)) == toset(["JOBS_TRACKER_CLIENT_ID", "JOBS_TRACKER_CLIENT_SECRET"])
    error_message = "Without a Cloudflare mapping the backup secrets stay as before."
  }
}

run "schedules_require_enabled_jobs" {
  command = plan
  variables {
    schedules_enabled = true
  }
  expect_failures = [var.schedules_enabled]
}

run "only_refresh_reaches_the_codex_login" {
  command = plan
  variables {
    jobs_enabled = true
    image        = "ghcr.io/dezoxy/jobs-fetcher@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
  assert {
    condition     = contains([for e in azurerm_container_app_job.jobs["refresh"].template[0].container[0].env : e.name], "JOBS_CLOUD_CODEX_AUTH_SECRET_URL")
    error_message = "The refresh job needs the location of its Codex login."
  }
  assert {
    condition     = !contains([for e in azurerm_container_app_job.jobs["backup"].template[0].container[0].env : e.name], "JOBS_CLOUD_CODEX_AUTH_SECRET_URL")
    error_message = "The backup job never runs the judge and must not be pointed at the Codex login."
  }
  assert {
    condition     = length(azurerm_role_assignment.codex_auth) == 1 && azurerm_role_assignment.codex_auth[0].role_definition_name == "Key Vault Secrets Officer"
    error_message = "The runner gets one write assignment, for its own Codex login."
  }
  assert {
    condition     = alltrue([for job in azurerm_container_app_job.jobs : length(setintersection(toset([for e in job.template[0].container[0].env : e.name]), toset(["ANTHROPIC_MODEL", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"]))) == 0])
    error_message = "No Claude configuration and no API key may reach either job."
  }
}

run "refresh_uses_tracked_model_and_effort" {
  command = plan
  variables {
    jobs_enabled = true
    image        = "ghcr.io/dezoxy/jobs-fetcher@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    app_env = {
      JOBS_REFRESH_MODEL            = "stale-private-model"
      JOBS_REFRESH_MERGE_EFFORT     = "high"
      JOBS_REFRESH_JUDGE_EFFORT     = "high"
      JOBS_REFRESH_LINKEDIN_ENABLED = "false"
    }
  }
  assert {
    condition = { for e in azurerm_container_app_job.jobs["refresh"].template[0].container[0].env : e.name => e.value if contains([
      "JOBS_REFRESH_MODEL", "JOBS_REFRESH_MERGE_EFFORT", "JOBS_REFRESH_JUDGE_EFFORT", "JOBS_REFRESH_LINKEDIN_ENABLED"
      ], e.name) } == {
      JOBS_REFRESH_MODEL            = "gpt-6.3-astra"
      JOBS_REFRESH_MERGE_EFFORT     = "medium"
      JOBS_REFRESH_JUDGE_EFFORT     = "medium"
      JOBS_REFRESH_LINKEDIN_ENABLED = "false"
    }
    error_message = "The refresh job must enforce the tracked Codex model and effort while preserving unrelated app_env entries."
  }
}

run "foundation_grants_no_write_access_to_the_vault" {
  command = plan
  assert {
    condition     = length(azurerm_role_assignment.codex_auth) == 0
    error_message = "Before jobs are enabled nothing may write to the vault."
  }
}

run "the_codex_login_is_never_an_environment_variable" {
  command = plan
  variables {
    secret_names = {
      EMPLOYEE_CV_SSH_KEY        = "cv-read"
      JOBS_TRACKER_CLIENT_ID     = "tracker-id"
      JOBS_TRACKER_CLIENT_SECRET = "tracker-secret"
      TELEGRAM_BOT_TOKEN         = "telegram-bot"
      TELEGRAM_CHAT_ID           = "telegram-chat"
      CODEX_AUTH_JSON            = "jobs-codex-auth"
    }
  }
  expect_failures = [var.secret_names]
}

run "api_credentials_are_rejected" {
  command = plan
  variables {
    secret_names = {
      EMPLOYEE_CV_SSH_KEY        = "cv-read"
      JOBS_TRACKER_CLIENT_ID     = "tracker-id"
      JOBS_TRACKER_CLIENT_SECRET = "tracker-secret"
      TELEGRAM_BOT_TOKEN         = "telegram-bot"
      TELEGRAM_CHAT_ID           = "telegram-chat"
      OPENAI_API_KEY             = "forbidden-api-key"
    }
  }
  expect_failures = [var.secret_names]
}

run "daily_schedules_are_aligned" {
  command = plan
  variables {
    jobs_enabled      = true
    schedules_enabled = true
    image             = "ghcr.io/dezoxy/jobs-fetcher@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
  assert {
    condition     = azurerm_container_app_job.jobs["refresh"].schedule_trigger_config[0].cron_expression == "0 13 * * *" && azurerm_container_app_job.jobs["backup"].schedule_trigger_config[0].cron_expression == "15 4 * * *"
    error_message = "Refresh must run once at 13:00 UTC; backup keeps its existing schedule."
  }
}

run "budget_notifications_are_disabled" {
  command = plan
  assert {
    condition     = alltrue([for notification in azurerm_consumption_budget_subscription.jobs.notification : !notification.enabled])
    error_message = "The Azure budget must have no enabled email notifications."
  }
}
