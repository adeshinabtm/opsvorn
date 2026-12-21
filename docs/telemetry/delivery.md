# Delivery: deployments and DORA metrics

**Delivery** (`/delivery`) shows how often you ship, how long changes take to reach production,
how often a deploy breaks something and how fast you recover: the four DORA metrics, per service
and environment, built from the deployments, commits and pull requests that your source control,
CI/CD and deploy tools send (see [dev tools](../ingest/devtools.md) for the setup). Every
deployment and feature-flag change is also a change event, so it shows on charts, on `/events` and
in root cause analysis.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/devtools/deployments.ts` | Deployment merge across sources, lead time, failure and recovery detection, DORA metrics, change events |
| `apps/server/src/telemetry/devtools/dora.ts` | The DORA summary for a range |
| `apps/server/src/telemetry/devtools/scm.ts`, `flags.ts` | Commits, pull requests, releases and flag changes |
| `apps/server/src/telemetry/devtools/query.ts` | Lists, facets, timeline, source locations |
| `apps/server/src/telemetry/devtools/sources.ts` | The commits a release shipped (for error tracking) and the CI test results of a commit (for quality gates) |
| `apps/server/src/shared/devtools.ts` | Types, default settings and band thresholds (`DEFAULT_DORA_SETTINGS`, `DEFAULT_DORA_THRESHOLDS`) |
| `apps/web/src/pages/delivery/` | The page: Overview, Deployments, Flag changes, Timeline, Settings |
| `apps/server/test/devtools-deployments.test.ts` | Merge, rollback, hotfix, alert and DORA tests on a hand-built history |
| `apps/server/test/devtools-sources.test.ts` | Release commits and commit test results |

## The page

- **Overview**: the four metrics with their band, the change against the previous period of equal
  length and a series per day (per week for ranges over 31 days); the overall band; the lead time
  split into coding, review, waiting and deploying; deploys over time; repositories whose
  deployments have no service yet, with **Map to service**.
- **Deployments**: every deployment with service, environment, version, status, source, lead time
  bar, change failure and recovery. A deployment shows the pull requests and commits it shipped,
  the APM comparison of its version and **Mark as change failure** / **Not a change failure**
  (responder).
- **Flag changes**: LaunchDarkly, Unleash, Flagsmith, GrowthBook, ConfigCat, Split and GitLab flag changes.
- **Timeline**: deployments, releases and flag changes in one list.
- **Settings** (admin): production environments, failure detection, on-call service links, band
  thresholds and CI Visibility retention.

Filters (service, environment, repository, source) and the time range are kept in the URL.

## Deployments

A deployment is one rollout of one version of a service (or of a repository not yet mapped to a
service) to one environment. Several sources often describe the same rollout (a GitHub deployment
status, a `deploy` job of the pipeline, Argo CD, the composite action); Opsvorn merges them:

1. A report with an id Opsvorn has seen (`github:deployment:<id>`, `api:<id>`, …) updates that
   deployment.
2. Otherwise it joins a deployment of the same service (or repository) and environment that
   started between 24 hours before and 1 hour after it, when their SHAs share a prefix of at least
   7 characters (or, when either has no SHA, their versions are equal). Candidates are checked
   newest first and a successful deploy of something else ends the search (another version went
   out since). A provider reporting a second id for the same commit is a redeploy, a new
   deployment.
3. Otherwise it is a new deployment.

When reports merge, the earliest start wins, a final status (success, failed, canceled) replaces a
non-final one or an older final one, the longer SHA wins and sources and labels are combined. A
deployment without a version takes the version APM saw appear in the service's traces during the
rollout; without either, the short SHA is the version.

Statuses: `pending`, `running`, `success`, `failed`, `canceled`.

## The four metrics

All four count deployments to the **production environments** (setting `prodEnvs`, default
`prod`; the environment rules of each integration map `production`, `prd`, `live`, … to `prod`),
optionally filtered by service and repository.

| Metric | Definition |
| --- | --- |
| Deployment frequency | Successful deploys ÷ distinct service (or repository) and environment pairs ÷ days in the range |
| Lead time for changes | Median (and p90) of the lead time of every change shipped by a successful deploy: from the change's first commit to the end of the deploy |
| Change failure rate | Failed deploys ÷ (successful + failed deploys) × 100. Canceled deploys are not counted. A deploy is failed when it failed to roll out or was found failed later (below) |
| Time to restore | Median time from the end of a failed deploy to its recovery; open failures are counted separately |

### Lead time

The changes of a deployment are, in order of preference:

1. The commits listed in the deployment report (intake API `commits`), matched to their pull
   requests by number or merge SHA.
2. The pull requests merged and the commits that landed on the default branch since the previous
   successful deploy of the same service and environment, up to the deployed SHA.
3. For the first deployment seen: the pull request merged as the deployed commit, or that commit.

For each change (at most 500 per deploy):

| Stage | Pull request | Direct commit |
| --- | --- | --- |
| Coding | First commit → PR opened | Authored → landed on the default branch |
| Review | PR opened → merged | 0 |
| Waiting | Merged → deploy started | Landed → deploy started |
| Deploying | Deploy started → finished | Deploy started → finished |

Lead time is the sum, from the first commit (or the PR opening when it came first) to the end of
the deploy. The deployment stores the median of each stage over its changes; the Overview shows
the medians over all deploys in the range.

### Failure detection

| Reason | When |
| --- | --- |
| `status` | The deploy reported `failed`. A later successful report of the same rollout (a retried job) clears it |
| `rollback` | A deploy of a version (or SHA) already deployed within `rollbackWindowHours` (default 24): every successful deploy since that earlier one is failed. A deploy reported with `rollback: true` whose target is unknown fails the previous deploy |
| `hotfix` | A deploy whose labels, or the labels of its pull requests, include one of `hotfixLabels` (default `hotfix`): the previous deploy is failed |
| `alert` | An alert opens on the deploy's on-call service within `alertWindowMinutes` (default 60) after a successful production deploy. The on-call service is the one linked in Settings, the `oncall_service_id` of the service's catalog entry, or an on-call service with the same name |
| `incident` | A failure reported through the Datadog-compatible `POST /api/v2/dora/failure` (see [dev tools](../ingest/devtools.md#datadog-ci-and-the-datadog-cidora-api)): the successful deploy of its services (or of the services its `team` owns in the service catalog) in its environment (default: the production environments) that started in the 7 days before the incident. With `git.commit_sha` or `version`, the deploy of that commit or version; otherwise the latest one. A deploy already failed for another reason keeps that reason |
| `manual` | A responder used **Mark failed** |

Recovery: a rolled back deploy recovers at the end of the rollback, a deploy fixed by a hotfix at
the end of the hotfix, a deploy failed by an alert when the alert resolves, a deploy failed by an
incident at the incident's `finished_at` (send the failure again with it once resolved). Any other failure, and
an alert still open, recovers at the end of the next successful deploy of the same service and
environment (within 30 days). Time to restore runs from the end of the failed deploy.

### Bands

Default thresholds (Settings → Performance bands; they follow the published DORA research
clusters):

| Metric | Elite | High | Medium | Low |
| --- | --- | --- | --- | --- |
| Deployment frequency | ≥ 1 per day | ≥ 1 per week | ≥ 1 per month | less |
| Lead time | ≤ 1 day | ≤ 1 week | ≤ 30 days | more |
| Change failure rate | ≤ 5% | ≤ 10% | ≤ 15% | more |
| Time to restore | ≤ 1 hour | ≤ 1 day | ≤ 1 week | more |

The overall band is the median of the four bands (with an even count, the better of the two
middle ones). A metric without data has no band and is left out.

## Metrics and change events

Each deployment emits these metrics once (as `devtools` usage), tagged `env`, `provider`,
`service` and `repo`, so you can chart and monitor them like any other metric:

| Metric | Kind | Extra tags |
| --- | --- | --- |
| `dora.deployments` | count | `status` |
| `dora.lead_time` | distribution, seconds | |
| `dora.change_failures` | count | `reason` |
| `dora.recovery_time` | distribution, seconds | |

Example monitor: `sum:dora.change_failures{env:prod,service:checkout}` over 1 day above 2.

Each deployment is also a `deployment` change event (source: the provider) with tags
`deployment_id`, `status`, `provider`, `env`, `service`, `version`, `repo`, `sha`, `change_failure`
and `rollback`, and the aggregation key `deploy:<service or repo>:<env>:<version or SHA>`. It
replaces the deployment event APM detects from a new version in traces (same service and version,
from 6 hours before to 2 hours after), so a deploy appears once. Flag changes are `feature_flag`
events (see [dev tools](../ingest/devtools.md#feature-flag-payload-mapping)).

## Settings

`GET`/`PUT /api/v1/devtools/settings` (`PUT` is admin, audited) with `{dora, ci}`:

| `dora` field | Default | Range |
| --- | --- | --- |
| `prodEnvs` | `["prod"]` | 1–20 names |
| `rollbackWindowHours` | 24 | 0–720 |
| `alertWindowMinutes` | 60 | 0–1440 |
| `hotfixLabels` | `["hotfix"]` | up to 50 |
| `serviceMap` | `[]` | `[{service, oncallServiceId}]`, up to 500 |
| `thresholds` | above | `{frequencyPerDay, leadTimeHours, changeFailurePct, recoveryHours}`, each `{elite, high, medium}` |

## API

All under `/api/v1`; viewers can read, the roles of writes are given.

| Route | Description |
| --- | --- |
| `GET /devtools/dora?from&to&service&env&repo` | The DORA summary: each metric's `value`, `previous`, `band` and `series`, plus totals, reasons, the lead time breakdown and the overall band. `env` replaces the production environments. Default range: 30 days |
| `GET /devtools/deployments?from&to&service&env&repo&status&provider&failed&q&limit&offset` | Deployments, newest first. Default range: 30 days |
| `GET /devtools/deployments/:id` | One deployment with its changes (pull requests and commits with their stages) |
| `POST /devtools/deployments/:id/failure` | Responder. `{failed, reason?}` marks a deploy failed (reason `manual`) or clears it. Audited |
| `POST /devtools/repos/map` | Admin. `{repo, service}` adds a service rule to the integrations and assigns the service to the repository's deployments. Audited |
| `GET /devtools/flags?from&to&service&env&repo&provider&q&limit` | Flag changes |
| `GET /devtools/releases?…`, `GET /devtools/timeline?…` | Releases; deployments, releases and flag changes together (default range: 7 days) |
| `GET /devtools/facets` | Services, environments, repositories (with unmapped ones) and providers seen |
| `GET /devtools/source?service&env&version` | The repository URL and commit of a service version, from its deployments or else from span tags (`git.commit.sha`, `vcs.ref.head.revision`, …), for links from stack frames to code |
| `GET`, `PUT /devtools/settings` | See above |
| `GET /devtools/providers`, `/devtools/integrations…` | The webhook integrations, see [dev tools](../ingest/devtools.md) |

List parameters take comma-separated values (`service=checkout,payments`); `from` and `to` are
epoch milliseconds; ranges are capped at 400 days.

## Source links

Other pages can link code (an APM stack frame, an error, a profile) to the exact commit that is
deployed, with two exports of `apps/web/src/pages/delivery/SourceLink.tsx`:

| Export | Use |
| --- | --- |
| `sourceLink(repoUrl, sha, path?, line?)` | Returns the URL of a file and line at a commit, or of the commit itself without `path`, on GitHub, GitLab (also self-managed hosts with `gitlab` in the name), Bitbucket and Azure DevOps; `null` when the remote cannot be read. `repoUrl` may be an https URL, `ssh://git@host/owner/repo.git` or `git@host:owner/repo.git`. Without `sha` it links `HEAD`. Shared with the server (`@shared/devtools`) |
| `<SourceLink repoUrl sha path line label />` | Renders that link (a commit or file icon, the short SHA or `file:line`) |
| `<SourceLink service env version path line />` | Without `repoUrl`, looks the repository and commit up with `GET /api/v1/devtools/source` and renders plain text when nothing is known |

```tsx
import { SourceLink } from '../delivery/SourceLink';

<SourceLink service={span.service} env={span.env} version={span.version} path={frame.file} line={frame.line} />
```

`GET /api/v1/devtools/source?service&env&version` answers `{repositoryUrl, sha, from}`. It looks
at the deploys of that service with a repository (in that environment and of that version, where a
version also matches a SHA prefix), successful ones first and then the latest, else at the latest
span of the last 7 days with the repository in `git.repository_url`, `vcs.repository.url.full` or
`git.repository.url` and the commit in `git.commit.sha`, `vcs.ref.head.revision`,
`vcs.repository.ref.revision` or `git.commit.id` (span or resource attributes); `404` when neither
knows. `from` is `deployment` or `spans`.

## Commits of a release

`releaseCommits(ctx, service, release)` in `apps/server/src/telemetry/devtools/sources.ts` lists
the commits a release of a service shipped. Error tracking uses them for suspect commits and for
stack frame source links. It reads the newest 20 successful deployments of the release, in every
environment. For each deployment it takes:

- the commits that reached the default branch after the deployment before it, up to the deployed
  commit;
- for the first deployment seen, the commits of the push that landed the deployed commit;
- the pull requests and commits recorded on the deployment.

The result is `{commits: [{sha, message, author, files, url, ts}], repoUrl}`:

- The deployed commit comes first, then the rest newest first, at most 500 commits.
- `ts` is when the commit reached the default branch.
- The result is `null` when no successful deployment of the release is known, or when the
  deployments list no commits.

`release` can be any of these forms:

- `2.4.0` or `v2.4.0`;
- `checkout@2.4.0` (the part after the last `@` is used);
- a commit SHA prefix of 7 to 40 characters.

A deployment recorded without a service (its repository matches no rule) still matches when the
repository equals the one in the service's catalog entry (`repoUrl`).

`files` lists the paths a commit added, modified or removed, at most 300 per commit. Only GitHub
and GitLab push webhooks list them. Bitbucket pushes, the intake API and the Datadog API carry no
file lists. A commit first pushed to a feature branch keeps its files when the merge push lists it
again without them.

Error tracking binds this as its commit source at startup (`app.ts`) and keeps its release table as
the fallback. Stack frames link to the deployment's repository when neither the release table nor
the service catalog has one.

```ts
import { releaseTableCommits, setCommitSource } from './telemetry/errors/commits';
import { releaseCommits as deployedCommits } from './telemetry/devtools/sources';

setCommitSource({ releaseCommits: async (ctx, service, release) => (await deployedCommits(ctx, service, release)) ?? releaseTableCommits.releaseCommits(ctx, service, release) });
```

## Data

| Table | Rows |
| --- | --- |
| `devtools_deployments` | One per rollout: service, env, version, repo, SHA, status, sources, lead time and stages, failure, recovery, rollback |
| `devtools_deployment_changes` | The pull requests and commits each deployment shipped, with their stages |
| `devtools_commits`, `devtools_pull_requests`, `devtools_releases` | From the source control webhooks; commits are keyed by repository and SHA and keep the files they changed |
| `devtools_flag_changes` | Flag changes |
| `devtools_integrations`, `devtools_deliveries`, `devtools_delivery_ids` | Webhook integrations (sealed secrets, hashed URL tokens), the last 200 deliveries each, delivery ids for 24 hours |

Deployments, changes and flag changes are kept (they are small and DORA compares periods); the
change events follow the change event retention.
