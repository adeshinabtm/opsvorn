# Chaos engineering

Chaos engineering checks that the system and the people behind it cope when things break. In Opsvorn an
**experiment** states a hypothesis ("if the session cache stops answering, sign-ins degrade but the
storefront stays inside its error budget, and the sign-in journey pages within 90 seconds"). It then
injects bounded **faults** into chosen **targets** while **guardrails** watch the steady state. Every
fault is undone at the end. Each run answers two questions: did the steady state hold, and did the
expected **detections** fire and page someone?

**Fire drills** test paging on its own: a `[DRILL]` alert goes through a service's real escalation
policy to measure time to page and time to acknowledge, and to find anyone who can't be reached.
**Game days** bundle experiments and drills into a facilitated session with a checklist, a timeline
and an after-action report. The **resilience score** rolls all of this up per service.

| Piece | Where |
| --- | --- |
| Fault catalog, definition, run, drill and game-day types (shared with the web UI as `@shared/chaos`) | `apps/server/src/shared/chaos.ts` |
| Definition validation, policy, blast radius | `apps/server/src/chaos/model.ts` |
| Target resolution (hosts, proxy routes, Kubernetes, cloud) | `chaos/targets.ts`, `chaos/k8s.ts`, `chaos/cloud.ts` |
| Runs: phases, guardrails, detections, rollback, halts, kill switch | `chaos/orchestrator.ts` |
| Check and detection readings (monitors, SLOs, metrics, alerts) | `chaos/signals.ts` |
| Fault tasks on the task seam (`chaos` kind) and fault implementations | `chaos/handler.ts`, `chaos/faults/` |
| Fault-injection proxies (server side and runners) | `chaos/proxy-core.ts`, `chaos/proxies.ts` |
| Fault leases (a fault reverts itself when it loses touch with the server) | `chaos/lease.ts` |
| Undoing faults left behind by a crash | `chaos/recovery.ts` |
| Fire drills, game days, resilience score | `chaos/drills.ts`, `chaos/gamedays.ts`, `chaos/score.ts` |
| Background loops | `chaos/runtime.ts` |
| HTTP API (`/api/v1/chaos/*`) | `apps/server/src/api/chaos.ts` |
| Tables | `chaos_experiments`, `chaos_runs`, `chaos_proxy_routes`, `chaos_clusters`, `chaos_drills`, `chaos_drill_runs`, `chaos_gamedays` in `apps/server/src/db/schema.ts` |
| Web UI (`/chaos/*`) | `apps/web/src/pages/chaos/` |
| Tests | `apps/server/test/chaos-api.test.ts`, `chaos-faults.test.ts`, `chaos-fakes.ts` |
| Demo and dev data | `apps/server/scripts/demo-chaos.ts`, `apps/server/scripts/dev-chaos.ts` |

## Experiments

An experiment has an owner service and team, an environment (`development`, `staging` or
`production`), tags, and a **definition**:

| Part | What it is |
| --- | --- |
| `targets` | Up to 20 named selectors (see [Targets](#targets)). |
| `steps` | Up to 50 fault or wait steps of up to 4 hours each. Steps run in order; `parallel: true` starts a step together with the previous one, forming a stage. |
| `checks` | Up to 20 steady-state guardrails: a monitor stays up (optionally not degraded either), an SLO burns below N× over 5m or 1h, or a metrics, logs or spans query, reduced over a window, stays above or below a threshold. `failAfter` tolerates that many bad readings in a row. |
| `stop` | `haltOnCheckFailure` (default on; off only records the breach) and `incidentSeverity`: halt when an incident this severe or worse (SEV-2 by default) is declared during the run. |
| `blastRadius` | `maxTargets` (default 1) and `maxPercent` (default 50) of what each target's selector matched, plus an optional weekly time window (days, hours, time zone) that runs may only start in. |
| `detections` | Up to 20 expectations: a monitor goes down, or any alert opens on a service, within N seconds (up to 24 hours) of the first fault. `requirePage` also expects someone to be paged. |
| `guardrailIntervalSec`, `observeSec`, `recoverySec` | How often guardrails are read (default 5 s), how long to keep watching after the last fault (default 30 s) and how long the steady state may take to come back (default 60 s). The last two are capped at 1 hour. |

Experiments are versioned. Every change to the definition bumps the version. In environments listed
in the policy's `approvalEnvironments` (production by default), a run needs that exact version
approved. People can't approve their own changes unless they're admins. The web UI also asks for
"production" to be typed before a production run starts.

An experiment can run on a schedule (cron with a time zone). Slots missed while the server was down
are skipped rather than run late.

**Dry run** (`POST /chaos/experiments/:id/dry-run`) resolves the targets and runs every pre-flight
check without injecting anything. It shows what each step would hit, the stages, the expected
duration and every problem that would block a real run.

## Runs

A run goes through five phases. A phase that doesn't apply is skipped.

| Phase | What happens |
| --- | --- |
| Pre-check | Resolves targets and enforces the blast radius, the time window, the policy (environment, approval, `maxDurationMinutes`) and the kill switch. Reads every check: a run never starts from an unhealthy steady state. |
| Inject | Starts the steps stage by stage as tasks. Guardrails are read every `guardrailIntervalSec`, and detections are tracked from the moment the first fault is active. |
| Observe | Keeps watching for `observeSec` after the last fault, and longer if a detection window is still open. |
| Rollback | Reverts every fault and waits up to 20 seconds for each to confirm. |
| Post-check | Waits up to `recoverySec` for every check to pass again. |

The **verdict** is `held` when the steady state held and every expected detection fired. It is
`failed` when a guardrail was breached, a severe incident halted the run, a detection was missed, a
page was expected but never sent, or the system didn't recover. It is `inconclusive` when no fault
ran, or when the run was stopped for another reason (by hand, the kill switch, a shutdown…). A
detection that fires after its window is recorded as late and reported as a finding, but doesn't
fail the run.

Each run records:

- per-phase state and timings;
- per-step state, targets and fault statistics, for example requests matched and delayed, or pods deleted;
- guardrail samples for the charts (the latest 1,500);
- detections with time to detect, time to page and acknowledgement;
- findings: `guardrail_breach`, `detection_gap`, `slow_detection`, `paging_gap`, `no_recovery` and more;
- a timeline of events (the first 50 and the latest 450 are kept);
- a **journal** of everything that was changed and how to undo it.

**Halts.** A run stops early, and every fault is reverted, when:

- a guardrail is breached;
- a severe incident is declared;
- the kill switch is engaged;
- somebody halts it from the UI or the API;
- the server shuts down;
- a runner loses its lease;
- an error occurs;
- it runs past its deadline;
- the pre-check fails.

`haltedBy` records which one of these (`guardrail`, `incident`, `kill_switch`, `manual`, `shutdown`, `lease`, `error`, `deadline` or `precheck`).
A run halted by hand ends as `cancelled`, a run that hit an error as `failed`, and any other halted
run as `halted`.

**Change events.** The start and end of every run are recorded as change events (`source: chaos`).
The service and environment come from the experiment's `service:` and `env:` tags, and otherwise
from its owner service and environment. These events show up on the APM service page, on the Events
page, and as markers in the Metrics Explorer (`events=1`). Runs are also announced to the
experiment's notification channels.

### Kill switch

`POST /chaos/kill-switch` with `{ engaged: true, reason }` halts every live run, stops running
drills and refuses new runs until it is released. Any responder can engage it; only admins can
release it. `VIGIL_CHAOS_DISABLED=1` on the server holds it engaged regardless of the API.

### Safety

- Every fault has bounded parameters and a duration, and is reverted at the end of its step, on a
  halt, and on shutdown. Reverts are retried 3 times. Anything that could not be undone is listed in
  the journal as `revert_failed`, and `POST /chaos/runs/:id/recover` (admin) retries it.
- Every running fault holds a lease with the server and renews it every 10 seconds. A fault reverts
  itself when the server says stop, or when it can't renew for 30 seconds, even if the server is gone.
- The server driving a run writes a heartbeat every 5 seconds. A live run that has been silent for
  90 seconds, for example after a crash, is recovered (checked every 30 seconds): its journal is
  replayed to undo whatever was left behind.
- Host faults stress the machine they run on. Inside the Opsvorn server they need
  `VIGIL_CHAOS_ALLOW_LOCAL=1`; otherwise they run on a private location's runner. CPU, memory and
  disk faults are also capped by a safety margin of that host's own resources.
- Process faults only signal processes named in that host's `VIGIL_CHAOS_PROCESS_ALLOWLIST`. They
  never signal PID 0 or 1, the runner itself or its parent. `VIGIL_CHAOS_PROCESS_SCOPE=descendants`
  restricts them further to processes the runner started.
- Disk fill writes only below `VIGIL_CHAOS_DISK_DIR` (default `<tmpdir>/vigil-chaos`).
- EC2 terminate is off unless the server sets `VIGIL_CHAOS_ALLOW_TERMINATE=1`.
- Kubernetes faults never touch `kube-system`, `kube-public` or `kube-node-lease`, and only reach
  the namespaces listed on the cluster.

## Faults

There are 19 faults. Each one runs as a task of kind `chaos` on the runner task seam
(`runner/tasks.ts`). Kubernetes and cloud faults, and faults on proxy routes the server runs, run
inside the server (the built-in location). Host faults, and faults on a runner's proxy routes, run on
that private location's runner.

| Category | Faults | Targets |
| --- | --- | --- |
| Host | CPU stress, Memory pressure, Disk fill, Process kill (one-shot), Process pause | A private location's runner, or the server itself |
| Network | HTTP latency, HTTP errors, HTTP abort, Bandwidth throttle, TCP latency, TCP blackhole, TCP reset | Proxy routes |
| Kubernetes | Delete pods (one-shot), Scale deployment, Rollout restart (one-shot) | Pods or deployments selected by label in a registered cluster |
| Cloud | Stop EC2 instances, Reboot EC2 instances (one-shot), Terminate EC2 instances (one-shot), AWS FIS experiment | EC2 instances by tag, or an FIS experiment template, in a connected AWS account |

A one-shot fault acts once and can't be reverted; for example, Kubernetes recreates a deleted pod by
itself. Its step still waits out its duration so detections and guardrails can see the effect.

### Proxy routes

Network faults go through a **proxy route**: a listener (HTTP or TCP) in front of an upstream, run by
the Opsvorn server or by a private location's runner (`GET /api/v1/chaos/runner/routes`). Point a
client, or one instance, at the route instead of the upstream. Traffic passes through untouched
until an experiment injects a fault. HTTP faults can be limited to a path prefix, a method, a header
and a percentage of requests. Injected responses carry the `x-vigil-chaos-injected` header.

### Kubernetes clusters

Register a cluster with its API URL, a service-account token (and CA certificate if needed) and the
namespaces chaos may touch. Leaving the token or CA blank when editing keeps the stored value.
`POST /chaos/clusters/:id/test` checks the connection. The service account needs:

```yaml
rules:
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["list", "delete"]
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["list", "patch"]
  - apiGroups: ["apps"]
    resources: ["deployments/scale"]
    verbs: ["get", "patch"]
```

### AWS

Cloud faults act through a connected AWS cloud account, using the AWS client the server binds with
`setChaosCloudApi` (`chaos/cloud.ts`). Until a client is bound, cloud faults fail with a clear
message. The account's role needs `ec2:DescribeInstances`, `ec2:StopInstances`,
`ec2:StartInstances` and `ec2:RebootInstances`, plus `ec2:TerminateInstances` for terminate. AWS FIS
experiments also need `fis:StartExperiment`, `fis:GetExperiment` and `fis:StopExperiment`.

## Targets

| Selector | Picks |
| --- | --- |
| `host` | Runner hosts: the built-in location (the server itself) or private locations, optionally narrowed by host tags |
| `proxy` | Proxy routes by id |
| `kubernetes` | Pods or deployments in one cluster namespace, by label selector and optionally by name |
| `aws` | EC2 instances in an account and region whose tags all match |
| `aws_fis` | An AWS Fault Injection Service experiment template |

`POST /chaos/targets/preview` shows what a selector matches right now, which targets would be picked
under the blast radius and why the others were left out.

## Fire drills

A drill opens an alert titled `[DRILL] …` with source `chaos-drill` on a service, so it pages
through that service's real escalation policy, contact methods and notification rules. It is
resolved when someone acknowledges it (with `resolveOnAck`, the default) or, unanswered, after
`autoResolveMinutes` (default 15). `ackTargetSec` (default 5 minutes) is the time to acknowledge it
is measured against. Drill alerts never count as detections for experiments.

The report records the policy, every escalation step and notification, time to first page, who
acknowledged and when, and **readiness issues**:

| Kind | Meaning |
| --- | --- |
| `no_policy` | The service has no escalation policy |
| `no_rules` | The policy has no steps |
| `nobody_on_call` | A step pages a schedule with nobody on call (or one that no longer exists), or the first step pages nobody right now |
| `disabled_channel` | A step posts to a channel that is disabled or no longer exists |
| `no_contact_methods` | Someone the policy pages has no enabled contact methods |
| `unverified_method` | A contact method has not been verified |
| `unreachable` | Notifications to someone failed (for example, an SMS provider rejected the number) |

`GET /chaos/readiness` runs the same checks for every service without paging anyone. Drills can be
scheduled with cron like experiments.

## Game days

A game day has a facilitator, participants, a pre-flight checklist (five default steps, editable),
and an ordered list of experiments and drills. Once started, the facilitator runs the items one at a
time, in order (`run-next`), or skips them. Responders can add notes. The timeline also records
checklist ticks, starts and results.

Finishing a game day generates an **after-action report**: a summary, what broke, which detections
fired or were missed, and action items. The action items come from the findings of each run and
from drill readiness issues. The report is editable, and owners and done flags can be set per item.
`POST /chaos/gamedays/:id/report` regenerates the summary and lists. It keeps the existing action
items, with their owners and done flags, and only adds new ones.

## Resilience score

`GET /chaos/score` gives a 0 to 100 score and a grade (A ≥ 90, B ≥ 80, C ≥ 65, D ≥ 50, else F) for
each service, over the last 90 days. It combines three parts:

| Part | Weight | Measure |
| --- | --- | --- |
| Experiments | 40 | Held runs as a share of held and failed runs (inconclusive runs don't count) |
| Detection | 35 | Expected detections that fired (late ones count half) |
| Drills | 25 | Per drill run: 1 if acknowledged within `ackTargetSec`, 0.6 if acknowledged later, 0 otherwise; minus 0.25 per critical and 0.1 per warning readiness issue |

Parts without data are left out and the others re-weighted. A service with no data at all has no
score.

## Permissions

| Role | Can |
| --- | --- |
| Viewer | Read everything |
| Responder | Create and edit experiments; run, halt and approve them (not their own changes); preview targets; manage and run drills and game days; engage the kill switch |
| Admin | Also proxy routes, clusters and the cluster test, the policy, recovery, and releasing the kill switch |

Runners authenticate to `POST /api/v1/chaos/lease` and `GET /api/v1/chaos/runner/routes` with their
`vgr_…` token.

## Background loops

| Loop | Every | Does |
| --- | --- | --- |
| `chaos-schedule` | 15 s | Starts scheduled experiments |
| `chaos-drill-schedule` | 15 s | Starts scheduled drills |
| `chaos-drills` | 5 s | Follows running drills: acknowledgements, escalations, timeouts |
| `chaos-recovery` | 30 s | Recovers stale runs and retries failed reverts |
| `chaos-proxies` | 60 s | Keeps the server's proxy listeners in line with the routes |

## Environment variables

| Variable | Effect |
| --- | --- |
| `VIGIL_CHAOS_DISABLED` | `1` holds the kill switch engaged on this server |
| `VIGIL_CHAOS_ALLOW_LOCAL` | `1` lets host faults run inside the Opsvorn server |
| `VIGIL_CHAOS_PROCESS_ALLOWLIST` | Comma-separated process names this host lets chaos signal (empty: none) |
| `VIGIL_CHAOS_PROCESS_SCOPE` | `descendants` limits process faults to processes this runner started |
| `VIGIL_CHAOS_DISK_DIR` | Where disk fill writes (default `<tmpdir>/vigil-chaos`) |
| `VIGIL_CHAOS_ALLOW_TERMINATE` | `1` enables EC2 terminate |

## Demo

`scripts/demo-chaos.ts` seeds the chaos part of `pnpm demo`. To run it on its own, use
`pnpm exec tsx scripts/dev-chaos.ts` in `apps/server`: it runs in memory on port 4040 (`PORT`
overrides it) and signs in as `demo@example.com` / `vigil-demo`. The seed adds:

- a fake Kubernetes API on 127.0.0.1 with three payments-api pods;
- proxy routes in front of the fake shop and its Redis cache;
- an HTTP monitor, "Checkout API latency (via gateway)", that checks the shop's latency through its
  proxy route.

On top of that, it adds three production experiments with a month of history:

| Experiment | History |
| --- | --- |
| Checkout latency +300 ms | Held three times, once with a late alert |
| Kill 1 of 3 payments pods | Held, then failed at the game day because the pod-restart monitor never fires when a pod is replaced |
| Redis blackhole | Held once, then halted by its SLO guardrail |

There is also a Checkout fire drill, a finished Payments game day with its after-action report, and
a planned Checkout game day.

Live runs only ever reach those local fakes. A live run of the latency experiment trips that
monitor, which pages Checkout's escalation policy.
