// Replica and HPA suggestions: over-replicated Deployments, HPA utilisation targets from the
// observed peak-to-average ratio, and HPAs pinned at their maximum or idling at their minimum.
import type { ScalingSuggestion, WorkloadKind } from '../../shared/optimization';
import type { InvHpa } from './types';

export interface ScalingInput {
  kind: WorkloadKind;
  /** Running pods per step. */
  replicas: number[];
  replicasAvg: number | null;
  desiredReplicas: number | null;
  hpa: InvHpa | null;
  /** Per-pod CPU (all containers) over the window. */
  podCpuAvg: number | null;
  podCpuP95: number | null;
  /** Workload-wide CPU (all pods) p95. */
  totalCpuP95: number | null;
  /** Per-pod CPU request now and after the recommendation. */
  currentRequest: number | null;
  recommendedRequest: number | null;
  /** Utilisation of the recommended request that sizes the replica count (default 0.7). */
  targetUtilization?: number;
  /** Fewest replicas suggested for a Deployment (default 2). */
  minReplicas?: number;
}

const floor5 = (v: number) => Math.floor(v / 5) * 5;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Utilisation target that keeps the per-pod p95 inside the request: 100 / (p95 / avg). */
export function hpaTargetFor(avg: number | null, p95: number | null): number | null {
  if (avg === null || p95 === null || avg <= 0 || p95 <= 0) return null;
  const burst = Math.max(1, p95 / avg);
  return clamp(floor5(100 / burst), 40, 85);
}

export function suggestScaling(input: ScalingInput): ScalingSuggestion | null {
  const { kind, hpa } = input;
  if (kind === 'DaemonSet' || kind === 'CronJob' || kind === 'Job' || kind === 'Pod') return null;
  const avg = input.replicasAvg;
  const currentReplicas = avg === null ? null : Math.round(avg * 10) / 10;
  const base: ScalingSuggestion = {
    currentReplicas,
    desiredReplicas: input.desiredReplicas,
    recommendedReplicas: null,
    hpa: null,
    kind: null,
    message: null,
  };
  const target = input.targetUtilization ?? 0.7;
  const minReplicas = input.minReplicas ?? 2;
  const req = input.recommendedRequest ?? input.currentRequest;
  const needed = (util: number) =>
    req && input.totalCpuP95 !== null ? Math.max(minReplicas, Math.ceil(input.totalCpuP95 / (req * util) - 1e-9)) : null;

  if (hpa) {
    const series = input.replicas;
    const atMax = hpa.max !== null && series.length ? series.filter((r) => r >= hpa.max!).length / series.length : 0;
    const atMin = hpa.min !== null && series.length ? series.filter((r) => r <= hpa.min!).length / series.length : 0;
    const recTarget = hpaTargetFor(input.podCpuAvg, input.podCpuP95);
    const out = {
      name: hpa.name,
      min: hpa.min,
      max: hpa.max,
      targetCpu: hpa.targetCpu,
      recommendedMin: hpa.min,
      recommendedMax: hpa.max,
      recommendedTargetCpu: hpa.targetCpu,
    };
    const notes: string[] = [];
    if (recTarget !== null && (hpa.targetCpu === null || Math.abs(recTarget - hpa.targetCpu) >= 10)) {
      out.recommendedTargetCpu = recTarget;
      const burst = (input.podCpuP95! / input.podCpuAvg!).toFixed(1);
      notes.push(`pods peak at ${burst}x their average CPU, so a ${recTarget}% target keeps the p95 inside the request`);
    }
    if (hpa.max !== null && atMax > 0.1) {
      out.recommendedMax = Math.ceil(hpa.max * 1.5);
      notes.push(`it ran at its ${hpa.max}-replica maximum ${Math.round(atMax * 100)}% of the time`);
    } else if (hpa.min !== null && hpa.min > minReplicas && atMin > 0.9) {
      const util = (out.recommendedTargetCpu ?? 70) / 100;
      const n = needed(util);
      if (n !== null && n < hpa.min) {
        out.recommendedMin = n;
        notes.push(`it sat at its minimum of ${hpa.min} replicas ${Math.round(atMin * 100)}% of the time and ${n} carry the peak`);
      }
    }
    if (
      input.currentRequest &&
      input.recommendedRequest &&
      Math.abs(input.recommendedRequest - input.currentRequest) / input.currentRequest > 0.25 &&
      hpa.targetCpu !== null
    ) {
      notes.push(
        `the request moves from ${fmt(input.currentRequest)} to ${fmt(input.recommendedRequest)} cores, so the HPA reacts at ${fmt((input.recommendedRequest * (out.recommendedTargetCpu ?? hpa.targetCpu)) / 100)} cores per pod instead of ${fmt((input.currentRequest * hpa.targetCpu) / 100)}`,
      );
    }
    if (!notes.length) return { ...base, hpa: out };
    return { ...base, hpa: out, kind: 'hpa_target', message: `Adjust HPA ${hpa.name}: ${notes.join('; ')}.` };
  }

  if (kind !== 'Deployment' && kind !== 'ReplicaSet') return base;
  if (avg === null || avg < minReplicas + 2) return base;
  const n = needed(target);
  if (n === null) return base;
  if (n <= Math.floor(avg * 0.75) && avg - n >= 2) {
    return {
      ...base,
      recommendedReplicas: n,
      kind: 'over_replicated',
      message: `${Math.round(avg)} replicas share a p95 load of ${fmt(input.totalCpuP95!)} cores; ${n} replicas at ${Math.round(target * 100)}% of the recommended request carry it.`,
    };
  }
  return base;
}

const fmt = (v: number) => String(Math.round(v * 100) / 100);
