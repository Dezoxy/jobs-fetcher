resource "azurerm_consumption_budget_subscription" "jobs" {
  name            = "jobs-dashboard-monthly"
  subscription_id = "/subscriptions/${var.subscription_id}"
  amount          = var.monthly_budget
  time_grain      = "Monthly"
  time_period { start_date = var.budget_start_date }
  filter {
    dimension {
      name     = "ResourceGroupName"
      operator = "In"
      values   = [azurerm_resource_group.jobs.name, azurerm_resource_group.backup.name, var.backend_resource_group_name]
    }
  }
  dynamic "notification" {
    for_each = toset([80, 100])
    content {
      enabled        = false
      threshold      = notification.value
      threshold_type = "Actual"
      operator       = "GreaterThanOrEqualTo"
      contact_emails = [var.alert_email]
    }
  }
}
