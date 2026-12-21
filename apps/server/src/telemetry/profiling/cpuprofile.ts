// V8 CPU profiles (node:inspector Profiler.stop, Chrome DevTools ".cpuprofile" files).
import { HttpError } from '../../lib/util';
import { capStacks, PPROF_LIMITS } from './pprof';
import type { DecodedUpload, LocalFrame } from './types';

export interface CpuProfileNode {
  id: number;
  callFrame: { functionName: string; scriptId?: string | number; url: string; lineNumber: number; columnNumber?: number };
  hitCount?: number;
  children?: number[];
}

export interface CpuProfile {
  nodes: CpuProfileNode[];
  /** Microseconds (monotonic clock). */
  startTime: number;
  endTime: number;
  samples?: number[];
  /** Microseconds between consecutive samples (the first is relative to startTime). */
  timeDeltas?: number[];
}

// Pseudo nodes that are not code: dropped (root) or excluded from CPU time (idle).
const ROOT = '(root)';
const IDLE = '(idle)';

function frameOf(cf: CpuProfileNode['callFrame']): LocalFrame {
  const name = cf.functionName || '(anonymous)';
  let file = cf.url || '';
  if (file.startsWith('file://')) {
    try {
      file = decodeURIComponent(file.slice(7));
    } catch {
      file = file.slice(7);
    }
  }
  // lineNumber is 0-based and points at the function's start for CPU profile nodes.
  const line = file && cf.lineNumber >= 0 ? cf.lineNumber + 1 : 0;
  return { name: name.slice(0, 1000), file: file.slice(0, 500), line };
}

export function isCpuProfile(v: unknown): v is CpuProfile {
  return typeof v === 'object' && v !== null && Array.isArray((v as CpuProfile).nodes) && typeof (v as CpuProfile).startTime === 'number';
}

/**
 * Converts a V8 CPU profile into a "cpu" profile in nanoseconds: each sample is weighted by the
 * time until the next sample (the last one until endTime); idle samples are dropped.
 * `startMs` is the wall-clock start (V8 timestamps are monotonic, not epoch based).
 */
export function cpuProfileToUpload(profile: CpuProfile, startMs: number | null = null): DecodedUpload {
  if (!isCpuProfile(profile)) throw new HttpError(400, 'Invalid CPU profile: expected {nodes, startTime, endTime, samples, timeDeltas}');
  const nodes = new Map<number, CpuProfileNode>();
  const parent = new Map<number, number>();
  for (const n of profile.nodes) nodes.set(n.id, n);
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);

  const frames: LocalFrame[] = [];
  const frameIdx = new Map<string, number>();
  const nodeFrame = new Map<number, number>();
  const internFrame = (f: LocalFrame): number => {
    const key = `${f.name}\u0000${f.file}\u0000${f.line}`;
    let i = frameIdx.get(key);
    if (i === undefined) {
      i = frames.length;
      frames.push(f);
      frameIdx.set(key, i);
    }
    return i;
  };
  const frameIndex = (id: number): number => {
    let i = nodeFrame.get(id);
    if (i !== undefined) return i;
    i = internFrame(frameOf(nodes.get(id)!.callFrame));
    nodeFrame.set(id, i);
    return i;
  };

  // node id → stack index (null for idle/root-only nodes)
  const stackOfNode = new Map<number, number | null>();
  const stacks: number[][] = [];
  const stackIdx = new Map<string, number>();
  const values: number[] = [];
  let deep = 0;
  const stackFor = (id: number): number | null => {
    if (stackOfNode.has(id)) return stackOfNode.get(id)!;
    const leaf = nodes.get(id);
    let result: number | null = null;
    if (leaf && leaf.callFrame.functionName !== IDLE) {
      const leafFirst: number[] = [];
      for (let cur: number | undefined = id; cur !== undefined; cur = parent.get(cur)) {
        const node = nodes.get(cur);
        if (!node || (node.callFrame.functionName === ROOT && !parent.has(cur))) break;
        leafFirst.push(frameIndex(cur));
      }
      if (leafFirst.length) {
        let path = leafFirst.reverse();
        if (path.length > PPROF_LIMITS.depth) {
          deep++;
          path = [internFrame({ name: '[truncated]', file: '', line: 0 }), ...path.slice(path.length - PPROF_LIMITS.depth + 1)];
        }
        const key = path.join(',');
        result = stackIdx.get(key) ?? null;
        if (result === null) {
          result = stacks.length;
          stacks.push(path);
          stackIdx.set(key, result);
          values.push(0);
        }
      }
    }
    stackOfNode.set(id, result);
    return result;
  };

  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  let total = 0;
  if (samples.length && deltas.length === samples.length) {
    let t = profile.startTime;
    const times = deltas.map((d) => (t += d));
    for (let i = 0; i < samples.length; i++) {
      const next = i + 1 < samples.length ? times[i + 1]! : Math.max(profile.endTime, times[i]!);
      const weightUs = Math.max(0, next - times[i]!);
      const s = stackFor(samples[i]!);
      if (s === null || weightUs <= 0) continue;
      values[s] += weightUs * 1000;
      total++;
    }
  } else {
    // Old profiles without timestamps: hitCount × the average sampling interval.
    const hits = profile.nodes.reduce((a, n) => a + (n.hitCount ?? 0), 0);
    const interval = hits ? ((profile.endTime - profile.startTime) / hits) * 1000 : 0;
    for (const n of profile.nodes) {
      if (!n.hitCount) continue;
      const s = stackFor(n.id);
      if (s === null) continue;
      values[s] += n.hitCount * interval;
      total += n.hitCount;
    }
  }
  const durationMs = Math.max(0, (profile.endTime - profile.startTime) / 1000);
  const upload: DecodedUpload = {
    frames,
    stacks,
    profiles: [{ type: 'cpu', unit: 'nanoseconds', period: 0, values, samples: total }],
    spanGroups: [],
    startMs,
    durationMs,
    skippedTypes: [],
    warnings: deep ? [`${deep} stacks deeper than ${PPROF_LIMITS.depth} frames were truncated`] : [],
  };
  capStacks(upload, PPROF_LIMITS.stacks);
  return upload;
}
