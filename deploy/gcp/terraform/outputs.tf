output "log_topic" {
  description = "Topic the log sink writes to."
  value       = google_pubsub_topic.logs.id
}

output "log_sink_writer_identity" {
  description = "Identity the log sink publishes as."
  value       = google_logging_project_sink.logs.writer_identity
}

output "push_subscriptions" {
  description = "Push subscriptions to Opsvorn."
  value       = concat([google_pubsub_subscription.logs.id], [for s in google_pubsub_subscription.events : s.id])
}

output "dead_letter_subscription" {
  description = "Pull subscription holding messages Opsvorn did not accept (pull them with gcloud pubsub subscriptions pull)."
  value       = var.dead_letter ? google_pubsub_subscription.dead_letter[0].id : null
}

output "push_service_account" {
  description = "Service account that signs the pushes. Require its signature on the Google Cloud page in Opsvorn (see README.md)."
  value       = var.push_oidc ? google_service_account.push[0].email : null
}

output "notification_channel" {
  description = "Notification channel to add to alerting policies."
  value       = var.alerts_webhook_url == "" ? null : google_monitoring_notification_channel.opsvorn[0].id
}

output "reader_service_account" {
  description = "Service account to use in Opsvorn's Google Cloud account (a key of it, or impersonation)."
  value       = var.create_reader ? google_service_account.reader[0].email : null
}
