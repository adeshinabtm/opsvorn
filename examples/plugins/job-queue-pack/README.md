# Job queue pack

An integration pack for background job queues (Sidekiq, Celery, BullMQ or your own) that report over
StatsD: a dashboard plus backlog, staleness and failure monitors. Packs-only plugins ship no code.

## What it adds

- **Pack "Job queue"** (`job-queue`) in *Integrations → Packs*. Install the pack there to create its
  dashboard and monitors; uninstalling the plugin removes the pack from the catalog unless you
  installed it.

## Metrics it expects

Send these over StatsD (or any metrics intake), tagged with `queue`:

| Metric | Kind |
| --- | --- |
| `jobs.queue_depth` | gauge: jobs waiting in the queue |
| `jobs.oldest_age` | gauge: seconds the oldest waiting job has waited |
| `jobs.enqueued` | count |
| `jobs.processed` | count |
| `jobs.failed` | count |
| `jobs.duration` | gauge: run time of a job in milliseconds |

## Permissions

None.
