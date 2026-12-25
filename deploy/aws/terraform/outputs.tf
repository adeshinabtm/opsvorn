output "polling_role_arn" {
  description = "Paste into Opsvorn (AWS account, Role ARN)."
  value       = try(aws_iam_role.polling[0].arn, null)
}

output "metric_stream_name" {
  value = try(aws_cloudwatch_metric_stream.this[0].name, null)
}

output "metrics_delivery_stream_arn" {
  value = try(aws_kinesis_firehose_delivery_stream.metrics[0].arn, null)
}

output "logs_delivery_stream_arn" {
  description = "Destination for more subscription filters (with logs_subscription_role_arn)."
  value       = try(aws_kinesis_firehose_delivery_stream.logs[0].arn, null)
}

output "logs_subscription_role_arn" {
  value = try(aws_iam_role.logs_subscription[0].arn, null)
}

output "failed_data_bucket" {
  description = "Deliveries Opsvorn did not accept, kept 30 days."
  value       = try(aws_s3_bucket.failed[0].id, null)
}

output "alarm_topic_arn" {
  description = "Add this topic to the ALARM and OK actions of the alarms that should page."
  value       = try(aws_sns_topic.alarms[0].arn, null)
}

output "events_api_destination_arn" {
  description = "Target for more EventBridge rules (with events_role_arn)."
  value       = try(aws_cloudwatch_event_api_destination.opsvorn[0].arn, null)
}

output "events_role_arn" {
  value = try(aws_iam_role.events[0].arn, null)
}
