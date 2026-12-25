# Resource optimization (rightsizing)

Opsvorn reads how much CPU and memory Kubernetes containers actually use, and then:

- recommends requests and limits for each container;
- suggests replica counts and HPA settings;
- finds idle workloads, idle nodes and loosely packed node pools.

Each recommendation is priced with the cloud bill and can be exported as a patch, kubectl commands, Helm values, a VerticalPodAutoscaler or a pull request. Once a change is applied, Opsvorn watches the workload. If the change makes things worse, Opsvorn pages the workload's on-call service and offers a one-click revert.

Recommendations come from usage telemetry Opsvorn already has, so no agent or controller needs to be installed in the cluster. Guardrails are applied before percentiles. If a container was OOM-killed, its memory goes up whatever the percentile says. If it is throttled, its CPU is not lowered. Restarts block memory cuts. The CPU burst when a container starts is excluded from steady-state usage, but its CPU limit still leaves room for that burst.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/optimization/` | The engine, recommender, guardrails, scaling, nodes, pricing, usage, inventory, policies, patch and PR output, verification, the synthetic fleet and the runtime loops |
| `apps/server/src/api/optimization.ts` | REST API under `/api/v1/optimization` |
| `apps/server/src/shared/optimization.ts` | Types shared with the web app (`@shared/optimization`), mode defaults and quantity formatting |
| `apps/server/src/db/schema.ts` | The `rightsizing_*` tables: runs, recommendations and their history, nodes, changes, policies, snapshots and settings |
| `apps/web/src/pages/optimization/` | The UI under `/optimization` |
| `apps/server/test/rightsizing-*.test.ts` | Tests: the recommender, guardrails, scaling, nodes, patches and YAML edits; the engine over a synthetic fleet; the HTTP API end to end; and the demo |
| `apps/server/scripts/demo-rightsizing.ts`, `scripts/dev-rightsizing.ts` | The demo seed and the dev server |

```mermaid
flowchart LR
  M[(Metric store<br>OTel · Datadog · cAdvisor/KSM)] --> U[Usage per container<br>hourly profile]
  S[APM spans] --> U
  K[kubectl get -o json<br>snapshot] --> I[Inventory<br>workloads · HPAs · nodes]
  M -->|metric tags| I
  B[(cost_items<br>bill)] --> P[Prices]
  I --> R[Recommender<br>percentile + headroom<br>guardrails · policies]
  U --> R
  P --> R
  R --> W[(Recommendations<br>+ history)]
  I --> N[Nodes & pools<br>idle · packing · instance types]
  U --> N
  P --> N
  W --> A[Apply: patch · kubectl · Helm · VPA]
  W --> PR[Pull request<br>repo snapshot → GitHub]
  A --> C[(Changes)]
  PR --> C
  C --> V[Verification<br>before vs after]
  V -->|regressed| PG[Page on-call · notify channels]
  V -->|revert| C
  C --> E[Change events]
```

## Getting data in

Rightsizing needs three things: container usage, the cluster's objects, and prices.

### Container and node usage

Usage comes from Opsvorn's metric store. For each cluster, Opsvorn detects which naming scheme the cluster reports in: whichever scheme has the most series in the window wins.

| Scheme | Typical source | CPU, memory | Requests, limits | OOM, restarts, throttling |
| --- | --- | --- | --- | --- |
| `otel` | OpenTelemetry Collector `kubeletstats` and `k8s_cluster` receivers over OTLP (`/v1/metrics`) | `container.cpu.usage` (or `.utilization`, or `container.cpu.time` as a rate), `container.memory.working_set` | `k8s.container.cpu_request`, `memory_request`, `cpu_limit`, `memory_limit` | `k8s.container.restarts`. OTel has no CFS throttling metrics, so the throttling guardrail does not apply. |
| `datadog` | Datadog Agent through the Datadog intake (`/api/v1/series`, `/api/v2/series`) | `kubernetes.cpu.usage.total` (nanocores), `kubernetes.memory.working_set` | `kubernetes.cpu.requests`, `kubernetes.memory.limits`, and so on | `kubernetes.containers.restarts`, `kubernetes.containers.last_state.terminated{reason:oomkilled}`, `kubernetes.cpu.cfs.throttled.periods` / `kubernetes.cpu.cfs.periods` |
| `cadvisor` | Prometheus remote write (`/api/v1/prom/write`) of cAdvisor and kube-state-metrics | `container_cpu_usage_seconds_total` (rate), `container_memory_working_set_bytes` | `kube_pod_container_resource_requests{resource=cpu\|memory}`, `kube_pod_container_resource_limits` | `kube_pod_container_status_restarts_total`, `kube_pod_container_status_last_terminated_reason{reason=OOMKilled}`, `container_cpu_cfs_throttled_periods_total` / `container_cpu_cfs_periods_total` |

The tags Opsvorn reads are the usual ones for each scheme: `k8s.cluster.name`, `kube_cluster_name`, or a Prometheus external label `cluster` for the cluster, then namespace, pod, container and node, and the owning workload (`k8s.deployment.name`, `kube_deployment`, and so on). cAdvisor data has no workload tag, so Opsvorn derives the workload from the pod name. Without a manifest snapshot, a node's pool, instance type, region and zone come from the tags on its containers' series. Node labels copied by a Prometheus `labelmap`, such as `node_kubernetes_io_instance_type` and `eks_amazonaws_com_nodegroup`, count. Its capacity comes from the instance type. Node CPU and memory come from the same schemes. APM spans of the workload's service supply request rate, p95 latency and error rate. These are used for idle detection and verification. A workload's service is resolved in this order:

1. the `optimization.opsvorn.com/service` annotation;
2. the first of these labels: `tags.datadoghq.com/service`, `app.kubernetes.io/name`, `app.kubernetes.io/instance`, `app`, `k8s-app`;
3. the workload name.

**Data & runs** (`/optimization/data`) shows ready-to-paste configuration for an OpenTelemetry Collector and for Prometheus `remote_write`. Both authenticate with an ingest key (`Authorization: Bearer <key>`). See [telemetry/ingest.md](telemetry/ingest.md).

### Cluster objects

Requests, limits, replicas, HPAs, node pools and instance types come from one of two places, in this order:

1. **A manifests snapshot.** This is `kubectl get deploy,sts,ds,cronjob,job,rs,pod,hpa,node -A -o json` uploaded on **Data & runs**, or sent to `POST /optimization/snapshots` with `{kind: 'manifests', cluster, content}`. For that cluster, the newest snapshot replaces what metrics say. Before storing it, Opsvorn removes `env`, `envFrom`, `command`, `args`, `managedFields` and the last-applied annotation, and keeps only workloads, HPAs and nodes.
2. **Metric tags**, for every cluster without a snapshot. The workloads, containers and nodes seen in the usage metrics, with requests and limits from the request and limit metrics. This source has no HPAs and no node labels.

Node pools come from the usual labels: EKS and eksctl node groups, Karpenter node pools, GKE, AKS, and plain `node-pool` / `nodepool` labels. Without one, the instance type is the pool. Zones and architecture also come from labels. ARM suggestions are only made for nodes whose workloads are all annotated `optimization.opsvorn.com/multi-arch: "true"`, which means every image is also published for arm64.

### Prices

Prices come from the `PriceSource` seam in `pricing.ts`. The default source reads the last week of **compute usage in the imported cloud bill** (`cost_items`, see [telemetry/cost.md](telemetry/cost.md)). A node whose name or instance id appears in the bill is priced at what it actually cost per hour. Every other node is priced from a built-in table of AWS, GCP and Azure on-demand list prices, by instance type. If even that is unknown, a general-purpose estimate is used.

An hourly node price is split into a vCPU-hour and a GiB-hour price, using the 1 vCPU = 7.5 GiB ratio. A workload saves its replica count × the change in requests × those prices × 730 hours. A pool is priced as the blend of its nodes. Each saving shows whether its price came from the bill, the price list or an estimate.

## Recommendations

Each analysis run reads `windowDays` of usage (14 by default) at a 15-minute resolution and makes one recommendation per workload.

### Requests

| Mode | CPU request | Memory request |
| --- | --- | --- |
| Cost | p90 + 10% | p99 + 10% |
| Balanced (default) | p95 + 15% | p99 + 20% |
| Performance | p99 + 30% | max + 30% |

Percentiles are taken per container over the window, leaving out the first `startupMinutes` after each container starts. Workloads with the latency label get the higher of the mode's CPU percentile and the latency percentile. By default the label is `latency-sensitive=true` and the percentile is p99. Requests never go below `minCpu` (10m) or `minMemory` (32 MiB). A change smaller than `minChangePct` (10%) is not suggested, so recommendations don't churn.

### Guardrails

Guardrails run before the percentile is applied, and each one that fires is listed on the workload page:

| Guardrail | Trigger | Effect |
| --- | --- | --- |
| OOM | Any OOM kill in the window | Memory goes 20% above the level it was killed at, plus 10% for each further kill (up to +50%). The limit gets the safety margin above the new request. Risk is high. |
| Throttling | CFS throttling above `throttlingThresholdPct` (10%) | The CPU request is not lowered, and the limit is raised in proportion to the throttling. Risk is medium, or high above twice the threshold. |
| Restarts | 3 or more restarts | The memory request is not lowered. |
| Startup | Higher CPU during the first `startupMinutes` | Leaves the burst out of the percentile. The `ratio` limit policy leaves room for the burst, up to 4× the request. |
| Peak | Always | The memory limit is the observed peak + `memoryLimitSafetyPct` (20%), and never below the request. |
| Limits | Always | A limit is never below its request. CPU limits follow the policy: `keep` the current one (raised when throttled), set it to request × `cpuLimitRatio`, or remove it (`none`). |
| Data | Less than `minDataDays` of data | The workload is marked *insufficient data*. Only changes forced by a guardrail are suggested. |

Workloads get an **action**: downsize, upsize, resize (one resource up, another down), idle, none, insufficient data, or excluded (by a policy). Each recommendation also has:

- **Confidence**, from 0 to 1. It is 60% from how much of the window has data and 40% from how many days of data there are.
- **Risk**, which means urgency for upsizes and caution for downsizes. These raise it:
  - OOM kills, throttling, or restarts;
  - memory that peaks near its limit;
  - containers with no requests;
  - memory cuts above 50%;
  - large CPU cuts on latency-sensitive workloads;
  - fewer than 3 replicas left;
  - thin data.

### Replicas and HPAs

This analysis applies to Deployments and StatefulSets with an HPA, and to Deployments and ReplicaSets without one.

- **HPA target.** Pods that peak at k× their average CPU are given a target of 100 / k %, between 40% and 85%. That keeps the p95 inside the request. Opsvorn suggests it when it is 10 or more points away from the current target. If the request itself moves by more than 25%, Opsvorn notes that the HPA will react at a different number of cores per pod.
- **HPA at its maximum** for more than 10% of the time: raise `maxReplicas` by 50%.
- **HPA at its minimum** for more than 90% of the time, when fewer replicas would carry the peak at the target: lower `minReplicas`. It never goes below 2.
- **Over-replicated** Deployments without an HPA. Opsvorn works out how many pods at 70% of the recommended request carry the p95 load. If that is 25% fewer and at least 2 fewer, it suggests the smaller replica count, never below 2.

### Idle workloads

A workload is idle when its per-pod CPU stayed under `idleCpuCores` (10m) for the last `idleDays` (7) and its service received no requests. Batch kinds and DaemonSets are never called idle. Opsvorn suggests scaling an idle workload to zero, and the saving is all of its requests.

## Nodes and pools

**Nodes & pools** compares each node's p95 usage with its capacity:

- **Idle** means CPU is below `nodeIdleCpuPct` (10%) and memory below `nodeIdleMemPct` (20%), and the node runs only DaemonSets or its pods request less than 10% of its CPU. It can be drained and removed.
- **Underutilised** means usage is under both thresholds, but its pods request more than that. The requests are what keeps it, so rightsizing them first frees the node.
- **Unknown** means Opsvorn has no CPU and memory usage for the node, so it makes no idle call.

For each pool, Opsvorn adds up requested, allocatable and used capacity. When the requests would fit on fewer nodes at `targetPackingPct` (70%), Opsvorn suggests consolidating to that many. It also suggests a cheaper instance type that still holds the load: a smaller size or a newer generation, or an arm64 type of the same size when every image on the node is multi-arch. A pool's saving is the larger of the consolidation saving and the sum of its idle nodes.

## Policies

Policies change how some workloads are sized. They match on cluster, namespace and workload name globs (`*` and `?`) and on exact labels. When several enabled policies match, the one with the lowest priority number wins. A policy can:

- **exclude** the matched workloads, so no recommendation is made;
- override the mode, CPU and memory percentiles, headroom, floors, CPU limit policy and ratio;
- turn the auto-apply dry run on or off for its workloads.

Fields a policy doesn't set fall back to the settings. The policy editor previews which workloads a match selects before you save. Policies are evaluated at the next run.

## Applying a recommendation

Every recommendation can be exported:

| Format | What it is |
| --- | --- |
| Patch | A strategic-merge patch containing only what changes. `null` removes a limit. |
| kubectl | `kubectl set resources`, a `kubectl patch` for removed limits, `kubectl scale`, and HPA patches |
| Helm values | Complete `resources` blocks, because values replace rather than merge, plus `replicaCount` and `autoscaling` when they change |
| VPA | A `VerticalPodAutoscaler` in recommendation mode (`updateMode: "Off"`), bounded around the recommendation |
| Pull request | Edits the workload's files in the newest **repository snapshot** |

**Mark as applied** (patch, kubectl, Helm or manual) records a *change*:

- the containers before and after, and the replicas;
- an event on the workload's change timeline;
- the start of verification.

The recommendation is then marked applied. It stays applied while later runs recommend nothing more, or the same targets, and reopens when usage calls for something different.

### Pull requests

Upload a repository snapshot on **Data & runs**. You can pick a folder in the browser, or `POST /optimization/snapshots` with `{kind: 'repo', files: [{path, content}]}`. Opsvorn keeps only YAML and JSON files, up to 500 files of at most 5 MiB each and 20 MB in total. For a recommendation, Opsvorn edits the first match it finds:

1. Manifests with the workload's kind, name and namespace. Only the `resources` blocks and `spec.replicas` are rewritten. Comments, quoting and key order are kept.
2. Helm values with a block named after the workload or its container, or the top level of a chart named after the workload.
3. Otherwise, a new `rightsizing/<cluster>/<namespace>/<kind>-<name>.patch.yaml` file.

With the `draft` provider, the pull request stays in Opsvorn as a proposed change, with its files, diffs and description, for you to copy. With the `github` provider, Opsvorn opens it through the GitHub REST API:

1. creates the branch from the base;
2. commits each file through the contents API;
3. opens the pull request.

This needs a repository and a token that can write contents and pull requests. GitHub Enterprise works through the API URL. The token is encrypted at rest and is never returned. When the pull request merges, use **Mark applied** on the proposed change to start verification.

### Dry-run auto-apply

With auto-apply set to *dry run*, either in settings or per policy, every run records a proposed change for each open, low-risk downsize with confidence of at least 0.6. That shows what auto-apply would do. Nothing is changed in any cluster.

## Verification and paging

The `rightsizing.verify` loop re-checks every watched change every 5 minutes. Each time, it compares the time since the change with the same length of time before it, until the watch window (`verificationHours`, 24 by default) is over:

| Check | Regressed when |
| --- | --- |
| OOM kills | At least one after, and more than before |
| CPU throttling | Above the throttling threshold, and above 1.5× before + 2 points |
| Container restarts | At least 2, and more than double before |
| Latency p95 (APM) | More than 20% and 20 ms slower |
| Error rate (APM) | 1 point higher, and 1.5× before |
| CPU p95, peak memory | Informational: noted when above the new request, or within 10% of the new limit |

The verdict is *regressed* as soon as any check regresses. Otherwise it is *ok* when the window ends, or *insufficient data* when too little usage was reported after the change.

- **On a regression**, Opsvorn opens a **high-severity alert** (deduplicated per workload). The alert goes to:
  - the service set in settings; otherwise
  - the workload's on-call service from the service catalog; otherwise
  - an Opsvorn service with the workload's service name.

  Opsvorn also notifies the configured channels. The alert links to the change.
- **Revert** creates a reverse change and reopens the recommendation. The original change is marked reverted, and its alert is resolved. **Check now** runs verification on demand.

## Settings

Admins edit these on **Settings**. Policies override the sizing fields for the workloads they match.

| Setting | Default | Meaning |
| --- | --- | --- |
| Mode | balanced | Default percentiles and headroom (see the Requests table) |
| Usage window, minimum data | 14 d, 7 d | Days of usage read, and the days required before a resize is suggested |
| Minimum change | 10% | Smaller changes are not suggested |
| Skip after start | 10 min | Startup samples are left out |
| Minimum CPU, memory | 10m, 32 MiB | Request floors |
| Latency label, percentile | `latency-sensitive=true`, p99 | Workloads with the label get at least this CPU percentile |
| CPU limits, ratio | keep, 2× | `keep`, `ratio` (request × ratio) or `none` |
| Memory limit margin | 20% | Above the observed peak |
| Throttling threshold | 10% | Throttled share of CFS periods that triggers the guardrail |
| Idle CPU, idle days | 10m, 7 d | Per-pod CPU, and how long it must stay under that, for a workload to count as idle |
| Idle node CPU, memory | 10%, 20% | Node usage below both means idle |
| Target packing | 70% | Requested share of pool capacity used for consolidation |
| Verification | 24 h | Watch window after a change |
| Page, notify | the workload's service, none | Who hears about regressions |
| Pull requests | draft, `https://api.github.com`, `main` | Provider, API URL, repository, base branch, token |
| Analyse every | 24 h | Schedule of the `rightsizing.recommend` loop |
| Auto-apply | off | `dry_run` records proposals |

## API

All routes are under `/api/v1`. Viewers can read. Responders can run analyses, apply, dismiss, revert and edit policies. Admins change settings and snapshots. Every write is audited.

| Route | What it does |
| --- | --- |
| `GET /optimization/overview` | Potential savings and added cost, efficiency, counts by action and risk, requested vs recommended capacity, top savings, at-risk workloads, pools, change outcomes and the last run |
| `GET /optimization/workloads` | Recommendations. Filters: `cluster`, `namespace`, `kind`, `action` (comma-separated), `risk`, `status` (`open`, `applied`, `dismissed`, `all`), `q`. Sorts by `savings`, `cost`, `risk`, `name`, `efficiency` or `confidence`, with `limit` and `offset`. |
| `GET /optimization/workloads/:id` | One recommendation, with its hourly usage profile (OOM, restart, throttling and change markers) and its changes |
| `GET /optimization/workloads/:id/patch?format=patch\|kubectl\|helm\|vpa` | Rendered output and a file name |
| `POST /optimization/workloads/:id/apply` | `{method, note}`. Records an applied change. |
| `POST /optimization/workloads/:id/pull-request` | `{open, branch?}`. Previews the PR, or opens it and records a proposed change. |
| `POST /optimization/workloads/:id/dismiss`, `/reopen` | Dismisses or reopens. A dismissal holds while the action stays the same. |
| `POST /optimization/run` | Runs an analysis. Returns the run, or 202 while it is still going. |
| `GET /optimization/runs`, `/runs/:id` | Run history: window, counts, savings, sources and warnings |
| `GET /optimization/nodes` | Nodes and pools |
| `GET /optimization/changes`, `/changes/:id` | Changes. Filters: `status`, `verify`, `key`. |
| `POST /optimization/changes/:id/verify`, `/revert`, `/mark-applied` | Verifies now, reverts (`{note}`), or marks a proposed change live |
| `GET/POST /optimization/policies`, `PUT/DELETE /optimization/policies/:id`, `POST /optimization/policies/preview` | Policies, and a preview of what a match selects |
| `GET/PUT /optimization/settings` | Settings. `githubToken`: a string sets it, `null` clears it, leaving it out keeps it. |
| `GET/POST /optimization/snapshots`, `GET/DELETE /optimization/snapshots/:id` | Manifests and repository snapshots. Upload bodies can be up to 30 MiB. |

## Background work

| Loop | Interval | What it does |
| --- | --- | --- |
| `rightsizing.recommend` | 15 min | Runs an analysis once the last successful one is older than `recomputeHours` |
| `rightsizing.verify` | 5 min | Re-checks applied changes that are still being watched, and pages on regressions |

Both loops run on the leader only. Runs are single-flight per instance and never throw: a failure is recorded as a failed run with its error. Recommendations, nodes and history persist between runs. A cluster that stops reporting keeps its last recommendations.

## Extending

Three seams can be replaced, for example by an integration that already has the data:

- `setWorkloadInventorySource()` in `inventory.ts` supplies workloads, HPAs and nodes, for example from a live `k8s_objects` collector;
- `setUsageSource()` in `usage.ts` supplies container, node and service usage;
- `setPriceSource()` in `pricing.ts` supplies node prices.

The synthetic fleet in `synthetic.ts` and `overlay.ts` implements the first two seams with formulas. The demo, the dev server and the engine tests use it.

## Demo and development

`pnpm demo` seeds rightsizing after the cost demo, so savings use billed node prices. The demo is the Acme shop's `shop-prod` cluster: 14 workloads and 14 nodes with 14 days of usage.

| Workload or pool | Scenario |
| --- | --- |
| checkout | Requests 4× the CPU it uses. The top saving, about $1,840/mo at the billed price. |
| payments | OOM-killed 3 times in 7 days. Its memory is raised, at high risk, with a draft pull request. |
| search | Right-sized 3 days ago and verified ok |
| storefront | Runs 12 replicas where 7 hold its peak |
| cart | Its HPA targets 50% CPU |
| ledger export worker | Has idled for 9 days |
| nightly reindex | Over-asks for memory |
| spot batch pool | 31% packed, with two idle nodes |
| agent DaemonSet | Changed 2 hours ago and still being watched |
| Policies | Data stores are left alone, search batch jobs use cost mode, and the shop has an auto-apply dry run. A repository snapshot (`acme/deploy`) lets pull requests edit real manifests and Helm values. |

For development, run `pnpm --filter @opsvorn/server exec tsx scripts/dev-rightsizing.ts`. It starts an in-memory Opsvorn on `PORT` (default 4051) with the cost and rightsizing demos. Regression notices go to a local webhook that prints what it receives. Sign in as `dev@example.com` / `opsvorn-dev-pass`.

## Limitations

- Recommendations are suggestions. Opsvorn writes to clusters only through the pull requests you merge.
- There are no in-cluster agents, so usage is only as fine-grained as the metrics, and the analysis aggregates it to 15 minutes. Very short spikes are smoothed; OOM kills, restarts and throttling still count individually.
- The OpenTelemetry scheme has no CFS throttling metrics, so its CPU guardrail relies on restarts and the startup burst only.
- Node consolidation estimates assume requests can be rescheduled. They don't model pod disruption budgets, affinities or local storage.
- List prices are on-demand. Spot, savings plans and committed-use discounts only show up through bill prices.
