output "log_topic" {
  description = "Topic the log sink writes to."
  value       = google_pubsub_topic.logs.id
}

output "log_sink_writer_identity" {
  description = "Identity the log sink publishes as."
  value       = google_logging_project_sink.logs.writer_identity
}

output "push_subscriptions" {
  description = "Push subscriptions to Vigil."
  value       = concat([google_pubsub_subscription.logs.id], [for s in google_pubsub_subscription.events : s.id])
}

output "dead_letter_subscription" {
  description = "Pull subscription holding messages Vigil did not accept (pull them with gcloud pubsub subscriptions pull)."
  value       = var.dead_letter ? google_pubsub_subscription.dead_letter[0].id : null
}

output "vigil_server_env" {
  description = "Environment of the Vigil server, so it checks the OIDC token of every push."
  value = var.push_oidc ? {
    VIGIL_GCP_PUSH_AUDIENCE        = local.audience
    VIGIL_GCP_PUSH_SERVICE_ACCOUNT = google_service_account.push[0].email
  } : {}
}

output "notification_channel" {
  description = "Notification channel to add to alerting policies."
  value       = var.alerts_webhook_url == "" ? null : google_monitoring_notification_channel.vigil[0].id
}

output "reader_service_account" {
  description = "Service account to use in Vigil's Google Cloud account (a key of it, or impersonation)."
  value       = var.create_reader ? google_service_account.reader[0].email : null
}
