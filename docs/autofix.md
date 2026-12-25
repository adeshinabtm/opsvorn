# Autofix

Autofix turns a production signal into a reviewed pull request. It starts from an APM error, a
failing or flaky test, a security finding, a slow query or a rightsizing recommendation. Opsvorn
then:

1. gathers the evidence: stack frames mapped to repository files at the deployed commit, the code
   around them, recent commits touching them, logs, traces and captured variables;
2. explains the root cause, citing that evidence;
3. writes the smallest patch that removes the failure;
4. validates the patch;
5. after a person approves it, opens a **draft** pull request on GitHub or GitLab, with the
   explanation and evidence links;
6. follows CI, the merge and any revert.

Common failures are fixed by deterministic offline fixers, so autofix works with no model at all,
including in tests, demos and air-gapped installs. Everything else goes to the model configured
for the [assistant](assistant.md), through the same provider abstraction, redaction, metering and
daily limit.

| Where | What |
| --- | --- |
| `apps/server/src/autofix/` | Sessions pipeline, evidence sources, fixers, model path, validation, diffs, GitHub/GitLab clients, policy, connections, metrics and the watcher |
| `apps/server/src/api/autofix.ts` | REST API under `/api/v1/autofix` |
| `apps/server/src/shared/autofix.ts` | Types shared with the web app (`@shared/autofix`), statuses, fixers and the default policy |
| `apps/web/src/pages/autofix/` | UI under `/autofix`, and the `FixWithOpsvorn` button that other pages embed |
| `apps/server/test/autofix-*.test.ts` | Tests |
| `apps/server/scripts/dev-autofix.ts`, `scripts/demo-autofix.ts` | Dev server and demo data (with a fake GitHub) |

```mermaid
flowchart LR
  SRC[APM error / CI test / dbm index /<br>rightsizing / payload] -->|POST /autofix/sessions| S[sessions.ts]
  FB[Fix with Opsvorn buttons] --> S
  S --> E[sources.ts<br>evidence]
  E -->|code at the deployed commit| SCM[scm.ts<br>GitHub / GitLab]
  E --> X[explain.ts<br>root cause + citations]
  X --> F[fixers.ts<br>offline fixers]
  F -->|no fixer applies| L[llm.ts<br>assistant provider, redacted]
  F --> V[validate.ts]
  L --> V
  V --> A{approval<br>policy.ts}
  A -->|approved| PR[draft pull request]
  PR --> SCM
  W[runtime.ts<br>watcher, every 15 s] -->|CI, merge, close, revert| SCM
  W --> DB[(autofix_sessions,<br>autofix_steps)]
  S --> DB
```

The files in `autofix/`:

| File | Does |
| --- | --- |
| `sessions.ts` | The pipeline and its step log, approval, rejection, retries, the pull request body and the checks the watcher runs |
| `sources.ts` | Evidence: loads the problem from its source, finds the repository and the commit, maps frames to files (with source maps), and collects commits, logs and traces. `registerAutofixSource` is the seam for other areas |
| `explain.ts` | Evidence items (`[E1]`, `[E2]` ...) and the deterministic root cause |
| `fixers.ts` | The offline fixers and `buildPatch` |
| `llm.ts` | The model path: prompt, redaction, metering and the strict reading of the model's edits |
| `validate.ts`, `diff.ts`, `paths.ts` | Patch checks, Myers line diffs with a strict applier, path mapping, languages and denied-path globs |
| `scm.ts` | GitHub and GitLab REST clients: read files, trees and history; create the branch, commit and draft pull request; read checks, statuses, pipelines and reverts |
| `connections.ts` | The policy (one workspace setting) and the repository connections, with tokens sealed at rest |
| `metrics.ts`, `runtime.ts` | Acceptance metrics and the overview; the watcher loop |

## Sessions

A session moves through fixed steps, and each step is logged with its result, its duration and who
acted:

`evidence` → `root_cause` → `patch` → `validate` → `approval` → `pull_request` → `ci`

| Status | Meaning |
| --- | --- |
| `running` | Gathering evidence, explaining and writing the patch |
| `awaiting_approval` | A validated patch waits for a person (the default policy) |
| `opening` | Approved; the branch, commit and draft pull request are being created |
| `pr_open` | The draft pull request is open; the watcher follows its CI |
| `merged` | Merged; watched for a revert for 14 days |
| `closed` | The pull request was closed without merging |
| `suggested` | Explained with a suggestion, but no pull request: no safe patch was found, the policy is suggest-only, or the patch has nowhere to go (no repository, a repository the policy does not allow, or no enabled connection with a token). `blockedReason` says which |
| `failed` | A step failed, including a patch that failed validation; the error is on the session and in the step log |
| `rejected` | A person rejected the patch |

A session can be retried from a step whose inputs it still has (`POST /autofix/sessions/:id/retry`
with `{step}`; the session's `actions.retry` lists them):

| Status | Steps it can be retried from |
| --- | --- |
| `failed`, `rejected`, `suggested` | `evidence`; `root_cause` once there is evidence; `validate` once there is a patch; `pull_request` once the patch validated (for example after adding a connection) |
| `awaiting_approval` | `evidence`, `root_cause`, `validate` |
| `pr_open` | `ci`, to read CI again now |

The same source and reference never run two sessions at once: creating another one returns the
active session. A `running` or `opening` session that has not moved for 10 minutes (after a restart,
say) is failed by the watcher, so nothing stays `running` forever and the step can be retried.

## Sources

| Source | Reference | Evidence loaded |
| --- | --- | --- |
| `apm_error` | APM error issue ID | Type, message, stack, counts, sample trace, service, version, logs around it |
| `ci_test` | CI visibility test ID | Failures and flakes, flake rate, last error and stack, file, quarantine state |
| `dbm` | Database monitoring recommendation ID | Missing, unused or duplicate index: table, columns, statement, calls, mean time, rows scanned |
| `optimization` | Rightsizing recommendation ID | Workload, requests and limits to set, savings, and the manifest the cluster runs |
| `error`, `debugger`, `quality`, `codesec` | Loader registered by that area | Until the area registers a loader, the caller sends the evidence as `payload` |
| `manual` | None | Everything comes from `payload` (stack, message, logs, variables, test, finding, file and line) |

Other areas plug in with one call:

```ts
registerAutofixSource({ kind: 'codesec', async load(ctx, ref) { /* return a SourceLoad, or null */ } });
```

Each page adds the button with `<FixWithOpsvorn source="codesec" sourceRef={finding.id} />`. It shows
"Fix with Opsvorn" to responders, or "View fix" with the status badge once a session exists. It is on
database recommendations (`/databases/recommendations`) and on workload detail
(`/optimization/workloads/:id`).

**Which code is read.** The repository is the request's `repo`, else the source's own hint, else the
service catalog's repository URL, else the repository on the service's deployment records. The
commit is the request's `ref`, else (for a failing test) the commit CI ran, else the deployed commit
of the problem's version (`deployed_commit`), else the source's hint, else the default branch
(`default_branch`). A ref the repository does not have falls back to the default branch, with a
note. `refKind` on the evidence records which applied. Each frame is mapped to a repository path by
the first of these that finds exactly one file: the path as reported; the policy's `pathMappings`;
the path without container and bundler prefixes (`webpack://`, `webpack-internal:///`, `app://`,
`file://`, `vite://`, drive letters, `/usr/src/app/`, `/opt/`, `/srv/`, `/var/task/`,
`/workspace/`, `/app/`, `./` ...); and the longest run of trailing path segments that only one
repository file ends with. Minified JavaScript frames go through the source maps uploaded for the
problem's release (the deployed release when the problem has no version); a missing or broken map
leaves the frame as reported.

## Fixers

The offline fixers run first, in this order; the first one that produces a change wins. Each one
reads the code at the base commit and refuses when the code does not look like it expects.

| Fixer | When | Change |
| --- | --- | --- |
| `null_guard` | A property read of `undefined` or `null` (V8, Firefox and Safari messages), or a Python `AttributeError` on `None` | Optional chaining on the failing read, or an early return in Python |
| `missing_await` | A promise used as a value (`.then is not a function`, `[object Promise]` ...) in an async function | Adds the missing `await` |
| `off_by_one` | An out-of-range read inside a loop bounded with `<=` length | Stops the loop at `<` |
| `n_plus_one` | A slow query, or a finding that names an N+1, inside a sequential `for ... await` loop | Runs the per-item queries with `Promise.all` and suggests a single batched query in the notes |
| `index_migration` | A missing, unused or duplicate index from database monitoring | A migration in the repository's own format (Flyway, Prisma, Rails, golang-migrate or a numbered SQL directory) that creates or drops the index `CONCURRENTLY` and idempotently. The way back is a `.down.sql` for golang-migrate, a reversible `change` for Rails, and a note otherwise |
| `k8s_resources` | A rightsizing recommendation | Sets requests and limits in the workload's manifest (any workload kind) or Helm values file, or adds a patch file under `rightsizing/` when the repository has neither |
| `dependency_bump` | A vulnerable dependency with a fixed version | Bumps it in `package.json`, `requirements*.txt`, `go.mod` or `pom.xml` and names the lockfile command to run |
| `flaky_retry` | A flaky test in Vitest, Jest, Mocha or pytest | Retries that one test up to twice (and can quarantine it in CI visibility; see the policy) |
| `model` | Nothing above applies and the policy allows a model | Exact find-and-replace edits from the model |

**The model path** (`llm.ts`) uses the policy's provider, or the assistant's investigations provider
when none is set. The built-in offline assistant model cannot write code, so it is never used here.
The model gets the evidence and the files it points at, and must answer with JSON: the root cause,
a confidence and edits given as exact `find` and `replace` text on those files. An edit that does
not match exactly once is rejected. When the assistant's redaction is on and the provider is
external, the evidence and file contents are redacted first. Calls are metered as the `autofix`
feature and count toward the assistant's daily limit. Without a model, the session ends as
`suggested`, with the deterministic root cause and a suggestion.

## Validation

Every patch is checked before anyone sees it. A failed check stops the pull request: the session
becomes `failed` at the `validate` step, with the reasons as its error.

| Check | Fails when |
| --- | --- |
| Applies cleanly | The diff does not reproduce the patched files from the base commit |
| Syntax | A changed JSON, YAML, JavaScript or TypeScript file no longer parses. Python, Go, Java, Kotlin, C#, Rust, PHP, SQL and Ruby get a bracket, string and comment balance check |
| Denied paths | A file matches `deniedPaths` (by default env files, keys and secrets, CI workflows and lockfiles) |
| Size limits | More files than `maxFiles` or more changed lines than `maxLines` |
| Secrets | An added line looks like a credential |
| Scope | Warns (does not fail) when a change is outside the files the evidence points at |

## Approval and pull requests

With the default policy, a person with the `openRole` role (responder by default) approves each
patch before anything is pushed. The person who started the session may approve it, because the
patch was written by Opsvorn. Approval:

1. creates `opsvorn/autofix-<slug>-<id>` from the base commit (with `-2` and so on if it exists);
2. commits the patch;
3. opens a **draft** pull request (on GitLab, a draft merge request) with the labels from the
   policy.

The pull request body has the root cause, the change, the validation table, how to verify it, the
evidence with links back to Opsvorn, and who approved it. Its text, the title and the commit message
go through the assistant's redaction, so a token, an email address or an IP address in an error
message or a log line does not end up in the repository. The patched code itself is not rewritten:
the secrets check above keeps credentials out of it.

With `requireApproval: false` the draft opens as soon as validation passes. With `suggestOnly: true`
no pull request is ever opened.

When the session has an incident (`incidentId`), the opened and merged pull requests are posted to
the incident timeline (`postToIncident`). For a flaky test, `quarantineFlaky` also quarantines the
test in CI visibility while its fix is open.

## CI, merge and revert

The watcher (`autofix-watch`, every 15 s, leader only) re-reads each open or merged session when
it is due. It checks often while a pull request is young and backs off to every 5 minutes. It
reads:

- the pull request's state (open, merged or closed, and the merge commit);
- CI on the head commit: GitHub check runs and commit statuses, GitLab pipelines, and Opsvorn CI
  visibility runs for that commit;
- after the merge, a revert of the merge commit on the base branch (`This reverts commit <sha>`,
  or `Revert "<title>"`) for 14 days.

Each change is a step in the log. `POST /autofix/sessions/:id/refresh` checks immediately.

## Policy

One workspace setting, edited by admins at `/autofix/policy`:

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Turns autofix off entirely |
| `sources` | all | Sources that can start sessions |
| `repos` | `[]` (any) | Repository globs that may receive pull requests |
| `requireApproval` | `true` | A person approves each patch before its draft pull request opens |
| `openRole` | `responder` | Lowest role that can approve or reject (`responder` or `admin`) |
| `suggestOnly` | `false` | Explain and suggest, never open pull requests |
| `maxFiles`, `maxLines` | 5, 200 | Size limits for a patch |
| `deniedPaths` | env files, keys and secrets, CI config, lockfiles | Globs a patch may never touch |
| `useModel`, `providerId` | `true`, `null` | Use the assistant's model when no offline fixer applies, and which provider |
| `pathMappings` | `[]` | Runtime path prefix to repository path prefix |
| `branchPrefix`, `labels` | `opsvorn/autofix-`, `["opsvorn-autofix"]` | Branch names and pull request labels |
| `quarantineFlaky` | `false` | Quarantine a flaky test while its fix pull request is open |
| `postToIncident` | `true` | Post pull requests to the linked incident's timeline |

## Connections

Autofix reads code and opens pull requests through connections at `/autofix/connections` (admins):

- **GitHub** (github.com or GitHub Enterprise, `apiUrl` such as `https://ghe.example.com/api/v3`):
  a fine-grained token with read and write access to contents and pull requests, and read access to
  checks and commit statuses.
- **GitLab** (gitlab.com or self-managed): a project or group access token with the `api` scope.

A connection serves the repositories matching its `repos` globs (empty means any). Tokens are
sealed at rest with the server key, are never returned by the API, and are only sent to the
connection's own API URL. "Test" checks the token and reports the account it belongs to. Every
request has a timeout and passes the outbound guard. Private addresses are allowed unless
`OPSVORN_OUTBOUND_PRIVATE=deny`; to allow one in that case, list it in `OPSVORN_OUTBOUND_ALLOW`.

## Permissions and audit

| Action | Role |
| --- | --- |
| View sessions, metrics, policy and connections (without tokens) | viewer |
| Start, retry and refresh a session | responder |
| Approve or reject a patch | the policy's `openRole` (responder by default) |
| Edit the policy and connections | admin |

The audit log records:

- `autofix.create`, `autofix.approve`, `autofix.reject` and `autofix.retry`;
- `autofix.pull_request`, `autofix.merged` and `autofix.reverted` (from the background job, with
  the actor where there is one);
- `autofix.policy`, and `autofix.connection.create`, `autofix.connection.update` and
  `autofix.connection.delete`.

## Metrics

`/autofix/metrics` reports, for the last 7, 30 or 90 days:

- sessions, patches, suggestions and failures;
- pull requests opened, merged, closed and reverted;
- CI passed and failed;
- the acceptance rate: merged out of merged plus closed;
- median time to pull request and to merge;
- a daily series, and breakdowns by source and by fixer.

## API

All routes are under `/api/v1`.

| Route | Does |
| --- | --- |
| `GET /autofix/overview` | Policy, connection count, model and which sources are available |
| `GET /autofix/sessions?source=&status=&q=&limit=&offset=` | List with counts by status (`status=active` for running, awaiting and opening) |
| `GET /autofix/sessions/for?source=&sourceRef=` | Sessions for one signal (what the Fix with Opsvorn button reads) |
| `POST /autofix/sessions` | Start a session: `{source, sourceRef?, repo?, ref?, incidentId?, payload?}`; `?wait=1` returns after the patch |
| `GET /autofix/sessions/:id` | The session with evidence, root cause, patch, validation, pull request, CI and steps |
| `POST /autofix/sessions/:id/approve` | Approve and open the draft pull request (`?wait=1` waits for it) |
| `POST /autofix/sessions/:id/reject` | Reject with an optional `{reason}` |
| `POST /autofix/sessions/:id/retry` | Retry from `{step}` |
| `POST /autofix/sessions/:id/refresh` | Check the pull request, CI and revert now |
| `GET /autofix/metrics?days=` | Acceptance metrics |
| `GET`, `PUT /autofix/policy` | Read or update the policy |
| `GET`, `POST /autofix/connections`; `PATCH`, `DELETE /autofix/connections/:id`; `POST /autofix/connections/:id/test` | Repository connections |

Example, a manual fix from a stack trace:

```sh
curl -X POST "$OPSVORN/api/v1/autofix/sessions?wait=1" -H "authorization: Bearer $OPSVORN_API_KEY" \
  -H 'content-type: application/json' -d '{
    "source": "manual", "repo": "acme/checkout-api",
    "payload": {"service": "checkout", "stack": "TypeError: Cannot read properties of undefined (reading '"'"'code'"'"')\n    at cartTotals (/app/src/cart/totals.ts:17:42)"}
  }'
```

## Demo

`pnpm demo` includes autofix, and `dev-autofix.ts` runs only what autofix needs:

```sh
pnpm build
PORT=4081 pnpm --filter @opsvorn/server exec tsx scripts/dev-autofix.ts
```

Sign in as `dev@example.com` (password `opsvorn-dev-pass`); `grace@example.com` is an admin. The
seed starts a **fake GitHub** on 127.0.0.1. It serves the REST API autofix uses and HTML pages for
repositories, files, commits, pull requests and check runs, so every link opens. A demo connection
points at it (token `opsvorn-demo-token`). It has three repositories and three sessions, all created
through the real pipeline:

- **`acme/checkout-api`**: a checkout `TypeError` from two days ago. A promotion removed by #509
  left `cart.promotion` undefined. Alan started the fix, the `null_guard` fixer wrote the patch and
  Grace approved it. Draft #512 opened, CI passed, and Katherine merged it.
- **`acme/shop-backend`**: database monitoring's missing index on `orders`. The `index_migration`
  fixer wrote a Flyway `V43__...sql` migration. Draft #1207 is open, and its integration tests pass
  a few minutes after start. This session is created once the database monitoring history is in,
  a few seconds after start.
- **`acme/deploy`**: the checkout rightsizing recommendation, as a `k8s_resources` manifest patch
  awaiting approval. Approve it to watch draft #389 open.

The demo needs loopback access. With `OPSVORN_OUTBOUND_PRIVATE=deny`, add `127.0.0.1` to
`OPSVORN_OUTBOUND_ALLOW`.

## Tests

`apps/server/test/autofix-*.test.ts` cover:

- every offline fixer on fixtures, including that its patch applies;
- path mapping with prefixes and source-mapped frames;
- validation rejecting bad, oversized, secret-bearing and denied patches;
- pull request creation, CI, merge and revert against local fake GitHub and GitLab servers, and the
  redaction of the pull request text;
- policy enforcement, RBAC and audit;
- the model path against a local OpenAI-compatible fake, including redaction and rejecting edits
  that do not match;
- the demo seed end to end.

No test reaches the internet.

## Limits

- The `n_plus_one` fixer makes the per-item queries concurrent. It does not merge them into one
  query; it suggests that in the pull request notes.
- Python, Go, Java and the other languages without a parser get a balance check, not a full parse.
  CI is the real check.
- Errors, live debugger, code quality and code security sessions need the evidence in the payload
  until those areas register a loader.
