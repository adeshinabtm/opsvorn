// Internal shapes of decoded profiles (input of the store) and the sample type mapping shared by
// the pprof, folded and cpuprofile decoders.

/** A stack frame as decoded from an upload (deduplicated per upload). */
export interface LocalFrame {
  name: string;
  file: string;
  /** Function start line (0 when unknown). Sample lines are not kept to bound stack cardinality. */
  line: number;
}

export interface DecodedProfile {
  /** Normalized type (shared/profiling.ts PROFILE_TYPES, or a sanitized custom name). */
  type: string;
  unit: string;
  /** Sampling period in the period type's unit (0 when unknown). */
  period: number;
  /** Value per stack, parallel to DecodedUpload.stacks (0 = no samples). */
  values: number[];
  /** Samples with a non-zero value for this type. */
  samples: number;
}

/** Samples attributed to one span (dd-trace "span id" / Pyroscope span_id labels). */
export interface SpanSampleGroup {
  spanId: string;
  rootSpanId: string;
  endpoint: string;
  /** Per profile index (DecodedUpload.profiles): stack index → value. */
  values: Array<Map<number, number>>;
}

/** One decoded pprof / folded / cpuprofile payload. */
export interface DecodedUpload {
  frames: LocalFrame[];
  /** Root→leaf local frame indices, unique per upload. */
  stacks: number[][];
  profiles: DecodedProfile[];
  spanGroups: SpanSampleGroup[];
  /** Profile start/duration from the payload, when it has them. */
  startMs: number | null;
  durationMs: number | null;
  /** Sample types present but not stored (redundant sample counts), for diagnostics. */
  skippedTypes: string[];
  /** Notes about truncation (deep stacks, too many stacks, too many span groups). */
  warnings: string[];
}

export interface TypeMapping {
  type: string;
  unit: string;
  /** Multiplier applied to raw values (e.g. sample counts × period → nanoseconds). */
  scale: number;
}

/** Profile kind implied by an upload's file name (Go block and mutex profiles share sample type names). */
export type ProfileHint = 'block' | 'mutex' | null;

const TIME_UNITS: Record<string, number> = { nanoseconds: 1, ns: 1, microseconds: 1e3, us: 1e3, milliseconds: 1e6, ms: 1e6, seconds: 1e9, s: 1e9 };

/** Lowercase, dash-separated type name for sample types Opsvorn does not know. */
export function sanitizeType(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || 'samples';
}

function timeType(type: string, unit: string): TypeMapping | null {
  const scale = TIME_UNITS[unit.toLowerCase()];
  return scale ? { type, unit: 'nanoseconds', scale } : null;
}

/**
 * Maps a pprof sample type (e.g. "cpu"/"nanoseconds", "alloc_space"/"bytes", Datadog's
 * "cpu-time"/"nanoseconds", "heap-live-size"/"bytes") to an Opsvorn profile type.
 * Returns null for redundant sample counts that have a time-based sibling.
 */
export function mapSampleType(
  name: string,
  unit: string,
  ctx: { names: string[]; periodType?: { type: string; unit: string } | null; period?: number; hint?: ProfileHint },
): TypeMapping | null {
  const n = name.toLowerCase();
  const u = (unit || 'count').toLowerCase();
  const names = ctx.names.map((s) => s.toLowerCase());
  const has = (...candidates: string[]) => candidates.some((c) => names.includes(c));

  switch (n) {
    case 'cpu':
    case 'cpu-time':
    case 'cpu_time':
      return timeType('cpu', u) ?? { type: 'cpu', unit: u, scale: 1 };
    case 'wall':
    case 'wall-time':
    case 'wall_time':
      return timeType('wall', u) ?? { type: 'wall', unit: u, scale: 1 };
    case 'sample':
    case 'samples':
    case 'cpu-samples': {
      if (has('cpu', 'cpu-time', 'cpu_time') || (n !== 'cpu-samples' && has('wall', 'wall-time'))) return null;
      // Go-style CPU profile with only sample counts: count × period (cpu/nanoseconds).
      const pt = ctx.periodType;
      if (pt && ctx.period && ctx.period > 0) {
        const scale = TIME_UNITS[pt.unit.toLowerCase()];
        const ptype = pt.type.toLowerCase();
        if (scale && (ptype === 'cpu' || ptype === 'wall')) return { type: ptype, unit: 'nanoseconds', scale: scale * ctx.period };
      }
      return { type: n === 'sample' ? 'samples' : n, unit: 'count', scale: 1 };
    }
    case 'wall-samples':
      return has('wall', 'wall-time') ? null : { type: 'wall-samples', unit: 'count', scale: 1 };
    case 'alloc_objects':
    case 'alloc-objects':
    case 'alloc-samples':
      return { type: 'alloc-objects', unit: 'count', scale: 1 };
    case 'alloc_space':
    case 'alloc-space':
    case 'alloc-size':
      return { type: 'alloc-space', unit: 'bytes', scale: 1 };
    case 'inuse_objects':
    case 'inuse-objects':
    case 'heap-live-samples':
    case 'objects':
      return { type: 'inuse-objects', unit: 'count', scale: 1 };
    case 'inuse_space':
    case 'inuse-space':
    case 'heap-space':
    case 'heap-live-size':
    case 'space':
      return { type: 'inuse-space', unit: 'bytes', scale: 1 };
    case 'contentions':
    case 'lock-acquire':
    case 'lock_count':
      return { type: ctx.hint === 'block' ? 'block-count' : 'lock-count', unit: 'count', scale: 1 };
    case 'delay':
    case 'lock-acquire-wait':
    case 'lock_duration': {
      const t = ctx.hint === 'block' ? 'block-time' : 'lock-time';
      return timeType(t, u) ?? { type: t, unit: u, scale: 1 };
    }
    case 'goroutine':
    case 'goroutines':
      return { type: 'goroutines', unit: 'count', scale: 1 };
    case 'thread':
    case 'threads':
      return { type: 'threads', unit: 'count', scale: 1 };
    case 'exception-samples':
    case 'exceptions':
      return { type: 'exceptions', unit: 'count', scale: 1 };
    default: {
      const time = timeType(sanitizeType(n), u);
      return time ?? { type: sanitizeType(n), unit: u === 'count' || u === 'bytes' ? u : sanitizeType(u), scale: 1 };
    }
  }
}

/** Pyroscope application name suffixes ("checkout.cpu", "checkout.alloc_space"…). */
export const PYROSCOPE_SUFFIXES: Record<string, { type: string; unit: string }> = {
  cpu: { type: 'cpu', unit: 'nanoseconds' },
  itimer: { type: 'cpu', unit: 'nanoseconds' },
  wall: { type: 'wall', unit: 'nanoseconds' },
  alloc_objects: { type: 'alloc-objects', unit: 'count' },
  alloc_space: { type: 'alloc-space', unit: 'bytes' },
  alloc_in_new_tlab_objects: { type: 'alloc-objects', unit: 'count' },
  alloc_in_new_tlab_bytes: { type: 'alloc-space', unit: 'bytes' },
  inuse_objects: { type: 'inuse-objects', unit: 'count' },
  inuse_space: { type: 'inuse-space', unit: 'bytes' },
  goroutines: { type: 'goroutines', unit: 'count' },
  mutex_count: { type: 'lock-count', unit: 'count' },
  mutex_duration: { type: 'lock-time', unit: 'nanoseconds' },
  lock_count: { type: 'lock-count', unit: 'count' },
  lock_duration: { type: 'lock-time', unit: 'nanoseconds' },
  block_count: { type: 'block-count', unit: 'count' },
  block_duration: { type: 'block-time', unit: 'nanoseconds' },
  exceptions: { type: 'exceptions', unit: 'count' },
};

/** Pyroscope `units` parameter → profile type (when the name has no known suffix). */
export const PYROSCOPE_UNITS: Record<string, { type: string; unit: string }> = {
  samples: { type: 'cpu', unit: 'nanoseconds' },
  objects: { type: 'alloc-objects', unit: 'count' },
  bytes: { type: 'alloc-space', unit: 'bytes' },
  lock_samples: { type: 'lock-count', unit: 'count' },
  lock_nanoseconds: { type: 'lock-time', unit: 'nanoseconds' },
  goroutines: { type: 'goroutines', unit: 'count' },
};

/** Pyroscope spy names → language family. */
export function runtimeFromSpy(spy: string): string {
  const raw = spy.toLowerCase();
  if (!raw) return '';
  // Opsvorn SDKs name themselves opsvorn-<language>, e.g. opsvorn-node.
  if (/^opsvorn[-_]/.test(raw)) return normalizeRuntime(raw.slice('opsvorn-'.length));
  const s = raw;
  if (s.startsWith('go')) return 'go';
  if (s.startsWith('rust') || s.startsWith('pyroscope-rs')) return 'rust';
  if (s.startsWith('py')) return 'python';
  if (s.startsWith('rb') || s.startsWith('ruby')) return 'ruby';
  if (s.startsWith('node') || s.startsWith('js')) return 'node';
  if (s.startsWith('java') || s === 'jfr' || s.startsWith('async')) return 'java';
  if (s.startsWith('dotnet') || s.startsWith('.net')) return 'dotnet';
  if (s.startsWith('php')) return 'php';
  if (s.startsWith('ebpf')) return 'ebpf';
  return s.replace(/spy$/, '').slice(0, 16);
}

/** Datadog "family" / runtime values → language family. */
export function normalizeRuntime(raw: string): string {
  const s = raw.toLowerCase().trim();
  if (!s) return '';
  if (s === 'golang') return 'go';
  if (s === 'nodejs' || s === 'javascript' || s === 'js') return 'node';
  if (s === 'jvm') return 'java';
  if (s === 'cpython') return 'python';
  if (s === '.net' || s === 'net' || s === 'csharp') return 'dotnet';
  return s.slice(0, 16);
}
