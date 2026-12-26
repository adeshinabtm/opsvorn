# Dev tools: source control, CI/CD and feature flags

Opsvorn takes in what changes your systems: commits and pull requests, CI pipeline runs and test
results, deployments and feature-flag changes. With them it computes the DORA metrics on
**Delivery** (`/delivery`, see [delivery](../telemetry/delivery.md)), shows pipelines, jobs and
tests on **CI Visibility** (`/ci`, see [CI Visibility](../telemetry/ci.md)) and draws every
deployment and flag change as a change event on charts, on `/events` and in root cause analysis.

There are four ways in:

| Way | URL | Auth | For |
| --- | --- | --- | --- |
| Signed webhooks | `POST /webhooks/<provider>/<token>` | The token in the URL plus the provider's signature or secret header | GitHub, GitLab, Bitbucket Cloud, Jenkins, CircleCI, Buildkite, Argo CD, Flux, LaunchDarkly, Unleash, Flagsmith, GrowthBook, ConfigCat, Split |
| Opsvorn intake API | `POST /intake/v1/deployments`, `/intake/v1/ci/pipelines`, `/intake/v1/ci/junit` | An ingest key | Any CI or deploy tool, the GitHub composite action, scripts |
| Datadog-compatible API | `POST /api/v2/dora/deployment`, `/api/v2/dora/failure`, `/api/v2/ci/pipeline` | An ingest key in `DD-API-KEY` | `datadog-ci`, Datadog API clients and scripts written for Datadog |
| OpenTelemetry CI/CD spans | `POST /v1/traces` (OTLP), like any trace | An ingest key | The Jenkins OpenTelemetry plugin, the Collector's GitHub receiver and other exporters of the OpenTelemetry CI/CD semantic conventions |

All of them live at the root of the Opsvorn URL (`OPSVORN_BASE_URL`), next to the other intake
endpoints.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/devtools/providers/` | One adapter per provider: signature check, parser, normalizer, signed sample events |
| `apps/server/src/telemetry/devtools/webhooks.ts` | The delivery pipeline: verify → parse → dedupe → normalize → store, with the delivery log |
| `apps/server/src/telemetry/devtools/generic.ts`, `junit.ts` | The intake API schemas and the JUnit XML reader |
| `apps/server/src/telemetry/devtools/datadog.ts` | The Datadog-compatible CI pipeline and DORA bodies |
| `apps/server/src/telemetry/devtools/otel-ci.ts` | Pipeline runs read from OpenTelemetry CI/CD spans |
| `apps/server/src/api/devtools-intake.ts` | The root webhook and intake routes, their limits and rate limits |
| `apps/server/src/api/devtools.ts` | The Opsvorn API under `/api/v1/devtools` and `/api/v1/ci` |
| `apps/server/src/telemetry/devtools/alert-sources.ts` | Datadog, Sentry and New Relic alert webhooks for paging (routes in `api/integrations.ts`) |
| `apps/web/src/pages/data-sources/devtools/` | Data sources → **Dev tools**: provider cards, connect flows, deliveries, test button, guides |
| `deploy/github-action/` | The composite GitHub Action (`action.yml`, `opsvorn.sh`), served as `/install/github-action.tgz` |
| `deploy/argocd/opsvorn-notifications.yaml`, `deploy/flux/opsvorn-provider.yaml` | The Argo CD notifications service, template and triggers; the Flux Provider, Alert and Secret. Served as `/install/argocd-notifications.yaml` and `/install/flux-notifications.yaml` |
| `apps/server/test/devtools-*.test.ts`, `ci-visibility.test.ts` | Tests (signatures, normalizers, idempotency, DORA, CI, API) |

## Set up

Every webhook integration is created in Opsvorn first: **Data sources → Dev tools → Connect**
(admin). Opsvorn shows the webhook URL once, with its secret when Opsvorn generates it, and lists the
provider's own setup steps with the events to tick. The URL and the secret are stored sealed and
never returned again; **Rotate** issues new ones. Each integration has a **Deliveries** tab with
the last 200 deliveries (event, outcome, reason, HTTP status, what was stored) and a **Send test
event** button that signs a sample payload with the stored secret and runs it through the whole
pipeline without storing anything.

### GitHub

1. Opsvorn: Dev tools → GitHub → Connect. Copy the URL (`<opsvorn>/webhooks/github/<token>`) and the
   secret.
2. GitHub: the repository (or organization) → **Settings → Webhooks → Add webhook**.
   - Payload URL: the Opsvorn URL. Content type: `application/json` (form-encoded payloads are
     accepted too).
   - Secret: the Opsvorn secret.
   - "Let me select individual events": **Pushes, Pull requests, Deployments, Deployment
     statuses, Releases, Workflow runs, Workflow jobs**.
3. GitHub sends a `ping` right away; it shows as "Ping received" on the Deliveries tab.

The same steps via the API (the token needs admin rights on the repository):

```sh
gh api repos/OWNER/REPO/hooks --method POST \
  -f name=web -F active=true \
  -f 'config[url]=https://opsvorn.example.com/webhooks/github/<token>' \
  -f 'config[content_type]=json' -f 'config[secret]=<secret>' \
  -f 'events[]=push' -f 'events[]=pull_request' -f 'events[]=deployment' \
  -f 'events[]=deployment_status' -f 'events[]=release' \
  -f 'events[]=workflow_run' -f 'events[]=workflow_job'
```

An organization webhook (`orgs/OWNER/hooks`) covers every repository at once.

### GitLab

1. Opsvorn: Dev tools → GitLab → Connect. Copy the URL and the secret token.
2. GitLab: the project (or group, GitLab Premium) → **Settings → Webhooks → Add new webhook**.
   URL and Secret token from Opsvorn; triggers: **Push, Tag push, Merge request, Pipeline, Job,
   Deployment, Releases, Feature flag** events. Keep SSL verification on.
3. **Test → Push events** sends a delivery you can see in Opsvorn.

Via the API:

```sh
curl -sS --request POST "https://gitlab.com/api/v4/projects/<id>/hooks" \
  --header "PRIVATE-TOKEN: $GITLAB_TOKEN" \
  --data-urlencode "url=https://opsvorn.example.com/webhooks/gitlab/<token>" \
  --data-urlencode "token=<secret>" \
  --data "push_events=true&tag_push_events=true&merge_requests_events=true&pipeline_events=true" \
  --data "job_events=true&deployment_events=true&releases_events=true&feature_flag_events=true" \
  --data "enable_ssl_verification=true"
```

Self-managed GitLab works the same way. If you give the integration a Standard Webhooks signing
secret (`whsec_…`) instead of a plain token, Opsvorn checks the `webhook-signature` header instead of
`X-Gitlab-Token`.

### Bitbucket Cloud

1. Opsvorn: Dev tools → Bitbucket Cloud → Connect. Copy the URL and the secret.
2. Bitbucket: the repository → **Repository settings → Webhooks → Add webhook** (or **Workspace
   settings → Webhooks** for every repository of the workspace). Title `Opsvorn`, URL and Secret from
   Opsvorn, then **Choose from a full list of triggers**: Repository **Push**, **Build status
   created**, **Build status updated**; Pull Request **Created**, **Updated**, **Merged**,
   **Declined**.
3. **View requests** on the webhook lists each delivery with Opsvorn's answer, like the Deliveries tab.

Via the API, with a repository access token that has the `webhook` scope (for a workspace webhook,
`POST /2.0/workspaces/<workspace>/hooks` as a workspace admin):

```sh
curl -sS -X POST "https://api.bitbucket.org/2.0/repositories/<workspace>/<repo>/hooks" \
  -H "Authorization: Bearer $BITBUCKET_TOKEN" -H 'Content-Type: application/json' \
  --data-binary '{"description": "Opsvorn", "active": true,
    "url": "https://opsvorn.example.com/webhooks/bitbucket/<token>", "secret": "<secret>",
    "events": ["repo:push", "repo:commit_status_created", "repo:commit_status_updated",
      "pullrequest:created", "pullrequest:updated", "pullrequest:fulfilled", "pullrequest:rejected"]}'
```

Bitbucket webhooks do not describe deployments. Report them from the deployment step of
`bitbucket-pipelines.yml` with the [intake API](#any-ci-or-deploy-tool-the-intake-api) (the guide's
**Pipelines deploy step** tab posts `BITBUCKET_COMMIT` and the step's `BITBUCKET_EXIT_CODE` from an
`after-script`), or connect the deploy tool (Argo CD, Flux) instead. Pipelines runs arrive as build
statuses, so each one is a run of `bitbucket-pipelines.yml` without jobs or steps. For jobs and
steps, post the runs to `/intake/v1/ci/pipelines` from the pipeline instead and untick the **Build
status** events.

### GitHub Actions: deployments and JUnit reports

The GitHub webhook already gives workflow runs, jobs and steps. The composite action in
`deploy/github-action/` adds what a webhook cannot know: the exact service, version and duration of
a deployment, and the test results of a job. Add it to your repository once and store an ingest key as
a secret:

```sh
mkdir -p .github/actions/opsvorn
curl -fsSL https://opsvorn.example.com/install/github-action.tgz | tar -xz -C .github/actions/opsvorn
git add .github/actions/opsvorn && git commit -m "Add the Opsvorn action"
gh secret set OPSVORN_INGEST_KEY
```

Then use it in your workflows:

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v4
      - name: Deploy started
        uses: ./.github/actions/opsvorn
        with:
          url: https://opsvorn.example.com
          key: ${{ secrets.OPSVORN_INGEST_KEY }}
          service: checkout
          env: production
          status: in_progress
      - run: ./deploy.sh
      - name: Deploy finished
        if: always()
        uses: ./.github/actions/opsvorn
        with:
          url: https://opsvorn.example.com
          key: ${{ secrets.OPSVORN_INGEST_KEY }}
          service: checkout
          env: production
          status: ${{ job.status }}
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test -- --reporter=junit --outputFile=reports/junit.xml
      - name: Upload test results
        if: always()
        uses: ./.github/actions/opsvorn
        with:
          url: https://opsvorn.example.com
          key: ${{ secrets.OPSVORN_INGEST_KEY }}
          event: junit
          files: reports/**/*.xml
```

| Input | Default | Notes |
| --- | --- | --- |
| `url`, `key` | required | Opsvorn base URL and an ingest key |
| `event` | `deployment` | `deployment` or `junit` |
| `service` | empty | Optional when the repository is mapped to services in Opsvorn |
| `env` | `production` | Mapped by the environment rules below (production → `prod`) |
| `version` | short SHA | |
| `status` | `success` | `success`, `failure`, `cancelled`, `in_progress`, `pending`; pass `job.status` from an `if: always()` step |
| `deployment-id` | one per run attempt, job and env | Ties the start and the end of one rollout together |
| `description`, `rollback` | empty, `false` | `rollback: true` marks a rollback explicitly |
| `files` | empty | JUnit globs separated by spaces or new lines (`event: junit`) |
| `job` | `github.job` | Job name the tests attach to; set it when the job has a display name |
| `fail-on-error` | `false` | By default an unreachable or rejecting Opsvorn only prints a warning |

The action reads `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_REF_NAME`, `GITHUB_RUN_ID`,
`GITHUB_RUN_ATTEMPT`, `GITHUB_SERVER_URL` and `GITHUB_ACTOR`, needs only `bash` and `curl`, and
never prints the key.

### Jenkins

The [Notification plugin](https://plugins.jenkins.io/notification/) posts each build phase
(`QUEUED`, `STARTED`, `COMPLETED`, `FINALIZED`) as JSON. It cannot sign requests: the token in the
URL authenticates them, so keep the URL in a Jenkins credential.

1. Opsvorn: Dev tools → Jenkins → Connect. Copy the URL (`<opsvorn>/webhooks/jenkins/<token>`).
2. Jenkins: Credentials → add a **Secret text** credential `opsvorn-webhook-url` with the URL.
3. The job → **Configure → Job Notifications → Add Endpoint**: Format **JSON**, Protocol **HTTP**,
   Event **All Events**, and the URL from the `opsvorn-webhook-url` credential. Or from the
   Jenkinsfile:

```groovy
properties([
  [$class: 'HudsonNotificationProperty', endpoints: [[
    urlInfo: [urlType: 'SECRET', urlOrId: 'opsvorn-webhook-url'],
    protocol: 'HTTP', format: 'JSON', event: 'all', timeout: 30000, loglines: 0, retries: 2
  ]]]
])
```

Each build is a pipeline run of the repository it checked out (`scm.url`; builds without a Git
checkout are ignored). Builds of jobs with "deploy" in their name or folder are also deployments;
the build parameters `OPSVORN_SERVICE`, `OPSVORN_ENV` and `OPSVORN_VERSION` (or `SERVICE`,
`DEPLOY_ENV`/`ENVIRONMENT`, `VERSION`) make them explicit. The plugin sends no stages, so for stage
detail, or a deployment from any job, post to the intake API from the pipeline instead (the Jenkins
guide on Data sources has a `post { always { … } }` block for it).

### CircleCI

1. Opsvorn: Dev tools → CircleCI → Connect. Copy the URL and the secret.
2. CircleCI: **Project Settings → Webhooks → Add Webhook**: the URL, the secret as **Secret
   token**, events **Workflow completed** and **Job completed**, certificate verification on. Or with
   the API (a personal API token):

```sh
curl -X POST https://circleci.com/api/v2/webhook \
  -H "Circle-Token: $CIRCLE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Opsvorn","url":"https://opsvorn.example.com/webhooks/circleci/<token>",
       "verify-tls":true,"signing-secret":"<secret>",
       "events":["workflow-completed","job-completed"],
       "scope":{"id":"<project id>","type":"project"}}'
```

Workflows are pipeline runs, with their jobs; jobs named like `deploy-production` are deployments
(the environment comes from the name). CircleCI only sends completions, so runs appear when they
finish, without steps.

### Buildkite

1. Opsvorn: Dev tools → Buildkite → Connect. Copy the URL.
2. Buildkite: **Organization Settings → Notification Services → Add → Webhook**: the URL, events
   `build.running`, `build.finished`, `job.started`, `job.finished`, and the token sent as an HMAC
   signature (`X-Buildkite-Signature`; the plain `X-Buildkite-Token` header works too). Choose the
   pipelines.
3. Paste the token Buildkite generated into the Opsvorn integration.

Builds are pipeline runs, their command jobs are jobs (wait steps are skipped). Jobs whose label or
key contains "deploy" are deployments; the build env `OPSVORN_SERVICE`, `OPSVORN_ENV`, `OPSVORN_VERSION`
(or `DD_SERVICE`, `DD_ENV`, `DD_VERSION`, `DEPLOY_ENV`, `ENVIRONMENT`, `VERSION`) or the build
meta-data `service`, `env`, `version` make them explicit:

```yaml
env:
  OPSVORN_SERVICE: checkout
steps:
  - label: ":rocket: Deploy production"
    key: deploy-production
    command: ./scripts/deploy.sh
    env:
      OPSVORN_ENV: production
```

### Argo CD

Argo CD reports syncs through argocd-notifications (part of Argo CD 2.3 and later) and
`deploy/argocd/opsvorn-notifications.yaml`: a webhook service `opsvorn` that sends
`Authorization: Bearer <token>`, a template `opsvorn-app` with the application's sync and health
state, and five triggers (`opsvorn-sync-running`, `opsvorn-sync-succeeded`, `opsvorn-sync-failed`,
`opsvorn-health-degraded`, `opsvorn-deployed`). It adds keys to the config map without changing your
own triggers.

1. Opsvorn: Dev tools → Argo CD → Connect. Copy the URL and the token.
2. Install:

```sh
kubectl -n argocd patch secret argocd-notifications-secret --type merge \
  -p '{"stringData":{"opsvorn-url":"<webhook url>","opsvorn-token":"<token>"}}'
curl -fsSL https://opsvorn.example.com/install/argocd-notifications.yaml -o opsvorn-notifications.yaml
kubectl -n argocd patch configmap argocd-notifications-cm --patch-file opsvorn-notifications.yaml
# Optional, for links to the application:
kubectl -n argocd patch configmap argocd-notifications-cm --type merge \
  -p '{"data":{"context":"argocdUrl: https://argocd.example.com\n"}}'
```

3. Subscribe the applications (or a whole project with `defaultTriggers`) and, optionally, name
   their service and environment:

```sh
kubectl -n argocd annotate application checkout-prod \
  notifications.argoproj.io/subscribe.opsvorn-sync-running.opsvorn= \
  notifications.argoproj.io/subscribe.opsvorn-sync-succeeded.opsvorn= \
  notifications.argoproj.io/subscribe.opsvorn-sync-failed.opsvorn= \
  notifications.argoproj.io/subscribe.opsvorn-health-degraded.opsvorn= \
  notifications.argoproj.io/subscribe.opsvorn-deployed.opsvorn= \
  opsvorn.com/service=checkout opsvorn.com/env=production
```

A running sync opens a deployment, the application turning Synced and Healthy completes it, and a
failed or errored sync, or health turning Degraded within an hour of the sync, fails it. Without
`opsvorn.com/` annotations (`service`, `env`, `version`, `repository`), the service comes from the
application name (`checkout-prod` → `checkout`), the environment from the name or the destination
namespace, the version from the image tag of the service's image or the Helm chart version.

### Flux

Flux's notification-controller forwards the events of Kustomizations and HelmReleases to a
Provider of type `generic-hmac`, which signs them with `X-Signature: sha256=<hex>`.
`deploy/flux/opsvorn-provider.yaml` has the Secret, the Provider (`notification.toolkit.fluxcd.io/v1beta3`,
Flux 2.2 and later) and an Alert for every Kustomization and HelmRelease of its namespace.

1. Opsvorn: Dev tools → Flux → Connect. Copy the URL and the HMAC token.
2. Put them in the Secret (`address` and `token`), set `env` and `cluster` in the Alert's
   `eventMetadata` and apply the file. An Alert only sees its own namespace (`flux-system` in the
   file): for objects in other namespaces, apply a copy with that `namespace`.

```sh
curl -fsSL https://opsvorn.example.com/install/flux-notifications.yaml -o opsvorn-provider.yaml
sed -e 's#https://opsvorn.example.com/webhooks/flux/REPLACE_WITH_WEBHOOK_TOKEN#<webhook url>#' \
    -e 's#REPLACE_WITH_HMAC_TOKEN#<token>#' opsvorn-provider.yaml | kubectl apply -f -
```

A reconciliation that applies a new revision is a successful deployment, `Progressing` a running
one, an error event a failed one, and a Helm `RollbackSucceeded` a rollback. Annotate an object with
`event.toolkit.fluxcd.io/service`, `env`, `version` or `repository` to set what Opsvorn would
otherwise infer (the object name, the source revision `main@sha1:<sha>`, the chart version).
Reconciling the same revision again updates the existing deployment.

### Any CI or deploy tool: the intake API

Send deployments, pipeline runs and JUnit reports with an ingest key (Data sources → Ingest keys):

```sh
curl -sS https://opsvorn.example.com/intake/v1/deployments \
  -H "Authorization: Bearer $OPSVORN_INGEST_KEY" -H 'Content-Type: application/json' \
  -d '{"service":"checkout","env":"production","version":"1.42.0",
       "repository_url":"https://github.com/acme/checkout","sha":"'"$GIT_SHA"'",
       "status":"success","started_at":"2026-12-13T10:00:00Z","finished_at":"2026-12-13T10:04:10Z"}'

curl -sS "https://opsvorn.example.com/intake/v1/ci/junit?repository_url=https://github.com/acme/checkout&sha=$GIT_SHA&branch=main&pipeline=ci&run_id=$BUILD_ID&job=unit" \
  -H "Authorization: Bearer $OPSVORN_INGEST_KEY" -H 'Content-Type: application/xml' \
  --data-binary @reports/junit.xml
```

The schemas are in [Intake API reference](#intake-api-reference).

### datadog-ci and the Datadog CI/DORA API

Opsvorn answers three Datadog API v2 endpoints with Datadog's request bodies, so `datadog-ci` and
scripts written for Datadog keep working with an Opsvorn ingest key in `DD-API-KEY`:

| Endpoint | What Opsvorn does |
| --- | --- |
| `POST /api/v2/dora/deployment` | Stores a successful deployment (DORA deployments only report finished, successful ones) |
| `POST /api/v2/dora/failure` (also the older `/api/v2/dora/incident`) | Fails the deployment that caused it (reason `incident`, see [delivery](../telemetry/delivery.md#failure-detection)) and draws the incident on the timeline |
| `POST /api/v2/ci/pipeline` | Pipeline, stage, job and step events of the custom pipelines API, assembled into runs in CI Visibility |

`datadog-ci` builds its URL from `DD_SITE` as `https://api.$DD_SITE`, so it needs Opsvorn (or a TLS
proxy in front of it) on a host named `api.<domain>`; `DD_SITE` is then `<domain>`:

```sh
export DD_SITE=opsvorn.example.com        # datadog-ci sends to https://api.opsvorn.example.com
export DD_API_KEY="$OPSVORN_INGEST_KEY"
datadog-ci dora deployment --service checkout --env production --version 1.4.2 \
  --started-at "$DEPLOY_START" --finished-at "$(date +%s)"
```

Datadog API clients and curl can use the Opsvorn URL directly:

```sh
now_ns=$(($(date +%s) * 1000000000))
curl -X POST https://opsvorn.example.com/api/v2/dora/failure \
  -H "DD-API-KEY: $OPSVORN_INGEST_KEY" -H 'Content-Type: application/json' \
  -d '{"data":{"attributes":{"id":"INC-42","name":"Checkout errors","services":["checkout"],
       "env":"production","started_at":'"$((now_ns - 3000000000000))"',"finished_at":'"$now_ns"'}}}'
```

Not supported: `datadog-ci junit upload` (`/api/v2/cireport`; upload JUnit XML to
`/intake/v1/ci/junit` instead), pipeline tags and metrics (`datadog-ci tag`, `datadog-ci metric`)
and the git metadata upload. The field mapping is in the
[reference](#datadog-compatible-api-reference).

### OpenTelemetry CI/CD spans

CI systems that already export their pipelines as OpenTelemetry traces need no webhook: send the
traces to Opsvorn's OTLP endpoint (`<opsvorn>/v1/traces`, see
[OpenTelemetry](../telemetry/ingest.md#opentelemetry-otlphttp)) with an
ingest key, and Opsvorn reads each pipeline run from them. Two span shapes are understood:

| Exporter | Pipeline run (root span) | Jobs | Steps |
| --- | --- | --- | --- |
| [CI/CD semantic conventions](https://opentelemetry.io/docs/specs/semconv/registry/attributes/cicd/) (the Collector's GitHub receiver, otel-cicd-action, your own) | A span with `cicd.pipeline.name` or `cicd.pipeline.run.id` and no `cicd.pipeline.task.name` | The outermost spans with `cicd.pipeline.task.name` | The leaf spans under a job |
| [Jenkins OpenTelemetry plugin](https://plugins.jenkins.io/opentelemetry/) | The `BUILD <job>` span (`ci.pipeline.run.number`) | The `Stage: <name>` spans, through the `Phase: …` and `Agent` spans | The leaf step spans under a stage (`sh`, `junit`, …) |

A minute-long background scan (leader only) looks for services whose recent spans carry these
attributes and reads the pipeline runs ingested since its last pass (30 seconds behind real time,
so late batches settle). Each run is stored as provider `otel` with:

| Field | Attributes, first found (span, then resource) |
| --- | --- |
| Repository | `vcs.repository.url.full`, `git.repository`, `scm.url`; or `vcs.owner.name` + `vcs.repository.name` on `vcs.provider.name` (GitHub by default); or the run URL on github.com, gitlab.com and bitbucket.org. Not on the root: the first span of the run that names one (Jenkins: the checkout step, `git.repository` on `server.address`) |
| Pipeline | `cicd.pipeline.name`, `ci.pipeline.id`, `ci.pipeline.name`, the root span name. Jenkins multibranch jobs (`ci.pipeline.multibranch.type`): the project, without the last part of the job name |
| Run id, number, attempt | `cicd.pipeline.run.id`, else `<ci.pipeline.id>#<ci.pipeline.run.number>`; `cicd.pipeline.run.attempt` (default 1) |
| Status | `cicd.pipeline.result` or `ci.pipeline.run.result` (`UNSTABLE` is a failure, `ABORTED` a cancellation, `NOT_BUILT` a skip); else the span status. Jobs and steps: `cicd.pipeline.task.run.result` or `jenkins.pipeline.step.result`, then the span status |
| Branch, tag, commit | `vcs.ref.head.name` (`refs/heads/` and `refs/tags/` are dropped; a tag when `vcs.ref.head.type` is `tag`), `git.branch`; Jenkins: the last part of a multibranch job name, else the checkout step's branch. `vcs.ref.head.revision`, `git.commit.sha` (the Jenkins plugin exports no commit) |
| Default branch | Not in the spans: the default branch learned from the repository's pushes, else `main`, `master` or `trunk` |
| Link, author, trigger | `cicd.pipeline.run.url.full`, `ci.pipeline.run.url`; `ci.pipeline.run.user`, else the user who started a Jenkins build; Jenkins `ci.pipeline.run.cause`: manual, schedule, upstream pipeline or push |
| Pull request | `vcs.change.id`; Jenkins change-request jobs (`PR-<n>`, `MR-<n>`) |
| Runner | `cicd.worker.name`, `jenkins.pipeline.step.agent.label` (on the job, else on the agent span around it) |

The run keeps the trace it came from: **View trace** on the run page opens it, and each job links
to its own span, so Opsvorn writes no `ci:<repo>` trace for these runs (it still emits the `ci.*`
metrics). Things to know:

- A run appears once its root span is exported, which most exporters do when the pipeline ends.
- Give the CI exporter its own `service.name` (the Jenkins plugin uses `jenkins`; the GitHub
  receiver uses the repository name): a service is scanned when its latest spans carry CI/CD
  attributes.
- Runs need a repository attribute. Runs without one are skipped.
- A build started from another build's trace (a Jenkins downstream build) is a run of its own; its
  spans are left out of the upstream run.
- Only pipelines that started in the last 24 hours are read.
- A CI that is also connected by webhook shows each run twice (once as `otel`). Use one or the other.

### LaunchDarkly

1. LaunchDarkly: **Integrations → Webhooks → Add integration**. URL: the Opsvorn URL. Tick **Sign
   this webhook**; LaunchDarkly shows the signing secret.
2. Opsvorn: paste that secret into the integration (LaunchDarkly generates it, so Opsvorn cannot).
3. Policy: leave the default (all changes) or limit it to flags, for example resources
   `proj/*:env/*:flag/*`.

Or with the LaunchDarkly API, where you choose the secret (`sign: true` plus `secret`):

```sh
curl -sS -X POST https://app.launchdarkly.com/api/v2/webhooks \
  -H "Authorization: $LD_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Opsvorn","url":"https://opsvorn.example.com/webhooks/launchdarkly/<token>",
       "sign":true,"secret":"<secret>","on":true,
       "statements":[{"effect":"allow","resources":["proj/*:env/*:flag/*"],"actions":["*"]}]}'
```

### Unleash

Unleash's **Webhook** addon (Integrations → Webhook) posts every selected event. Set Webhook URL to
the Opsvorn URL, Content-Type `application/json` and **Authorization** to the Opsvorn secret (Opsvorn
compares the whole `Authorization` header, with or without a `Bearer ` prefix). Tick the events
`feature-environment-enabled`, `feature-environment-disabled`, `feature-strategy-add`,
`feature-strategy-update`, `feature-strategy-remove`, `feature-created`, `feature-archived`; you can
limit projects and environments. Via the admin API:

```sh
curl -sS -X POST https://unleash.example.com/api/admin/addons \
  -H "Authorization: $UNLEASH_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"provider":"webhook","enabled":true,"description":"Opsvorn",
       "parameters":{"url":"https://opsvorn.example.com/webhooks/unleash/<token>",
                     "contentType":"application/json","authorization":"<secret>"},
       "events":["feature-environment-enabled","feature-environment-disabled",
                 "feature-strategy-add","feature-strategy-update","feature-strategy-remove",
                 "feature-created","feature-archived"],
       "projects":[],"environments":[]}'
```

### Flagsmith

Flagsmith webhooks are per environment: **Environment settings → Webhooks → Create webhook**
with the Opsvorn URL and secret, enabled; repeat for each environment you want to see. Via the API:

```sh
curl -sS -X POST "https://api.flagsmith.com/api/v1/environments/<environment-key>/webhooks/" \
  -H "Authorization: Api-Key $FLAGSMITH_ORG_KEY" -H 'Content-Type: application/json' \
  -d '{"url":"https://opsvorn.example.com/webhooks/flagsmith/<token>","enabled":true,"secret":"<secret>"}'
```

### GrowthBook

1. Opsvorn: Dev tools → GrowthBook → Connect. Copy the URL.
2. GrowthBook: **Settings → Webhooks → Add Webhook** (event webhooks): the URL, events
   `feature.created`, `feature.updated`, `feature.deleted`, payload format JSON (the raw format
   works too). Optionally limit it to environments, projects or tags.
3. Paste the signing secret GrowthBook shows (`ewhk_…`) into the integration.

Tag features `service:<name>` to attribute their changes to a service; the feature's project is a
hint too. An update records one change per environment whose state, rules or default value changed.

### ConfigCat

ConfigCat webhooks (**Webhooks → Add webhook**, per config and environment) post a body you
define. Use this one, with the service the config belongs to:

```json
{
  "configName": "##ConfigName##",
  "configId": "##ConfigId##",
  "environmentName": "##EnvironmentName##",
  "environmentId": "##EnvironmentId##",
  "url": "##URL##",
  "changedBy": "##ChangedBy##",
  "changeDetails": ##ChangeDetails##,
  "service": "checkout"
}
```

1. Opsvorn: Dev tools → ConfigCat → Connect. Copy the URL.
2. ConfigCat: add the webhook with the URL, method POST and the body above.
3. Paste a webhook signing key (ConfigCat → the product's **Webhook signing keys**) into the
   integration.

Leave `##ChangeNotes##` out: free text from the change dialog can break the JSON. `"tags":
["service:checkout"]` works instead of `service`. Each changed setting is one flag change; a
`false ➔ true` change of a boolean setting is "enabled".

### Split

Split (Harness FME) sends feature flag changes through its **Outgoing webhook (Audit log)**
integration. Split cannot sign the requests, so the token in the URL authenticates them: treat the
URL as a secret.

1. Opsvorn: Dev tools → Split → Connect. Copy the URL.
2. Split: **Admin settings → Integrations → Marketplace → Outgoing webhook (Audit log) → Add**,
   pick the project, tick the environments to watch (Production at least), paste the URL and save.

Each change of a feature flag in those environments is one flag change. Killing a flag (everyone
gets the default treatment) is recorded as disabled, which marks the change event as a warning;
restoring it is enabled. Changes of segments and other objects are ignored. Split sends no tags:
attribute flags with service rules on the flag name (`checkout_*` → `checkout`) or a default
service; a flag named like a service (`checkout`, `check_out`) is attributed to it.

## Services and environments

Every deployment, pipeline and flag change is attributed to an Opsvorn service and environment so it
lines up with APM, monitors and on-call. An integration's settings (Dev tools → the integration →
Settings) control this:

| Setting | Effect |
| --- | --- |
| Service rules | `match` → `service`. `match` is a glob (`*`, `?`, case-insensitive) checked against the repository path (`acme/checkout`) and the provider's own names (Argo CD application, flag project, tags) |
| Default service | Used when no rule matches |
| Environment rules | `match` is a case-insensitive regular expression that must match the whole provider environment name. The defaults map `prod`, `production`, `prd`, `live`, `*-prod` → `prod`; `staging`, `stage`, `stg`, `preprod`, `uat` → `staging`; `dev`, `development` → `dev`; `test`, `qa` → `test` |
| Default environment | Used when the provider names none (else `none`) |
| Branches | Globs; pushes and pipelines of other branches are dropped (empty: every branch) |
| Record | Which kinds to keep: commits, pull requests, deployments, releases, pipelines, flags |

A service is chosen in this order:

1. The service named in the payload: `service` in the intake API, `payload.service` of a GitHub
   deployment.
2. The integration's service rules.
3. The one service whose service catalog entry has this repository as its `repo_url`.
4. The integration's default service.
5. A known service (service catalog, APM services, earlier deployments) whose name matches a
   provider hint or the repository name, ignoring case, `_` versus `-` and punctuation. Hints are
   the repository or project name, `service:<name>` tags of flags and the flag project.

Otherwise the deployment stays unmapped: **Delivery** lists unmapped repositories with a **Map to
service** button, which adds a rule to the integrations and assigns the service to the existing
deployments of that repository. An unrecognized environment name is kept lowercased.

## Paging from Datadog, Sentry and New Relic

Teams that still alert from Datadog monitors, Sentry or New Relic can page through Opsvorn while they
migrate: the tool's alert opens an Opsvorn alert on a service, escalates through the service's policy
and resolves when the tool sends the recovery. These are integration keys on a service, like
Alertmanager and Grafana (**Services → the service → Integrations → Add integration**, then
**Datadog monitors**, **Sentry alerts** or **New Relic workflows**), not dev tools integrations.
The token in the URL is the only credential.

| Tool | URL | Triggers | Acknowledges | Resolves | Dedup key |
| --- | --- | --- | --- | --- | --- |
| Datadog | `POST /api/v1/integrations/<token>/datadog` | Every transition but recoveries: Triggered, Re-Triggered, Warn, No Data | — | `Recovered` (or `alert_type: success` without a transition) | `datadog:<aggreg_key>`, else `datadog:<alert_id>:<scope>`, else a hash of the title (without its `[…]` prefixes) and the scope |
| Sentry | `POST /api/v1/integrations/<token>/sentry` | `event_alert` (issue alert rules), `metric_alert` `critical` and `warning`, `issue` `created` and `unresolved`, the legacy WebHooks plugin | `issue` `archived` (`ignored`) | `metric_alert` `resolved`, `issue` `resolved` | `sentry:issue:<issue id>`, `sentry:metric:<metric alert id>` |
| New Relic | `POST /api/v1/integrations/<token>/newrelic` | `state` `ACTIVATED` or `CREATED`; legacy `current_state: open` | `ACKNOWLEDGED`; legacy `acknowledged` | `CLOSED`; legacy `closed` | `newrelic:<issue id>`; legacy `newrelic:incident:<incident_id>` |

Severity: Datadog `Warn` is warning, otherwise `$ALERT_PRIORITY` (P1 critical, P2 high, P3
warning, P4 and P5 info), otherwise critical. Sentry levels map fatal → critical, error → high,
warning → warning, info and debug → info; metric alerts are critical or warning. New Relic
priorities map CRITICAL → critical, HIGH → high, MEDIUM → warning, LOW → info. A second trigger with
the same dedup key while the alert is open counts as a repeat, it does not page again.

Responses: `200 {ok, processed, results}`. Payloads Opsvorn understands but that carry nothing to page
on (Sentry `installation`, `error` and `comment` resources, `issue.assigned`) answer `200 {ok,
processed: 0, ignored}`; an unknown token gets `404` and a body without an alert `400`. The routes
share the integration-key rate limit (600 requests a minute per token).

**Datadog.** Integrations → Webhooks → **New**: name it `opsvorn`, paste the URL and this payload.
The default payload works too, but recoveries are then matched by title, so a monitor whose title
carries a changing value (`{{value}}`) never resolves.

```json
{
  "alert_id": "$ALERT_ID",
  "aggreg_key": "$AGGREG_KEY",
  "transition": "$ALERT_TRANSITION",
  "alert_type": "$ALERT_TYPE",
  "priority": "$ALERT_PRIORITY",
  "title": "$EVENT_TITLE",
  "message": "$TEXT_ONLY_MSG",
  "scope": "$ALERT_SCOPE",
  "tags": "$TAGS",
  "link": "$LINK"
}
```

Then mention `@webhook-opsvorn` in the message of every monitor that should page. Tags such as
`env:prod` become alert labels. Variables Datadog leaves unexpanded (`"$ALERT_PRIORITY"` on a
monitor without a priority) count as empty.

**Sentry.** Settings → Developer Settings → Custom Integrations → **Create New Integration →
Internal Integration**: the URL as the webhook URL and **Alert Rule Action** on. Optionally tick
the **issue** webhook so that resolving or archiving the issue in Sentry resolves or acknowledges
the Opsvorn alert; it also triggers on new issues and regressions, so leave it off if only alert
rules should page. Then add "Send a notification via" the integration to issue alert rules and to
the critical and warning triggers of metric alerts. Opsvorn routes by the `Sentry-Hook-Resource`
header and does not check `Sentry-Hook-Signature`; the token in the URL is the secret.

**New Relic.** Alerts → Destinations → **Webhook** with the URL as the endpoint. In a workflow,
notify that destination with the default payload template, whose fields are the ones Opsvorn reads:

```handlebars
{
  "id": {{ json issueId }},
  "issueUrl": {{ json issuePageUrl }},
  "title": {{ json annotations.title.[0] }},
  "priority": {{ json priority }},
  "impactedEntities": {{ json entitiesData.names }},
  "totalIncidents": {{ json totalIncidents }},
  "state": {{ json state }},
  "trigger": {{ json triggerEvent }},
  "isCorrelated": {{ json isCorrelated }},
  "createdAt": {{ createdAt }},
  "updatedAt": {{ updatedAt }},
  "sources": {{ json accumulations.source }},
  "alertPolicyNames": {{ json accumulations.policyName }},
  "alertConditionNames": {{ json accumulations.conditionName }},
  "workflowName": {{ json workflowName }}
}
```

Enable the workflow's notifications for activated, acknowledged and closed issues so Opsvorn follows
the issue to the end. Legacy alert-channel webhooks (`current_state`, `incident_id`) work too.

## Reference

### Endpoints and auth

| Endpoint | Auth | Body | Response |
| --- | --- | --- | --- |
| `POST /webhooks/<provider>/<token>` | Token in the URL, then the provider's signature (below) | The provider's payload, up to 5 MB (gzip accepted, 5 MB decompressed) | `200 {ok, event, produced}`; `200 {ok, duplicate}`; `202 {ok, ignored}` |
| `POST /intake/v1/deployments` | Ingest key | JSON, up to 10 MB | `202 {accepted, deployments, errors}` |
| `POST /intake/v1/ci/pipelines` | Ingest key | JSON, up to 10 MB | `202 {accepted, runs, jobs, tests, errors}` |
| `POST /intake/v1/ci/junit?…` | Ingest key, or an API key of a responder | JUnit XML, up to 10 MB (50 MB decompressed) | `202 {accepted, failed, suites, truncated, attachedToRun}` |
| `POST /intake/v1/ci/coverage` | Ingest key, or an API key of a responder | JSON with reports, or one report as it is; up to 10 MB (50 MB decompressed) | `202 {id, lines, covered, patch, formats, files, ignored, problems, url}` |
| `POST /api/v2/dora/deployment` | Ingest key | JSON:API, up to 10 MB | `200 {data: {id, type: "dora_deployment"}}` (an array when `data` was one) |
| `POST /api/v2/dora/failure`, `/api/v2/dora/incident` | Ingest key | JSON:API, up to 10 MB | `200 {data: {id, type: "dora_failure"}, meta: {deployments}}` |
| `POST /api/v2/ci/pipeline` | Ingest key | JSON:API, up to 10 MB | `202 {meta: {accepted, runs, waiting, errors}}` |

The ingest key goes in `Authorization: Bearer <key>` (also `Basic`, `ApiKey`), `X-Opsvorn-Key`,
`DD-API-KEY` or the `api_key` query parameter, like every other intake endpoint. Bodies may be
`gzip`, `deflate`, `br` or `zstd` encoded. JSON routes accept `application/json` and `text/plain`; other
content types get `415`. The `/api/v2` routes answer errors in Datadog's JSON:API form,
`{"errors": [{"status", "title", "detail"}]}`.

### Signature schemes

| Provider | Header | Check |
| --- | --- | --- |
| GitHub | `X-Hub-Signature-256: sha256=<hex>` | HMAC-SHA256 of the raw body with the secret, constant-time compare. `X-Hub-Signature` (SHA-1) is ignored |
| GitLab | `X-Gitlab-Token: <secret>` | Equal to the secret token. With a `whsec_` secret: Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`), timestamp within 5 minutes |
| LaunchDarkly | `X-LD-Signature: <hex>` | HMAC-SHA256 of the raw body |
| Unleash | `Authorization: <secret>` | Equal to the secret, an optional `Bearer ` prefix is removed |
| Flagsmith | `X-Flagsmith-Signature: <hex>` | HMAC-SHA256 of the raw body |
| Jenkins | none | The Notification plugin cannot sign: the token in the URL authenticates |
| CircleCI | `circleci-signature: v1=<hex>` | HMAC-SHA256 of the raw body; other versions in the comma-separated list are ignored |
| Buildkite | `X-Buildkite-Signature: timestamp=<unix>,signature=<hex>` | HMAC-SHA256 of `"<timestamp>.<body>"` with the token, timestamp within 5 minutes. Or `X-Buildkite-Token: <token>`, equal to the token |
| Argo CD | `Authorization: Bearer <token>` | Equal to the token (set by the `opsvorn` webhook service) |
| Flux | `X-Signature: <algorithm>=<hex>` | HMAC of the raw body with the Provider token; `sha1`, `sha224`, `sha256`, `sha384` or `sha512` |
| GrowthBook | `X-GrowthBook-Signature: <hex>` | HMAC-SHA256 of the raw body with the `ewhk_` secret. Without it, Standard Webhooks headers (as GitLab) |
| Bitbucket Cloud | `X-Hub-Signature: sha256=<hex>` | HMAC-SHA256 of the raw body with the secret, constant-time compare |
| ConfigCat | `X-ConfigCat-Webhook-Signature-V1: <base64>` | HMAC-SHA256 of `X-ConfigCat-Webhook-ID` + `X-ConfigCat-Webhook-Timestamp` + body with the signing key, timestamp within 5 minutes; during key rotation any of the comma-separated signatures |
| Split | none | Split cannot sign: the token in the URL authenticates |

The signature is checked before the body is parsed; a missing or wrong signature is `401` and is
logged as rejected with the reason. An integration created without a secret accepts unsigned
deliveries (the URL token alone authenticates them); its card shows **URL token** instead of
**Signed**.

### Delivery outcomes and idempotency

| Outcome | HTTP | When |
| --- | --- | --- |
| accepted | 200 | Something was stored (or a `ping`) |
| duplicate | 200 | The delivery id was already processed in the last 24 hours |
| ignored | 202 | Disabled integration, an event or action Opsvorn does not use, a branch or record-kind filter, a push without new commits |
| rejected | 400, 401, 404, 413, 415 | Unknown token, bad signature, unreadable payload, too large |
| error | 500 | Storage failed; the delivery id is released so the provider's retry is processed |

Delivery ids come from `X-GitHub-Delivery`; Bitbucket's `X-Request-UUID`; GitLab's `webhook-id`,
`Idempotency-Key` or `X-Gitlab-Event-UUID`; the Unleash event id; the `_id` of the LaunchDarkly
audit entry; the CircleCI event `id`; `X-ConfigCat-Webhook-ID`; and, for Argo CD, Flux and Split, which
retry with the same body, a hash of the body. Redelivering from the provider's UI within 24 hours
is therefore a no-op.
Flagsmith and GrowthBook send no id; their changes are deduplicated by a hash of the change.
Jenkins and Buildkite send no id either. Beyond delivery ids, the stores are idempotent themselves:
commits are keyed by repository and SHA, pull requests by number, pipeline runs by provider, run id
and attempt, deployments by their provider id, and flag changes by their change id. ConfigCat
gives every request a new id, so a request ConfigCat repeats is stored again.

### GitHub payload mapping

| Event | Opsvorn record | Fields |
| --- | --- | --- |
| `push` | Commits | `repository.html_url` → repo; `ref` → branch or tag; `commits[].id`, `message` (first line), `author.name`, `timestamp`, `url`, and `added`, `modified` and `removed` → the files it changed; `after` → head. Deleted refs and pushes without commits are ignored. Default-branch pushes set the commits' landing time used for lead time |
| `pull_request` (opened, reopened, edited, labeled, unlabeled, synchronize, ready_for_review, closed) | Pull request | `number`, `title`, `user.login`, `html_url`, `created_at` → opened, `merged_at` → merged, `closed_at`, `merge_commit_sha` (when merged), `head.sha`, `head.ref`, `base.ref`, `labels[].name`, `commits` |
| `deployment`, `deployment_status` | Deployment | `deployment.id` → id `github:deployment:<id>`; `deployment_status.environment` or `deployment.environment` → env (`production_environment: true` → `production` when the name is unknown); `deployment.payload.service` / `payload.version` → service and version; `sha`, `ref`; state `pending`/`queued`/`waiting` → pending, `in_progress` → running, `success`, `failure`/`error` → failed (`inactive` is ignored); `deployment.created_at` → started; the status's `created_at` → finished; `log_url`, `target_url` or `environment_url` → link; `creator.login`; `description` |
| `release` (published) | Release | `tag_name`, `name`, `target_commitish`, `html_url`, `author.login`, `published_at`, `prerelease` |
| `workflow_run` | Pipeline run | `name` (or the workflow file) → pipeline; `id` → run id; `run_attempt`; `run_number`; `head_branch`, `head_sha`, `event` → trigger; `status` + `conclusion` → status; `created_at` → queued (`run_started_at` for re-runs), `run_started_at` → started, `updated_at` when completed → finished; `html_url`; `triggering_actor.login`; `head_commit.message`; `pull_requests[0].number` |
| `workflow_job` | Job of that run | `id`, `name`, `status` + `conclusion`, `created_at` → queued, `started_at`, `completed_at`, `runner_name`, `html_url`, `steps[]` (`name`, `number`, status, `started_at`, `completed_at`) |
| `ping` | none | Shown as "Ping received" |

Workflow statuses: `success` → success, `cancelled` → canceled, `skipped`/`neutral` → skipped,
`action_required`/`stale` → blocked, any other conclusion (`failure`, `timed_out`,
`startup_failure`) → failed; `waiting` → blocked; queued and in-progress runs → running.
Other events (issues, stars, …) are ignored.

### GitLab payload mapping

| Event (`object_kind`) | Opsvorn record | Fields |
| --- | --- | --- |
| `push`, `tag_push` | Commits | `project.web_url` → repo; `ref`; `commits[].id`, `title`/`message`, `author.name`, `timestamp`, `url`, and `added`, `modified` and `removed` → the files it changed; `checkout_sha`/`after` |
| `merge_request` (open, reopen, update, merge, close) | Pull request | `object_attributes.iid` → number, `title`, `url`, `created_at`, `merged_at` (else `actioned_at`/`updated_at` on merge), `squash_commit_sha`/`merge_commit_sha`/`last_commit.id` → merge SHA, `source_branch`, `target_branch`, `labels[].title`; `user` → author only on `open` |
| `pipeline` | Pipeline run with its jobs | `object_attributes.id` → run id, `iid` → number, `ref` + `tag` → branch or tag, `sha`, `source` → trigger, `status`, `created_at` → queued, `queued_duration` → started, `finished_at`, `url`, `default_branch`; the pipeline is named after `project.ci_config_path` (`.gitlab-ci.yml`), downstream pipelines get `(downstream)`; `builds[]` → jobs (`name`, `stage`, `status`, `created_at`, `started_at`, `finished_at`, `runner.description`, `failure_reason`, `allow_failure`); `merge_request.iid`; `commit.title` |
| `build` (job events) | Job of its pipeline | `build_id`, `build_name`, `build_stage`, `build_status`, timestamps, `runner.description`, `build_failure_reason`, `build_allow_failure`, `pipeline_id` |
| `deployment` | Deployment | `deployment_id` → id `gitlab:deployment:<project>:<id>`; `environment` → env (`environment_tier` as fallback); `status` `created`/`blocked` → pending, `running`, `success`, `failed`, `canceled`; `status_changed_at`; the SHA from `commit_url` (else `short_sha`); `ref`; `deployable_url`; `user`; `commit_title` |
| `release` (create) | Release | `tag`, `name`, `commit.id`, `url`, `released_at` |
| `feature_flag` | Flag change | `object_attributes.name` → flag, `active` → enabled/disabled, `user` → author, `project.path_with_namespace` → project |

Statuses: `manual` jobs count as skipped (a manual pipeline is blocked), `scheduled`,
`waiting_for_resource` and `waiting_for_callback` are blocked, `canceling` is canceled.

### Bitbucket Cloud payload mapping

| Event (`X-Event-Key`) | Opsvorn record | Fields |
| --- | --- | --- |
| `repo:push` | Commits | `repository.full_name` → repo `https://bitbucket.org/<workspace>/<repo>`; each of `push.changes[]`: `new.name` and `new.type` (`branch`, `tag`, `annotated_tag`) → branch or tag, `new.target.hash` → head; `commits[]` → `hash`, first line of `message`, `author.user.display_name` (else the name in `author.raw`), `date`, `links.html.href`. A branch moved to an existing commit lists no commits: its target commit is recorded. A change without `new`, or `closed: true`, is a deleted ref |
| `pullrequest:created`, `pullrequest:updated`, `pullrequest:fulfilled`, `pullrequest:rejected` | Pull request | `pullrequest.id` → number, `title`, `author.display_name`, `links.html.href`, `created_on` → opened; `state: MERGED` (or `fulfilled`) → merged, `DECLINED` or `SUPERSEDED` (or `rejected`) → closed, both at `updated_on`; `merge_commit.hash` → merge SHA, `source.commit.hash` → head SHA; `source.branch.name`, `destination.branch.name`; `draft: true` → label `draft` |
| `repo:commit_status_created`, `repo:commit_status_updated` | Pipeline run | `commit_status.state`: `INPROGRESS` → running, `SUCCESSFUL` → success, `FAILED` → failed, `STOPPED` → canceled; `created_on` → started, `updated_on` → finished; `url`; `refname` (else the branch in "Pipeline #42 for main") → branch; the commit from `commit.hash` or `links.commit.href`. Statuses of Bitbucket Pipelines (a `…/pipelines/results/<n>` URL or a "Pipeline #n" name) are runs `pipelines:<n>` of the pipeline `bitbucket-pipelines.yml`; statuses of other build tools are runs `status:<key>:<sha>` of a pipeline named after the status, without its `#n` |

Bitbucket puts 12-character hashes in pull request payloads. Opsvorn expands them to the full SHA
from the commits it has recorded, whichever of the push and the pull request event comes first, so
keep **Push** ticked: merged pull requests are matched to the deployments that ship them by that
SHA. A push lists at most its 5 newest commits per branch (`truncated: true`); the older ones are
not recorded. Bitbucket does not say which branch is the main one, so `main`, `master` and `trunk`
count as default branches for lead time. Approvals, comments, forks and other events are answered
`202 ignored`. A build tool that is also connected to Opsvorn directly (Jenkins, CircleCI,
Buildkite) shows each of its builds twice, once from its own webhook and once as a Bitbucket build
status; untick **Build status** events when Bitbucket Pipelines is not used.

### CI/CD payload mapping

| Provider and event | Opsvorn record | Fields |
| --- | --- | --- |
| CircleCI `workflow-completed` | Pipeline run | `workflow.id` → run id, `workflow.name` → pipeline, `pipeline.number`, `workflow.status`, `workflow.created_at` → started, `stopped_at` → finished, `workflow.url`; repository, SHA, branch, tag, commit subject and author from `pipeline.vcs` (or, for GitLab and GitHub App pipelines, `pipeline.trigger_parameters`); `pipeline.trigger.type` → trigger |
| CircleCI `job-completed` | Job of that run; a deployment for deploy jobs | `job.id`, `name`, `number` (URL `<workflow url>/jobs/<number>`), `status`, `started_at`, `stopped_at`; deploy jobs: id `circleci:job:<id>`, env from the job name (else production), the project name as service hint |
| Buildkite `build.*` | Pipeline run | `build.id` → run id, `pipeline.name` → pipeline, `pipeline.repository`, `build.number`, `branch`, `tag`, `commit`, `message`, `source` → trigger, `created_at`/`scheduled_at` → queued, `started_at`, `finished_at`, `state`, `web_url`, `creator` (else `sender`), `pull_request.id`, `pipeline.default_branch` |
| Buildkite `job.*` | Job of its build; a deployment for deploy jobs | `job.id`, `name` (else `label`, `step_key`), `state`, `exit_status` → failure reason, `soft_failed` → allowed to fail, `runnable_at`, `started_at`, `finished_at`, `agent.name`, `web_url`; wait steps are skipped. Deploy jobs: id `buildkite:job:<id>`, service, env and version from the build env or meta-data (see [Buildkite](#buildkite)) |
| Jenkins `build.phase` | Pipeline run; a deployment for deploy jobs | The job path from `url` (`job/team/job/app/job/main/` → `team/app/main`) → pipeline `team/app` (the branch of a multibranch job is dropped), `build.number` → run id `<path>#<number>`, `scm.url` (else the `GIT_URL`, `REPO_URL` or `REPOSITORY_URL` parameter), `scm.branch` (else `BRANCH_NAME`, `GIT_BRANCH`), `scm.commit` (else `GIT_COMMIT`), `scm.culprits[0]` → author, `CHANGE_ID` → pull request, `timestamp` and `duration`, `status`, `build.full_url`. Deploy jobs: id `jenkins:<path>#<number>`, service, env and version from the parameters (see [Jenkins](#jenkins)) |

Statuses: CircleCI `success`, `failed`/`error`/`failing`/`unauthorized` → failed, `canceled`,
`not_run` → skipped, `on_hold` → blocked. Buildkite `passed`, `failed`, `canceled`/`canceling`,
`skipped`/`not_run`, `blocked`; jobs `timed_out` and `expired` are failed, `broken` and
`waiting_failed` skipped, `unblocked` passed. Jenkins `SUCCESS`, `UNSTABLE`/`FAILURE` → failed,
`ABORTED` → canceled, `NOT_BUILT` → skipped; `QUEUED` and `STARTED` phases are running.
A job counts as a deployment when its name (or Buildkite step key, or any part of the Jenkins job
path) contains `deploy` (not `undeploy`), unless it is a Buildkite block, input or trigger step.

### GitOps payload mapping

| Provider | Deployment id | Status | Service, env, version | Other fields |
| --- | --- | --- | --- | --- |
| Argo CD (the `opsvorn-app` template) | `argocd:<namespace>/<app>:<revision>:<startedAt>` | `phase` `Running` → running, `Succeeded` + health `Healthy` → success (else still running), `Failed`/`Error` → failed, `Terminating` → canceled; health `Degraded` → failed (within an hour of `finishedAt`) | `opsvorn.com/service`, `opsvorn.com/env`, `opsvorn.com/version` annotations; else the app name, the app or destination name, the destination namespace; the tag of the service's image, the Helm chart version or a non-SHA revision | `revision` → SHA, `sources[].repoURL` or `opsvorn.com/repository` → repository, `initiatedBy` → author ("Argo CD automated sync" for automated syncs), `argocdUrl` → link, `project` → label `project:<p>`, `message` |
| Flux (`generic-hmac`) | `flux:<kind>/<namespace>/<name>:<revision>` | `severity` `info`: reason `Progressing` → running, reasons ending in `Succeeded` (`ReconciliationSucceeded`, `InstallSucceeded`, `UpgradeSucceeded`, …; not `UninstallSucceeded`) → success, `RollbackSucceeded` as a rollback; `error` → failed, except `ArtifactFailed` and `DependencyNotReady`, which are ignored | `metadata` keys (`service`, `env`, `version`, `repository`, with or without the `<group>.fluxcd.io/` prefix) from the Alert's `eventMetadata` or the object's `event.toolkit.fluxcd.io/` annotations; else the object name, the namespace, the chart version or an OCI tag | `revision`/`originRevision` (`main@sha1:<sha>`, `main/<sha>`, `<tag>@sha256:<digest>`) → SHA, ref and version, `involvedObject` → kind and name, `cluster` → label `cluster:<c>`, `message`, `timestamp` |

Kustomizations and HelmReleases are tracked; other Flux kinds (sources, image automation) are
acknowledged and ignored. Argo CD events without the template's `app` field are rejected with a
message that names the template.

### Feature-flag payload mapping

| Provider | Flag | Environment | Action and state | Service hints | Change id |
| --- | --- | --- | --- | --- | --- |
| LaunchDarkly | `currentVersion.key` (else the `accesses[].resource` flag) | From `accesses[].resource` (`proj/<p>:env/<e>:flag/<f>`), one record per environment | `accesses[].action`: `updateOn` → turned on/off (from `currentVersion.environments.<env>.on`, skipped when unchanged), `updateRules`, `updateFallthrough`, `updateTargets`, `updateOffVariation`, `updatePrerequisites`, `updateFlagVariations`, `createFlag`, `deleteFlag`, `updateGlobalArchived`, approvals and scheduled changes; others are ignored | `currentVersion.tags` (`service:x` or a plain tag), the project key unless `default` | `_id` (plus the env) |
| Unleash | `featureName` | `environment` | `feature-environment-enabled`/`disabled` → enabled/disabled, strategy add/update/remove (with the rollout percentage), variants, created, archived, revived, deleted | `tags` (`{type, value}`; `service`, `svc`, `app` types or `service:<name>` values) | the event `id` |
| Flagsmith | `new_state.feature.name` | `new_state.environment.name` | `FLAG_UPDATED` compared with `previous_state`: created, enabled, disabled, changed the value; `FLAG_DELETED`; identity and segment overrides are named in the summary | `feature.project.name` | hash of event, time, feature, environment, identity, segment |
| GrowthBook | `data.object.id` (raw format: `data.current.id`) | Each key of `environments` whose state changed, one record per environment | `feature.created`, `feature.deleted`; `feature.updated` compared with `previous_attributes` (raw: `data.previous`): enabled, disabled, changed the rules, changed the default value, archived, unarchived, else updated; JSON features are recorded as config changes | `service:<name>` tags, the feature's `project` | hash of event, feature, event id or time, environment, action |
| ConfigCat | `changeDetails[].settingKey`, one record per setting | `environmentName` | `changeDetails[].event` `created`/`added`, `deleted`, else changed; a boolean `false ➔ true` in `details` is enabled (`true ➔ false` disabled); other value changes are in the summary | `service`, `service:<name>` in `tags`, `configName` | `X-ConfigCat-Webhook-ID` plus the position |
| Split | `name` of `type: split` changes (other types are ignored) | `environmentName` | A `title` or `description` starting with Killed, Restored, Deleted or Created; else `definition.killed` compared with `previous.definition` (killed → disabled, restored → enabled); no `previous`: created; an empty `definition`: deleted; else changed, with the `description` in the summary | the flag name | `environmentName`, `name` and `changeNumber` |

The author is the member (LaunchDarkly), `createdBy` (Unleash), `changed_by` (Flagsmith),
`user.name` (GrowthBook, else the email), `changedBy` (ConfigCat) or `editor` (Split); email addresses are shortened
to their local part. Each change becomes a `feature_flag` change event
with tags `flag`, `provider`, `service`, `env`, `flag_project`, `enabled` and the flag's own
`key:value` tags.

### Intake API reference

**`POST /intake/v1/deployments`** takes one deployment, an array or `{"deployments": [...]}` (up to
100 per request):

| Field | Aliases | Notes |
| --- | --- | --- |
| `service` | | Required unless `repository_url` is given (then the service is resolved as above) |
| `repository_url` | `repositoryUrl`, `repo` | `https://github.com/acme/checkout`, `git@github.com:acme/checkout.git` or `acme/checkout` |
| `env` | `environment` | Mapped by the default environment rules |
| `version` | | Defaults to a version-like ref (`v1.2.3`) or the short SHA |
| `sha` | `commit_sha`, `git_commit_sha` | 7–64 hex characters |
| `ref` | `branch` | |
| `status` | | `success`, `failed`, `canceled`, `running`, `pending` and synonyms (`failure`, `error`, `cancelled`, `in_progress`, `started`, `queued`, …). Default: `success` when `finished_at` is set, else `running`. An unknown status is `400` |
| `started_at`, `finished_at` | camelCase too | ISO 8601 or epoch (s or ms) |
| `id` | `deployment_id` | Your rollout id; send it on both the start and the end of a rollout |
| `url`, `author`, `description` | | Shown on the deployment |
| `labels` | | Strings; `hotfix` marks the previous deploy as failed (see [delivery](../telemetry/delivery.md)) |
| `rollback` | | `true` when this deploy rolls back |
| `commits` | | SHAs, or `[{sha, message, author, timestamp, pr_number}]` (`authored_at` or `committed_at` for the time): the changes it ships, used for lead time when no SCM webhook is connected |

**`POST /intake/v1/ci/pipelines`** takes one run, an array or `{"pipelines": [...]}`:

| Field | Notes |
| --- | --- |
| `repository_url` (required), `pipeline` or `name` (required), `run_id` or `id` (required) | The run id is stored as `api:<id>` |
| `attempt`, `number`, `branch`, `tag`, `sha`, `trigger`, `status` | Status as for deployments plus `skipped` and `blocked` |
| `queued_at`, `started_at`, `finished_at`, `url`, `author`, `commit_message`, `pr_number`, `default_branch` | |
| `jobs[]` | `name` (required), `id`, `stage`, `status`, `queued_at`, `started_at`, `finished_at`, `runner`, `url`, `failure_reason`, `allow_failure`, `steps[]` (`name`, `number`, `status`, `started_at`, `finished_at`), `tests[]` (`suite`, `name`, `file`, `status` passed/failed/skipped, `duration_ms`, `error`, `error_type`) |

Send the same run again as it progresses; a later update replaces the run's status and updates its
jobs, matched by job `id` (without ids, by position and name, so keep the order).

**`POST /intake/v1/ci/junit`** takes a JUnit XML report as the body and these query parameters:
`repository_url` (required), `sha`, `branch`, `service`, `pipeline`, `run_id`, `job`. Results attach
to the run with that id (from any provider), else to the latest run of that commit, else they are
kept on their own. See [CI Visibility](../telemetry/ci.md#junit-xml) for what is read.

**`POST /intake/v1/ci/coverage`** takes the [code coverage](../quality-gates.md#code-coverage) of one
commit. Several requests for a commit add up:

| Field | Notes |
| --- | --- |
| `repositoryUrl`, `sha` (required) | As above; 7–64 hex characters |
| `reports[]` (required) | `name` and `text`: the contents of each report. The format is recognised |
| `branch`, `base`, `baseBranch`, `pr` | Commit and branch to compare with, and the number of the pull request |
| `flag` | Keeps these reports apart from others of the commit, e.g. `unit` or `e2e` |
| `files[]` | Paths of the files in the repository, to match the paths in the reports with |
| `changes` | New and changed lines per file, as `{"src/cart.js": [[3, 7], [12, 12]]}` |

A single report can also be sent as the body, with `repository_url`, `sha`, `branch`, `base`,
`base_branch`, `pr`, `flag` and `name` as query parameters. `problems` in the response lists reports
that couldn't be read.

Each intake response lists per-record `errors`; a request where nothing is valid is `400` with the
first five errors.

### Datadog-compatible API reference

These routes take Datadog's documented request bodies; fields Opsvorn has no use for are accepted
and dropped.

**`POST /api/v2/dora/deployment`** takes `{"data": {"attributes": {...}}}`, or an array of up to
100 of them:

| Attribute | Notes |
| --- | --- |
| `service` (required), `env`, `version` | As for `/intake/v1/deployments` |
| `started_at` (required), `finished_at` | Unix nanoseconds as Datadog sends them; seconds, milliseconds and RFC 3339 work too. Without `finished_at`, the deployment finishes at `started_at` |
| `git.repository_url`, `git.commit_sha` | Link the deployment to its commits for lead time |
| `id` | Stored as `dd:<id>`; sending the same id again updates the deployment |
| `team`, `custom_tags` | Labels (`team:<name>` and the `key:value` tags) |

**`POST /api/v2/dora/failure`** (and `/api/v2/dora/incident`) takes one failure in the same form, or
an array of up to 100:

| Attribute | Notes |
| --- | --- |
| `started_at` (required), `finished_at` | When the incident started and was resolved (the recovery time) |
| `services` or `service`, or `team` (one is required) | The services that failed; `team` alone means its services in the catalog |
| `env`, `version`, `git.commit_sha` | Pick the deployment that caused it: the successful deployment of those services with that version or commit, else the latest one before `started_at` (both within 7 days before it), in `env` or, without `env`, the production environments of the [DORA settings](../telemetry/delivery.md#settings) |
| `id`, `name`, `severity`, `custom_tags` | Shown on the failure event |

`meta.deployments` in the response lists the ids of the deployments marked failed (empty when none
matched; the failure is still drawn on the timeline). A deployment already failed for another
reason, such as a rollback, keeps that reason.

**`POST /api/v2/ci/pipeline`** takes `{"data": {"attributes": {"provider_name", "resource"}}}`
or an array of up to 1000; `resource.level` is `pipeline`, `stage`, `job` or `step`:

| Level | Required | Optional |
| --- | --- | --- |
| `pipeline` | `unique_id`, `name`, `git.repository_url`, `status` (`success`, `error`, `canceled`, `skipped`, `blocked`, `running`), `start`, `end` unless running | `url`, `queue_time` (ms), `pipeline_id` (numeric → run number), `is_manual`, `parent_pipeline`, `git.branch`, `git.tag`, `git.sha`, `git.default_branch`, `git.author_name`, `git.message` |
| `job` | `id`, `name`, `pipeline_unique_id`, `pipeline_name`, `status`, `start`, `end` | `stage_name`, `url`, `queue_time`, `node.name` or `node.hostname` → runner, `error.message`, `error.type` |
| `step` | `name`, `pipeline_unique_id`, `job_id` or `job_name`, `status`, `start`, `end` | |
| `stage` | | Counted, not stored: jobs carry their `stage_name` |

Runs are stored as `dd:<unique_id>` when their pipeline event arrives. Jobs and steps that come
first wait for it in memory (6 hours, at most 5,000 runs); `meta.waiting` counts them. Steps for a
job that was already stored are dropped, so send steps before or with their job. Tags,
parameters, metrics and the `git` objects of jobs are not stored.

### Limits

| What | Limit |
| --- | --- |
| Webhook body | 5 MB, also after decompression |
| Webhook rate | 600 requests per minute per webhook URL; then `429` with `Retry-After: 30` |
| Intake body | 10 MB as sent, 50 MB decompressed |
| Deployments per request | 100 |
| Commits per push | 2,000 |
| Files per commit | 300, each path at most 500 characters |
| Jobs per run, steps per job | 500, 200 |
| Tests per request or report | 50,000 |
| Coverage | 200 reports per request, 200,000 file names, 5,000 separate changes per file |
| JUnit XML | 64 levels deep, 500,000 elements, 16 KB of text per element; DTDs and entities other than the XML built-ins are rejected |
| Datadog API | 1,000 pipeline events, 100 DORA deployments per request; jobs waiting for their pipeline: 6 hours, 5,000 runs |
| OpenTelemetry CI/CD spans | Pipelines that started in the last 24 hours; 500 runs per service per minute (the rest follow on the next passes); 5,000 spans per trace |
| Delivery log | The last 200 deliveries per integration |
| Delivery ids | Remembered for 24 hours |

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `404 Unknown webhook URL` | The token is wrong, was rotated, or the integration was deleted. Copy the URL again (Rotate shows a new one) |
| `401 Signature mismatch` | The secret differs. Paste it again on both sides, or Rotate. A proxy or gateway that re-encodes the body (pretty-prints JSON, changes line endings or the charset, decompresses and recompresses) also breaks HMACs: the signature covers the exact bytes the provider sent, so pass the body through untouched |
| `401 Missing signature header` | The provider is not signing: tick "Sign this webhook" (LaunchDarkly), set the secret (GitHub, Flagsmith), the secret token (GitLab), the Secret (Bitbucket) or Authorization (Unleash). A proxy may also strip `X-*` headers |
| `401 … is more than 5 minutes off` | Standard Webhooks, Buildkite and ConfigCat signatures are timestamped. Fix the clock (NTP) of the sender or of the Opsvorn host, or check for a queue that holds deliveries for minutes |
| Jenkins: `400 … set the endpoint Format to JSON` | The Notification plugin endpoint uses XML. Switch its Format to JSON |
| Jenkins builds are ignored | The build has no Git checkout (`scm.url`). Pass a `GIT_URL` parameter, or post to the intake API |
| Argo CD: `400 … no "app" field` | The notification used another template. Subscribe with the `opsvorn-*` triggers from `opsvorn-notifications.yaml`, which send `opsvorn-app` |
| Argo CD sends nothing | Check `kubectl -n argocd logs deploy/argocd-notifications-controller`: the subscription annotations must name the `opsvorn` service, and `$opsvorn-url` must be in `argocd-notifications-secret` |
| Flux events missing | The Alert only sees its own namespace, and `eventSeverity: error` drops successes. Copy the Alert into each namespace, with `eventSeverity: info` |
| CircleCI runs appear late | CircleCI only sends completed workflows and jobs. Use the intake API from the config for live status |
| datadog-ci: `ENOTFOUND api.…` or TLS errors | datadog-ci sends to `https://api.$DD_SITE`. Serve Opsvorn (or a proxy) as `api.<domain>` with a valid certificate and set `DD_SITE=<domain>` |
| `/api/v2/dora/failure` returns an empty `meta.deployments` | No successful deployment of those services (in `env`) in the 7 days before `started_at`. Check the service names and `env`, or send `version` or `git.commit_sha` |
| `202 ignored` | The Deliveries tab gives the reason: a disabled integration, an event Opsvorn does not use (enable fewer events at the provider), a branch filter or a record kind that is off |
| `200 duplicate` | The provider retried or you redelivered within 24 hours. Nothing was stored twice; this is expected |
| `429` | More than 600 deliveries per minute to one URL. Providers retry; split very busy organizations into several integrations |
| Bitbucket pull requests are not linked to deployments | Their 12-character merge hashes are expanded from pushes. Tick **Push** on the Bitbucket webhook; a pull request merged before the push of its merge commit is linked when that push arrives |
| Split changes have no service | Split sends no tags. Add a service rule on the flag name (`checkout_*` → `checkout`) or a default service to the integration |
| Deployments without a service | Add a service rule or default service, set `repo_url` in the service catalog, or use **Map to service** on Delivery |
| A deploy shows twice | Two sources describe it with different versions and SHAs. Send the same SHA (or version) from both, or report it from one place |
| Tests are not attached to a run | Pass `run_id` (and the same `repository_url`) on the JUnit upload, or `sha` so Opsvorn picks the latest run of that commit |
| OpenTelemetry CI traces show on APM but not on CI Visibility | The root span has no repository: set `vcs.repository.url.full` (or the Jenkins plugin's Git checkout), and check that the root carries `cicd.pipeline.name` (or is the Jenkins `BUILD` span). Runs show up within about two minutes of the root span |

GitHub and GitLab show every delivery and its response at the provider side too (GitHub: Settings →
Webhooks → Recent deliveries, GitLab: the webhook's Recent events); Opsvorn's response body says
what happened.
