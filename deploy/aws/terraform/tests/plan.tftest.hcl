mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
}

variables {
  opsvorn_url           = "https://opsvorn.example.com"
  ingest_key          = "vgi_test"
  opsvorn_principal_arn = "arn:aws:iam::999999999999:role/opsvorn"
  external_id         = "ext-123"
}

run "defaults" {
  command = plan

  assert {
    condition     = length(aws_iam_role.polling) == 1 && length(aws_kinesis_firehose_delivery_stream.metrics) == 1
    error_message = "polling role and metrics stream expected"
  }
  assert {
    condition     = length(aws_kinesis_firehose_delivery_stream.logs) == 0 && length(aws_sns_topic.alarms) == 0 && length(aws_cloudwatch_event_rule.changes) == 0
    error_message = "logs, alarms and events are off by default"
  }
  assert {
    condition     = aws_cloudwatch_metric_stream.this[0].output_format == "opentelemetry1.0"
    error_message = "OTel 1.0 by default"
  }
  assert {
    condition     = aws_kinesis_firehose_delivery_stream.metrics[0].http_endpoint_configuration[0].url == "https://opsvorn.example.com/aws/firehose"
    error_message = "firehose url"
  }
  assert {
    condition     = jsondecode(aws_iam_role.polling[0].assume_role_policy).Statement[0].Condition.StringEquals["sts:ExternalId"] == "ext-123"
    error_message = "external id in trust policy"
  }
}

run "everything" {
  command = plan

  variables {
    metric_stream_format      = "json"
    include_namespaces        = ["AWS/EC2", "AWS/Lambda"]
    stream_percentiles        = true
    enable_logs               = true
    log_group_names           = ["/aws/lambda/checkout", "/ecs/web"]
    log_filter_pattern        = "-DEBUG"
    enable_alarms             = true
    alarm_webhook_url         = "https://opsvorn.example.com/api/v1/integrations/abc/cloudwatch"
    enable_events             = true
    forward_cloudtrail_writes = true
  }

  assert {
    condition     = length(aws_cloudwatch_log_subscription_filter.listed) == 2 && length(aws_cloudwatch_log_account_policy.subscription) == 0
    error_message = "two listed subscriptions"
  }
  assert {
    condition     = aws_cloudwatch_log_subscription_filter.listed["/ecs/web"].filter_pattern == "-DEBUG"
    error_message = "filter pattern"
  }
  assert {
    condition     = aws_cloudwatch_metric_stream.this[0].output_format == "json" && length(aws_cloudwatch_metric_stream.this[0].include_filter) == 2
    error_message = "json stream with two include filters"
  }
  assert {
    condition     = length(tolist(aws_cloudwatch_metric_stream.this[0].statistics_configuration)[0].include_metric) == 6
    error_message = "six percentile metrics"
  }
  assert {
    condition     = aws_sns_topic_subscription.alarms[0].protocol == "https"
    error_message = "https subscription"
  }
  assert {
    condition     = length(aws_cloudwatch_event_rule.cloudtrail) == 1 && length(aws_cloudwatch_event_target.changes) == 1
    error_message = "event rules"
  }
}

run "all_log_groups" {
  command = plan

  variables {
    create_polling_role      = false
    opsvorn_principal_arn      = ""
    enable_metric_stream     = false
    enable_logs              = true
    subscribe_all_log_groups = true
    log_group_names          = ["/ignored"]
  }

  assert {
    condition     = length(aws_cloudwatch_log_account_policy.subscription) == 1 && length(aws_cloudwatch_log_subscription_filter.listed) == 0
    error_message = "account policy instead of listed filters"
  }
  assert {
    condition     = length(aws_iam_role.polling) == 0 && length(aws_cloudwatch_metric_stream.this) == 0 && length(aws_s3_bucket.failed) == 1
    error_message = "no role or stream, bucket for logs"
  }
}

run "include_and_exclude" {
  command = plan
  variables {
    include_namespaces = ["AWS/EC2"]
    exclude_namespaces = ["AWS/S3"]
  }
  expect_failures = [aws_cloudwatch_metric_stream.this]
}

run "role_without_principal" {
  command = plan
  variables {
    opsvorn_principal_arn = ""
  }
  expect_failures = [aws_iam_role.polling]
}

run "alarms_without_url" {
  command = plan
  variables {
    enable_alarms = true
  }
  expect_failures = [aws_sns_topic_subscription.alarms]
}

run "http_url_rejected" {
  command = plan
  variables {
    opsvorn_url = "http://opsvorn.example.com/"
  }
  expect_failures = [var.opsvorn_url]
}
