# Account cost budget with an automatic stop for Claude model calls.
#
# Claude on Bedrock is billed under its own Marketplace service names
# ("Claude Sonnet ... (Amazon Bedrock Edition)"), not under "Amazon Bedrock",
# so a budget filtered on the Bedrock service never sees it. This budget
# covers the whole account instead: the in-app daily caps bound model spend
# in normal operation; this is the backstop when they do not.
#
# At the stop threshold AWS Budgets attaches a deny policy for Anthropic
# models to the instance role. Titan embeddings stay allowed, so search keeps
# working; chat, fact extraction and synthesis refuse until the action is
# reversed (Budgets console: Actions → Reverse). "Reset" is not an undo: it
# makes Budgets evaluate the action again and can re-attach the policy in the
# same month.
# Off until an email is set. Budgets and budget actions cost nothing.

variable "account_budget_email" {
  description = "Email for the account cost budget and its stop action. Empty (default) creates nothing."
  type        = string
  default     = ""
}

variable "account_budget_monthly_usd" {
  description = "Monthly account cost budget in USD; alerts at 80% actual and 100% forecast."
  type        = number
  default     = 150

  validation {
    condition     = var.account_budget_monthly_usd > 0
    error_message = "account_budget_monthly_usd must be above 0."
  }
}

variable "account_budget_stop_percent" {
  description = "Actual spend, in percent of the monthly budget, at which Claude model calls are denied."
  type        = number
  default     = 100

  validation {
    condition     = var.account_budget_stop_percent >= 100
    error_message = "account_budget_stop_percent must be 100 or more, so alerts come before the stop."
  }
}

locals {
  account_budget_enabled = var.account_budget_email != ""
}

data "aws_iam_policy_document" "deny_claude" {
  count = local.account_budget_enabled ? 1 : 0

  statement {
    sid    = "DenyClaudeModelCalls"
    effect = "Deny"
    actions = [
      "bedrock:InvokeModel",
      "bedrock:InvokeModelWithResponseStream",
      "bedrock:Converse",
      "bedrock:ConverseStream",
    ]
    resources = [
      "arn:aws:bedrock:*::foundation-model/anthropic.*",
      "arn:aws:bedrock:*:*:inference-profile/*anthropic*",
    ]
  }
}

resource "aws_iam_policy" "deny_claude" {
  count = local.account_budget_enabled ? 1 : 0

  name        = "${var.project_name}-budget-deny-claude"
  description = "Attached by the account budget action when monthly spend passes the stop threshold."
  policy      = data.aws_iam_policy_document.deny_claude[0].json
}

data "aws_iam_policy_document" "budgets_assume" {
  count = local.account_budget_enabled ? 1 : 0

  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["budgets.amazonaws.com"]
    }
    # Only this account's budget actions may assume the role.
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.budget[0].account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:budgets::${data.aws_caller_identity.budget[0].account_id}:budget/*"]
    }
  }
}

data "aws_caller_identity" "budget" {
  count = local.account_budget_enabled ? 1 : 0
}

resource "aws_iam_role" "budget_action" {
  count = local.account_budget_enabled ? 1 : 0

  name               = "${var.project_name}-budget-action"
  assume_role_policy = data.aws_iam_policy_document.budgets_assume[0].json
}

data "aws_iam_policy_document" "budget_action" {
  count = local.account_budget_enabled ? 1 : 0

  # Only this policy, only on the instance role.
  statement {
    effect    = "Allow"
    actions   = ["iam:AttachRolePolicy", "iam:DetachRolePolicy"]
    resources = [aws_iam_role.memrain.arn]
    condition {
      test     = "ArnEquals"
      variable = "iam:PolicyARN"
      values   = [aws_iam_policy.deny_claude[0].arn]
    }
  }
}

resource "aws_iam_role_policy" "budget_action" {
  count = local.account_budget_enabled ? 1 : 0

  name   = "${var.project_name}-budget-action"
  role   = aws_iam_role.budget_action[0].id
  policy = data.aws_iam_policy_document.budget_action[0].json
}

resource "aws_budgets_budget" "account" {
  count = local.account_budget_enabled ? 1 : 0

  name         = "${var.project_name}-account-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.account_budget_monthly_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Full price before credits: the limit must still mean the same when
  # promotional credits run out.
  cost_types {
    include_credit = false
    include_refund = false
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.account_budget_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.account_budget_email]
  }
}

resource "aws_budgets_budget_action" "deny_claude" {
  count = local.account_budget_enabled ? 1 : 0

  budget_name        = aws_budgets_budget.account[0].name
  action_type        = "APPLY_IAM_POLICY"
  approval_model     = "AUTOMATIC"
  notification_type  = "ACTUAL"
  execution_role_arn = aws_iam_role.budget_action[0].arn

  action_threshold {
    action_threshold_type  = "PERCENTAGE"
    action_threshold_value = var.account_budget_stop_percent
  }

  definition {
    iam_action_definition {
      policy_arn = aws_iam_policy.deny_claude[0].arn
      roles      = [aws_iam_role.memrain.name]
    }
  }

  subscriber {
    address           = var.account_budget_email
    subscription_type = "EMAIL"
  }

  depends_on = [aws_iam_role_policy.budget_action]
}
