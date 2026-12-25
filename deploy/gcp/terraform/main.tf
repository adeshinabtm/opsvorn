# Streams Google Cloud logs, Cloud Build and Cloud Deploy events and Cloud Monitoring alerts to
# Opsvorn, and creates a read-only service account for Opsvorn's metrics poller. See README.md.

terraform {
  required_version = ">= 1.5"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0"
    }
  }
}

provider "google" {
  project = var.project_id
}

data "google_project" "this" {
  project_id = var.project_id
}

locals {
  base_url = trimsuffix(var.opsvorn_endpoint, "/")
  # The audience Opsvorn checks. Pub/Sub would otherwise use the push URL,
  # which holds the ingest key.
  audience = "${local.base_url}/gcp"
  # Google's Pub/Sub service agent: mints the push tokens and handles dead-lettering.
  pubsub_agent = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
  key_query    = "api_key=${urlencode(var.opsvorn_ingest_key)}"
}

resource "google_project_service" "pubsub" {
  project            = var.project_id
  service            = "pubsub.googleapis.com"
  disable_on_destroy = false
}

resource "google_project_service" "iamcredentials" {
  count              = length(var.reader_impersonators) > 0 ? 1 : 0
  project            = var.project_id
  service            = "iamcredentials.googleapis.com"
  disable_on_destroy = false
}

# ---- Logs: sink -> topic -> push subscription -> POST /gcp/logs

resource "google_pubsub_topic" "logs" {
  name       = "${var.name}-logs"
  depends_on = [google_project_service.pubsub]
}

resource "google_logging_project_sink" "logs" {
  name                   = "${var.name}-logs"
  destination            = "pubsub.googleapis.com/${google_pubsub_topic.logs.id}"
  filter                 = var.log_filter
  unique_writer_identity = true
}

resource "google_pubsub_topic_iam_member" "sink_publisher" {
  topic  = google_pubsub_topic.logs.id
  role   = "roles/pubsub.publisher"
  member = google_logging_project_sink.logs.writer_identity
}

resource "google_service_account" "push" {
  count        = var.push_oidc ? 1 : 0
  account_id   = "${var.name}-push"
  display_name = "Opsvorn Pub/Sub push"
  description  = "Identity of the OIDC tokens Pub/Sub sends with pushes to Opsvorn"
}

# Needed for projects created before April 8, 2021; harmless after.
resource "google_service_account_iam_member" "push_token_creator" {
  count              = var.push_oidc ? 1 : 0
  service_account_id = google_service_account.push[0].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = local.pubsub_agent
}

resource "google_pubsub_topic" "dead_letter" {
  count      = var.dead_letter ? 1 : 0
  name       = "${var.name}-dead-letter"
  depends_on = [google_project_service.pubsub]
}

# Keeps dead-lettered messages for 7 days, to inspect or replay.
resource "google_pubsub_subscription" "dead_letter" {
  count                      = var.dead_letter ? 1 : 0
  name                       = "${var.name}-dead-letter"
  topic                      = google_pubsub_topic.dead_letter[0].id
  message_retention_duration = "604800s"

  expiration_policy {
    ttl = ""
  }
}

resource "google_pubsub_topic_iam_member" "dead_letter_publisher" {
  count  = var.dead_letter ? 1 : 0
  topic  = google_pubsub_topic.dead_letter[0].id
  role   = "roles/pubsub.publisher"
  member = local.pubsub_agent
}

resource "google_pubsub_subscription" "logs" {
  name                       = "${var.name}-logs-push"
  topic                      = google_pubsub_topic.logs.id
  ack_deadline_seconds       = 60
  message_retention_duration = "604800s"

  push_config {
    push_endpoint = "${local.base_url}/gcp/logs?${local.key_query}"

    dynamic "oidc_token" {
      for_each = var.push_oidc ? [1] : []
      content {
        service_account_email = google_service_account.push[0].email
        audience              = local.audience
      }
    }
  }

  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "600s"
  }

  dynamic "dead_letter_policy" {
    for_each = var.dead_letter ? [1] : []
    content {
      dead_letter_topic     = google_pubsub_topic.dead_letter[0].id
      max_delivery_attempts = var.max_delivery_attempts
    }
  }

  expiration_policy {
    ttl = ""
  }

  depends_on = [google_service_account_iam_member.push_token_creator, google_pubsub_topic_iam_member.dead_letter_publisher]
}

# ---- Change events: Cloud Build and Cloud Deploy topics -> POST /gcp/events

resource "google_pubsub_topic" "events" {
  for_each   = var.create_event_topics ? toset(var.event_topics) : toset([])
  name       = each.value
  depends_on = [google_project_service.pubsub]
}

resource "google_pubsub_subscription" "events" {
  for_each                   = toset(var.event_topics)
  name                       = "${var.name}-${each.value}-push"
  topic                      = "projects/${var.project_id}/topics/${each.value}"
  ack_deadline_seconds       = 60
  message_retention_duration = "604800s"

  push_config {
    push_endpoint = "${local.base_url}/gcp/events?${local.key_query}"

    dynamic "oidc_token" {
      for_each = var.push_oidc ? [1] : []
      content {
        service_account_email = google_service_account.push[0].email
        audience              = local.audience
      }
    }
  }

  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "600s"
  }

  dynamic "dead_letter_policy" {
    for_each = var.dead_letter ? [1] : []
    content {
      dead_letter_topic     = google_pubsub_topic.dead_letter[0].id
      max_delivery_attempts = var.max_delivery_attempts
    }
  }

  expiration_policy {
    ttl = ""
  }

  depends_on = [google_pubsub_topic.events, google_service_account_iam_member.push_token_creator, google_pubsub_topic_iam_member.dead_letter_publisher]
}

# Dead-lettering also needs the service agent to acknowledge on the source subscriptions.
resource "google_pubsub_subscription_iam_member" "dead_letter_subscriber" {
  for_each     = var.dead_letter ? merge({ logs = google_pubsub_subscription.logs.id }, { for k, s in google_pubsub_subscription.events : k => s.id }) : {}
  subscription = each.value
  role         = "roles/pubsub.subscriber"
  member       = local.pubsub_agent
}

# ---- Alerts: a webhook notification channel to Opsvorn's gcp-monitoring integration

resource "google_monitoring_notification_channel" "opsvorn" {
  count        = var.alerts_webhook_url == "" ? 0 : 1
  display_name = "Opsvorn"
  type         = "webhook_tokenauth"
  labels = {
    url = var.alerts_webhook_url
  }
}

# ---- Metrics: a read-only service account for Opsvorn's poller

resource "google_service_account" "reader" {
  count        = var.create_reader ? 1 : 0
  account_id   = "${var.name}-reader"
  display_name = "Opsvorn metrics reader"
  description  = "Read-only access for Opsvorn's Cloud Monitoring and Compute Engine poller"
}

resource "google_project_iam_member" "reader" {
  for_each = var.create_reader ? toset(["roles/monitoring.viewer", "roles/compute.viewer"]) : toset([])
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.reader[0].email}"
}

resource "google_service_account_iam_member" "reader_impersonators" {
  for_each           = var.create_reader ? toset(var.reader_impersonators) : toset([])
  service_account_id = google_service_account.reader[0].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = each.value
}
