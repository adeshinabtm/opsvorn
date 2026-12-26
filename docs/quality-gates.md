# Quality gates

A quality gate answers one question for a pipeline: may this go out? You write down once what must be
true, for example “no new failing test” or “the new version has no more errors than the last”. Opsvorn
checks it with the data it already has, tells the CI job yes or no, and keeps watching after the
deployment.

Open **Quality gates** in the sidebar. It has four tabs: the **checks** that ran, the **rules**, the
**code coverage** of your repositories, and **Set up** with the lines to paste into your pipeline.

## Rules

A rule belongs to one of two moments:

- **Before deploying:** a CI job asks whether a commit may ship.
- **After deploying:** Opsvorn watches the service for a while after a new version went out.

| Rule | When | Passes when |
|---|---|---|
| Tests | before | No more tests fail than you allow (none by default). Failures that the base commit has too, and tests known to be flaky, are left out unless you say otherwise. Newly flaky tests can be limited as well |
| Code coverage | before | At least 80% of the changed lines are run by tests, and the coverage of all lines drops by at most one point. All three limits, including one for all lines, can be changed or left empty |
| Code security | before | The scans of this commit found no new vulnerability or secret of the chosen severities (critical and high by default) |
| Synthetic tests | before | Every API and browser test that CI started for this commit passed |
| New version | after | The new version has no more errors and is no slower than the version before, in traces |
| Monitors | both | None of the chosen monitors is down or alerting. Without a choice: the monitors tagged `service:<service>`. After a deployment only new alerts count |
| Error budget | both | The SLOs of the service have error budget left and no [release freeze](slos.md#error-budget-policies-and-release-freezes) is active |

Each rule can be limited to repositories, branches, services and environments. Empty fields match
everything, and `*` stands for any text, as in `acme/*` or `release/*`.

**Only warn.** A rule that doesn't block reports a warning and lets the pipeline go on. Start new rules
this way: you see on real commits what they would have stopped.

**Nothing to check.** A commit without test results or coverage passes that rule, and the check says
that there was nothing to check. Set the rule to fail in that case when the data must be there.

## Before deploying

Create an API key with the role **Responder** (your profile → **API keys**) and store it in your CI
system as `OPSVORN_TOKEN`. Then add three commands after your tests:

```sh
curl -fsSLO "$OPSVORN_URL/api/v1/gitops/cli/opsvornctl.mjs"
node opsvornctl.mjs junit --allow-empty      # send test results
node opsvornctl.mjs coverage --allow-empty   # send code coverage
node opsvornctl.mjs gate                     # check the commit; exit 1 when a rule is broken
```

`opsvornctl` is one file without dependencies that every Opsvorn server hands out. It needs Node.js 18
or newer.

**GitHub Actions**, after the step that runs the tests:

```yaml
- name: Quality gate
  if: ${{ !cancelled() }}
  env:
    OPSVORN_URL: https://opsvorn.example.com
    OPSVORN_TOKEN: ${{ secrets.OPSVORN_TOKEN }}
  run: |
    curl -fsSLO "$OPSVORN_URL/api/v1/gitops/cli/opsvornctl.mjs"
    node opsvornctl.mjs junit --allow-empty
    node opsvornctl.mjs coverage --allow-empty
    node opsvornctl.mjs gate
```

The result is also added to the summary of the run.

**GitLab CI**, as a job of its own after all others. The jobs that run the tests keep their reports as
artifacts:

```yaml
test:
  script: npm test
  artifacts:
    when: always
    paths: [reports/, coverage/]

quality-gate:
  stage: .post
  when: always
  image: node:24
  variables:
    OPSVORN_URL: https://opsvorn.example.com   # OPSVORN_TOKEN is a masked variable of the project
  script:
    - curl -fsSLO "$OPSVORN_URL/api/v1/gitops/cli/opsvornctl.mjs"
    - node opsvornctl.mjs junit --allow-empty
    - node opsvornctl.mjs coverage --allow-empty
    - node opsvornctl.mjs gate
```

Bitbucket, Azure DevOps, CircleCI and Jenkins are recognised too. Anywhere else the commands read the
commit and branch from git, or take them as `--sha`, `--branch`, `--base` and `--pr`.

### What the commands do

| Command | Without a path or option |
|---|---|
| `junit [PATH…]` | Sends every JUnit XML file that the build wrote. Files that are checked in are left out |
| `coverage [PATH…]` | Sends the reports that coverage tools write by default (see [below](#code-coverage)), with the list of files in git and the lines the change touches |
| `gate` | Starts a check, waits until it ends and lists what every rule found |

Several jobs can send reports for the same commit; they add up. Run `gate` once, after the last of them.
`gate --wait 0` starts a check without waiting for it, and `-o markdown` writes the result for a comment
or a summary.

`gate` ends with exit code 1 when a blocking rule fails. If the server can't be reached for two minutes
it also ends with an error, so an outage of Opsvorn never lets a bad commit pass unnoticed.

### What a commit is compared with

A pull request is compared with the commit it goes into, which the CI system names. If the job made a
shallow clone, the command fetches that one commit. A commit on a branch is compared with the last
report of the default branch before it.

A check that needs synthetic tests waits for them for up to an hour. All other data must be there when
the check starts.

## After deploying

Rules for “After deploying” start by themselves when Opsvorn hears about a finished deployment, from a
connected code host or deployment tool or through the [deployments API](ingest/devtools.md). Each rule
has its own time to watch, 15 minutes unless you change it. The check fails as soon as a rule is broken,
and passes when the longest time is over.

The rule “New version” compares traces, so the service must send its version with them
(`DD_VERSION`, `OTEL_RESOURCE_ATTRIBUTES=service.version=…` or the `version` option of an SDK).

To let a pipeline wait for the result, for example before it goes on to the next region:

```sh
node opsvornctl.mjs gate --stage deployment --service checkout-api --env prod --version "$VERSION"
```

When a deployment fails its check, Opsvorn

- records an event, which appears on dashboards and on the timeline of the service, and which an
  [event monitor](telemetry/monitors.md) can turn into a page (search for `source:quality-gates`);
- starts the workflow of the rule, if it has one.

### Roll back automatically

Choose a [workflow](workflows.md) in the rule. It is started like a manual run, so any workflow with a
manual trigger works, and it can use what the check knows:

| Value | Contents |
|---|---|
| `trigger.gate.service`, `.env`, `.version` | What was deployed |
| `trigger.gate.repo`, `.sha` | Where it came from |
| `trigger.gate.rule` | Name of the rule that failed |
| `trigger.gate.summary` | What was wrong, in one line |
| `trigger.gate.url` | Address of the check |

A careful rollback asks first: an approval step, then **GitHub: run a workflow** with
`{{ trigger.gate.version }}`, then a message to the team. The demo has exactly this one, called “Roll
back a failed release”.

## Code coverage

`opsvornctl coverage` reads these formats and recognises them by their contents:

| Format | Written by | Found by default as |
|---|---|---|
| LCOV | Jest, Vitest, c8, Dart, Bazel, `cargo llvm-cov` | `lcov.info`, `*.lcov` |
| Cobertura | pytest-cov, coverlet (.NET), gcovr, PHPUnit | `coverage.xml`, `cobertura.xml`, `coverage.cobertura.xml` |
| JaCoCo | Maven, Gradle | `jacoco.xml`, `jacocoTestReport.xml` |
| Clover | PHPUnit, Jest | `clover.xml` |
| Istanbul | nyc, Jest, Vitest | `coverage-final.json` |
| coverage.py | `coverage json` | `coverage.json` |
| Go | `go test -coverprofile` | `cover.out`, `coverage.out`, `c.out` |
| SimpleCov | RSpec, Minitest | `.resultset.json` |

Paths in the reports are matched with the files in git, so it doesn't matter that a container built the
code in `/app` or that JaCoCo only knows package names.

Give the reports of different kinds of tests a flag, `--flag unit` and `--flag e2e`. The totals then
count a line once however many tests run it, and a rule can look at one flag only.

The page of a commit shows the changed lines that no test runs, with links to the code, and the coverage
of every folder and file. The lines of a file are kept for 30 days and the totals for 400 days.

## API

All paths start with `/api/v1`. Reading needs the role Viewer, everything else Responder.

| Request | Does |
|---|---|
| `GET /quality/overview?days=30` | Numbers for the top of the page |
| `GET /quality/rules`, `POST /quality/rules`, `PUT /quality/rules/:id`, `DELETE /quality/rules/:id` | Rules |
| `GET /quality/runs?stage=&status=&repo=&service=&before=&limit=` | Checks, newest first |
| `POST /quality/runs` | Starts a check |
| `GET /quality/runs/:id`, `POST /quality/runs/:id/cancel` | One check |
| `GET /quality/coverage` | Repositories with their latest coverage |
| `GET /quality/coverage/reports?repo=&branch=&limit=`, `GET /quality/coverage/:id` | Reports |
| `GET /quality/coverage/:id/file?path=` | Covered, missed and changed lines of a file |

Start a check without `opsvornctl`:

```sh
curl -X POST "$OPSVORN_URL/api/v1/quality/runs" \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"stage": "build", "repo": "acme/shop", "sha": "4f0c1e7", "pr": 42}'
```

The answer has the `id` and, once `status` is no longer `running`, a `summary` and one entry per rule in
`results`. How to send coverage without `opsvornctl` is in the
[intake reference](ingest/devtools.md#intake-api-reference).

## Limits

| What | Limit |
|---|---|
| Rules | 100 |
| Repositories, branches, services or environments in one rule | 50 each |
| Time to watch a deployment | 4 hours |
| Coverage reports in one request | 200, 10 MB compressed and 50 MB in full. `opsvornctl` sends several requests when there are more |
| Checks are kept | 400 days |
