# Kubernetes collector recordings

`otelcol-contrib-0.167.0/` holds the exact HTTP requests a real OpenTelemetry Collector
(otelcol-contrib 0.167.0, darwin/arm64) sent while running the collector configs of the
`opsvorn-k8s` chart. `test/kubernetes-fixtures.test.ts` replays them against Opsvorn, so a change that
breaks what a real collector sends shows up in the server tests, without a cluster.

## What was recorded

`record/record.mjs` takes the two collector configs from `deploy/kubernetes/opsvorn-k8s.yaml` (the
rendered chart) and swaps only what is needed to run them on a laptop:

- `k8s_cluster`, `k8s_objects` (which also watches the events) and `k8s_attributes` talk to the
  fake API server in `record/fake-cluster.mjs` through a kubeconfig instead of a service account
- `kubelet_stats` scrapes the fake kubelet over plain HTTP, and host metrics are off
- `file_log` reads container logs from a scratch directory laid out like a node's `/var/log/pods`
- local ports, and a 15 s cluster metrics interval so a 45 s run has two scrapes

Everything else (receivers, processors, OTTL statements, exporter settings, the `/k8s/otlp` path for
objects and events) is the chart's own configuration. Every exporter is doubled with an `encoding: json`
copy, so each request exists in both OTLP/protobuf (`.pb.gz`) and OTLP/JSON (`.json.gz`). Bodies are
stored exactly as sent: gzip, as the chart's exporters compress.

The fake cluster is one EKS-like cluster (`fixture`) with two nodes, a `shop` namespace and
`kube-system`. It contains a crash-looping and OOM-killed checkout pod, a failing image pull, an
unschedulable StatefulSet pod with a pending PVC, a failed CronJob run, a cordoned node, an HPA at
its maximum, warning events (and one event updated in place), container logs in CRI and docker
formats (JSON lines, plain text with level prefixes, klog, Python logging with a traceback, one line
the runtime split into partial CRI chunks) and one trace from the checkout pod.

`requests.json` lists every request in arrival order: URL path, encoding, content type, arrival
time, compressed and decompressed size, plus the collector version and user agent. File names come
from the order in which requests arrived, so read `requests.json` instead of assuming names.

## Re-recording

You need an `otelcol-contrib` binary (any recent release; the directory name records the version).
The script uses ports 14133, 14134, 14317, 14318, 14320 and 14321 and writes only to its work
directory (default `apps/server/test-results/k8s-record`, which git ignores).

```sh
# after changing the chart, regenerate deploy/kubernetes/opsvorn-k8s.yaml first
bash deploy/helm/opsvorn-k8s/ci/check.sh --update-manifest

OTELCOL=/path/to/otelcol-contrib node apps/server/test/fixtures/kubernetes/record/record.mjs \
  --seconds 45 --fixtures apps/server/test/fixtures/kubernetes/otelcol-contrib-0.167.0
```

Without `--fixtures` the requests stay in the work directory. `--forward http://127.0.0.1:3000`
(with `OPSVORN_INGEST_KEY` and optionally `CLUSTER`) also sends the protobuf requests to a running Opsvorn.

After recording, check that the collector logged no warnings (`<work>/otelcol-*.log`), and that no
local paths, user or host names ended up in the bodies. The only `.local` name in the recordings is
the in-cluster DNS name in a coredns log line.

Things that change on every recording: timestamps, UIDs, trace IDs and the CronJob's Job and pod
names (`report-<minutes since epoch>`). The test finds objects by prefix and kind, not by these values.
