# Opsvorn AWS integration: a read-only polling role, Amazon Data Firehose streams to Opsvorn's HTTP
# endpoint (CloudWatch metric stream and CloudWatch Logs subscriptions), an SNS topic for CloudWatch
# alarms, and EventBridge rules for change events. Use one module block per region and create the
# polling role in one of them only (IAM is global). Mirrors ../opsvorn-aws.yaml.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  account_id   = data.aws_caller_identity.current.account_id
  partition    = data.aws_partition.current.partition
  firehose_on  = var.enable_metric_stream || var.enable_logs
  bucket_name  = replace(lower(var.name), "_", "-")
  firehose_url = "${var.opsvorn_url}/aws/firehose"

  subscribed_log_groups = var.enable_logs && !var.subscribe_all_log_groups ? toset(var.log_group_names) : toset([])

  percentile_metrics = [
    { namespace = "AWS/Lambda", metric_name = "Duration" },
    { namespace = "AWS/ApplicationELB", metric_name = "TargetResponseTime" },
    { namespace = "AWS/ELB", metric_name = "Latency" },
    { namespace = "AWS/ApiGateway", metric_name = "Latency" },
    { namespace = "AWS/ApiGateway", metric_name = "IntegrationLatency" },
    { namespace = "AWS/DynamoDB", metric_name = "SuccessfulRequestLatency" },
  ]

  change_event_pattern = {
    source = ["aws.ecs", "aws.codedeploy", "aws.codepipeline", "aws.health", "aws.cloudwatch", "aws.autoscaling", "aws.ec2", "aws.elasticbeanstalk", "aws.amplify", "aws.rds"]
    "detail-type" = [
      "ECS Deployment State Change",
      "CodeDeploy Deployment State-change Notification",
      "CodePipeline Pipeline Execution State Change",
      "AWS Health Event",
      "CloudWatch Alarm State Change",
      "EC2 Instance Launch Successful",
      "EC2 Instance Launch Unsuccessful",
      "EC2 Instance Terminate Successful",
      "EC2 Instance Terminate Unsuccessful",
      "EC2 Instance State-change Notification",
      "EC2 Spot Instance Interruption Warning",
      "Elastic Beanstalk resource status change",
      "Amplify Deployment Status Change",
      "RDS DB Instance Event",
      "RDS DB Cluster Event",
    ]
  }

  cloudtrail_noisy_writes = [
    "AssumeRole",
    "AssumeRoleWithSAML",
    "AssumeRoleWithWebIdentity",
    "ConsoleLogin",
    "CreateGrant",
    "CreateLogStream",
    "CreateNetworkInterface",
    "DeleteNetworkInterface",
    "GetFederationToken",
    "PutComplianceItems",
    "PutEvaluations",
    "PutEvents",
    "PutInventory",
    "PutLogEvents",
    "PutMetricData",
    "PutRecord",
    "PutRecordBatch",
    "PutRecords",
    "PutTelemetryRecords",
    "PutTraceSegments",
    "RetireGrant",
    "SendMessage",
    "SendSSHPublicKey",
    "StartQuery",
    "StartSession",
    "StopQuery",
    "UpdateInstanceAssociationStatus",
    "UpdateInstanceInformation",
  ]
}

# ------------------------------------------------------------------ polling role

resource "aws_iam_role" "polling" {
  count                = var.create_polling_role ? 1 : 0
  name_prefix          = "${var.name}-poll-"
  description          = "Read-only role Opsvorn assumes to poll CloudWatch metrics, EC2 instances and resource tags"
  max_session_duration = 3600
  tags                 = var.tags

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = var.opsvorn_principal_arn }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "sts:ExternalId" = var.external_id } }
    }]
  })

  lifecycle {
    precondition {
      condition     = var.opsvorn_principal_arn != "" && var.external_id != ""
      error_message = "opsvorn_principal_arn and external_id are required to create the polling role."
    }
  }
}

resource "aws_iam_role_policy" "polling" {
  count = var.create_polling_role ? 1 : 0
  name  = "opsvorn-read-only"
  role  = aws_iam_role.polling[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "OpsvornReadOnly"
      Effect   = "Allow"
      Action   = ["cloudwatch:GetMetricData", "cloudwatch:ListMetrics", "ec2:DescribeInstances", "tag:GetResources"]
      Resource = "*"
    }]
  })
}

# ------------------------------------------------------------------ Data Firehose → Opsvorn

resource "aws_s3_bucket" "failed" {
  count         = local.firehose_on ? 1 : 0
  bucket_prefix = "${local.bucket_name}-failed-"
  tags          = var.tags
}

resource "aws_s3_bucket_server_side_encryption_configuration" "failed" {
  count  = local.firehose_on ? 1 : 0
  bucket = aws_s3_bucket.failed[0].id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "failed" {
  count                   = local.firehose_on ? 1 : 0
  bucket                  = aws_s3_bucket.failed[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "failed" {
  count  = local.firehose_on ? 1 : 0
  bucket = aws_s3_bucket.failed[0].id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "failed" {
  count  = local.firehose_on ? 1 : 0
  bucket = aws_s3_bucket.failed[0].id

  rule {
    id     = "expire-failed-deliveries"
    status = "Enabled"

    filter {}

    expiration {
      days = 30
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

resource "aws_s3_bucket_policy" "failed" {
  count  = local.firehose_on ? 1 : 0
  bucket = aws_s3_bucket.failed[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.failed[0].arn, "${aws_s3_bucket.failed[0].arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.failed]
}

resource "aws_cloudwatch_log_group" "firehose" {
  count             = local.firehose_on ? 1 : 0
  name              = "/aws/kinesisfirehose/${var.name}"
  retention_in_days = 14
  tags              = var.tags
}

resource "aws_cloudwatch_log_stream" "metrics_delivery" {
  count          = var.enable_metric_stream ? 1 : 0
  name           = "metrics-delivery"
  log_group_name = aws_cloudwatch_log_group.firehose[0].name
}

resource "aws_cloudwatch_log_stream" "logs_delivery" {
  count          = var.enable_logs ? 1 : 0
  name           = "logs-delivery"
  log_group_name = aws_cloudwatch_log_group.firehose[0].name
}

resource "aws_cloudwatch_log_stream" "backup" {
  count          = local.firehose_on ? 1 : 0
  name           = "failed-data-backup"
  log_group_name = aws_cloudwatch_log_group.firehose[0].name
}

resource "aws_iam_role" "firehose" {
  count       = local.firehose_on ? 1 : 0
  name_prefix = "${var.name}-firehose-"
  description = "Lets Data Firehose back up failed deliveries to S3 and log delivery errors"
  tags        = var.tags

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "firehose.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "sts:ExternalId" = local.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "firehose" {
  count = local.firehose_on ? 1 : 0
  name  = "opsvorn-firehose"
  role  = aws_iam_role.firehose[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:AbortMultipartUpload", "s3:GetBucketLocation", "s3:GetObject", "s3:ListBucket", "s3:ListBucketMultipartUploads", "s3:PutObject"]
        Resource = [aws_s3_bucket.failed[0].arn, "${aws_s3_bucket.failed[0].arn}/*"]
      },
      {
        Effect   = "Allow"
        Action   = "logs:PutLogEvents"
        Resource = "${aws_cloudwatch_log_group.firehose[0].arn}:*"
      },
    ]
  })
}

resource "aws_kinesis_firehose_delivery_stream" "metrics" {
  count       = var.enable_metric_stream ? 1 : 0
  name        = "${var.name}-metrics"
  destination = "http_endpoint"
  tags        = var.tags

  http_endpoint_configuration {
    name               = "Opsvorn"
    url                = local.firehose_url
    access_key         = var.ingest_key
    role_arn           = aws_iam_role.firehose[0].arn
    buffering_interval = 60
    buffering_size     = 4
    retry_duration     = 300
    s3_backup_mode     = "FailedDataOnly"

    request_configuration {
      content_encoding = "GZIP"

      common_attributes {
        name  = "opsvorn_type"
        value = "metrics"
      }
    }

    cloudwatch_logging_options {
      enabled         = true
      log_group_name  = aws_cloudwatch_log_group.firehose[0].name
      log_stream_name = aws_cloudwatch_log_stream.metrics_delivery[0].name
    }

    s3_configuration {
      role_arn            = aws_iam_role.firehose[0].arn
      bucket_arn          = aws_s3_bucket.failed[0].arn
      prefix              = "metrics/"
      error_output_prefix = "metrics-errors/"
      buffering_interval  = 300
      buffering_size      = 5
      compression_format  = "GZIP"

      cloudwatch_logging_options {
        enabled         = true
        log_group_name  = aws_cloudwatch_log_group.firehose[0].name
        log_stream_name = aws_cloudwatch_log_stream.backup[0].name
      }
    }
  }

  depends_on = [aws_iam_role_policy.firehose]
}

resource "aws_kinesis_firehose_delivery_stream" "logs" {
  count       = var.enable_logs ? 1 : 0
  name        = "${var.name}-logs"
  destination = "http_endpoint"
  tags        = var.tags

  http_endpoint_configuration {
    name               = "Opsvorn"
    url                = local.firehose_url
    access_key         = var.ingest_key
    role_arn           = aws_iam_role.firehose[0].arn
    buffering_interval = 60
    buffering_size     = 4
    retry_duration     = 300
    s3_backup_mode     = "FailedDataOnly"

    request_configuration {
      content_encoding = "GZIP"

      common_attributes {
        name  = "opsvorn_type"
        value = "cloudwatch_logs"
      }
    }

    cloudwatch_logging_options {
      enabled         = true
      log_group_name  = aws_cloudwatch_log_group.firehose[0].name
      log_stream_name = aws_cloudwatch_log_stream.logs_delivery[0].name
    }

    s3_configuration {
      role_arn            = aws_iam_role.firehose[0].arn
      bucket_arn          = aws_s3_bucket.failed[0].arn
      prefix              = "logs/"
      error_output_prefix = "logs-errors/"
      buffering_interval  = 300
      buffering_size      = 5
      compression_format  = "GZIP"

      cloudwatch_logging_options {
        enabled         = true
        log_group_name  = aws_cloudwatch_log_group.firehose[0].name
        log_stream_name = aws_cloudwatch_log_stream.backup[0].name
      }
    }
  }

  depends_on = [aws_iam_role_policy.firehose]
}

# ------------------------------------------------------------------ CloudWatch metric stream

resource "aws_iam_role" "metric_stream" {
  count       = var.enable_metric_stream ? 1 : 0
  name_prefix = "${var.name}-stream-"
  description = "Lets the CloudWatch metric stream write to the Opsvorn delivery stream"
  tags        = var.tags

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "streams.metrics.cloudwatch.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "metric_stream" {
  count = var.enable_metric_stream ? 1 : 0
  name  = "opsvorn-metric-stream"
  role  = aws_iam_role.metric_stream[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["firehose:PutRecord", "firehose:PutRecordBatch"]
      Resource = aws_kinesis_firehose_delivery_stream.metrics[0].arn
    }]
  })
}

resource "aws_cloudwatch_metric_stream" "this" {
  count         = var.enable_metric_stream ? 1 : 0
  name          = "${var.name}-metrics"
  role_arn      = aws_iam_role.metric_stream[0].arn
  firehose_arn  = aws_kinesis_firehose_delivery_stream.metrics[0].arn
  output_format = var.metric_stream_format
  tags          = var.tags

  dynamic "include_filter" {
    for_each = var.include_namespaces
    content {
      namespace = include_filter.value
    }
  }

  dynamic "exclude_filter" {
    for_each = var.exclude_namespaces
    content {
      namespace = exclude_filter.value
    }
  }

  dynamic "statistics_configuration" {
    for_each = var.stream_percentiles ? [1] : []
    content {
      additional_statistics = ["p50", "p90", "p95", "p99"]

      dynamic "include_metric" {
        for_each = local.percentile_metrics
        content {
          namespace   = include_metric.value.namespace
          metric_name = include_metric.value.metric_name
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = length(var.include_namespaces) == 0 || length(var.exclude_namespaces) == 0
      error_message = "Set include_namespaces or exclude_namespaces, not both."
    }
  }

  depends_on = [aws_iam_role_policy.metric_stream]
}

# ------------------------------------------------------------------ CloudWatch Logs subscriptions

resource "aws_iam_role" "logs_subscription" {
  count       = var.enable_logs ? 1 : 0
  name_prefix = "${var.name}-logs-"
  description = "Lets CloudWatch Logs subscription filters write to the Opsvorn delivery stream"
  tags        = var.tags

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "logs.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringLike = { "aws:SourceArn" = "arn:${local.partition}:logs:*:${local.account_id}:*" } }
    }]
  })
}

resource "aws_iam_role_policy" "logs_subscription" {
  count = var.enable_logs ? 1 : 0
  name  = "opsvorn-logs-subscription"
  role  = aws_iam_role.logs_subscription[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["firehose:PutRecord", "firehose:PutRecordBatch"]
      Resource = aws_kinesis_firehose_delivery_stream.logs[0].arn
    }]
  })
}

# Every log group except Firehose's own error log (which would loop back into the stream).
resource "aws_cloudwatch_log_account_policy" "subscription" {
  count              = var.enable_logs && var.subscribe_all_log_groups ? 1 : 0
  policy_name        = "${var.name}-logs"
  policy_type        = "SUBSCRIPTION_FILTER_POLICY"
  scope              = "ALL"
  selection_criteria = "LogGroupName NOT IN [\"${aws_cloudwatch_log_group.firehose[0].name}\"]"

  policy_document = jsonencode({
    DestinationArn = aws_kinesis_firehose_delivery_stream.logs[0].arn
    RoleArn        = aws_iam_role.logs_subscription[0].arn
    FilterPattern  = var.log_filter_pattern
  })

  depends_on = [aws_iam_role_policy.logs_subscription]
}

resource "aws_cloudwatch_log_subscription_filter" "listed" {
  for_each        = local.subscribed_log_groups
  name            = "${var.name}-logs"
  log_group_name  = each.value
  filter_pattern  = var.log_filter_pattern
  destination_arn = aws_kinesis_firehose_delivery_stream.logs[0].arn
  role_arn        = aws_iam_role.logs_subscription[0].arn

  depends_on = [aws_iam_role_policy.logs_subscription]
}

# ------------------------------------------------------------------ CloudWatch alarms → SNS → Opsvorn

# Not KMS-encrypted: CloudWatch alarms cannot publish to topics encrypted with the AWS managed key.
resource "aws_sns_topic" "alarms" {
  count        = var.enable_alarms ? 1 : 0
  name         = "${var.name}-alarms"
  display_name = "Opsvorn alarms"
  tags         = var.tags
}

resource "aws_sns_topic_subscription" "alarms" {
  count                  = var.enable_alarms ? 1 : 0
  topic_arn              = aws_sns_topic.alarms[0].arn
  protocol               = startswith(var.alarm_webhook_url, "https:") ? "https" : "http"
  endpoint               = var.alarm_webhook_url
  endpoint_auto_confirms = true

  delivery_policy = jsonencode({
    healthyRetryPolicy = {
      numRetries         = 20
      numNoDelayRetries  = 0
      minDelayTarget     = 5
      maxDelayTarget     = 60
      numMinDelayRetries = 3
      numMaxDelayRetries = 10
      backoffFunction    = "exponential"
    }
    throttlePolicy = { maxReceivesPerSecond = 10 }
  })

  lifecycle {
    precondition {
      condition     = can(regex("^https?://\\S+$", var.alarm_webhook_url))
      error_message = "alarm_webhook_url (an Opsvorn CloudWatch integration URL) is required when enable_alarms is true."
    }
  }
}

# ------------------------------------------------------------------ EventBridge → Opsvorn

resource "aws_cloudwatch_event_connection" "opsvorn" {
  count              = var.enable_events ? 1 : 0
  name               = "${var.name}-events"
  description        = "Opsvorn ingest key"
  authorization_type = "API_KEY"

  auth_parameters {
    api_key {
      key   = "X-Opsvorn-Key"
      value = var.ingest_key
    }
  }
}

resource "aws_cloudwatch_event_api_destination" "opsvorn" {
  count                            = var.enable_events ? 1 : 0
  name                             = "${var.name}-events"
  description                      = "Opsvorn change events"
  connection_arn                   = aws_cloudwatch_event_connection.opsvorn[0].arn
  http_method                      = "POST"
  invocation_endpoint              = "${var.opsvorn_url}/aws/events"
  invocation_rate_limit_per_second = 20
}

resource "aws_iam_role" "events" {
  count       = var.enable_events ? 1 : 0
  name_prefix = "${var.name}-events-"
  description = "Lets EventBridge rules invoke the Opsvorn API destination"
  tags        = var.tags

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "events" {
  count = var.enable_events ? 1 : 0
  name  = "opsvorn-api-destination"
  role  = aws_iam_role.events[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "events:InvokeApiDestination"
      Resource = aws_cloudwatch_event_api_destination.opsvorn[0].arn
    }]
  })
}

resource "aws_cloudwatch_event_rule" "changes" {
  count         = var.enable_events ? 1 : 0
  name          = "${var.name}-changes"
  description   = "Deployments, instance and Auto Scaling changes, AWS Health and alarm state changes for Opsvorn"
  event_pattern = jsonencode(local.change_event_pattern)
  tags          = var.tags
}

resource "aws_cloudwatch_event_target" "changes" {
  count     = var.enable_events ? 1 : 0
  rule      = aws_cloudwatch_event_rule.changes[0].name
  target_id = "opsvorn"
  arn       = aws_cloudwatch_event_api_destination.opsvorn[0].arn
  role_arn  = aws_iam_role.events[0].arn

  retry_policy {
    maximum_event_age_in_seconds = 3600
    maximum_retry_attempts       = 20
  }
}

resource "aws_cloudwatch_event_rule" "cloudtrail" {
  count       = var.enable_events && var.forward_cloudtrail_writes ? 1 : 0
  name        = "${var.name}-cloudtrail"
  description = "CloudTrail management write calls for Opsvorn (without plumbing calls)"
  tags        = var.tags

  event_pattern = jsonencode({
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      readOnly  = [false]
      eventName = [{ "anything-but" = local.cloudtrail_noisy_writes }]
    }
  })
}

resource "aws_cloudwatch_event_target" "cloudtrail" {
  count     = var.enable_events && var.forward_cloudtrail_writes ? 1 : 0
  rule      = aws_cloudwatch_event_rule.cloudtrail[0].name
  target_id = "opsvorn"
  arn       = aws_cloudwatch_event_api_destination.opsvorn[0].arn
  role_arn  = aws_iam_role.events[0].arn

  retry_policy {
    maximum_event_age_in_seconds = 3600
    maximum_retry_attempts       = 20
  }
}
