variable "name" {
  description = "Prefix of the names of the resources this module creates."
  type        = string
  default     = "opsvorn"

  validation {
    condition     = can(regex("^[A-Za-z][A-Za-z0-9-]{0,23}$", var.name))
    error_message = "name must be 1-24 letters, digits or dashes, starting with a letter."
  }
}

variable "tags" {
  description = "Tags for every resource that supports them."
  type        = map(string)
  default     = {}
}

variable "opsvorn_url" {
  description = "Public https URL of your Opsvorn server, without a trailing slash."
  type        = string

  validation {
    condition     = can(regex("^https://[^\\s/]+(/\\S*)?[^\\s/]$", var.opsvorn_url))
    error_message = "opsvorn_url must be an https URL without a trailing slash."
  }
}

variable "ingest_key" {
  description = "Opsvorn ingest key (vgi_...) that Data Firehose and EventBridge send with every request."
  type        = string
  sensitive   = true
}

# ------------------------------------------------------------------ polling role

variable "create_polling_role" {
  description = "Create the read-only IAM role Opsvorn assumes to poll CloudWatch, EC2 and tags (in one region only: IAM is global)."
  type        = bool
  default     = true
}

variable "opsvorn_principal_arn" {
  description = "The IAM role or user your Opsvorn server runs as (shown in Opsvorn's AWS setup)."
  type        = string
  default     = ""
}

variable "external_id" {
  description = "External ID Opsvorn sends when it assumes the polling role (shown in Opsvorn's AWS setup)."
  type        = string
  default     = ""
}

# ------------------------------------------------------------------ metric stream

variable "enable_metric_stream" {
  description = "Stream CloudWatch metrics to Opsvorn through Data Firehose."
  type        = bool
  default     = true
}

variable "metric_stream_format" {
  description = "opentelemetry1.0 or json."
  type        = string
  default     = "opentelemetry1.0"

  validation {
    condition     = contains(["opentelemetry1.0", "json"], var.metric_stream_format)
    error_message = "metric_stream_format must be opentelemetry1.0 or json."
  }
}

variable "include_namespaces" {
  description = "Stream only these namespaces (AWS/EC2, AWS/RDS...). Empty streams every namespace not excluded."
  type        = list(string)
  default     = []
}

variable "exclude_namespaces" {
  description = "Stream every namespace except these (cannot be combined with include_namespaces)."
  type        = list(string)
  default     = []
}

variable "stream_percentiles" {
  description = "Also stream p50, p90, p95 and p99 of latency metrics (Lambda, ALB, API Gateway, DynamoDB)."
  type        = bool
  default     = false
}

# ------------------------------------------------------------------ logs

variable "enable_logs" {
  description = "Send CloudWatch Logs to Opsvorn through Data Firehose."
  type        = bool
  default     = false
}

variable "subscribe_all_log_groups" {
  description = "Subscribe every log group of the account and region (an account-level subscription filter policy)."
  type        = bool
  default     = false
}

variable "log_group_names" {
  description = "Log groups to subscribe when not subscribing all of them."
  type        = list(string)
  default     = []
}

variable "log_filter_pattern" {
  description = "CloudWatch Logs filter pattern; empty sends every log event."
  type        = string
  default     = ""
}

# ------------------------------------------------------------------ alarms and events

variable "enable_alarms" {
  description = "Create an SNS topic that delivers CloudWatch alarm state changes to an Opsvorn service."
  type        = bool
  default     = false
}

variable "alarm_webhook_url" {
  description = "The CloudWatch integration URL of an Opsvorn service (.../api/v1/integrations/<token>/cloudwatch)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "enable_events" {
  description = "Send deployments, instance changes, AWS Health and alarm state changes to Opsvorn as change events."
  type        = bool
  default     = false
}

variable "forward_cloudtrail_writes" {
  description = "Also send CloudTrail management write calls (needs a trail; noisy API calls are filtered out)."
  type        = bool
  default     = false
}
