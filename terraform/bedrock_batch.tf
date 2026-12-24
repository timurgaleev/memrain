# Bedrock batch inference for backfills (MEMRAIN_BEDROCK_BATCH, off by
# default): half the on-demand price, answers within 24 hours.
#
# Off unless `bedrock_batch_enabled = true`; then it adds:
#   - a service role Bedrock assumes to run a model invocation job, trusted
#     only for jobs of this account in this region, reading and writing only
#     the batch prefix of the scripts bucket, invoking only the batch model;
#   - an inline policy on the instance role to start and read those jobs,
#     pass that role to Bedrock, and put, get and delete objects under the
#     prefix;
#   - a lifecycle rule that deletes anything left under the prefix after 7
#     days (the app deletes each job's files at pickup; this is the backstop).
#
# The batch input is page text, held under the prefix (SSE-S3) between submit
# and pickup. Set MEMRAIN_BEDROCK_BATCH_ROLE_ARN, MEMRAIN_BEDROCK_BATCH_BUCKET
# and MEMRAIN_BEDROCK_BATCH_PREFIX from the outputs below.

locals {
  bedrock_batch_count  = var.bedrock_batch_enabled ? 1 : 0
  bedrock_batch_prefix = "${trimsuffix(var.bedrock_batch_prefix, "/")}/"
  # The EU cross-region profile routes to EU regions only.
  bedrock_batch_model_regions = [for r in var.bedrock_allowed_regions : r if startswith(r, "eu-")]
  bedrock_batch_model_arns = concat(
    ["arn:aws:bedrock:${var.aws_region}:${data.aws_caller_identity.current.account_id}:inference-profile/eu.${var.bedrock_batch_model}*"],
    [for r in local.bedrock_batch_model_regions : "arn:aws:bedrock:${r}::foundation-model/${var.bedrock_batch_model}*"],
  )
}

data "aws_iam_policy_document" "bedrock_batch_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["bedrock.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:bedrock:${var.aws_region}:${data.aws_caller_identity.current.account_id}:model-invocation-job/*"]
    }
  }
}

resource "aws_iam_role" "bedrock_batch" {
  count              = local.bedrock_batch_count
  name               = "${var.project_name}-bedrock-batch"
  assume_role_policy = data.aws_iam_policy_document.bedrock_batch_assume.json
}

data "aws_iam_policy_document" "bedrock_batch_service" {
  statement {
    sid       = "BatchObjects"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.scripts.arn}/${local.bedrock_batch_prefix}*"]
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }

  statement {
    sid       = "BatchList"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.scripts.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${local.bedrock_batch_prefix}*"]
    }
  }

  statement {
    sid       = "BatchModel"
    effect    = "Allow"
    actions   = ["bedrock:InvokeModel"]
    resources = local.bedrock_batch_model_arns
  }
}

resource "aws_iam_role_policy" "bedrock_batch_service" {
  count  = local.bedrock_batch_count
  name   = "${var.project_name}-bedrock-batch"
  role   = aws_iam_role.bedrock_batch[0].id
  policy = data.aws_iam_policy_document.bedrock_batch_service.json
}

data "aws_iam_policy_document" "instance_bedrock_batch" {
  count = local.bedrock_batch_count

  statement {
    sid     = "BatchJobs"
    effect  = "Allow"
    actions = ["bedrock:CreateModelInvocationJob", "bedrock:GetModelInvocationJob", "bedrock:StopModelInvocationJob"]
    resources = concat(
      ["arn:aws:bedrock:${var.aws_region}:${data.aws_caller_identity.current.account_id}:model-invocation-job/*"],
      local.bedrock_batch_model_arns,
    )
  }

  # Finds a sent job whose id was never stored; the list action takes no resource.
  statement {
    sid       = "BatchJobList"
    effect    = "Allow"
    actions   = ["bedrock:ListModelInvocationJobs"]
    resources = ["*"]
  }

  statement {
    sid       = "BatchPassRole"
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.bedrock_batch[0].arn]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["bedrock.amazonaws.com"]
    }
  }

  statement {
    sid       = "BatchObjects"
    effect    = "Allow"
    actions   = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.scripts.arn}/${local.bedrock_batch_prefix}*"]
  }
}

resource "aws_iam_role_policy" "instance_bedrock_batch" {
  count  = local.bedrock_batch_count
  name   = "${var.project_name}-bedrock-batch-submit"
  role   = aws_iam_role.memrain.id
  policy = data.aws_iam_policy_document.instance_bedrock_batch[0].json
}

resource "aws_s3_bucket_lifecycle_configuration" "scripts_bedrock_batch" {
  count  = local.bedrock_batch_count
  bucket = aws_s3_bucket.scripts.id

  rule {
    id     = "bedrock-batch-expire"
    status = "Enabled"

    filter {
      prefix = local.bedrock_batch_prefix
    }

    expiration {
      days = 7
    }
  }
}
