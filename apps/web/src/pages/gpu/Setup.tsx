// How to connect GPUs and model servers: shown on an empty overview and in Settings.
import { Boxes, Container, Server, Sparkles } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { CodeBlock, CopyField } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { ButtonLink } from '../../components/ui';
import { useGpuSetup } from './api';

type SetupTab = 'k8s' | 'host' | 'serving';

const KEY = '<YOUR_INGEST_KEY>';

export function dcgmHelmValues(): string {
  return `# helm repo add gpu-helm-charts https://nvidia.github.io/dcgm-exporter/helm-charts
# helm install dcgm-exporter gpu-helm-charts/dcgm-exporter -n gpu-monitoring --create-namespace -f values.yaml
# Profiling counters (SM, tensor and DRAM activity) feed the underused-GPU and straggler views.
arguments: ["-f", "/etc/dcgm-exporter/dcp-metrics-included.csv"]
# Serve :9400 on every node's IP, so each node is one target: http://<node-ip>:9400/metrics
hostNetwork: true
service:
  port: 9400
serviceMonitor:
  enabled: false
kubernetes:
  # Copy pod labels (team, job…) onto GPU metrics; pod, namespace and container are added anyway.
  enablePodLabels: true`;
}

export function smiScript(base: string, cmd: string, appsCmd: string): string {
  return `#!/bin/sh
# Every 30 seconds: GPUs, then the processes using them. Tags are optional (team, job, cluster, node_pool…).
OPSVORN_URL=${base}
OPSVORN_KEY=${KEY}
while true; do
  ${cmd} \\
    | curl -sS -X POST "$OPSVORN_URL/api/v1/gpu/intake/nvidia-smi" \\
        -H "authorization: Bearer $OPSVORN_KEY" -H "x-opsvorn-host: $(hostname)" \\
        -H "x-opsvorn-tags: team=research,job=ft-llama-8b" --data-binary @- >/dev/null
  ${appsCmd} \\
    | curl -sS -X POST "$OPSVORN_URL/api/v1/gpu/intake/nvidia-smi-apps" \\
        -H "authorization: Bearer $OPSVORN_KEY" -H "x-opsvorn-host: $(hostname)" --data-binary @- >/dev/null
  sleep 30
done`;
}

function Step({ n, title, children }: { n: number; title: ReactNode; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[24px_minmax(0,1fr)] gap-3">
      <span className="tabular flex size-6 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-[11px] font-semibold text-zinc-300">{n}</span>
      <div className="min-w-0 space-y-2 pb-1">
        <div className="pt-0.5 text-[13px] font-medium text-zinc-100">{title}</div>
        {children}
      </div>
    </li>
  );
}

const p = 'text-xs leading-relaxed text-zinc-400';

export function SetupGuide() {
  const setup = useGpuSetup();
  const [tab, setTab] = useState<SetupTab>('k8s');
  const base = window.location.origin;
  const cmd = setup.data?.gpuCommand ?? 'nvidia-smi --query-gpu=… --format=csv,noheader,nounits';
  const appsCmd = setup.data?.appsCommand ?? 'nvidia-smi --query-compute-apps=… --format=csv,noheader,nounits';
  return (
    <div className="space-y-4">
      <SegmentedControl<SetupTab>
        size="sm"
        value={tab}
        onChange={setTab}
        options={[
          { value: 'k8s', label: 'Kubernetes (DCGM exporter)', icon: <Boxes /> },
          { value: 'host', label: 'Hosts (nvidia-smi)', icon: <Server /> },
          { value: 'serving', label: 'vLLM, TGI, Triton', icon: <Sparkles /> },
        ]}
      />
      {tab === 'k8s' && (
        <ol className="space-y-4">
          <Step n={1} title="Run NVIDIA's DCGM exporter on the GPU nodes">
            <p className={p}>
              The exporter reads utilization, SM and tensor activity, memory, power, clocks, temperature, XID errors, ECC and NVLink counters through DCGM. With pod labels enabled, every GPU is
              attributed to the pod, namespace and container holding it, which is what idle cost per team needs.
            </p>
            <CodeBlock label="values.yaml" code={dcgmHelmValues()} />
          </Step>
          <Step n={2} title="Let Opsvorn scrape it">
            <p className={p}>
              Add a <span className="text-zinc-200">DCGM exporter</span> scrape target for each node&apos;s exporter (port 9400, path /metrics). Opsvorn turns the DCGM_FI_* series into gpu.*
              metrics, the inventory and health events.
            </p>
            <ButtonLink to="/gpu/settings#presets" size="sm" variant="secondary" icon={<Container />}>
              Add a DCGM target
            </ButtonLink>
          </Step>
          <Step n={3} title="Optional: forward kernel XIDs">
            <p className={p}>
              DCGM reports the latest XID per GPU. To catch every XID (including on hosts without DCGM), post <code className="text-zinc-300">dmesg</code> or{' '}
              <code className="text-zinc-300">journalctl -k</code> lines to the kernel-log intake.
            </p>
            <CopyField value={`${base}${setup.data?.intake.kernelLog ?? '/api/v1/gpu/intake/kernel-log'}`} />
          </Step>
        </ol>
      )}
      {tab === 'host' && (
        <ol className="space-y-4">
          <Step n={1} title="Create an ingest key">
            <p className={p}>
              Under Data sources → Ingest keys. The Opsvorn host agent can use its runner token instead (<code className="text-zinc-300">Bearer vgr_…</code>).
            </p>
          </Step>
          <Step n={2} title="Post nvidia-smi output every 30 seconds">
            <p className={p}>
              The intake takes the CSV output of these exact queries, as plain text. Set <code className="text-zinc-300">x-opsvorn-host</code> to the host name;{' '}
              <code className="text-zinc-300">x-opsvorn-tags</code> attributes the GPUs to a team or training job. The{' '}
              <a className="text-accent-300 hover:text-accent-200" href="/install/opsvorn-gpu.mjs" download>
                opsvorn-gpu
              </a>{' '}
              reporter does the same without a shell loop, and also forwards kernel XIDs.
            </p>
            <CodeBlock label="opsvorn-gpu.sh" code={smiScript(base, cmd, appsCmd)} />
          </Step>
          <Step n={3} title="Intake endpoints">
            <div className="grid gap-2 sm:grid-cols-3">
              <CopyField value={`${base}${setup.data?.intake.nvidiaSmi ?? '/api/v1/gpu/intake/nvidia-smi'}`} />
              <CopyField value={`${base}${setup.data?.intake.apps ?? '/api/v1/gpu/intake/nvidia-smi-apps'}`} />
              <CopyField value={`${base}${setup.data?.intake.kernelLog ?? '/api/v1/gpu/intake/kernel-log'}`} />
            </div>
          </Step>
        </ol>
      )}
      {tab === 'serving' && (
        <ol className="space-y-4">
          <Step n={1} title="Add the model server's /metrics endpoint">
            <p className={p}>
              vLLM and TGI serve Prometheus metrics on their HTTP port (<code className="text-zinc-300">:8000/metrics</code>, <code className="text-zinc-300">:80/metrics</code>); Triton on{' '}
              <code className="text-zinc-300">:8002/metrics</code>. Add a target per replica; Opsvorn computes request rate, TTFT and per-token latency percentiles, queueing, KV-cache use and
              tokens per second from the histograms.
            </p>
            <ButtonLink to="/gpu/settings#presets" size="sm" variant="secondary" icon={<Sparkles />}>
              Add a model server
            </ButtonLink>
          </Step>
          <Step n={2} title="Page on latency and saturation">
            <p className={p}>
              The TTFT SLO in Settings marks breaching models; the monitor templates page when p95 TTFT, KV-cache use or the request queue stay high.
            </p>
          </Step>
        </ol>
      )}
    </div>
  );
}
