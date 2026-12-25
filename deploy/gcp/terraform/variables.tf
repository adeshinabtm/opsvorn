variable "project_id" {
  description = "Google Cloud project to collect from."
  type        = string
}

variable "opsvorn_endpoint" {
  description = "Opsvorn's public base URL (HTTPS, reachable from Google). Pub/Sub pushes to <opsvorn_endpoint>/gcp/logs and /gcp/events."
  type        = string

  validation {
    condition     = can(regex("^https://", var.opsvorn_endpoint))
    error_message = "Pub/Sub only pushes to https:// endpoints."
  }
}

variable "opsvorn_ingest_key" {
  description = "An Opsvorn ingest key. It goes in the push URLs (Pub/Sub can't send custom headers), so it is stored in the Terraform state."
  type        = string
  sensitive   = true
}

variable "name" {
  description = "Prefix of the resource names."
  type        = string
  default     = "opsvorn"
}

variable "log_filter" {
  description = "Cloud Logging filter of the log sink. The default sends every log except Data Access audit logs, which can be very large when enabled. Use \"\" for everything."
  type        = string
  default     = "NOT log_id(\"cloudaudit.googleapis.com/data_access\")"
}

variable "push_oidc" {
  description = "Sign pushes with an OIDC token of a dedicated service account. Require it on the Google Cloud page in Opsvorn, so that a leaked ingest key alone is not enough to push (see README.md)."
  type        = bool
  default     = true
}

variable "dead_letter" {
  description = "After max_delivery_attempts failed pushes, move a message to a dead-letter topic (kept 7 days in a pull subscription) instead of retrying it until it expires."
  type        = bool
  default     = true
}

variable "max_delivery_attempts" {
  description = "Push attempts before a message goes to the dead-letter topic (5 to 100)."
  type        = number
  default     = 20

  validation {
    condition     = var.max_delivery_attempts >= 5 && var.max_delivery_attempts <= 100
    error_message = "Pub/Sub allows 5 to 100 delivery attempts."
  }
}

variable "event_topics" {
  description = "Topics whose messages become change events in Opsvorn (POST /gcp/events): cloud-builds (Cloud Build) and clouddeploy-operations (Cloud Deploy). [] to skip."
  type        = list(string)
  default     = ["cloud-builds", "clouddeploy-operations"]
}

variable "create_event_topics" {
  description = "Create the event_topics. Set to false when they already exist in the project."
  type        = bool
  default     = true
}

variable "alerts_webhook_url" {
  description = "URL of an Opsvorn \"Google Cloud Monitoring\" integration (https://<opsvorn>/api/v1/integrations/<token>/gcp-monitoring). Creates a webhook notification channel to add to alerting policies. Empty to skip."
  type        = string
  default     = ""
}

variable "create_reader" {
  description = "Create a service account with Monitoring Viewer and Compute Viewer for Opsvorn's metrics poller."
  type        = bool
  default     = true
}

variable "reader_impersonators" {
  description = "Principals allowed to impersonate the reader service account, e.g. [\"serviceAccount:monitoring@other-project.iam.gserviceaccount.com\"], when one key should read several projects (see README.md)."
  type        = list(string)
  default     = []
}
