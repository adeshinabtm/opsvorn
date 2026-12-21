# CI Visibility: pipelines, jobs and tests

**CI Visibility** (`/ci`) shows every pipeline run of your CI providers with its jobs and steps,
how long they wait and run, which fail, and which tests are failing, slow or flaky. Runs come from
the GitHub, GitLab, CircleCI, Buildkite and Jenkins webhooks, Bitbucket build statuses, the intake
API (any CI), Datadog's custom pipelines API (`POST /api/v2/ci/pipeline`) and the CI/CD spans of
OpenTelemetry exporters such as the Jenkins plugin (sent to `/v1/traces`); test results come
from JUnit XML reports or the intake API (see [dev tools](../ingest/devtools.md) for the setup).
Each finished run also becomes a trace in APM and a set of `ci.*` metrics you can chart and monitor.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/devtools/ci.ts` | Run, job and test storage, flaky detection, finalization (traces and metrics), retention |
| `apps/server/src/telemetry/devtools/ci-query.ts` | Pipelines, runs, slow jobs, tests, quarantine |
| `apps/server/src/telemetry/devtools/junit.ts` | The JUnit XML reader |
| `apps/server/src/telemetry/devtools/otel-ci.ts` | Runs read from OpenTelemetry CI/CD spans (provider `otel`) |
| `apps/server/src/telemetry/devtools/sources.ts` | The test results of a commit, for quality gates |
| `apps/server/src/shared/devtools.ts` | `CiRun`, `CiJob`, `CiTestSummary`, `CiSettings` and statuses |
| `apps/web/src/pages/ci/` | The page: Pipelines, Runs, Tests, Slowest jobs, and the run page `/ci/runs/:id` |
| `apps/server/test/ci-visibility.test.ts` | Ingest, re-runs, stale runs, flaky detection, traces, metrics, JUnit |
| `apps/server/test/devtools-otel-ci.test.ts` | Runs from semantic-convention and Jenkins plugin traces |

## The page

- **Pipelines**: one row per pipeline (repository and workflow) with its success rate (successes
  ÷ finished runs), failures, p50/p95 duration, the last run and a strip of recent results. **Monitor this** opens a monitor
  on the pipeline's default-branch failures (`sum:ci.pipeline.runs{repo,pipeline,branch,status:failed}.as_count()`)
  or p95 duration.
- **Runs**: every run, newest first, filtered by provider, repository, pipeline, branch, status
  and text. A run opens `/ci/runs/:id`: the jobs as a waterfall with queue time and steps, the
  run's tests and failures, and links to the provider and to the run's trace.
- **Tests**: **Flaky** (flaked in the last 30 days, by flake rate), **Recent failures**,
  **Failing now** (last result failed, not quarantined), **Slowest** and **All tests**. A test
  shows its last results, rates and history, and the **Quarantine this test** switch.
- **Slowest jobs**: jobs by p95 duration with their failures and average queue time.

**Default branch only** keeps runs of each repository's default branch (the main signal; feature
branch failures are often expected). Filters and the time range are kept in the URL.

## Data model

| Record | Key | Fields |
| --- | --- | --- |
| Pipeline run (`ci_pipeline_runs`) | provider, repository, run id, attempt | Pipeline name, number, branch or tag, SHA, trigger, status, queued/started/finished, queue and run time, URL, author, commit message, pull request, default branch flag, trace id |
| Job (`ci_jobs`) | run, job id (or position and name) | Name, stage, status, queued/started/finished, queue time, runner, URL, failure reason, allow-failure, steps (name, number, status, times) |
| Test (`ci_tests`) | repository, suite, name | File, service, last status, runs, failures, flakes and their rates over the flaky window, average duration, flaky since, last flake, quarantined |
| Test result (`ci_test_runs`) | | Test, run, job, SHA, branch, status, duration, error type and message, flaky |

Run and job statuses: `success`, `failed`, `canceled`, `skipped`, `running` and `blocked` (shown
as Waiting: approvals, manual gates, waiting for a runner or resource). Test statuses: `passed`,
`failed`, `skipped`.

A **re-run** is a new attempt of the same run id (GitHub `run_attempt`): each attempt is its own
run, and the run page lists the other attempts. Events arrive in any order: a job may come before its run
(GitHub sends `workflow_job` and `workflow_run` separately), a later event never moves a finished
status back to running, and a run whose completion event never came is settled 10 minutes after
its last job finished, from its jobs (failed if a job failed without `allow_failure`, else
canceled, skipped or success).

## Traces and metrics

30 seconds after a run finishes (so late job events land first), Opsvorn writes it as a trace of
service `ci:<repository>`:

| Span | Resource | Attributes |
| --- | --- | --- |
| `ci.pipeline` (root) | Pipeline | `cicd.pipeline.name`, `cicd.pipeline.run.id`, `cicd.pipeline.result`, `cicd.pipeline.run.attempt`, `cicd.pipeline.run.number`, `cicd.pipeline.run.url.full`, `cicd.pipeline.trigger`, `vcs.repository.url.full`, `vcs.ref.head.name`, `vcs.ref.head.revision`, `vcs.ref.head.default`, `vcs.change.id`, `git.commit.message`, `git.commit.author.name`, `ci.provider.name`, `ci.queue_time_ms` |
| `ci.job` | Job name | `cicd.pipeline.task.name`, `cicd.pipeline.task.run.id`, `cicd.pipeline.task.run.url.full`, `cicd.pipeline.task.run.result`, `cicd.pipeline.task.stage`, `cicd.worker.name`, `ci.queue_time_ms`, `ci.job.allow_failure` |
| `ci.step` | Step name | `ci.step.name`, `ci.step.number`, `cicd.pipeline.task.run.result` |

Names follow the OpenTelemetry CI/CD and VCS semantic conventions where they exist (results:
`success`, `failure`, `cancellation`, `skip`). A job that failed without `allow_failure` is an
error span with the failure reason; the root span is never an error, so a red build does not open
an error-tracking issue. The trace is linked from the run page.

Runs read from OpenTelemetry CI/CD spans (provider `otel`, see
[dev tools](../ingest/devtools.md#opentelemetry-cicd-spans)) already are a trace: Opsvorn writes no
`ci:<repository>` trace for them, and the run page links the exporter's trace and each job's own
span. Their metrics are the same.

Metrics, written once per finished run (no run ids in tags, so cardinality stays low):

| Metric | Kind | Tags |
| --- | --- | --- |
| `ci.pipeline.runs` | count | `provider`, `repo`, `pipeline`, `default_branch`, `status`, `branch` |
| `ci.pipeline.duration` | distribution, seconds | same |
| `ci.job.duration` | distribution, seconds | `provider`, `repo`, `pipeline`, `default_branch`, `job`, `status` |
| `ci.job.queue_time` | distribution, seconds | `provider`, `repo`, `pipeline`, `default_branch`, `job` |
| `ci.test.runs` | count | `provider`, `repo`, `pipeline`, `default_branch`, `status` |
| `ci.test.duration` | distribution, seconds | `provider`, `repo`, `pipeline`, `default_branch` |

Examples: `p95:ci.pipeline.duration{repo:acme/checkout,default_branch:true}`;
`sum:ci.pipeline.runs{status:failed,default_branch:true}.as_count()` by `pipeline`.

## Flaky tests and quarantine

A test is **flaky** when it both passed and failed on the same commit (a retry, a re-run, or the
same SHA built twice) within the flaky window (default 30 days). Its failed results on that commit
count as flakes; its flake rate is flakes ÷ runs and its failure rate failures ÷ runs over the
window (skipped results are not runs). A test flaky for the first time in the last 7 days is
marked **New flaky**. JUnit `flakyFailure`/`rerunFailure` entries (Maven Surefire) count as a
failed attempt of a test that then passed, so such tests are flaky from a single report.

**Quarantine** (responder, audited) marks a failure as known: the test leaves **Failing now** but
keeps its history. Opsvorn does not change your CI; read `quarantined` from `GET /api/v1/ci/tests`
to skip quarantined tests in your test runner.

## JUnit XML

`POST /intake/v1/ci/junit?repository_url=…&sha=…` (see [the intake reference](../ingest/devtools.md#intake-api-reference))
reads `<testsuites>`, `<testsuite>` (nested too) and `<testcase>`:

| Opsvorn | JUnit |
| --- | --- |
| Suite | `testcase@classname`, else the enclosing `testsuite@name`, else `default` |
| Name | `testcase@name` |
| File | `testcase@file`, else `testsuite@file` |
| Duration | `testcase@time` (seconds, decimals allowed) |
| Status | `<failure>` or `<error>` → failed (error type `failure` or `error`; the message joins the `type` and `message` attributes and the element text), `<skipped>` → skipped, otherwise passed |
| Retries | Each `<flakyFailure>`, `<flakyError>`, `<rerunFailure>`, `<rerunError>` adds a failed result before the final one |

Most test runners write this format, natively or with a reporter: pytest (`--junitxml`), Jest
(`jest-junit`), Go (`gotestsum`, `go-junit-report`), Maven Surefire, Gradle, PHPUnit, RSpec
(`rspec_junit_formatter`), .NET (`JunitXml.TestLogger`). The reader takes no DTDs and no entities beyond the five XML built-ins and numeric
character references, so it cannot be used for entity expansion or external fetches.

Results attach to the run named by `run_id` (and its job by `job`), else to the latest run of
`sha`, else they are kept on their own (they still count for tests, rates and flakiness). Results
for a job or run that already finished are timed at its finish, so a report uploaded later lands
in the test history where the run is; otherwise they are timed on arrival.

## Settings and retention

Settings → CI Visibility on `/delivery` (admin), or `PUT /api/v1/devtools/settings` with `{ci}`:

| Field | Default | Range |
| --- | --- | --- |
| `retentionDays` | 90 | 1–730. Runs, jobs and test results older than this are deleted, and tests not seen since |
| `maxRunsPerRepo` | 20,000 | 100–1,000,000 most recent runs per repository |
| `maxTestRunsPerRepo` | 200,000 | 1,000–10,000,000 most recent test results per repository |
| `flakyWindowDays` | 30 | 1–90 |

Retention runs hourly. Traces and metrics written from runs follow the APM and metrics retention.

## Test results of a commit

`ciTestSummary(ctx, query)` in `apps/server/src/telemetry/devtools/sources.ts` summarizes the test
results recorded for one commit, for quality gates. It returns
`{total, passed, failed, skipped, newFailures, knownFlakyFailures, newFlaky, source: 'CI Visibility'}`
and counts each test once.

| Input | Use |
| --- | --- |
| `repo` | `owner/name`, a GitLab group path or a remote URL, in any case. With a full SHA, if no results match the repository, results recorded under another spelling of it are used |
| `sha` | Full, or at least 7 characters. Without it: the deployed commit of `service` and `version` (preferring a deploy to `env`), else the newest tested commit of `branch` in `repo` |
| `base` | Tests that also failed on this commit are not counted as new failures |
| `ignoreKnownFlaky` | Failures of known flaky tests go to `knownFlakyFailures` instead of `newFailures` |

How results are counted:

- A test that both failed and passed on the commit (a retry) is flaky. It counts as passed, and
  is listed in `newFlaky` unless it is already known to be flaky.
- Known flaky tests are quarantined tests and tests that flaked on another commit within the flaky
  window (`flakyWindowDays`, 30 days by default).
- Tests are named the way JUnit-based gates name them: `classname.name`. The name is used alone
  when it already starts with the class, or when the result has no suite.
- Each list holds at most 1,000 names.
- The result is `null` when the commit has no test results. Evidence sent with a gate evaluation,
  or another source, then applies.

Quality gates bind this as their test results source. Evidence sent with an evaluation still takes
precedence:

```ts
import { setTestResultsSource } from './quality/sources';
import { ciTestSummary } from './telemetry/devtools/sources';

setTestResultsSource((ctx, q) => ciTestSummary(ctx, q));
```

## API

All under `/api/v1`, viewer unless noted. List parameters take comma-separated values; `from`
and `to` are epoch milliseconds (default: the last 30 days).

| Route | Description |
| --- | --- |
| `GET /ci/pipelines?from&to&provider&repo&pipeline&branch&status&defaultBranch&q` | Pipelines with rates, durations and recent results, plus facets |
| `GET /ci/runs?…&limit&offset` | Runs, newest first, with `total` |
| `GET /ci/runs/:id` | A run with its jobs, steps, tests and trace id |
| `GET /ci/slow-jobs?…` | Jobs by p95 duration |
| `GET /ci/facets` | Providers, repositories, pipelines and branches seen |
| `GET /ci/tests?repo&view&q&limit` | Tests; `view` is `flaky`, `failing`, `slowest` or `all` |
| `GET /ci/tests/failures?repo&limit` | Recent failed results |
| `GET /ci/tests/:id` | A test with its last 200 results |
| `PATCH /ci/tests/:id` | Responder. `{quarantined}`. Audited |
