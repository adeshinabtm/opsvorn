# GPU & AI infrastructure monitoring

GPU monitoring keeps an inventory of every NVIDIA GPU that reports to Opsvorn, whether it comes
through the DCGM exporter, nvidia-smi or the Opsvorn Agent. It watches each GPU's health (XID
errors, ECC errors, retired pages, row remapping, lost GPUs) and pages the on-call when hardware
fails. Each GPU is attributed to its pod, namespace, team and training job. Opsvorn prices idle and
underused capacity, ranks the savings, and reports model-serving latency and KV-cache pressure for
vLLM, TGI and Triton. It also finds the stragglers that slow a training job down.

| Where | What |
| --- | --- |
| `apps/server/src/shared/gpu.ts` | Types and DTOs shared by the server and the UI, settings defaults |
| `apps/server/src/telemetry/gpu/nvidia-smi.ts` | Parsers for the two nvidia-smi CSV queries, kernel XID lines and PCI bus ids |
| `apps/server/src/telemetry/gpu/dcgm.ts` | DCGM exporter series → GPU samples: device keys, host and pod labels, MIG |
| `apps/server/src/telemetry/gpu/normalize.ts` | The DCGM normalizer loop (stored series → samples, watermark) |
| `apps/server/src/telemetry/gpu/inventory.ts` | The inventory: samples → devices, `gpu.*` metrics, usage buckets, health signals; nvidia-smi and kernel-log intake |
| `apps/server/src/telemetry/gpu/health.ts` | Health events: open, merge, page, auto-resolve, lost GPUs, the kernel XID log tap |
| `apps/server/src/telemetry/gpu/models.ts` | GPU models and memory sizes, the XID catalogue, throttle reasons, CUDA versions |
| `apps/server/src/telemetry/gpu/device.ts`, `pods.ts` | Device labels and states; pod → workload, team and job attribution |
| `apps/server/src/telemetry/gpu/fleet.ts` | Overview, device list and detail, heatmap |
| `apps/server/src/telemetry/gpu/cost.ts` | Prices, the utilization and cost report, savings recommendations |
| `apps/server/src/telemetry/gpu/serving.ts`, `presets.ts` | vLLM, TGI and Triton scraping and stats; the scrape-target presets |
| `apps/server/src/telemetry/gpu/jobs.ts` | Training jobs, efficiency and stragglers |
| `apps/server/src/telemetry/gpu/monitors.ts` | The GPU monitor templates |
| `apps/server/src/telemetry/gpu/settings.ts`, `runtime.ts` | Settings storage and the background loops |
| `apps/server/src/api/gpu.ts` | The HTTP API and the intake endpoints |
| `apps/web/src/pages/gpu/` | The UI: overview, fleet, GPU detail, model serving, jobs, cost and settings |
| `apps/web/src/pages/data-sources/guides.tsx` | The "NVIDIA GPUs" and "vLLM, TGI and Triton" setup guides |
| `tools/opsvorn-gpu/opsvorn-gpu.mjs` | A zero-dependency reporter for hosts without DCGM (nvidia-smi plus kernel XIDs) |
| `apps/server/scripts/demo-gpu.ts`, `dev-gpu.ts` | Demo data and the dev server |
| `apps/server/test/gpu-*.test.ts`, `test/fixtures/gpu/` | Unit and API tests, and a fake `nvidia-smi` |

```mermaid
flowchart LR
  D[DCGM exporter] -- scrape / remote_write / OTLP --> MS[(Metric store)]
  MS -- DCGM_FI_* series --> N[Normalizer]
  S[nvidia-smi / opsvorn-gpu / Opsvorn Agent] -- /gpu/intake/nvidia-smi --> I[Inventory]
  N --> I
  K[Kernel log: NVRM Xid] -- /gpu/intake/kernel-log, log tap --> H
  I --> DEV[(gpu_devices)]
  I --> U[(gpu_usage)]
  I --> G[gpu.* metrics]
  I -- signals --> H[Health engine]
  H --> E[(gpu_health_events)]
  H -- page-worthy --> A[Alert on the GPU service]
  U --> C[Cost and recommendations]
  M[vLLM / TGI / Triton /metrics] -- presets --> SV[Serving loop]
  SV --> SM[(gpu_serving_models)]
  SV --> G
  DEV --> J[Jobs and stragglers]
  J --> G
  G --> MON[Monitor templates]
```

## Setting up

The setup guides are under **Data sources → NVIDIA GPUs** and **Data sources → vLLM, TGI and
Triton**. The GPU overview shows the same instructions until the first GPU reports. One GPU source
per host is enough. If a host sends both DCGM and nvidia-smi data, the readings merge into one GPU,
and ECC errors are then only taken from DCGM.

### DCGM exporter (recommended)

NVIDIA's [dcgm-exporter](https://github.com/NVIDIA/dcgm-exporter) gives the richest data: SM,
tensor and DRAM activity (profiling counters), PCIe and NVLink traffic, XIDs, ECC, retired pages and
row remapping, plus the pod that holds each GPU on Kubernetes.

On Kubernetes, install NVIDIA's Helm chart with host networking, so that every node serves
`:9400` and each node is one target:

```yaml
# helm repo add gpu-helm-charts https://nvidia.github.io/dcgm-exporter/helm-charts
# helm install dcgm-exporter gpu-helm-charts/dcgm-exporter -n gpu-monitoring --create-namespace -f values.yaml
# Profiling counters (SM, tensor and DRAM activity) feed the underused-GPU and straggler views.
arguments: ["-f", "/etc/dcgm-exporter/dcp-metrics-included.csv"]
hostNetwork: true
service:
  port: 9400
serviceMonitor:
  enabled: false
kubernetes:
  # Copy pod labels (team, job…) onto GPU metrics; pod, namespace and container are added anyway.
  enablePodLabels: true
```

With Docker, run one exporter per GPU host:

```sh
docker run -d --name dcgm-exporter --restart unless-stopped \
  --gpus all --cap-add SYS_ADMIN -p 9400:9400 \
  nvcr.io/nvidia/k8s/dcgm-exporter:<tag> \
  -f /etc/dcgm-exporter/dcp-metrics-included.csv
```

Then add each exporter under **GPU monitoring → Settings → Scrape presets**, or with the API (an
admin API key). Tags are copied onto every GPU metric:

```sh
curl -X POST "$OPSVORN_URL/api/v1/gpu/presets" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H "content-type: application/json" \
  -d '{ "kind": "dcgm", "url": "http://10.0.0.21:9400/metrics", "name": "dcgm gpu-node-1",
        "tags": { "cluster": "gpu-prod", "node_pool": "h100" } }'
```

A preset is an ordinary scrape target (see Data sources → Scrape targets) tagged
`gpu_preset=<kind>`. DCGM series that reach Opsvorn any other way (Prometheus `remote_write`, an OTLP
collector, the Opsvorn Agent) are picked up too, even behind a metric prefix: the normalizer reads
every stored series named `DCGM_FI_*` or `DCGM_EXP_*`.

The host comes from the first of the `node`, `kubernetes_node`, `node_name`, `k8s_node_name`,
`nodename` or `exported_node` labels, then `Hostname`, then the scrape target's host. The
exporter's own pod labels are ignored, so a GPU is attributed to the workload pod that holds it.

### nvidia-smi

Hosts and VMs without DCGM can post the output of two nvidia-smi queries every 30 seconds. The
contract is fixed (the Opsvorn Agent posts to it) and is described in
[The nvidia-smi intake](#the-nvidia-smi-intake):

```sh
#!/bin/sh
while true; do
  nvidia-smi --query-gpu=timestamp,uuid,index,name,pci.bus_id,driver_version,utilization.gpu,utilization.memory,memory.total,memory.used,temperature.gpu,power.draw,power.limit,clocks.sm,clocks.mem,pstate,clocks_throttle_reasons.active,ecc.errors.uncorrected.volatile.total --format=csv,noheader,nounits \
    | curl -sS -X POST "$OPSVORN_URL/api/v1/gpu/intake/nvidia-smi" \
        -H "authorization: Bearer $OPSVORN_KEY" -H "x-opsvorn-host: $(hostname)" \
        -H "x-opsvorn-tags: team=research,job=ft-llama-8b" --data-binary @- >/dev/null
  nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits \
    | curl -sS -X POST "$OPSVORN_URL/api/v1/gpu/intake/nvidia-smi-apps" \
        -H "authorization: Bearer $OPSVORN_KEY" -H "x-opsvorn-host: $(hostname)" --data-binary @- >/dev/null
  sleep 30
done
```

nvidia-smi has no profiling counters, so for these GPUs SM activity falls back to the
utilization, and there's no PCIe, NVLink or retired-page data.

### opsvorn-gpu

`tools/opsvorn-gpu/opsvorn-gpu.mjs` does the same with retries, and with `--kernel-log` it also forwards
`NVRM: Xid` lines from `journalctl -k` (or `dmesg`), so every XID reaches the health engine. It
needs Node.js 18 or later and nothing else.

```sh
OPSVORN_URL=https://opsvorn.example.com OPSVORN_INGEST_KEY=vgi_… node opsvorn-gpu.mjs --tags team=research,cluster=on-prem --kernel-log
```

| Option | Environment | Meaning |
| --- | --- | --- |
| `--url` | `OPSVORN_URL` | Opsvorn base URL |
| `--key` | `OPSVORN_INGEST_KEY`, `OPSVORN_TOKEN` | An ingest key or an Opsvorn Agent runner token |
| `--host` | `OPSVORN_HOST` | The host name to report (default: this host) |
| `--tags` | `OPSVORN_TAGS` | Tags for this host's GPUs, for example `team=ml,job=ft-llama,cluster=a100-east` |
| `--interval` | `OPSVORN_INTERVAL` | Sampling interval in seconds, at least 5 (default 30) |
| `--kernel-log` | | Forward XID lines; needs root or the `systemd-journal` group |
| `--nvidia-smi` | | The nvidia-smi executable (default: on `PATH`) |
| `--once` | | Post one sample and exit; exits 1 if anything failed |
| `--dry-run` | | Print the requests instead of sending them |

As a systemd service:

```ini
# /etc/systemd/system/opsvorn-gpu.service
[Unit]
Description=Opsvorn GPU reporter
After=network-online.target

[Service]
Environment=OPSVORN_URL=https://opsvorn.example.com
Environment=OPSVORN_INGEST_KEY=vgi_…
ExecStart=/usr/bin/node /opt/opsvorn/opsvorn-gpu.mjs --kernel-log
Restart=always

[Install]
WantedBy=multi-user.target
```

### Kernel XIDs

The driver writes every XID to the kernel log (`NVRM: Xid (PCI:0000:3b:00): 79, pid=…`). DCGM's
`DCGM_FI_DEV_XID_ERRORS` field holds only the last XID code, so unless the exporter also exports
`DCGM_EXP_XID_ERRORS_COUNT`, the kernel log is the complete record. XID lines reach the health
engine in three ways:

- `opsvorn-gpu --kernel-log`, as above.
- `POST /api/v1/gpu/intake/kernel-log` with raw `dmesg` or `journalctl -k` text. Lines older than 2
  hours are ignored, and a line is counted once however often it is re-sent.
- Any log pipeline: a log tap watches every ingested log (Opsvorn Agent journald or dmesg, Fluent Bit,
  OTLP…) for XID lines.

Kernel lines are matched to GPUs by host and PCI address, and unknown GPUs are added to the
inventory. Lines for a GPU whose XIDs DCGM reported in the last 10 minutes are skipped, so an XID
isn't counted twice.

### Model servers

vLLM, TGI and Triton already export Prometheus metrics. Add each replica's `/metrics` endpoint
under **GPU monitoring → Settings → Scrape presets**, or with `POST /api/v1/gpu/presets`:

| Kind | Default URL | Notes |
| --- | --- | --- |
| `vllm` | `http://localhost:8000/metrics` | Metrics are labelled by model |
| `tgi` | `http://localhost:80/metrics` | TGI metrics carry no model name, so set `model` |
| `triton` | `http://localhost:8002/metrics` | Metrics are labelled by model |

```sh
curl -X POST "$OPSVORN_URL/api/v1/gpu/presets" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H "content-type: application/json" \
  -d '{ "kind": "vllm", "url": "http://10.4.2.17:8000/metrics", "pod": "llama-70b-7d9f8c-x2kqp", "namespace": "inference" }'
```

Set `pod` and `namespace` (or `host`) so the model links to the GPUs that hold it. A preset tags the
target `gpu_serving=<engine>`. Untagged scrape targets that export vLLM, TGI or Triton metrics are
recognized as well. Presets scrape every 15 seconds by default.

### Teams and jobs

Cost and the fleet views group GPUs by team, namespace, workload, job, node pool, model and host.
Opsvorn works out the workload, team and job of each GPU like this:

1. A pod metadata source wins. The built-in one reads the Kubernetes inventory of clusters that
   report to Opsvorn ([Kubernetes](ingest/kubernetes.md)). It matches the GPU's pod by cluster, namespace and
   name, and prefers the pod on the GPU's node. The workload is the pod's top-level owner: the
   Deployment rather than its ReplicaSet, the CronJob rather than its Job, or the PyTorchJob or
   RayJob that owns a training pod. The team and job come from the pod's own labels (the keys in
   step 2, so `team` or `app.kubernetes.io/team`). Without a job label, the job is the Job or
   training job that owns the pod. Other sources can be registered (see
   [Extension points](#extension-points)).
2. Otherwise labels decide: the pod labels copied by the DCGM exporter, tags on the scrape target, or
   the `x-opsvorn-tags` header of the nvidia-smi intake. The team comes from `team`, `label_team`,
   `pod_label_team`, `owner_team`, `label_owner_team`, `label_app_kubernetes_io_team`, `owner` or
   `label_owner`. The job comes from `ray_job_id`, the Kubeflow, PyTorchJob, batch and Volcano job
   labels, or `training_job`.
3. The workload is the pod name without its training role (`-master-0`, `-worker-3`…) and its
   ReplicaSet or StatefulSet suffix.
4. A GPU with no team label gets the team that **Settings → Teams** maps its namespace to.

### Who gets paged

Health events page the service set in **Settings → Paging and thresholds** (`alertServiceId`),
through that service's escalation policy. With no service set, events are recorded and shown, but
nobody is paged. The monitor templates that page (temperature, TTFT and queueing) page the same
service unless you pick another one when you apply them.

## The nvidia-smi intake

These endpoints are a stable contract. The Opsvorn Agent and `opsvorn-gpu` post to them.

| Endpoint | Body |
| --- | --- |
| `POST /api/v1/gpu/intake/nvidia-smi` | The output of the `--query-gpu` command below |
| `POST /api/v1/gpu/intake/nvidia-smi-apps` | The output of the `--query-compute-apps` command below. An empty body means no processes. |
| `POST /api/v1/gpu/intake/kernel-log` | Kernel log text (`dmesg`, `journalctl -k`) |

```sh
nvidia-smi --query-gpu=timestamp,uuid,index,name,pci.bus_id,driver_version,utilization.gpu,utilization.memory,memory.total,memory.used,temperature.gpu,power.draw,power.limit,clocks.sm,clocks.mem,pstate,clocks_throttle_reasons.active,ecc.errors.uncorrected.volatile.total --format=csv,noheader,nounits
nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits
```

- **Authentication:** `Authorization: Bearer` with an ingest key (`vgi_…`), an Opsvorn Agent runner
  token (`vgr_…`), a user API key or a session. The other ingest-key forms (the `X-Opsvorn-Key`
  header, `?api-key=`) work too.
- **Host:** the `x-opsvorn-host` header or `?host=`. It must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$`.
- **Tags (optional):** `x-opsvorn-tags: team=research,job=ft-llama-8b`. Pairs can also be written
  `key:value`. Keys are lowercased, and `.` and `-` become `_`. `job` is stored as `training_job`.
  At most 30 tags.
- **Response:** `202 {"accepted": <rows>, "gpus": <n>, "warnings": [...]}`. Bodies are limited by the
  intake size limits.
- **Tolerated values:** `[N/A]`, `[Not Supported]`, `[Unknown Error]`, `[GPU requires reset]` and
  `[GPU is lost]` in any field, varied spacing, and missing trailing fields (older drivers). The
  last three raise health events, and so do the "Unable to determine the device handle for GPU …"
  lines nvidia-smi prints for unreachable GPUs.
- A GPU that was listed before and is missing from a later sample of the same host is reported
  lost.

## Inventory

Every GPU is a row in `gpu_devices`, keyed by its UUID. MIG instances are `<UUID>/gi<n>` and point
to their parent GPU. A GPU whose source gives no UUID is keyed `<host>/gpu<n>`. The model key
(`h100`, `a100-80gb`, `l4`…) comes from the product name. For an A100, the memory size tells 40 GB
and 80 GB apart.

A GPU is **allocated** when a pod holds it, when it has a compute process reported in the last 2
minutes, or when at least 5% of its memory is in use. The fleet states are:

| State | Meaning |
| --- | --- |
| `allocated` | Allocated |
| `idle` | Allocated, with utilization under the idle threshold (5% by default) |
| `underused` | Allocated, busy, but with SM activity under the underused threshold (30% by default) |
| `free` | Reporting and not allocated |
| `stale` | Silent for more than 10 minutes |
| `issues` | Has a health problem, an open health event or a warning |

The **heatmap** shows utilization, SM activity, memory, power or temperature per GPU over time
(6 hours by default), filtered by model, host, namespace, node pool or job.

## Health

Health signals come from the samples and the kernel log. There's one open event per GPU and rule;
repeats increase its count.

| Rule | Raised when | Pages | Clears |
| --- | --- | :-: | --- |
| `xid-<code>` | An XID is reported (see below) | Critical codes | After 30 minutes without the XID, while the GPU reports and isn't lost or waiting for a reset |
| `ecc-dbe` | Uncorrectable (double-bit) ECC errors | Yes | When the volatile counter is back to 0 (the GPU was reset), or after 6 quiet hours |
| `retired-pages` | Pages were retired or are pending retirement | No | After 24 quiet hours with no pages pending |
| `row-remap` | Row remapping failed | Yes | When the failure flag is off again and 30 quiet minutes have passed |
| `lost` | The GPU fell off the bus, or stopped reporting while the host's other GPUs still report | Yes | When the GPU reports again |
| `reset-required` | nvidia-smi says the GPU requires a reset | Yes | When nvidia-smi no longer reports it |
| `unknown-error` | nvidia-smi returns `[Unknown Error]` | No | When nvidia-smi no longer reports it |

Events of a GPU removed from the inventory are resolved too.

A GPU counts as **lost** when it is physical (not MIG), reported through DCGM or nvidia-smi, was seen
in the last 7 days and has been silent for more than 10 minutes, while other GPUs on the same host
still report. A whole host going silent is a host problem, not a GPU one, so it doesn't page here.

The XID catalogue (`GET /api/v1/gpu/xid`, and **Settings → XID reference**) gives each code a
meaning, a category and an action. These codes page:

| XID | Meaning |
| --- | --- |
| 48 | Double-bit ECC error |
| 62 | Internal micro-controller halt |
| 64 | Row remapping or page retirement failure |
| 74 | NVLink error |
| 79 | GPU has fallen off the bus |
| 95 | Uncontained ECC error |
| 119, 120 | GSP RPC timeout, GSP error |
| 140 | Unrecovered ECC error |
| 154 | GPU recovery action required |

Application faults (13, 31, 43) and driver warnings are recorded without paging. Unknown codes are
recorded as warnings.

### Paging

A page-worthy event creates an alert on the GPU service with the dedup key
`gpu:<uuid>:<rule>`, so repeats don't page again. The alert names the host, the GPU and its
model, the pod and the job, and gives the recommended action and a link to the GPU. When the event
clears, or a responder resolves it (`POST /api/v1/gpu/events/:id/resolve`), the alert resolves too.
If paging fails, the error is kept on the event and the health loop retries.

## Cost

Opsvorn keeps 5-minute usage buckets per GPU (`gpu_usage`) and multiplies GPU-hours by the hourly
price. Each GPU-hour is split into:

- **allocated:** held by a pod or process;
- **idle:** allocated, with utilization under the idle threshold;
- **underused:** allocated and busy, with SM activity under the underused threshold (utilization
  when there are no profiling counters);
- **unallocated:** nobody holds it.

`GET /api/v1/gpu/cost` groups the report by `team` (default), `namespace`, `model`, `workload`,
`host`, `node_pool`, `job` or `gpu`, over 7 days by default.

Prices are looked up in this order: **Settings → Prices** (by model key, for example `h100` or
`a100-80gb`), then registered price sources, then the built-in on-demand list:

| Model | Per GPU-hour (USD) |
| --- | --: |
| B200 | 14.25 |
| H200 | 10.60 |
| H100 | 9.90 |
| A100 80 GB | 5.12 |
| A100 40 GB | 4.10 |
| V100 | 3.06 |
| L40S | 1.86 |
| A10G | 1.01 |
| L4 | 0.80 |
| T4 | 0.53 |

**Recommendations** (`GET /api/v1/gpu/recommendations`, and the Cost page) estimate monthly
savings from the period's waste. Each GPU gets at most one, in this order:

1. **Release idle GPUs:** allocated GPUs idle for at least 80% of their allocated time.
2. **Scale to zero:** workloads idle 40–80% of the time, such as bursty serving.
3. **Partition with MIG:** a full A100 or H100-class GPU used at a fraction of its compute and
   memory.
4. **Move to a smaller GPU:** a large GPU that never needs its memory or compute.
5. **Consolidate:** several lightly used GPUs whose load fits on fewer.

## Model serving

The serving loop scrapes each vLLM, TGI or Triton target every 30 seconds. From two snapshots it
computes, per model and server:

- request rate and error rate;
- time to first token (TTFT) p50 and p95, time per output token p95, end-to-end latency p95 and time
  in queue;
- queue size, running requests and batch size;
- KV-cache use;
- prompt and generation tokens per second.

A model whose TTFT p95 is over the target in Settings (2 seconds by default) is flagged as
breaching. Each model is linked to its GPUs, either by the GPU UUIDs the engine exports, or by the
target's pod or host. vLLM and TGI models link to their calls in LLM observability, and Triton
models do too once such calls exist. Models that stop reporting for 10 minutes are shown as stale
and dropped after 7 days.

The serving loop fetches each target itself, so its rates don't depend on the scrape interval.
The target's own scrape still stores the raw engine metrics (`vllm:*`, `tgi_*`, `nv_inference_*`)
for ad-hoc queries.

`POST /api/v1/gpu/serving/preview` fetches a URL once and shows what Opsvorn would read, which is
useful before adding a target.

## Training jobs

GPUs that share a job (from the labels above, or a `job` tag) form a training job. For each job
Opsvorn reports its GPUs and hosts, GPU-hours and cost over the last 24 hours, average utilization and
**efficiency** (average SM activity, or utilization without profiling counters).

A **straggler** is a GPU that holds back a synchronous job. A job needs at least 3 GPUs. Over the
last 15 minutes, a straggler is below the job median × (1 − threshold) and at least 15 points below
the median. The threshold is 30% by default. Stragglers are listed on the job and counted in
`gpu.job.stragglers`.

## Monitor templates

**Settings → Monitor templates** (or `POST /api/v1/gpu/monitor-templates/apply`) creates ordinary
metric monitors named `[GPU] <name>` and tagged `gpu` and `gpu-template:<id>`. You can edit them
like any other monitor. A template that's already installed is skipped. Templates that page use the
GPU service from the settings (or the `serviceId` you pass); the others only notify the channels
you pick.

GPU templates group by `{host,gpu_uuid,gpu_model}` and serving templates by
`{engine,model,server}`.

| Id | Metric | Condition | Pages |
| --- | --- | --- | :-: |
| `gpu-temperature` | `max:gpu.temperature` | Average > 85 °C over 5 minutes (warning 80 °C) | ✓ |
| `gpu-memory` | `max:gpu.memory.utilization` | > 95% for 10 minutes (warning 90%) | |
| `gpu-throttling` | `max:gpu.throttled` | ≥ 1 for 10 minutes | |
| `gpu-allocated-idle` | `max:gpu.allocated_idle`, by `{host,gpu_uuid,namespace,pod}` | Allocated and idle for an hour | |
| `serving-ttft` | `max:gpu.serving.ttft.p95` | Average over the TTFT target for 5 minutes | ✓ |
| `serving-kv-cache` | `max:gpu.serving.kv_cache` | > 95% for 10 minutes (warning 90%) | |
| `serving-queue` | `max:gpu.serving.queue.size` | > 10 for 10 minutes (warning 5) | ✓ |
| `job-stragglers` | `max:gpu.job.stragglers`, by `{job,namespace}` | > 0 for 15 minutes | |

`GET /api/v1/gpu/monitor-templates` lists the templates and whether each one is installed.

## Settings

**GPU monitoring → Settings** (`GET`/`PUT /api/v1/gpu/settings`, admin to change):

| Setting | Default | Meaning |
| --- | --- | --- |
| `prices` | `{}` | Hourly price per model, overriding the built-in list (at most 100) |
| `currency` | `USD` | The currency shown with prices |
| `idleUtilPct` | 5 | Utilization under which an allocated GPU is idle (1–95) |
| `underusedSmPct` | 30 | SM activity under which a busy allocated GPU is underused (1–95) |
| `stragglerPct` | 30 | How far under the job median a straggler is (1–95) |
| `ttftSloMs` | 2000 | The TTFT p95 target for model serving |
| `alertServiceId` | `null` | The service that health events page. `null` records events without paging. |
| `namespaceTeams` | `{}` | Namespace → team mapping (at most 500) |

## Metrics

The inventory writes these metrics, tagged with `host`, `gpu_uuid`, `gpu_model`, `gpu_index`,
`mig_profile`, `pod`, `namespace`, `team`, `job`, `workload`, `node_pool` and `cluster` where known.
Use them in dashboards, notebooks and monitors like any other metric.

| Metric | Unit | Notes |
| --- | --- | --- |
| `gpu.utilization` | percent | |
| `gpu.sm_active`, `gpu.sm_occupancy`, `gpu.tensor_active`, `gpu.dram_active` | percent | DCGM profiling counters |
| `gpu.mem_copy_utilization`, `gpu.memory.utilization` | percent | |
| `gpu.memory.used`, `gpu.memory.free`, `gpu.memory.total` | byte | |
| `gpu.temperature` | °C | |
| `gpu.power.draw`, `gpu.power.limit` | W | |
| `gpu.clock.sm`, `gpu.clock.memory` | megahertz | |
| `gpu.pcie.tx`, `gpu.pcie.rx`, `gpu.nvlink.tx`, `gpu.nvlink.rx` | byte/second | DCGM |
| `gpu.throttled` | 0 or 1 | 1 for thermal, hardware slowdown or power brake (the power cap is normal under load) |
| `gpu.xid_errors` | error | New XIDs per sample, tagged `xid` |
| `gpu.ecc.dbe`, `gpu.ecc.sbe` | error | New uncorrectable and correctable ECC errors per sample |
| `gpu.retired_pages` | page | Newly retired pages |
| `gpu.allocated`, `gpu.allocated_idle` | 0 or 1 | |
| `gpu.processes` | | Compute processes, from the nvidia-smi apps intake |
| `gpu.process.memory.used` | byte | Per process (tagged `process`), from the nvidia-smi apps intake |

Model serving metrics are tagged with `engine`, `model`, `server`, `host`, `namespace` and `pod`:

| Metric | Unit |
| --- | --- |
| `gpu.serving.request_rate` | request/second |
| `gpu.serving.error_rate` | percent |
| `gpu.serving.ttft.p50`, `gpu.serving.ttft.p95`, `gpu.serving.tpot.p95`, `gpu.serving.e2e.p95`, `gpu.serving.queue.time` | millisecond |
| `gpu.serving.queue.size`, `gpu.serving.running`, `gpu.serving.batch_size` | |
| `gpu.serving.kv_cache` | percent |
| `gpu.serving.tokens.prompt`, `gpu.serving.tokens.generation` | token/second |

Training-job metrics are tagged with `job` and `namespace`: `gpu.job.gpus`, `gpu.job.stragglers`
and `gpu.job.efficiency` (percent).

## HTTP API

All routes are under `/api/v1`. Time ranges take `?range=` (`1h` to `30d`) or `?from=&to=` in epoch
milliseconds, at most 35 days.

| Route | Role | What |
| --- | --- | --- |
| `POST /gpu/intake/nvidia-smi`, `…/nvidia-smi-apps`, `…/kernel-log` | Ingest key or runner token | The intake ([contract](#the-nvidia-smi-intake)) |
| `GET /gpu/overview` | viewer | Fleet totals, health, cost, serving and jobs at a glance |
| `GET /gpu/devices` | viewer | The fleet. Filters: `q`, `model`, `host`, `namespace`, `team`, `nodePool`, `job`, `health`, `state`, `all` (include stale GPUs), `limit` (up to 5000). |
| `GET /gpu/devices/<uuid>` | viewer | A GPU: state, charts, processes, health events, the models it serves |
| `DELETE /gpu/devices/<uuid>` | admin | Forget a GPU (it comes back if it reports again) |
| `GET /gpu/heatmap` | viewer | `metric` = `util`, `sm`, `mem`, `power` or `temp`, plus filters |
| `GET /gpu/cost` | viewer | The cost report, by `groupBy` |
| `GET /gpu/recommendations` | viewer | Savings recommendations |
| `GET /gpu/serving` | viewer | Model-serving stats per model and server |
| `POST /gpu/serving/refresh` | responder | Scrape the serving targets now |
| `POST /gpu/serving/preview` | admin | Fetch a URL once and parse it as vLLM, TGI or Triton |
| `GET /gpu/jobs` | viewer | Training jobs and stragglers |
| `GET /gpu/events` | viewer | Health events |
| `POST /gpu/events/:id/resolve` | responder | Resolve an event and its alert |
| `GET /gpu/xid` | viewer | The XID catalogue |
| `GET`, `PUT /gpu/settings` | viewer, admin | Settings |
| `GET /gpu/setup` | viewer | The exact nvidia-smi commands and the intake paths |
| `GET`, `POST /gpu/presets` | viewer, admin | The preset kinds and their targets; add a DCGM, vLLM, TGI or Triton target (`kind`, `url`, `name`, `intervalSeconds`, `headers`, `model`, `host`, `pod`, `namespace`, `tags`, `enabled`) |
| `GET /gpu/monitor-templates` | viewer | Templates and whether each is installed |
| `POST /gpu/monitor-templates/apply` | admin | Create monitors from templates (`ids`, `serviceId`, `channelIds`, `enabled`) |

## Extension points

Other areas can plug into GPU monitoring without changing it:

- **`registerPodMetadataSource({ name, prepare, lookup })`** (`pods.ts`): `lookup({ namespace, pod,
  cluster, host, labels })` returns a partial `{ workload, kind, team, job, labels }` for a pod. It
  must be synchronous, and it wins over labels. The optional `prepare(ctx, queries)` is awaited once
  per intake pass with every pod the pass may look up, so a source can load them in one query. The
  built-in Kubernetes inventory source (`k8s-pods.ts`) works this way.
- **`registerGpuPriceSource({ name, price })`** (`cost.ts`): `price({ model, name, instanceType,
  host, cluster })` returns an hourly price or null, for example from cloud billing or reserved
  instance rates. Settings → Prices still wins.
- **`gpuUtilizationSource`** (`cost.ts`) implements `GpuUtilizationSource` (`utilization` and
  `costReport`), so cloud cost management can allocate GPU spend by team.

## UI

| Page | Path | What |
| --- | --- | --- |
| Overview | `/gpu` | Fleet and health counts, idle cost, open health events, usage by team and model, model serving, training jobs, top pods, memory pressure, 6 hours of utilization and allocated-but-idle GPUs |
| Fleet | `/gpu/fleet` | Every GPU with state filters and sorting, and the heatmap |
| GPU | `/gpu/devices/<uuid>` | Charts, health events with the recommended action, processes, the models it serves and its details |
| Model serving | `/gpu/serving` | Per-model TTFT, throughput, queueing and KV cache, with their GPUs |
| Jobs | `/gpu/jobs` | Training jobs, efficiency and stragglers |
| Cost | `/gpu/cost` | Where the money goes, recommendations, the breakdown by any grouping, and prices |
| Settings | `/gpu/settings` | Connecting GPUs, paging and thresholds, scrape presets, monitor templates, prices, teams and the XID reference |

## Dev data

```sh
PORT=4059 pnpm --filter @opsvorn/server exec tsx scripts/dev-gpu.ts
```

This starts Opsvorn in memory with the `gpu-prod-us` demo cluster: four 8×H100 nodes and two 4×L4
nodes. Local fake DCGM exporters and vLLM, TGI and Triton endpoints are scraped through the
presets. A day of usage and six hours of charts are backfilled, and a local webhook sink prints
every page. Sign in as `dev@example.com` / `opsvorn-dev-pass`. The story:

- GPU 7 on `gpu-h100-03` hit XID 79 (fell off the bus) and stopped reporting. It pages.
- The vLLM replica on the same node hung with it, so the other replica took all its traffic: TTFT
  p95 breaches the target, the queue builds and the KV cache fills up.
- GPU 5 on `gpu-h100-02` overheats and throttles, which makes it the straggler of the
  `ft-llama-8b` fine-tune.
- Eight research H100s are held by notebooks and a sweep launcher but sit idle (about $1,900 a day).

`scripts/demo-gpu.ts` exports the seed for the shared demo kit.

## Background jobs

| Loop | Interval | Leader only | What it does |
| --- | --- | :-: | --- |
| `gpu-normalize` | 15s | ✓ | Turns new DCGM series into samples, metrics and usage |
| `gpu-serving` | 30s | ✓ | Scrapes vLLM, TGI and Triton targets |
| `gpu-health` | 30s | ✓ | Lost GPUs, auto-resolve, page retries, job metrics |
| `gpu-kernel-xid` | 10s | – | Records XID lines seen by the log tap on this instance |
| `gpu-retention` | 1h | ✓ | Deletes old data (below) |

Usage buckets are kept for 35 days, resolved events for 90 days, processes for 1 hour and serving
models for 7 days. GPUs silent for 30 days are removed, unless they have an open event.

## Data model

| Table | What |
| --- | --- |
| `gpu_devices` | One row per GPU or MIG instance: identity, placement, attribution and latest state |
| `gpu_usage` | 5-minute utilization, SM and allocation buckets per GPU |
| `gpu_health_events` | Health events: rule, XID code, count, status, paging |
| `gpu_processes` | Compute processes from the nvidia-smi apps intake |
| `gpu_serving_models` | The latest serving stats per target and model |

## Limits and known gaps

- NVIDIA only. AMD (ROCm SMI), Intel Gaudi and TPUs aren't supported yet.
- With only DCGM's `DCGM_FI_DEV_XID_ERRORS` field (the last XID code), a repeat of the same code
  isn't seen. Export `DCGM_EXP_XID_ERRORS_COUNT`, use `--kernel-log` or ship the kernel log for exact
  counts.
- DCGM points that arrive more than 30 seconds late are missed by the normalizer.
- The first nvidia-smi sample of a GPU that already has volatile ECC errors pages.
- Thermal throttling raises no health event. Use the throttling template.
- XID 79 and the lost GPU that follows it page as two alerts.
- MIG through nvidia-smi isn't supported, and unpartitioned MIG capacity isn't costed.
- vLLM exports no error counter, so its error rate is empty. Triton latencies are averages, not
  percentiles.
- Serving snapshots are kept in memory, so the first refresh after a restart has no rates.
- No energy or carbon reporting yet.
