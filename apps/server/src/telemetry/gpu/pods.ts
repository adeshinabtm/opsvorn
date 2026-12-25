// Pod metadata: which workload, team and job a GPU's pod belongs to. The base implementation reads
// the labels DCGM exporter attaches and parses Kubernetes pod names; the Kubernetes inventory
// (k8s-pods.ts) adds real owner references and pod labels for clusters that report to Opsvorn.
import type { Ctx } from '../../engine/context';

export interface PodMetadata {
  /** Owning workload ("deployment/vllm-llama", "pytorchjob/ft-llama-8b"). */
  workload: string | null;
  /** Workload kind: deployment, statefulset, job, daemonset, pytorchjob, rayjob… */
  kind: string | null;
  team: string | null;
  /** Training or batch job the pod belongs to. */
  job: string | null;
  labels: Record<string, string>;
}

export interface PodMetadataQuery {
  namespace: string | null;
  pod: string;
  /** Kubernetes cluster of the GPU's node, when known. */
  cluster?: string | null;
  /** The GPU's host (usually the Kubernetes node name). */
  host?: string | null;
  /** Labels on the GPU series (DCGM exporter can copy pod labels with --kubernetes-enable-pod-labels). */
  labels: Record<string, string>;
}

export interface PodMetadataSource {
  name: string;
  /** Optional preload, awaited once per normalization pass with every pod the pass may look up. */
  prepare?(ctx: Ctx, queries: PodMetadataQuery[]): Promise<void>;
  /** Synchronous and cheap (called per device per normalization pass); return null when unknown. */
  lookup(q: PodMetadataQuery): Partial<PodMetadata> | null;
}

const first = (labels: Record<string, string>, keys: string[]): string | null => {
  for (const k of keys) {
    const v = labels[k];
    if (v && v.trim()) return v.trim();
  }
  return null;
};

export const TEAM_LABELS = ['team', 'label_team', 'pod_label_team', 'owner_team', 'label_owner_team', 'label_app_kubernetes_io_team', 'owner', 'label_owner'];
export const JOB_LABELS = [
  'ray_job_id',
  'label_ray_io_job_id',
  'training_kubeflow_org_job_name',
  'label_training_kubeflow_org_job_name',
  'pytorch_job_name',
  'label_pytorch_job_name',
  'label_job_name',
  'job_name',
  'batch_kubernetes_io_job_name',
  'label_batch_kubernetes_io_job_name',
  'volcano_sh_job_name',
  'label_volcano_sh_job_name',
  'training_job',
];

const TRAINING_ROLE = /^(.+?)-(master|worker|launcher|chief|ps|evaluator|head|trainer)-\d+$/;
const REPLICASET_POD = /^(.+)-[a-z0-9]{6,10}-[a-z0-9]{5}$/;
const STATEFUL_POD = /^(.+)-\d+$/;
const SHORT_HASH_POD = /^(.+)-[a-z0-9]{5}$/;

/** Base source: labels first, then the pod name shape. */
export const labelPodMetadataSource: PodMetadataSource = {
  name: 'labels',
  lookup({ pod, labels }) {
    const team = first(labels, TEAM_LABELS);
    const labelJob = first(labels, JOB_LABELS);
    const training = TRAINING_ROLE.exec(pod);
    if (training) {
      const job = labelJob ?? training[1];
      return { workload: `job/${job}`, kind: 'training', team, job, labels: {} };
    }
    const rs = REPLICASET_POD.exec(pod);
    if (rs) return { workload: `deployment/${rs[1]}`, kind: 'deployment', team, job: labelJob, labels: {} };
    const sts = STATEFUL_POD.exec(pod);
    if (sts) return { workload: `statefulset/${sts[1]}`, kind: 'statefulset', team, job: labelJob, labels: {} };
    const short = SHORT_HASH_POD.exec(pod);
    if (short) return { workload: `${labelJob ? 'job' : 'pod'}/${short[1]}`, kind: labelJob ? 'job' : null, team, job: labelJob, labels: {} };
    return { workload: `pod/${pod}`, kind: null, team, job: labelJob, labels: {} };
  },
};

const sources: PodMetadataSource[] = [];

/**
 * Registers a richer source (tel-kubernetes). Registered sources are consulted newest first and
 * their non-null fields win over the label-based base source. Returns an unregister function.
 */
export function registerPodMetadataSource(src: PodMetadataSource): () => void {
  const i = sources.findIndex((s) => s.name === src.name);
  if (i >= 0) sources.splice(i, 1);
  sources.unshift(src);
  return () => {
    const k = sources.indexOf(src);
    if (k >= 0) sources.splice(k, 1);
  };
}

/** Lets registered sources preload what the coming lookups need; a failing source is skipped. */
export async function preparePodMetadata(ctx: Ctx, queries: PodMetadataQuery[]): Promise<void> {
  if (!queries.length) return;
  for (const src of [...sources]) {
    if (!src.prepare) continue;
    try {
      await src.prepare(ctx, queries);
    } catch (err) {
      ctx.log.warn(`gpu: pod metadata source ${src.name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export function podMetadata(q: PodMetadataQuery): PodMetadata {
  const base = labelPodMetadataSource.lookup(q) ?? {};
  const out: PodMetadata = { workload: null, kind: null, team: null, job: null, labels: {}, ...base } as PodMetadata;
  for (const src of [...sources].reverse()) {
    let found: Partial<PodMetadata> | null = null;
    try {
      found = src.lookup(q);
    } catch {
      found = null;
    }
    if (!found) continue;
    for (const k of ['workload', 'kind', 'team', 'job'] as const) if (found[k]) out[k] = found[k] ?? null;
    if (found.labels) out.labels = { ...out.labels, ...found.labels };
  }
  return out;
}

/** Team from labels when the GPU has no pod (bare-metal hosts may carry a team tag). */
export function teamFromLabels(labels: Record<string, string>): string | null {
  return first(labels, TEAM_LABELS);
}

export function jobFromLabels(labels: Record<string, string>): string | null {
  return first(labels, JOB_LABELS);
}
