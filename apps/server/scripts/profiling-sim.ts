/**
 * The continuous profiler's simulated fleet, shared by the profiler dev server (dev-profiling.ts)
 * and the demo (demo-profiling.ts). Four programs, each sending what its real profiler sends:
 *
 *   checkout      Go      Datadog profiler (POST /profiling/v1/input): cpu, delta-heap, delta-mutex, goroutines
 *   order-worker  Java    gzipped pprof (POST /v1/profiles): cpu-time, wall-time, alloc, lock
 *   search        Python  Pyroscope (POST /ingest): cpu as multipart pprof; wall, alloc_space, exceptions folded
 *   frontend      Node    pprof (POST /v1/profiles): wall + cpu time, heap
 *
 * Each program has two versions with real differences (see dev-profiling.ts), and optionally the
 * traces whose spans the samples point to (code hotspots). createProfilingSim picks the programs,
 * their service names, versions and hosts; history is decoded the way the intake decodes it and
 * written to the profile store, live minutes are uploaded through the HTTP intake.
 */
import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { SpanKind } from '../src/shared/telemetry';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { parseFolded } from '../src/telemetry/profiling/folded';
import { decodePprof, encodePprof, pprofToUpload, type PprofConvertOptions, type PprofExport } from '../src/telemetry/profiling/pprof';
import { rollupProfiles } from '../src/telemetry/profiling/rollup';
import { writeProfiles, type ProfileMeta } from '../src/telemetry/profiling/store';
import { normalizeRuntime, PYROSCOPE_SUFFIXES, type DecodedUpload, type LocalFrame, type ProfileHint } from '../src/telemetry/profiling/types';
import { writeSpans } from '../src/telemetry/traces/store';
import type { SpanInput } from '../src/telemetry/types';

type Json = Record<string, any>;

/** Hours of history before `now` (set by createProfilingSim). */
let HOURS = 4;
const MIN = 60_000;
const MB = 2 ** 20;
/** Sampling period of every CPU / wall profile: 100 Hz. */
const PERIOD = 1e7;

// ---------------------------------------------------------------- randomness

let rngState = 42;
/** mulberry32: a small seeded PRNG, so every run builds the same history. */
function rand(): number {
  rngState = (rngState + 0x6d2b79f5) >>> 0;
  let t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
}
function gauss(): number {
  let u = 0;
  while (u === 0) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const chance = (p: number) => rand() < p;
/** Rounds up or down at random so the expectation is kept (sample counts stay unbiased). */
function stochastic(x: number): number {
  if (!(x > 0)) return 0;
  const n = Math.floor(x);
  return n + (rand() < x - n ? 1 : 0);
}
function poisson(lambda: number): number {
  if (!(lambda > 0)) return 0;
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gauss()));
  const l = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rand();
  } while (p > l);
  return k - 1;
}
function hex(n: number): string {
  let s = '';
  while (s.length < n) s += Math.floor(rand() * 16).toString(16);
  return /^0+$/.test(s) ? `${s.slice(0, -1)}1` : s;
}
/** FNV-1a: stable pseudo-random numbers (line numbers, skews) derived from names. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
/** Datadog profilers label span ids as unsigned decimal numbers. */
const dec = (h: string) => BigInt(`0x${h}`).toString();

// ---------------------------------------------------------------- frames

type Runtime = 'go' | 'java' | 'python' | 'node';

const GO_MODULES: [string, string][] = [
  ['github.com/go-chi/chi/v5', 'v5.0.12'],
  ['github.com/jackc/pgx/v5', 'v5.5.5'],
  ['github.com/jackc/puddle/v2', 'v2.2.1'],
  ['github.com/segmentio/kafka-go', 'v0.4.47'],
  ['github.com/redis/go-redis/v9', 'v9.5.1'],
  ['github.com/shopspring/decimal', 'v1.4.0'],
  ['gopkg.in/DataDog/dd-trace-go.v1', 'v1.62.0'],
  ['github.com/hashicorp/golang-lru/v2', 'v2.0.7'],
  ['github.com/klauspost/compress', 'v1.17.7'],
  ['github.com/tinylib/msgp', 'v1.1.9'],
];
const APP_MODULE = 'github.com/acme/checkout';

/** `pkg.Func @file.go` → a frame with the path Go would record (module cache, GOROOT or /app). */
function goFrame(spec: string): LocalFrame {
  const at = spec.lastIndexOf(' @');
  const name = at >= 0 ? spec.slice(0, at) : spec;
  const file = at >= 0 ? spec.slice(at + 2) : '';
  const slash = name.lastIndexOf('/');
  const dot = name.indexOf('.', slash + 1);
  const pkg = dot > 0 ? name.slice(0, dot) : name;
  let path: string;
  if (!file) path = '';
  else if (file.startsWith('/')) path = file;
  else if (pkg === 'main') path = `/app/cmd/checkout/${file}`;
  else if (pkg.startsWith(APP_MODULE)) path = `/app${pkg.slice(APP_MODULE.length)}/${file}`;
  else {
    const mod = GO_MODULES.find(([m]) => pkg === m || pkg.startsWith(`${m}/`));
    if (mod) {
      const escaped = mod[0].replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
      path = `/go/pkg/mod/${escaped}@${mod[1]}${pkg.slice(mod[0].length)}/${file}`;
    } else path = `/usr/local/go/src/${pkg}/${file}`;
  }
  return { name, file: path, line: path ? 12 + (fnv(name) % 640) : 0 };
}

/** `com.acme.Class.method` → Class.java; C++ (`Foo::bar()`) and C (`start_thread`) frames have no file. */
function javaFrame(name: string): LocalFrame {
  if (name.includes('::') || !name.includes('.')) return { name, file: '', line: 0 };
  const cls = name.slice(0, name.lastIndexOf('.')).replace(/\$.*$/, '');
  return { name, file: `${cls.replace(/\./g, '/')}.java`, line: 20 + (fnv(name) % 400) };
}

const SITE_PACKAGES = new Set(['flask', 'werkzeug', 'gunicorn', 'opentelemetry', 'opensearchpy', 'urllib3', 'requests', 'orjson']);
/**
 * `func@pkg/file.py` → stdlib or site-packages path. Line 0 (function start lines are unknown in
 * folded uploads), so the pprof and folded profiles of a service share frames.
 */
function pyFrame(spec: string): LocalFrame {
  const at = spec.indexOf('@', 1);
  if (at < 0) return { name: spec, file: '', line: 0 };
  const name = spec.slice(0, at);
  const file = spec.slice(at + 1);
  const top = file.split('/')[0]!;
  const path = file.startsWith('/') ? file : SITE_PACKAGES.has(top) ? `/usr/local/lib/python3.12/site-packages/${file}` : `/usr/local/lib/python3.12/${file}`;
  return { name, file: path, line: 0 };
}

/** `fn@pkg/file.js` → node_modules path; `node:` built-ins and absolute (app) paths are kept. */
function nodeFrame(spec: string): LocalFrame {
  const at = spec.indexOf('@', 1);
  if (at < 0) return { name: spec, file: '', line: 0 };
  const name = spec.slice(0, at);
  const file = spec.slice(at + 1);
  const path = file.startsWith('node:') || file.startsWith('/') ? file : `/app/node_modules/${file}`;
  return { name, file: path, line: 1 + (fnv(spec) % 900) };
}

const FRAME_BUILDERS: Record<Runtime, (spec: string) => LocalFrame> = { go: goFrame, java: javaFrame, python: pyFrame, node: nodeFrame };
const frameCache = new Map<string, LocalFrame>();
function frameOf(runtime: Runtime, spec: string): LocalFrame {
  const key = `${runtime}\u0000${spec}`;
  let frame = frameCache.get(key);
  if (!frame) frameCache.set(key, (frame = FRAME_BUILDERS[runtime](spec)));
  return frame;
}

/** A frame in folded-stack syntax: `name (file:line)`; the intake keeps the file. */
function foldedName(frame: LocalFrame): string {
  return frame.file ? `${frame.name} (${frame.file}:${1 + (fnv(frame.name + frame.file) % 400)})` : frame.name;
}

// ---------------------------------------------------------------- stack model

/**
 * What a stack costs per minute on one host at load 1. cpu, wall and alloc are relative units
 * that each service calibrates to its CPU and allocation budget; the rest are absolute.
 */
interface Weights {
  /** On-CPU time. */
  cpu?: number;
  /** Off-CPU wall time on top of the CPU time (waiting on I/O or a lock). */
  wall?: number;
  /** Allocated bytes. */
  alloc?: number;
  /** Live heap, MB. */
  heap?: number;
  /** Lock wait, ms per minute. */
  lock?: number;
  /** Goroutines parked here. */
  gor?: number;
  /** Exceptions per minute. */
  exc?: number;
  /** Share of the threads' spare wall time (idle thread pools). */
  idle?: number;
}
interface Fr {
  frame: string;
  kids: Part[];
  endpoint?: string;
  span?: string;
  mult?: number;
}
type Part = Weights | Fr | Part[] | null | false | undefined | 0;

const f = (frame: string, ...kids: Part[]): Fr => ({ frame, kids });
/** A chain of calls (outermost first); kids hang under the innermost frame. */
function p(chain: string[], ...kids: Part[]): Fr {
  let node: Fr = { frame: chain[chain.length - 1]!, kids };
  for (let i = chain.length - 2; i >= 0; i--) node = { frame: chain[i]!, kids: [node] };
  return node;
}
/** Samples under this frame belong to requests of an endpoint (the root span's resource). */
const on = (endpoint: string, fr: Fr): Fr => ({ ...fr, endpoint });
/** Samples under this frame run inside a child span (a segment key, see `Segment`). */
const inSpan = (span: string, fr: Fr): Fr => ({ ...fr, span });
/** Scales CPU, wall, allocation, lock and exception weights of a subtree (call frequency). */
const scaled = (mult: number, fr: Fr): Fr => ({ ...fr, mult: (fr.mult ?? 1) * mult });

interface Stack {
  key: string;
  path: string[];
  frames: LocalFrame[];
  endpoint: string;
  span: string;
  /** ms of CPU per minute at load 1. */
  cpu: number;
  /** ms of off-CPU wall time per minute at load 1. */
  wall: number;
  /** MB allocated per minute at load 1. */
  alloc: number;
  heap: number;
  lock: number;
  gor: number;
  exc: number;
  idle: number;
  /** Average allocation size in bytes. */
  obj: number;
  /** A JVM-internal thread: on CPU, but invisible to the wall-clock profiler. */
  native: boolean;
}
interface Model {
  runtime: Runtime;
  stacks: Stack[];
}
interface Scale {
  cpu: number;
  alloc: number;
}

const OBJ_SIZES = [16, 24, 32, 48, 64, 96, 128, 256, 512];
/** How Go allocations reach the allocator; the CPU they cost shows up under the allocating stack. */
const MALLOC_ENTRIES: string[][] = [
  ['runtime.newobject @malloc.go'],
  ['runtime.makeslice @slice.go'],
  ['runtime.growslice @slice.go'],
  ['runtime.mapassign_faststr @map_faststr.go', 'runtime.newobject @malloc.go'],
  ['runtime.slicebytetostring @string.go'],
  ['runtime.concatstrings @string.go', 'runtime.rawstringtmp @string.go', 'runtime.rawstring @string.go'],
];
const GC_ASSIST = [
  'runtime.gcAssistAlloc @mgcmark.go',
  'runtime.systemstack @asm_amd64.s',
  'runtime.gcAssistAlloc.func1 @mgcmark.go',
  'runtime.gcAssistAlloc1 @mgcmark.go',
  'runtime.gcDrainN @mgcmark.go',
  'runtime.scanobject @mgcmark.go',
];
/** CPU the Go allocator spends per MB allocated (ms), including GC assists. */
const GO_MALLOC_MS_PER_MB = 2;

function buildModel(runtime: Runtime, roots: Part[], k: Scale, injectMalloc: boolean): Model {
  const byKey = new Map<string, Stack>();
  const add = (path: string[], endpoint: string, span: string, w: Weights, mult: number, scale: Scale) => {
    const key = `${path.join(';')}|${endpoint}|${span}`;
    let s = byKey.get(key);
    if (!s) {
      s = {
        key,
        path,
        frames: path.map((x) => frameOf(runtime, x)),
        endpoint,
        span,
        cpu: 0,
        wall: 0,
        alloc: 0,
        heap: 0,
        lock: 0,
        gor: 0,
        exc: 0,
        idle: 0,
        obj: OBJ_SIZES[fnv(key) % OBJ_SIZES.length]!,
        native: runtime === 'java' && !frameOf(runtime, path[0]!).file,
      };
      byKey.set(key, s);
    }
    s.cpu += (w.cpu ?? 0) * mult * scale.cpu;
    s.wall += (w.wall ?? 0) * mult * scale.cpu;
    s.alloc += (w.alloc ?? 0) * mult * scale.alloc;
    s.lock += (w.lock ?? 0) * mult;
    s.exc += (w.exc ?? 0) * mult;
    s.heap += w.heap ?? 0;
    s.gor += w.gor ?? 0;
    s.idle += w.idle ?? 0;
  };
  const walk = (part: Part, path: string[], endpoint: string, span: string, mult: number): void => {
    if (!part) return;
    if (Array.isArray(part)) {
      for (const x of part) walk(x, path, endpoint, span, mult);
      return;
    }
    if ('frame' in part) {
      const next = [...path, part.frame];
      for (const kid of part.kids) walk(kid, next, part.endpoint ?? endpoint, part.span ?? span, mult * (part.mult ?? 1));
      return;
    }
    if (path.length) add(path, endpoint, span, part, mult, k);
  };
  walk(roots, [], '', '', 1);
  if (injectMalloc) {
    const absolute = { cpu: 1, alloc: 1 };
    for (const s of [...byKey.values()]) {
      if (!(s.alloc > 0)) continue;
      const ms = s.alloc * GO_MALLOC_MS_PER_MB;
      const malloc = [...s.path, ...MALLOC_ENTRIES[fnv(s.key) % MALLOC_ENTRIES.length]!, 'runtime.mallocgc @malloc.go'];
      add(malloc, s.endpoint, s.span, { cpu: ms * 0.6 }, 1, absolute);
      add([...malloc, 'runtime.memclrNoHeapPointers @memclr_amd64.s'], s.endpoint, s.span, { cpu: ms * 0.25 }, 1, absolute);
      add([...malloc, ...GC_ASSIST], s.endpoint, s.span, { cpu: ms * 0.15 }, 1, absolute);
    }
  }
  return { runtime, stacks: [...byKey.values()] };
}

function totals(m: Model): { cpu: number; wall: number; alloc: number; heap: number } {
  const t = { cpu: 0, wall: 0, alloc: 0, heap: 0 };
  for (const s of m.stacks) {
    t.cpu += s.cpu;
    t.wall += s.wall;
    t.alloc += s.alloc;
    t.heap += s.heap;
  }
  return t;
}

/**
 * Builds both versions of a service with one scale, fitted so v1 uses `cpuMs` of CPU and
 * allocates `allocMb` per minute per host at load 1; v2 differs only by its code.
 */
function calibrate(runtime: Runtime, tree: (v2: boolean) => Part[], cpuMs: number, allocMb: number): [Model, Model] {
  const raw = totals(buildModel(runtime, tree(false), { cpu: 1, alloc: 1 }, false));
  const go = runtime === 'go';
  const k: Scale = {
    alloc: allocMb > 0 && raw.alloc > 0 ? allocMb / raw.alloc : 1,
    cpu: (cpuMs - (go ? GO_MALLOC_MS_PER_MB * allocMb : 0)) / raw.cpu,
  };
  return [buildModel(runtime, tree(false), k, go), buildModel(runtime, tree(true), k, go)];
}

// ---------------------------------------------------------------- one minute of samples

interface Sim {
  cpu: number[];
  wall: number[];
  allocSpace: number[];
  allocObjects: number[];
  inuseSpace: number[];
  inuseObjects: number[];
  lockTime: number[];
  lockCount: number[];
  gor: number[];
  exc: number[];
}

/** Samples one minute of a host: `threads` > 0 gives idle stacks the wall time nothing else used. */
function simulate(m: Model, load: number, threads: number): Sim {
  const n = m.stacks.length;
  const zeros = () => new Array<number>(n).fill(0);
  const sim: Sim = {
    cpu: zeros(),
    wall: zeros(),
    allocSpace: zeros(),
    allocObjects: zeros(),
    inuseSpace: zeros(),
    inuseObjects: zeros(),
    lockTime: zeros(),
    lockCount: zeros(),
    gor: zeros(),
    exc: zeros(),
  };
  let busy = 0;
  let idleWeight = 0;
  m.stacks.forEach((s, i) => {
    const noise = Math.max(0.5, 1 + 0.06 * gauss());
    const cpu = stochastic((s.cpu * 1e6 * load * noise) / PERIOD) * PERIOD;
    sim.cpu[i] = cpu;
    sim.wall[i] = (s.native ? 0 : cpu) + stochastic((s.wall * 1e6 * load * noise) / PERIOD) * PERIOD;
    busy += sim.wall[i]!;
    idleWeight += s.idle;
    const space = Math.round(s.alloc * MB * load * noise);
    sim.allocSpace[i] = space;
    sim.allocObjects[i] = Math.round(space / s.obj);
    if (s.heap > 0) {
      const live = Math.round(s.heap * MB * (0.92 + 0.08 * load) * (1 + 0.02 * gauss()));
      sim.inuseSpace[i] = live;
      sim.inuseObjects[i] = Math.round(live / s.obj);
    }
    if (s.lock > 0) {
      const wait = s.lock * 1e6 * load ** 1.5 * noise;
      sim.lockTime[i] = Math.round(wait);
      sim.lockCount[i] = Math.max(1, Math.round(wait / 45e3));
    }
    sim.gor[i] = Math.round(s.gor * (0.6 + 0.4 * load));
    sim.exc[i] = stochastic(s.exc * load);
  });
  if (threads > 0 && idleWeight > 0) {
    const spare = Math.max(0, threads * 60e9 - busy);
    m.stacks.forEach((s, i) => {
      if (s.idle > 0) sim.wall[i] = sim.wall[i]! + stochastic((spare * s.idle) / idleWeight / PERIOD) * PERIOD;
    });
  }
  return sim;
}

/**
 * Time a traced request spent in one span of one service, without its children (self time).
 * `key` is '' for the service's entry span, else the span key the stack model marks with inSpan.
 */
interface Segment {
  traceId: string;
  /** The service's local root (entry) span. */
  rootId: string;
  spanId: string;
  key: string;
  endpoint: string;
  ms: number;
}
type LabelStyle = 'dd' | 'pyro';
type TimeColumn = 'cpu' | 'wall';
/** Fraction of a span's self time on CPU / on the wall clock, by segment key. */
type Shares = Record<string, Partial<Record<TimeColumn, number>>>;
interface Group {
  labels: Record<string, string>;
  values: Record<TimeColumn, Map<number, number>>;
}
interface Attribution {
  groups: Group[];
  /** Time left for unlabelled samples, per stack. */
  rem: Record<TimeColumn, number[]>;
  /** Samples labelled per `traceId/rootId`. */
  samples: Map<string, number>;
}

/**
 * Labels samples with the spans that were running: each segment draws 10 ms samples from the
 * stacks of its endpoint and span key, as a 100 Hz profiler would see them.
 */
function attribute(m: Model, sim: Sim, segments: Segment[], shares: Shares, style: LabelStyle): Attribution {
  const rem: Record<TimeColumn, number[]> = { cpu: [...sim.cpu], wall: [...sim.wall] };
  const index = new Map<string, number[]>();
  m.stacks.forEach((s, i) => {
    if (!s.endpoint) return;
    const key = `${s.endpoint}|${s.span}`;
    const list = index.get(key);
    if (list) list.push(i);
    else index.set(key, [i]);
  });
  const groups: Group[] = [];
  const samples = new Map<string, number>();
  for (const seg of segments) {
    const share = shares[seg.key];
    const candidates = index.get(`${seg.endpoint}|${seg.key}`);
    if (!share || !candidates) continue;
    const group: Group = {
      labels:
        style === 'dd'
          ? { 'span id': dec(seg.key ? seg.spanId : seg.rootId), 'local root span id': dec(seg.rootId), 'trace endpoint': seg.endpoint }
          : { span_id: seg.rootId, span_name: seg.endpoint },
      values: { cpu: new Map(), wall: new Map() },
    };
    let taken = 0;
    for (const col of ['cpu', 'wall'] as const) {
      const fraction = share[col];
      if (!fraction) continue;
      const r = rem[col];
      const draws = stochastic((seg.ms * fraction) / (PERIOD / 1e6));
      for (let d = 0; d < draws; d++) {
        let total = 0;
        for (const i of candidates) if (r[i]! >= PERIOD) total += r[i]!;
        if (total <= 0) break;
        let x = rand() * total;
        let chosen = -1;
        for (const i of candidates) {
          if (r[i]! < PERIOD) continue;
          chosen = i;
          x -= r[i]!;
          if (x <= 0) break;
        }
        r[chosen] = r[chosen]! - PERIOD;
        group.values[col].set(chosen, (group.values[col].get(chosen) ?? 0) + PERIOD);
        taken++;
      }
    }
    if (!taken) continue;
    groups.push(group);
    const traceKey = `${seg.traceId}/${seg.rootId}`;
    samples.set(traceKey, (samples.get(traceKey) ?? 0) + taken);
  }
  return { groups, rem, samples };
}

interface Column {
  type: string;
  unit: string;
  values: number[];
  /** Time column whose labelled samples come from the attribution. */
  group?: TimeColumn;
  /** Divisor (sample counts from times). */
  div?: number;
}

/** A pprof profile of the minute: labelled samples per span, then the rest per stack. */
function pprofOf(m: Model, cols: Column[], att: Attribution | null, style: LabelStyle, startMs: number, period: PprofExport['period']): PprofExport {
  const samples: PprofExport['samples'] = [];
  if (att) {
    for (const g of att.groups) {
      const stacks = new Set<number>();
      for (const c of cols) if (c.group) for (const i of g.values[c.group].keys()) stacks.add(i);
      for (const i of stacks) {
        const values = cols.map((c) => (c.group ? (g.values[c.group].get(i) ?? 0) / (c.div ?? 1) : 0));
        if (values.some((v) => v > 0)) samples.push({ frames: m.stacks[i]!.frames, values, labels: g.labels });
      }
    }
  }
  m.stacks.forEach((s, i) => {
    const values = cols.map((c) => (att && c.group ? att.rem[c.group][i]! : c.values[i]!) / (c.div ?? 1));
    if (!values.some((v) => v > 0)) return;
    if (att && s.endpoint) samples.push({ frames: s.frames, values, labels: style === 'dd' ? { 'trace endpoint': s.endpoint } : { span_name: s.endpoint } });
    else samples.push({ frames: s.frames, values });
  });
  return { sampleTypes: cols.map((c) => ({ type: c.type, unit: c.unit })), samples, startMs, durationMs: MIN, period };
}

/** Folded stacks (`a;b;c 42`), as Pyroscope clients send them. */
function foldedOf(m: Model, values: number[], div = 1): string {
  const lines: string[] = [];
  m.stacks.forEach((s, i) => {
    const v = Math.round(values[i]! / div);
    if (v > 0) lines.push(`${s.frames.map(foldedName).join(';')} ${v}`);
  });
  return lines.join('\n');
}

interface FormPart {
  name: string;
  filename?: string;
  type: string;
  data: Uint8Array | string;
}
function multipart(parts: FormPart[]): { body: Buffer; contentType: string } {
  const boundary = `----opsvorn${hex(16)}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const filename = part.filename ? `; filename="${part.filename}"` : '';
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"${filename}\r\nContent-Type: ${part.type}\r\n\r\n`));
    chunks.push(Buffer.from(part.data));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

// ---------------------------------------------------------------- checkout (Go)

const DD = 'gopkg.in/DataDog/dd-trace-go.v1';
const PGX = 'github.com/jackc/pgx/v5';
const KGO = 'github.com/segmentio/kafka-go';
const LRU = 'github.com/hashicorp/golang-lru/v2';
const ACME = 'github.com/acme/checkout/internal';
const gopark = (gor: number, ...chain: string[]): Fr => p([...chain, 'runtime.gopark @proc.go'], { gor });

const goSyscall = (cpu: number): Fr =>
  f(
    'syscall.Syscall @syscall_linux.go',
    p(['syscall.RawSyscall6 @syscall_linux.go', 'runtime/internal/syscall.Syscall6 @asm_linux_amd64.s'], { cpu: cpu * 0.8 }),
    f('runtime.exitsyscall @proc.go', { cpu: cpu * 0.2 }),
  );
const pollWait = (gor: number): Fr =>
  gopark(
    gor,
    'internal/poll.(*pollDesc).waitRead @fd_poll_runtime.go',
    'internal/poll.(*pollDesc).wait @fd_poll_runtime.go',
    'internal/poll.runtime_pollWait @/usr/local/go/src/runtime/netpoll.go',
    'runtime.netpollblock @netpoll.go',
  );
const netRead = (cpu: number, gor = 0): Fr =>
  p(
    ['net.(*conn).Read @net.go', 'net.(*netFD).Read @fd_posix.go', 'internal/poll.(*FD).Read @fd_unix.go'],
    { cpu: cpu * 0.1 },
    p(['syscall.Read @syscall_unix.go', 'syscall.read @zsyscall_linux_amd64.go'], goSyscall(cpu * 0.9)),
    gor > 0 && pollWait(gor),
  );
const netWrite = (cpu: number): Fr =>
  p(
    ['net.(*conn).Write @net.go', 'net.(*netFD).Write @fd_posix.go', 'internal/poll.(*FD).Write @fd_unix.go'],
    { cpu: cpu * 0.1 },
    p(['syscall.Write @syscall_unix.go', 'syscall.write @zsyscall_linux_amd64.go'], goSyscall(cpu * 0.9)),
  );
const pgReceive = (cpu: number): Fr =>
  p(
    [
      `${PGX}/pgconn.(*PgConn).receiveMessage @pgconn.go`,
      `${PGX}/pgconn.(*PgConn).peekMessage @pgconn.go`,
      `${PGX}/pgproto3.(*Frontend).Receive @frontend.go`,
      `${PGX}/pgproto3.(*chunkReader).Next @chunkreader.go`,
      'io.ReadAtLeast @io.go',
    ],
    { cpu: cpu * 0.2, alloc: cpu * 0.15 },
    netRead(cpu * 0.8, 2),
  );
/** A pgx query or exec from a store method, through the pool. */
function pgx(op: 'Query' | 'Exec', size: number, store: string): Fr {
  const acquire = p([`${PGX}/pgxpool.(*Pool).Acquire @pool.go`, 'github.com/jackc/puddle/v2.(*Pool[...]).Acquire @pool.go'], { cpu: 0.05 * size }, f('sync.(*Mutex).Unlock @mutex.go', { lock: 25 * size }));
  const send = p([`${PGX}/pgconn.(*PgConn).ExecPrepared @pgconn.go`, `${PGX}/pgconn.(*PgConn).flushWithPotentialWriteReadDeadlock @pgconn.go`], netWrite(0.12 * size));
  if (op === 'Exec') {
    return f(store, { cpu: 0.03 * size }, f(`${PGX}/pgxpool.(*Pool).Exec @pool.go`, acquire, f(`${PGX}.(*Conn).Exec @conn.go`, { cpu: 0.06 * size, alloc: 0.05 * size }, send, p([`${PGX}/pgconn.(*ResultReader).Close @pgconn.go`], pgReceive(0.18 * size)))));
  }
  return f(
    store,
    { cpu: 0.03 * size },
    f(`${PGX}/pgxpool.(*Pool).Query @pool.go`, acquire, f(`${PGX}.(*Conn).Query @conn.go`, { cpu: 0.06 * size, alloc: 0.06 * size }, send)),
    f(`${PGX}.(*baseRows).Next @rows.go`, { cpu: 0.04 * size }, pgReceive(0.2 * size)),
    p([`${PGX}.(*baseRows).Scan @rows.go`, `${PGX}/pgtype.scanPlanTextAnyToString.Scan @text.go`], { cpu: 0.1 * size, alloc: 0.12 * size }),
  );
}

const jsonEncodeStruct = ['encoding/json.(*encodeState).marshal @encode.go', 'encoding/json.(*encodeState).reflectValue @encode.go', 'encoding/json.structEncoder.encode @encode.go'];
const jsonMarshal = (s: number): Fr => p(['encoding/json.Marshal @encode.go', ...jsonEncodeStruct], { cpu: s * 0.6, alloc: s * 0.6 }, p(['encoding/json.stringEncoder @encode.go', 'encoding/json.appendString[...] @encode.go'], { cpu: s * 0.4 }));
function jsonDecode(s: number): Fr {
  return f(
    'encoding/json.(*Decoder).Decode @stream.go',
    f(
      'encoding/json.(*Decoder).readValue @stream.go',
      { cpu: 0.15 * s },
      p(['encoding/json.(*Decoder).refill @stream.go', 'net/http.(*body).Read @transfer.go', 'net/http.(*body).readLocked @transfer.go', 'bufio.(*Reader).Read @bufio.go'], { cpu: 0.06 * s, alloc: 0.05 * s }),
    ),
    p(
      ['encoding/json.(*decodeState).unmarshal @decode.go', 'encoding/json.(*decodeState).value @decode.go', 'encoding/json.(*decodeState).object @decode.go'],
      { cpu: 0.25 * s, alloc: 0.2 * s },
      f('encoding/json.(*decodeState).literalStore @decode.go', { cpu: 0.15 * s, alloc: 0.15 * s }),
      p(['encoding/json.(*decodeState).value @decode.go', 'encoding/json.(*decodeState).array @decode.go'], { cpu: 0.12 * s, alloc: 0.1 * s }, f('encoding/json.(*decodeState).rescanLiteral @decode.go', { cpu: 0.1 * s })),
    ),
  );
}
function respond(s: number): Fr {
  return f(
    `${ACME}/api.writeJSON @respond.go`,
    p(
      ['encoding/json.(*Encoder).Encode @stream.go', ...jsonEncodeStruct],
      { cpu: 0.15 * s, alloc: 0.1 * s },
      p(['encoding/json.stringEncoder @encode.go', 'encoding/json.appendString[...] @encode.go'], { cpu: 0.2 * s }),
      p(['encoding/json.floatEncoder.encode @encode.go', 'strconv.AppendFloat @ftoa.go', 'strconv.genericFtoa @ftoa.go', 'strconv.ryuFtoaShortest @ftoaryu.go'], { cpu: 0.15 * s }),
    ),
    p(
      ['net/http.(*response).Write @server.go', 'net/http.(*response).write @server.go', 'bufio.(*Writer).Write @bufio.go', 'net/http.(*chunkWriter).Write @server.go', 'net/http.(*chunkWriter).writeHeader @server.go'],
      { cpu: 0.15 * s, alloc: 0.08 * s },
    ),
  );
}
/** v1.43.0: carts are hashed through a canonical JSON round trip (marshal, unmarshal, sorted marshal). */
function canonicalJson(): Fr {
  return f(
    `${ACME}/cart.CanonicalJSON @canonical.go`,
    { cpu: 0.1, alloc: 0.1 },
    p(['encoding/json.Marshal @encode.go', ...jsonEncodeStruct], { cpu: 0.45, alloc: 0.5 }),
    p(
      ['encoding/json.Unmarshal @decode.go', 'encoding/json.(*decodeState).unmarshal @decode.go', 'encoding/json.(*decodeState).value @decode.go', 'encoding/json.(*decodeState).object @decode.go'],
      { cpu: 0.2, alloc: 0.2 },
      p(['encoding/json.(*decodeState).objectInterface @decode.go', 'encoding/json.(*decodeState).literalInterface @decode.go'], { cpu: 0.45, alloc: 0.6 }),
    ),
    p(
      ['encoding/json.Marshal @encode.go', 'encoding/json.(*encodeState).marshal @encode.go', 'encoding/json.(*encodeState).reflectValue @encode.go', 'encoding/json.mapEncoder.encode @encode.go'],
      { cpu: 0.3, alloc: 0.4 },
      p(['slices.SortFunc[...] @sort.go', 'slices.pdqsortCmpFunc[...] @zsortanyfunc.go'], { cpu: 0.6 }),
      f('encoding/json.(*reflectWithString).resolve @encode.go', { cpu: 0.4, alloc: 0.3 }),
    ),
  );
}
const lruGet = (cpu: number, lock: number): Fr =>
  f(`${LRU}.(*Cache[...]).Get @lru.go`, { cpu: cpu * 0.5 }, f(`${LRU}/simplelru.(*LRU[...]).Get @lru.go`, { cpu: cpu * 0.5 }), f('sync.(*RWMutex).Unlock @rwmutex.go', { lock }));
/** v1.43.0: (*Rule).Matches compiles its pattern on every call. */
function mustCompile(): Fr {
  return p(
    ['regexp.MustCompile @regexp.go', 'regexp.Compile @regexp.go', 'regexp.compile @regexp.go'],
    { cpu: 0.2, alloc: 0.2 },
    p(
      ['regexp/syntax.Parse @parse.go', 'regexp/syntax.parse @parse.go'],
      { cpu: 0.5, alloc: 0.3 },
      f('regexp/syntax.(*parser).push @parse.go', { cpu: 0.3, alloc: 0.25 }, f('regexp/syntax.(*parser).collapse @parse.go', { cpu: 0.25, alloc: 0.15 })),
      f('regexp/syntax.(*parser).parseClass @parse.go', { cpu: 0.45, alloc: 0.2 }),
    ),
    f('regexp/syntax.(*Regexp).Simplify @simplify.go', { cpu: 0.35, alloc: 0.25 }),
    p(['regexp/syntax.Compile @compile.go', 'regexp/syntax.(*compiler).compile @compile.go'], { cpu: 0.6, alloc: 0.2 }, f('regexp/syntax.(*compiler).inst @compile.go', { cpu: 0.35, alloc: 0.35 })),
    f(
      'regexp.compileOnePass @onepass.go',
      { cpu: 0.4 },
      f('regexp.onePassCopy @onepass.go', { cpu: 0.6, alloc: 0.4 }),
      f('regexp.makeOnePass @onepass.go', { cpu: 0.7, alloc: 0.2 }, f('regexp.makeOnePass.func1 @onepass.go', { cpu: 1.1, alloc: 0.2 })),
    ),
  );
}
function pricing(v2: boolean): Fr {
  return inSpan(
    'pricing',
    f(
      `${ACME}/pricing.(*Engine).Quote @engine.go`,
      { cpu: 0.2, alloc: 0.15 },
      f(
        `${ACME}/pricing.(*Engine).applyRules @rules.go`,
        { cpu: 0.15 },
        f(
          `${ACME}/pricing.(*Rule).Matches @rules.go`,
          { cpu: 0.1 },
          p(
            ['regexp.(*Regexp).MatchString @regexp.go', 'regexp.(*Regexp).doMatch @regexp.go', 'regexp.(*Regexp).doExecute @exec.go'],
            { cpu: 0.1 },
            f('regexp.(*Regexp).backtrack @backtrack.go', { cpu: 0.2 }, f('regexp.(*bitState).tryBacktrack @backtrack.go', { cpu: 1.0 }), f('regexp.(*bitState).reset @backtrack.go', { cpu: 0.1, alloc: 0.05 })),
          ),
          v2 && mustCompile(),
        ),
      ),
      f(
        `${ACME}/pricing.applyTaxes @tax.go`,
        { cpu: 0.1 },
        p(['github.com/shopspring/decimal.Decimal.Mul @decimal.go', 'math/big.(*Int).Mul @int.go', 'math/big.nat.mul @nat.go'], { cpu: 0.45, alloc: 0.2 }),
        p(
          ['github.com/shopspring/decimal.Decimal.Round @decimal.go', 'github.com/shopspring/decimal.Decimal.rescale @decimal.go', 'math/big.(*Int).QuoRem @int.go', 'math/big.nat.div @natdiv.go', 'math/big.nat.divBasic @natdiv.go'],
          { cpu: 0.6, alloc: 0.15 },
        ),
        f('github.com/shopspring/decimal.Decimal.Add @decimal.go', { cpu: 0.25, alloc: 0.1 }),
      ),
      f(`${ACME}/pricing.applyPromotions @promotions.go`, { cpu: 0.15 }, p(['sort.Slice @slice.go', 'sort.pdqsort_func @zsortfunc.go'], { cpu: 0.5, alloc: 0.05 }), f(`${ACME}/pricing.(*Promotion).Eligible @promotions.go`, { cpu: 0.6 })),
      f(`${ACME}/catalog.(*Cache).Price @cache.go`, { cpu: 0.15 }, lruGet(0.4, 60)),
    ),
  );
}
function payments(): Fr {
  return inSpan(
    'payments',
    f(
      `${ACME}/payments.(*Client).Authorize @client.go`,
      { cpu: 0.1 },
      jsonMarshal(0.4),
      p(
        [
          'net/http.(*Client).Do @client.go',
          'net/http.(*Client).do @client.go',
          'net/http.(*Client).send @client.go',
          'net/http.send @client.go',
          `${DD}/contrib/net/http.(*roundTripper).RoundTrip @roundtripper.go`,
          'net/http.(*Transport).RoundTrip @roundtrip.go',
          'net/http.(*Transport).roundTrip @transport.go',
        ],
        { cpu: 0.15, alloc: 0.1 },
        f('net/http.(*persistConn).roundTrip @transport.go', { cpu: 0.2, alloc: 0.1 }, gopark(6, 'runtime.selectgo @select.go')),
        p(['net/http.(*Transport).getConn @transport.go', 'net/http.(*Transport).queueForIdleConn @transport.go'], { cpu: 0.1 }),
      ),
      jsonDecode(0.3),
    ),
  );
}
function publish(): Fr {
  return inSpan(
    'kafka',
    f(
      `${ACME}/events.(*Publisher).OrderCreated @publisher.go`,
      { cpu: 0.05 },
      jsonMarshal(0.3),
      f(`${KGO}.(*Writer).WriteMessages @writer.go`, { cpu: 0.15, alloc: 0.1 }, f(`${KGO}.(*partitionWriter).writeMessages @writer.go`, { cpu: 0.1 }, f('sync.(*Mutex).Unlock @mutex.go', { lock: 30 })), gopark(2, 'runtime.selectgo @select.go')),
    ),
  );
}
/** One HTTP endpoint behind dd-trace-go's TraceAndServe and chi. */
function served(endpoint: string, mult: number, handler: Fr): Fr {
  return scaled(
    mult,
    on(
      endpoint,
      f(
        `${DD}/contrib/net/http.TraceAndServe @trace.go`,
        p([`${DD}/ddtrace/tracer.StartSpanFromContext @context.go`, `${DD}/ddtrace/tracer.(*tracer).StartSpan @tracer.go`], { cpu: 0.25, alloc: 0.12 }),
        p([`${DD}/ddtrace/tracer.(*span).Finish @span.go`, `${DD}/ddtrace/tracer.(*span).finish @span.go`, `${DD}/ddtrace/tracer.(*trace).finishedOne @spancontext.go`], { cpu: 0.18 }),
        p(
          ['github.com/go-chi/chi/v5.(*Mux).ServeHTTP @mux.go', 'github.com/go-chi/chi/v5.(*Mux).routeHTTP @mux.go'],
          f('github.com/go-chi/chi/v5.(*node).FindRoute @tree.go', { cpu: 0.12 }),
          f('net/http.HandlerFunc.ServeHTTP @server.go', handler),
        ),
      ),
    ),
  );
}
const cartsLoad = () => inSpan('db.cart', pgx('Query', 1, `${ACME}/store.(*Carts).Load @carts.go`));
function checkoutTree(v2: boolean): Part[] {
  const handlers = [
    served(
      'POST /api/checkout',
      1,
      f(
        `${ACME}/api.(*Handler).Checkout @checkout.go`,
        { cpu: 0.3, alloc: 0.2 },
        jsonDecode(1),
        cartsLoad(),
        pricing(v2),
        payments(),
        inSpan('db.order', pgx('Exec', 1, `${ACME}/store.(*Orders).Insert @orders.go`)),
        publish(),
        v2 && canonicalJson(),
        respond(1),
      ),
    ),
    served(
      'GET /api/cart/{id}',
      1.6,
      f(
        `${ACME}/api.(*Handler).GetCart @cart.go`,
        { cpu: 0.15 },
        f(`${ACME}/cart.(*Store).Get @store.go`, { cpu: 0.1 }, lruGet(0.3, 260), scaled(0.5, cartsLoad()), f(`${LRU}.(*Cache[...]).Add @lru.go`, { cpu: 0.1, alloc: 0.1, heap: 30 })),
        respond(1),
      ),
    ),
    served(
      'POST /api/cart/{id}/items',
      1.1,
      f(`${ACME}/api.(*Handler).AddItem @cart.go`, { cpu: 0.3, alloc: 0.2 }, jsonDecode(0.6), cartsLoad(), inSpan('db.update', pgx('Exec', 1, `${ACME}/store.(*Carts).Save @carts.go`)), v2 && canonicalJson(), respond(0.8)),
    ),
    served('GET /api/quote', 1.3, f(`${ACME}/api.(*Handler).Quote @quote.go`, { cpu: 0.2 }, pricing(v2), respond(0.6))),
  ];
  const gc = v2 ? 1.5 : 1;
  return [
    p(
      ['net/http.(*Server).Serve.gowrap3 @server.go', 'net/http.(*conn).serve @server.go'],
      { cpu: 0.2 },
      p(['net/http.newBufioReader @server.go', 'bufio.NewReaderSize @bufio.go'], { alloc: 0.2, heap: 8 }),
      p(['net/http.newBufioWriterSize @server.go', 'bufio.NewWriterSize @bufio.go'], { alloc: 0.1, heap: 4 }),
      p(
        ['net/http.(*conn).readRequest @server.go', 'net/http.readRequest @request.go'],
        { cpu: 0.2, alloc: 0.3 },
        p(
          [
            'net/textproto.(*Reader).ReadLine @reader.go',
            'net/textproto.(*Reader).readLineSlice @reader.go',
            'bufio.(*Reader).ReadLine @bufio.go',
            'bufio.(*Reader).ReadSlice @bufio.go',
            'bufio.(*Reader).fill @bufio.go',
            'net/http.(*connReader).Read @server.go',
          ],
          netRead(1.6, 180),
        ),
        f('net/textproto.(*Reader).ReadMIMEHeader @reader.go', { cpu: 0.9, alloc: 0.6 }),
      ),
      p(['net/http.(*response).finishRequest @server.go', 'bufio.(*Writer).Flush @bufio.go', 'net/http.checkConnErrorWriter.Write @server.go'], netWrite(1.6)),
      f('net/http.serverHandler.ServeHTTP @server.go', handlers),
    ),
    // HTTP/1.1 client connections to the payments API.
    p(
      ['net/http.(*Transport).dialConn.gowrap2 @transport.go', 'net/http.(*persistConn).readLoop @transport.go'],
      { cpu: 0.2, alloc: 0.1, heap: 4 },
      p(
        ['bufio.(*Reader).Peek @bufio.go', 'bufio.(*Reader).fill @bufio.go', 'net/http.(*persistConn).Read @transport.go', 'crypto/tls.(*Conn).Read @conn.go', 'crypto/tls.(*Conn).readRecord @conn.go', 'crypto/tls.(*Conn).readRecordOrCCS @conn.go'],
        { cpu: 0.15 },
        p(['crypto/tls.(*halfConn).decrypt @conn.go', 'crypto/aes.(*gcmAsm).Open @aes_gcm.go'], { cpu: 0.05 }, f('crypto/aes.gcmAesDec @gcm_amd64.s', { cpu: 0.35 })),
        p(['crypto/tls.(*Conn).readFromUntil @conn.go', 'bytes.(*Buffer).ReadFrom @buffer.go', 'crypto/tls.(*atLeastReader).Read @conn.go'], netRead(0.4, 12)),
      ),
    ),
    p(
      ['net/http.(*Transport).dialConn.gowrap3 @transport.go', 'net/http.(*persistConn).writeLoop @transport.go'],
      gopark(12, 'runtime.selectgo @select.go'),
      p(
        ['net/http.(*Request).write @request.go', 'bufio.(*Writer).Flush @bufio.go', 'net/http.persistConnWriter.Write @transport.go', 'crypto/tls.(*Conn).Write @conn.go', 'crypto/tls.(*Conn).writeRecordLocked @conn.go'],
        { cpu: 0.1, alloc: 0.05 },
        p(['crypto/tls.(*halfConn).encrypt @conn.go', 'crypto/aes.(*gcmAsm).Seal @aes_gcm.go'], { cpu: 0.05 }, f('crypto/aes.gcmAesEnc @gcm_amd64.s', { cpu: 0.3 })),
        f('crypto/tls.(*Conn).write @conn.go', netWrite(0.35)),
      ),
    ),
    // kafka-go flushes batches from its own goroutine.
    p(
      [`${KGO}.(*partitionWriter).awaitBatch.gowrap1 @writer.go`, `${KGO}.(*partitionWriter).writeBatch @writer.go`, `${KGO}.(*Writer).produce @writer.go`, `${KGO}.(*Client).Produce @produce.go`],
      { cpu: 0.1, alloc: 0.15 },
      f(`${KGO}.(*Transport).RoundTrip @transport.go`, { cpu: 0.15 }, netWrite(0.4)),
      p(
        [`${KGO}/protocol.(*RecordSet).WriteTo @record.go`, `${KGO}/compress/zstd.(*writer).Write @zstd.go`, 'github.com/klauspost/compress/zstd.(*Encoder).EncodeAll @encoder.go'],
        { cpu: 0.1, alloc: 0.2, heap: 6 },
        f('github.com/klauspost/compress/zstd.(*fastEncoder).Encode @enc_fast.go', { cpu: 1.2 }),
        f('github.com/klauspost/compress/zstd.(*blockEnc).encode @blockenc.go', { cpu: 0.4, alloc: 0.05 }),
      ),
    ),
    p(
      [`${ACME}/catalog.(*Cache).Start.gowrap1 @cache.go`, `${ACME}/catalog.(*Cache).refreshLoop @cache.go`],
      f(
        `${ACME}/catalog.(*Cache).refresh @cache.go`,
        { cpu: 0.1, alloc: 0.3, heap: 60 },
        p(['encoding/json.Unmarshal @decode.go', 'encoding/json.(*decodeState).unmarshal @decode.go', 'encoding/json.(*decodeState).value @decode.go', 'encoding/json.(*decodeState).array @decode.go'], { cpu: 0.5, alloc: 0.6 }),
      ),
      gopark(1, 'time.Sleep @/usr/local/go/src/runtime/time.go'),
    ),
    p(
      ['github.com/jackc/puddle/v2.(*Pool[...]).initResourceValue.func1 @pool.go', `${PGX}/pgxpool.NewWithConfig.func1 @pool.go`, `${PGX}.ConnectConfig @conn.go`, `${PGX}/pgconn.ConnectConfig @pgconn.go`, `${PGX}/pgconn.connect @pgconn.go`],
      { heap: 8 },
    ),
    f(`${PGX}/pgxpool.(*Pool).backgroundHealthCheck @pool.go`, gopark(1, 'runtime.selectgo @select.go')),
    f(
      `${DD}/ddtrace/tracer.(*tracer).worker @tracer.go`,
      gopark(1, 'runtime.selectgo @select.go'),
      p(
        [`${DD}/ddtrace/tracer.(*agentTraceWriter).add @writer.go`, `${DD}/ddtrace/tracer.(*payload).push @payload.go`, 'github.com/tinylib/msgp/msgp.Encode @write.go', `${DD}/ddtrace/tracer.spanList.EncodeMsg @span_msgp.go`, `${DD}/ddtrace/tracer.(*span).EncodeMsg @span_msgp.go`],
        { cpu: 0.6, alloc: 0.2, heap: 5 },
        f('github.com/tinylib/msgp/msgp.(*Writer).WriteString @write.go', { cpu: 0.4 }),
      ),
    ),
    p([`${DD}/ddtrace/tracer.(*agentTraceWriter).flush.func1 @writer.go`, `${DD}/ddtrace/tracer.(*httpTransport).send @transport.go`], { cpu: 0.1, alloc: 0.05 }, netWrite(0.2)),
    p(
      [`${DD}/profiler.(*profiler).collect @profiler.go`, `${DD}/profiler.(*profiler).runProfile @profile.go`],
      { cpu: 0.05 },
      f('runtime/pprof.(*profileBuilder).build @proto.go', { cpu: 0.3, alloc: 0.3, heap: 4 }),
      p(['compress/gzip.(*Writer).Write @gzip.go', 'compress/flate.(*compressor).write @deflate.go', 'compress/flate.(*compressor).deflate @deflate.go'], { cpu: 0.45, alloc: 0.05 }),
      f(`${DD}/profiler/internal/fastdelta.(*DeltaComputer).Delta @fd.go`, { cpu: 0.3, alloc: 0.1 }),
    ),
    f(
      'runtime.gcBgMarkWorker @mgc.go',
      gopark(8),
      p(
        ['runtime.systemstack @asm_amd64.s', 'runtime.gcBgMarkWorker.func2 @mgc.go', 'runtime.gcDrain @mgcmark.go'],
        { cpu: 0.4 * gc },
        f('runtime.scanobject @mgcmark.go', { cpu: 1.6 * gc }, f('runtime.findObject @mbitmap.go', { cpu: 0.4 * gc }), f('runtime.greyobject @mgcmark.go', { cpu: 0.3 * gc })),
        p(['runtime.markroot @mgcmark.go', 'runtime.scanstack @mgcmark.go', 'runtime.scanframeworker @mgcmark.go'], { cpu: 0.3 * gc }),
      ),
    ),
    p(['runtime.bgsweep @mgcsweep.go', 'runtime.sweepone @mgcsweep.go', 'runtime.(*sweepLocked).sweep @mgcsweep.go'], { cpu: 0.3 * gc }),
    p(
      ['runtime.bgscavenge @mgcscavenge.go', 'runtime.(*scavengerState).run @mgcscavenge.go', 'runtime.(*pageAlloc).scavenge @mgcscavenge.go', 'runtime.sysUnused @mem.go', 'runtime.sysUnusedOS @mem_linux.go', 'runtime.madvise @sys_linux_amd64.s'],
      { cpu: 0.15 },
    ),
    p(
      ['runtime.mcall @asm_amd64.s', 'runtime.park_m @proc.go', 'runtime.schedule @proc.go', 'runtime.findRunnable @proc.go'],
      { cpu: 0.3 },
      p(['runtime.netpoll @netpoll_epoll.go', 'runtime.epollwait @sys_linux_amd64.s'], { cpu: 1.2 }),
      p(['runtime.stealWork @proc.go', 'runtime.runqsteal @proc.go', 'runtime.runqgrab @proc.go'], { cpu: 0.6 }),
      p(['runtime.stopm @proc.go', 'runtime.mPark @proc.go', 'runtime.notesleep @lock_futex.go', 'runtime.futexsleep @os_linux.go', 'runtime.futex @sys_linux_amd64.s'], { cpu: 0.5 }),
    ),
    p(['runtime.mstart @asm_amd64.s', 'runtime.mstart0 @proc.go', 'runtime.mstart1 @proc.go', 'runtime.sysmon @proc.go', 'runtime.usleep @sys_linux_amd64.s'], { cpu: 0.3 }),
    p(
      ['runtime.main @proc.go', 'main.main @main.go'],
      { heap: 6 },
      p([`${ACME}/pricing.NewEngine @engine.go`, 'regexp.MustCompile @regexp.go'], { heap: 6 }),
      p(
        [
          'net/http.ListenAndServe @server.go',
          'net/http.(*Server).ListenAndServe @server.go',
          'net/http.(*Server).Serve @server.go',
          'net.(*TCPListener).Accept @tcpsock.go',
          'net.(*TCPListener).accept @tcpsock_posix.go',
          'net.(*netFD).accept @fd_unix.go',
          'internal/poll.(*FD).Accept @fd_unix.go',
        ],
        pollWait(1),
      ),
    ),
  ];
}

// ---------------------------------------------------------------- order-worker (Java)

const LC = 'org.springframework.kafka.listener.KafkaMessageListenerContainer$ListenerConsumer';
const KC = 'org.apache.kafka.clients';
const JX = 'com.fasterxml.jackson.databind';
const pool = ['java.lang.Thread.run', 'java.lang.Thread.runWith', 'java.util.concurrent.ThreadPoolExecutor$Worker.run', 'java.util.concurrent.ThreadPoolExecutor.runWorker'];
const park = ['java.util.concurrent.locks.LockSupport.park', 'jdk.internal.misc.Unsafe.park'];
const socketRead = ['java.net.Socket$SocketInputStream.read', 'sun.nio.ch.NioSocketImpl.read', 'sun.nio.ch.NioSocketImpl.implRead', 'sun.nio.ch.NioSocketImpl.timedRead', 'sun.nio.ch.NioSocketImpl.park', 'sun.nio.ch.Net.poll'];

const jacksonRead = (s: number): Fr =>
  p(
    [`${JX}.ObjectMapper.readValue`, `${JX}.ObjectMapper._readMapAndClose`, `${JX}.deser.DefaultDeserializationContext.readRootValue`, `${JX}.deser.BeanDeserializer.deserialize`, `${JX}.deser.BeanDeserializer.vanillaDeserialize`],
    { cpu: 0.3 * s, alloc: 0.3 * s },
    f(`${JX}.deser.impl.MethodProperty.deserializeAndSet`, { cpu: 0.3 * s, alloc: 0.2 * s }, f(`${JX}.deser.std.CollectionDeserializer.deserialize`, { cpu: 0.4 * s, alloc: 0.5 * s })),
    f('com.fasterxml.jackson.core.json.UTF8StreamJsonParser.nextToken', { cpu: 0.5 * s, alloc: 0.1 * s }),
  );
function orderListener(v2: boolean): Fr {
  const fraud = f(
    'com.acme.orders.fraud.FraudScorer.score',
    { cpu: 0.1 },
    f('com.acme.orders.fraud.FeatureExtractor.extract', { cpu: 0.2, alloc: 0.2 }, f('java.util.HashMap.put', { cpu: 0.1 }, f('java.util.HashMap.putVal', { cpu: 0.2, alloc: 0.35 })), f('java.lang.Double.valueOf', { cpu: 0.1, alloc: 0.2 })),
    f('com.acme.orders.fraud.GradientBoostedModel.predict', { cpu: 0.2 }, f('com.acme.orders.fraud.DecisionTree.evaluate', { cpu: 2.2 })),
  );
  // 3.15.0: every order is serialized into a synchronized, flushed audit log.
  const audit = f(
    'com.acme.orders.audit.AuditTrail.record',
    { cpu: 0.1, alloc: 0.1 },
    p(
      [`${JX}.ObjectMapper.writeValueAsString`, `${JX}.ObjectMapper._writeValueAndClose`, `${JX}.ser.DefaultSerializerProvider.serializeValue`, `${JX}.ser.BeanSerializer.serialize`, `${JX}.ser.std.BeanSerializerBase.serializeFields`],
      { cpu: 0.9, alloc: 1.1 },
      f('com.fasterxml.jackson.core.json.WriterBasedJsonGenerator.writeString', { cpu: 0.5, alloc: 0.4 }),
    ),
    p(
      ['java.util.concurrent.locks.ReentrantLock.lock', 'java.util.concurrent.locks.ReentrantLock$Sync.lock', 'java.util.concurrent.locks.AbstractQueuedSynchronizer.acquire'],
      { lock: 900 },
      p(park, { wall: 2.5 }),
    ),
    p(['java.io.BufferedOutputStream.flush', 'java.io.FileOutputStream.write', 'java.io.FileOutputStream.writeBytes'], { cpu: 0.3, wall: 0.6 }),
  );
  const inventory = f(
    'com.acme.orders.inventory.InventoryClient.reserve',
    { cpu: 0.05 },
    p(
      ['org.springframework.web.client.RestTemplate.postForObject', 'org.springframework.web.client.RestTemplate.execute', 'org.springframework.web.client.RestTemplate.doExecute'],
      { cpu: 0.05 },
      f('org.springframework.http.converter.json.AbstractJackson2HttpMessageConverter.writeInternal', { cpu: 0.2, alloc: 0.25 }),
      p(
        [
          'org.springframework.http.client.AbstractClientHttpRequest.execute',
          'org.springframework.http.client.HttpComponentsClientHttpRequest.executeInternal',
          'org.apache.hc.client5.http.impl.classic.CloseableHttpClient.execute',
          'org.apache.hc.client5.http.impl.classic.InternalHttpClient.doExecute',
          'org.apache.hc.client5.http.impl.classic.MainClientExec.execute',
          'org.apache.hc.client5.http.impl.classic.InternalExecRuntime.execute',
          'org.apache.hc.core5.http.impl.io.HttpRequestExecutor.execute',
        ],
        { cpu: 0.1, alloc: 0.1 },
        p(['org.apache.hc.core5.http.impl.io.DefaultBHttpClientConnection.receiveResponseHeader', 'org.apache.hc.core5.http.impl.io.SessionInputBufferImpl.fillBuffer', ...socketRead], { wall: 4.5 }),
      ),
      f('org.springframework.http.converter.json.AbstractJackson2HttpMessageConverter.readInternal', { cpu: 0.2, alloc: 0.3 }),
    ),
  );
  const insert = f(
    'com.acme.orders.repo.OrderEventRepository.insert',
    { cpu: 0.05 },
    p(
      ['org.springframework.jdbc.core.JdbcTemplate.update', 'org.springframework.jdbc.core.JdbcTemplate.execute'],
      { cpu: 0.05 },
      p(
        [
          'org.springframework.jdbc.datasource.DataSourceUtils.getConnection',
          'org.springframework.jdbc.datasource.DataSourceUtils.doGetConnection',
          'com.zaxxer.hikari.HikariDataSource.getConnection',
          'com.zaxxer.hikari.pool.HikariPool.getConnection',
          'com.zaxxer.hikari.util.ConcurrentBag.borrow',
        ],
        { cpu: 0.1, lock: 80, wall: 0.2 },
      ),
      p(
        [
          'com.zaxxer.hikari.pool.HikariProxyPreparedStatement.executeUpdate',
          'org.postgresql.jdbc.PgPreparedStatement.executeUpdate',
          'org.postgresql.jdbc.PgPreparedStatement.executeWithFlags',
          'org.postgresql.jdbc.PgStatement.executeInternal',
          'org.postgresql.core.v3.QueryExecutorImpl.execute',
        ],
        { cpu: 0.2, alloc: 0.15 },
        p(['org.postgresql.core.v3.QueryExecutorImpl.processResults', 'org.postgresql.core.PGStream.receiveChar', 'org.postgresql.core.VisibleBufferedInputStream.read', 'org.postgresql.core.VisibleBufferedInputStream.readMore', ...socketRead], { cpu: 0.05, wall: 1.2 }),
      ),
    ),
  );
  return on(
    'process orders.created',
    p(
      [
        'org.springframework.kafka.listener.adapter.RecordMessagingMessageListenerAdapter.onMessage',
        'org.springframework.kafka.listener.adapter.MessagingMessageListenerAdapter.invokeHandler',
        'org.springframework.kafka.listener.adapter.HandlerAdapter.invoke',
        'org.springframework.messaging.handler.invocation.InvocableHandlerMethod.invoke',
        'org.springframework.messaging.handler.invocation.InvocableHandlerMethod.doInvoke',
        'java.lang.reflect.Method.invoke',
        'jdk.internal.reflect.DirectMethodHandleAccessor.invoke',
        'com.acme.orders.listener.OrderCreatedListener.onOrderCreated',
      ],
      { cpu: 0.1 },
      jacksonRead(1),
      p(
        [
          'ch.qos.logback.classic.Logger.info',
          'ch.qos.logback.classic.Logger.filterAndLog_1',
          'ch.qos.logback.classic.Logger.buildLoggingEventAndAppend',
          'ch.qos.logback.classic.Logger.callAppenders',
          'ch.qos.logback.core.spi.AppenderAttachableImpl.appendLoopOnAppenders',
          'ch.qos.logback.core.UnsynchronizedAppenderBase.doAppend',
          'ch.qos.logback.core.OutputStreamAppender.subAppend',
        ],
        { cpu: 0.2, alloc: 0.25 },
        f('ch.qos.logback.core.encoder.LayoutWrappingEncoder.encode', { cpu: 0.25, alloc: 0.3 }),
        p(['java.util.concurrent.locks.ReentrantLock.lock', 'java.util.concurrent.locks.ReentrantLock$Sync.lock', 'java.util.concurrent.locks.AbstractQueuedSynchronizer.acquire', ...park], { lock: 120, wall: 0.3 }),
      ),
      inSpan('order.process', f('com.acme.orders.service.OrderProcessor.process', { cpu: 0.1 }, fraud, v2 && audit, inSpan('inventory', inventory), inSpan('db', insert))),
    ),
  );
}
function orderWorkerTree(v2: boolean): Part[] {
  const gc = v2 ? 1.4 : 1;
  return [
    p(
      [...pool, `${LC}.run`, `${LC}.pollAndInvoke`],
      { cpu: 0.2 },
      p(
        [`${LC}.pollConsumer`, `${KC}.consumer.KafkaConsumer.poll`, `${KC}.consumer.internals.LegacyKafkaConsumer.poll`, `${KC}.consumer.internals.LegacyKafkaConsumer.pollForFetches`],
        { cpu: 0.15 },
        p(
          [`${KC}.consumer.internals.ConsumerNetworkClient.poll`, `${KC}.NetworkClient.poll`, 'org.apache.kafka.common.network.Selector.poll'],
          { cpu: 0.1 },
          p(['org.apache.kafka.common.network.Selector.select', 'sun.nio.ch.SelectorImpl.select', 'sun.nio.ch.SelectorImpl.lockAndDoSelect', 'sun.nio.ch.EPollSelectorImpl.doSelect', 'sun.nio.ch.EPoll.wait'], { cpu: 0.1, idle: 4 }),
          p(
            [
              'org.apache.kafka.common.network.Selector.pollSelectionKeys',
              'org.apache.kafka.common.network.Selector.attemptRead',
              'org.apache.kafka.common.network.KafkaChannel.read',
              'org.apache.kafka.common.network.NetworkReceive.readFrom',
              'org.apache.kafka.common.network.PlaintextTransportLayer.read',
              'sun.nio.ch.SocketChannelImpl.read',
              'sun.nio.ch.IOUtil.read',
              'sun.nio.ch.SocketDispatcher.read0',
            ],
            { cpu: 0.35, alloc: 0.3 },
          ),
        ),
        p(
          [`${KC}.consumer.internals.Fetcher.collectFetch`, `${KC}.consumer.internals.FetchCollector.collectFetch`, `${KC}.consumer.internals.CompletedFetch.fetchRecords`, `${KC}.consumer.internals.CompletedFetch.nextFetchedRecord`],
          { cpu: 0.1, alloc: 0.1 },
          p(
            [
              'org.apache.kafka.common.record.DefaultRecordBatch$StreamRecordIterator.readNext',
              'com.github.luben.zstd.ZstdInputStreamNoFinalizer.read',
              'com.github.luben.zstd.ZstdInputStreamNoFinalizer.readInternal',
              'com.github.luben.zstd.ZstdInputStreamNoFinalizer.decompressStream',
              'ZSTD_decompressStream',
            ],
            { cpu: 0.8, alloc: 0.2 },
          ),
          p([`${KC}.consumer.internals.CompletedFetch.parseRecord`, 'org.apache.kafka.common.serialization.StringDeserializer.deserialize', 'java.lang.String.<init>'], { cpu: 0.2, alloc: 0.4 }),
        ),
      ),
      p([`${LC}.invokeIfHaveRecords`, `${LC}.invokeListener`, `${LC}.invokeRecordListener`, `${LC}.doInvokeWithRecords`, `${LC}.doInvokeRecordListener`, `${LC}.invokeOnMessage`, `${LC}.doInvokeOnMessage`], orderListener(v2)),
      p(
        [`${LC}.processCommits`, `${LC}.commitIfNecessary`, `${LC}.commitSync`, `${KC}.consumer.KafkaConsumer.commitSync`, `${KC}.consumer.internals.LegacyKafkaConsumer.commitSync`, `${KC}.consumer.internals.ConsumerCoordinator.commitOffsetsSync`],
        { cpu: 0.15, wall: 0.8 },
      ),
    ),
    p(['java.lang.Thread.run', 'java.lang.Thread.runWith', `${KC}.consumer.internals.AbstractCoordinator$HeartbeatThread.run`, 'java.lang.Object.wait', 'java.lang.Object.wait0'], { idle: 1 }),
    p(
      [
        ...pool,
        'java.util.concurrent.ThreadPoolExecutor.getTask',
        'java.util.concurrent.ScheduledThreadPoolExecutor$DelayedWorkQueue.take',
        'java.util.concurrent.locks.AbstractQueuedSynchronizer$ConditionObject.awaitNanos',
        'java.util.concurrent.locks.LockSupport.parkNanos',
        'jdk.internal.misc.Unsafe.park',
      ],
      { idle: 1 },
    ),
    p([...pool, 'java.util.concurrent.ThreadPoolExecutor.getTask', 'java.util.concurrent.LinkedBlockingQueue.take', 'java.util.concurrent.locks.AbstractQueuedSynchronizer$ConditionObject.await', ...park], { idle: 2 }),
    p(
      ['start_thread', 'thread_native_entry(Thread*)', 'Thread::call_run()'],
      p(['WorkerThread::run()', 'G1EvacuateRegionsTask::work(unsigned int)', 'G1ParEvacuateFollowersClosure::do_void()', 'G1ParScanThreadState::trim_queue_partially()'], { cpu: 1.4 * gc }),
      p(
        ['ConcurrentGCThread::run()', 'G1ConcurrentMarkThread::run_service()', 'G1ConcurrentMarkThread::concurrent_mark_cycle_do()', 'G1CMConcurrentMarkingTask::work(unsigned int)', 'G1CMTask::do_marking_step(double, bool, bool)'],
        { cpu: 0.8 * gc },
      ),
      p(
        ['JavaThread::run()', 'JavaThread::thread_main_inner()', 'CompileBroker::compiler_thread_loop()', 'CompileBroker::invoke_compiler_on_method(CompileTask*)', 'C2Compiler::compile_method(ciEnv*, ciMethod*, int, bool, DirectiveSet*)'],
        { cpu: 0.6 },
      ),
    ),
  ];
}

// ---------------------------------------------------------------- search (Python)

const thread = ['_bootstrap@threading.py', '_bootstrap_inner@threading.py', 'run@threading.py'];
const pyDumps = (cpu: number): Fr => p(['dumps@json/__init__.py', 'encode@json/encoder.py', 'iterencode@json/encoder.py'], { cpu, alloc: cpu * 0.7 });
/** 2.6.0 compiles the tokenizer patterns on every call (more patterns than re's cache holds). */
function tokenize(v2: boolean): Fr {
  return f(
    'tokenize@/app/search/query.py',
    { cpu: 0.15, alloc: 0.1 },
    p(
      ['compile@re/__init__.py', '_compile@re/__init__.py'],
      { cpu: v2 ? 0.3 : 0.1 },
      !v2 &&
        f(
          'compile@re/_compiler.py',
          { cpu: 0.1, alloc: 0.1 },
          p(['parse@re/_parser.py', '_parse_sub@re/_parser.py', '_parse@re/_parser.py'], { cpu: 0.6, alloc: 0.3 }),
          p(['_code@re/_compiler.py', '_compile@re/_compiler.py'], { cpu: 0.5, alloc: 0.2 }),
          f('_compile_info@re/_compiler.py', { cpu: 0.2 }),
        ),
    ),
    f('findall@re/__init__.py', { cpu: 0.3, alloc: 0.2 }),
  );
}
function opensearch(op: 'search' | 'get', wall: number): Fr {
  return inSpan(
    'opensearch',
    p(
      [`${op}@opensearchpy/client/__init__.py`, '_wrapped@opensearchpy/client/utils.py', 'perform_request@opensearchpy/transport.py'],
      { cpu: 0.15, alloc: 0.1 },
      p(
        ['perform_request@opensearchpy/connection/http_urllib3.py', 'urlopen@urllib3/connectionpool.py', '_make_request@urllib3/connectionpool.py'],
        { cpu: 0.2, alloc: 0.15 },
        p(['request@urllib3/connection.py', 'endheaders@http/client.py', '_send_output@http/client.py', 'send@http/client.py'], { cpu: 0.05, wall: 0.1 }),
        p(['getresponse@urllib3/connection.py', 'getresponse@http/client.py', 'begin@http/client.py', '_read_status@http/client.py', 'readinto@socket.py'], { wall }),
      ),
      p(['loads@opensearchpy/serializer.py', 'loads@json/__init__.py', 'decode@json/decoder.py', 'raw_decode@json/decoder.py'], { cpu: op === 'search' ? 0.5 : 0.2, alloc: op === 'search' ? 0.6 : 0.25 }),
    ),
  );
}
/** A Flask view behind gunicorn and the OpenTelemetry middleware. */
const view = (endpoint: string, mult: number, fn: Fr): Fr =>
  scaled(mult, on(endpoint, p(['_wrapped_app@opentelemetry/instrumentation/flask/__init__.py', 'wsgi_app@flask/app.py', 'full_dispatch_request@flask/app.py', 'dispatch_request@flask/app.py'], { cpu: 0.15, alloc: 0.1 }, fn)));
function searchTree(v2: boolean): Part[] {
  const render = (s: number) =>
    f('render@/app/search/serializers.py', v2 ? { cpu: 0.35 * s, alloc: 0.3 * s } : { cpu: 0.1 * s, alloc: 0.1 * s }, !v2 && pyDumps(0.9 * s), f('_asdict@/app/search/serializers.py', { cpu: 0.3 * s, alloc: 0.4 * s }));
  const views = [
    view(
      'GET /search',
      1,
      f(
        'search@/app/search/views.py',
        { cpu: 0.1 },
        f('parse_query@/app/search/query.py', { cpu: 0.1 }, tokenize(v2)),
        f('validate_query@/app/search/query.py', { cpu: 0.05, exc: 10 }),
        opensearch('search', 2.5),
        f('rank@/app/search/ranking.py', { cpu: 0.2 }, f('bm25@/app/search/ranking.py', { cpu: 1.2, alloc: 0.2 }), f('_score@/app/search/ranking.py', { cpu: 0.4 })),
        render(1),
      ),
    ),
    view(
      'GET /products/<int:product_id>',
      1.4,
      f('product@/app/search/views.py', { cpu: 0.1 }, opensearch('get', 1.2), render(0.5), p(['abort@flask/helpers.py', '__call__@werkzeug/exceptions.py'], { cpu: 0.05, exc: 25 })),
    ),
    // 2.7.0 tokenizes suggestions too.
    view('GET /suggest', 2, f('suggest@/app/search/views.py', { cpu: 0.1 }, f('prefix_lookup@/app/search/suggest.py', { cpu: 0.6, alloc: 0.2 }, f('_normalize@/app/search/suggest.py', { cpu: 0.3, alloc: 0.2 })), v2 && tokenize(v2))),
  ];
  return [
    p(
      [...thread, '_worker@concurrent/futures/thread.py'],
      p(['get@queue.py', 'wait@threading.py'], { idle: 4 }),
      p(
        ['run@concurrent/futures/thread.py', 'handle@gunicorn/workers/gthread.py'],
        { cpu: 0.2 },
        p(['__next__@gunicorn/http/parser.py', '__init__@gunicorn/http/message.py', 'parse@gunicorn/http/message.py'], { cpu: 0.3, alloc: 0.2 }, f('parse_headers@gunicorn/http/message.py', { cpu: 0.4, alloc: 0.3 })),
        f('handle_request@gunicorn/workers/gthread.py', { cpu: 0.2 }, p(['write@gunicorn/http/wsgi.py', 'write@gunicorn/util.py'], { cpu: 0.15, wall: 0.3 }), f('__call__@flask/app.py', views)),
      ),
    ),
    p(
      [
        '<module>@/usr/local/bin/gunicorn',
        'run@gunicorn/app/wsgiapp.py',
        'run@gunicorn/app/base.py',
        'run@gunicorn/arbiter.py',
        'manage_workers@gunicorn/arbiter.py',
        'spawn_workers@gunicorn/arbiter.py',
        'spawn_worker@gunicorn/arbiter.py',
        'init_process@gunicorn/workers/gthread.py',
        'init_process@gunicorn/workers/base.py',
        'run@gunicorn/workers/gthread.py',
      ],
      { cpu: 0.1 },
      p(['wait_for_and_dispatch_connection_event@gunicorn/workers/gthread.py', 'select@selectors.py'], { idle: 3 }),
    ),
    p(
      [...thread, 'worker@opentelemetry/sdk/trace/export/__init__.py'],
      p(['wait@threading.py'], { idle: 1 }),
      p(
        ['_export_batch@opentelemetry/sdk/trace/export/__init__.py', 'export@opentelemetry/exporter/otlp/proto/http/trace_exporter/__init__.py'],
        { cpu: 0.1 },
        p(['encode_spans@opentelemetry/exporter/otlp/proto/common/_internal/trace_encoder/__init__.py'], { cpu: 0.4, alloc: 0.3 }),
        p(['_export@opentelemetry/exporter/otlp/proto/http/trace_exporter/__init__.py', 'post@requests/sessions.py', 'request@requests/sessions.py', 'send@requests/sessions.py', 'send@requests/adapters.py', 'urlopen@urllib3/connectionpool.py'], { cpu: 0.1, wall: 0.4 }),
      ),
    ),
  ];
}

// ---------------------------------------------------------------- frontend (Node)

const NX = 'next/dist/server';
const REACT = 'next/dist/compiled/react-dom/cjs/react-dom-server.edge.production.min.js';
const CHUNKS = '/app/.next/server';
const upstream = (heap = 0): Fr =>
  inSpan('upstream', p([`fetch@${NX}/lib/patch-fetch.js`], { cpu: 0.1, alloc: 0.1 }, f('fetch@node:internal/deps/undici/undici', { cpu: 0.15, alloc: 0.1 }), heap > 0 && p([`set@${NX}/lib/incremental-cache/index.js`, 'set@next/dist/compiled/lru-cache/index.js'], { heap })));
const appRender = (heap: number, component: Part): Fr =>
  p(
    [`render@${NX}/base-server.js`, `renderToResponse@${NX}/base-server.js`, `renderToResponseWithComponents@${NX}/base-server.js`, `renderHTML@${NX}/next-server.js`, `renderToHTMLOrFlight@${NX}/app-render/app-render.js`],
    { cpu: 0.25, alloc: 0.3 },
    f(`createRequest@${REACT}`, { cpu: 0.05, heap }),
    p([`renderToReadableStream@${REACT}`, `performWork@${REACT}`, `renderNode@${REACT}`, `renderElement@${REACT}`, `renderWithHooks@${REACT}`], { cpu: 0.4, alloc: 0.3 }, component),
  );
const apiRoute = (name: string, cpu: number): Fr =>
  p(
    [`render@${NX}/base-server.js`, `renderToResponse@${NX}/base-server.js`, `renderToResponseWithComponents@${NX}/base-server.js`, `handle@${NX}/future/route-modules/app-route/module.js`, `POST@${CHUNKS}/app/api/${name}/route.js`],
    { cpu, alloc: cpu * 0.5 },
    upstream(),
  );
const page = (endpoint: string, mult: number, body: Fr): Fr =>
  scaled(mult, on(endpoint, p([`requestListener@${NX}/lib/start-server.js`, `requestHandlerImpl@${NX}/lib/router-server.js`, `handleRequest@${NX}/base-server.js`, `handleRequestImpl@${NX}/base-server.js`], { cpu: 0.3, alloc: 0.2 }, body)));
function frontendTree(v2: boolean): Part[] {
  const product = f(
    `ProductPage@${CHUNKS}/app/product/[id]/page.js`,
    { cpu: 0.4, alloc: 0.3 },
    f(`getProduct@${CHUNKS}/chunks/2154.js`, { cpu: 0.1 }, f('json@node:internal/deps/undici/undici', { cpu: 0.1, alloc: 0.2, heap: 16 }), upstream(32)),
    // 5.2.0 builds an Intl.NumberFormat per price; 5.3.0 caches it but renders a recommendations rail.
    f(`formatPrice@${CHUNKS}/chunks/2154.js`, { cpu: v2 ? 0.3 : 0.1 }, !v2 && f('NumberFormat', { cpu: 1.5, alloc: 0.4 })),
    v2 && f(`RecommendationsRail@${CHUNKS}/app/product/[id]/page.js`, { cpu: 0.6, alloc: 0.8, heap: 18 }, f(`ProductCard@${CHUNKS}/chunks/2154.js`, { cpu: 1.2, alloc: 1 })),
  );
  return [
    p(
      ['onStreamRead@node:internal/stream_base_commons', 'socketOnData@node:_http_server', 'parserOnHeadersComplete@node:_http_common'],
      { cpu: 0.2 },
      f('IncomingMessage@node:_http_incoming', { cpu: 0.05, heap: 6 }),
      p(
        ['parserOnIncoming@node:_http_server', 'emit@node:events'],
        { cpu: 0.1 },
        page('GET /product/[id]', 1.5, appRender(4, product)),
        page('GET /search', 1, appRender(3, f(`SearchResults@${CHUNKS}/app/search/page.js`, { cpu: 0.5, alloc: 0.4 }, f(`ResultCard@${CHUNKS}/chunks/2154.js`, { cpu: 2, alloc: 1.2 }), upstream()))),
        page('GET /cart', 0.5, appRender(1, f(`CartPage@${CHUNKS}/app/cart/page.js`, { cpu: 1.2, alloc: 0.6 }, upstream()))),
        page('POST /api/checkout', 0.2, apiRoute('checkout', 0.8)),
        page('POST /api/cart/items', 0.4, apiRoute('cart/items', 0.6)),
      ),
    ),
    p(['writeGeneric@node:internal/stream_base_commons', 'handleWriteReq@node:internal/stream_base_commons'], { cpu: 0.6 }),
    p(
      ['executeUserEntryPoint@node:internal/modules/run_main', 'Module._load@node:internal/modules/cjs/loader', 'Module.load@node:internal/modules/cjs/loader', 'Module._extensions..js@node:internal/modules/cjs/loader'],
      { heap: 20 },
      f('Module._compile@node:internal/modules/cjs/loader', { heap: 38 }),
    ),
    f('(garbage collector)', { cpu: v2 ? 2.4 : 1.9 }),
    f('(program)', { cpu: 1.1 }),
    f('(idle)', { idle: 1 }),
  ];
}

// ---------------------------------------------------------------- services

const ENV = 'prod';
const REGION = 'us-east-1';
const AZS = ['us-east-1a', 'us-east-1b', 'us-east-1c'];
/** Each generated trace stands for this many requests in the APM metrics (traces are sampled). */
const TRACE_WEIGHT = 20;

/** The minute the history ends and the live feed starts, and the first minute of the history (set by createProfilingSim). */
let nowMinute = 0;
let firstMinute = 0;
/** Generate traces whose spans the profile samples point to (code hotspots). */
let withTraces = true;

type Transport = 'datadog' | 'pyroscope' | 'pprof';
interface Host {
  name: string;
  az: string;
  /** When the host starts running the new version (a rolling deploy; on a minute, like its profiles). */
  deployAt: number;
  /** Traffic relative to its peers (load balancing is never perfectly even). */
  skew: number;
  /** Pyroscope's per-process session id. */
  session: string;
  /** Datadog's profile_seq: uploads so far. */
  seq: number;
  /** Extra profile tags (Kubernetes pod, cluster, namespace …). */
  tags: Record<string, string>;
}
interface Service {
  name: string;
  /** The simulated program it runs: runtime, profiler and code. */
  model: SimModel;
  runtime: Runtime;
  transport: Transport;
  versions: [string, string];
  hosts: Host[];
  /** Threads the wall-clock profiler sees; idle stacks get the time nothing else used (0: no idle time). */
  threads: number;
  models: [Model, Model];
  style: LabelStyle;
  shares: Shares;
}

/** A rolling deploy that started `minutesAgo` minutes ago (inside the history), one host every 3-4 minutes. */
function rollout(minutesAgo: number, names: string[]): Host[] {
  let at = nowMinute - Math.min(minutesAgo, Math.floor(0.85 * HOURS * 60)) * MIN;
  return names.map((name, i) => {
    const subnet = Number(name.split('-')[3]) || i + 1;
    const host: Host = { name, az: AZS[(subnet - 1) % AZS.length]!, deployAt: Math.round(at / MIN) * MIN, skew: 0.85 + 0.3 * rand(), session: hex(16), seq: 0, tags: {} };
    at += (180 + Math.floor(rand() * 60)) * 1000;
    return host;
  });
}

export type SimModel = 'checkout' | 'order-worker' | 'search' | 'frontend';
/** A simulated program: its runtime and profiler, default versions and hosts, and its two code versions. */
interface ModelSpec {
  runtime: Runtime;
  transport: Transport;
  versions: [string, string];
  hosts: () => Host[];
  threads: number;
  models: () => [Model, Model];
  style: LabelStyle;
  shares: Shares;
}
const MODELS: Record<SimModel, ModelSpec> = {
  checkout: {
    runtime: 'go',
    transport: 'datadog',
    versions: ['v1.42.0', 'v1.43.0'],
    hosts: () => rollout(40, ['ip-10-0-1-23', 'ip-10-0-2-41', 'ip-10-0-3-17']),
    threads: 0,
    models: () => calibrate('go', checkoutTree, 30_000, 1536),
    style: 'dd',
    shares: { '': { cpu: 0.55 }, pricing: { cpu: 0.92 }, 'db.cart': { cpu: 0.22 }, 'db.order': { cpu: 0.22 }, 'db.update': { cpu: 0.22 }, payments: { cpu: 0.05 }, kafka: { cpu: 0.45 } },
  },
  'order-worker': {
    runtime: 'java',
    transport: 'pprof',
    versions: ['3.14.1', '3.15.0'],
    hosts: () => rollout(125, ['ip-10-0-4-12', 'ip-10-0-5-88']),
    threads: 6,
    models: () => calibrate('java', orderWorkerTree, 48_000, 3072),
    style: 'dd',
    shares: { '': { cpu: 0.6, wall: 1 }, 'order.process': { cpu: 0.7, wall: 1 }, inventory: { cpu: 0.04, wall: 1 }, db: { cpu: 0.18, wall: 1 } },
  },
  search: {
    runtime: 'python',
    transport: 'pyroscope',
    versions: ['2.6.0', '2.7.0'],
    hosts: () => rollout(175, ['ip-10-0-6-31', 'ip-10-0-7-54']),
    threads: 6,
    models: () => calibrate('python', searchTree, 21_000, 400),
    style: 'pyro',
    shares: { '': { cpu: 0.75 }, opensearch: { cpu: 0.08 } },
  },
  frontend: {
    runtime: 'node',
    transport: 'pprof',
    versions: ['5.2.0', '5.3.0'],
    hosts: () => rollout(85, ['ip-10-0-8-9', 'ip-10-0-9-77']),
    threads: 1,
    models: () => calibrate('node', frontendTree, 27_000, 0),
    style: 'dd',
    shares: { '': { cpu: 0.6, wall: 0.6 }, upstream: { cpu: 0.03, wall: 0.03 } },
  },
};

let services: Service[] = [];
// The trace journeys need all four (see createProfilingSim).
let checkout!: Service;
let orderWorker!: Service;
let search!: Service;
let frontend!: Service;

/** Traffic follows a slow wave (4-hour period), with a little noise per host and minute. */
const wave = (t: number) => 1 + 0.2 * Math.sin((2 * Math.PI * t) / (240 * MIN));
const loadOf = (h: Host, t: number) => Math.max(0.3, wave(t) * h.skew * (1 + 0.05 * gauss()));
/** The host a request lands on. */
function instanceOf(s: Service): Host {
  let x = rand() * s.hosts.reduce((sum, h) => sum + h.skew, 0);
  for (const h of s.hosts) {
    x -= h.skew;
    if (x <= 0) return h;
  }
  return s.hosts[s.hosts.length - 1]!;
}

// ---------------------------------------------------------------- traces

/** A span being built: a cursor over its time line. */
interface Open {
  span: SpanInput;
  service: Service;
  host: Host;
  /** The service runs its new version. */
  v2: boolean;
  /** The service's entry span (local root). */
  rootId: string;
  endpoint: string;
  /** Segment key: which profile stacks the span's self time samples (see `Segment`). */
  key: string;
  start: number;
  /** Where the span's next piece of work starts (µs). */
  at: number;
  /** Time spent in child spans of the same service (µs). */
  nested: number;
  parent: Open | null;
}
interface TraceSegment extends Segment {
  service: string;
  host: string;
}

const SDK_LANGUAGE: Record<Runtime, string> = { go: 'go', java: 'java', python: 'python', node: 'nodejs' };
const resourceCache = new Map<string, Record<string, unknown>>();
function resourceOf(s: Service, h: Host, version: string): Record<string, unknown> {
  const key = `${s.name}|${h.name}|${version}`;
  let r = resourceCache.get(key);
  if (!r) {
    r = {
      'service.name': s.name,
      'service.version': version,
      'deployment.environment.name': ENV,
      'host.name': h.name,
      'cloud.provider': 'aws',
      'cloud.region': REGION,
      'cloud.availability_zone': h.az,
      'telemetry.sdk.language': SDK_LANGUAGE[s.runtime],
    };
    resourceCache.set(key, r);
  }
  return r;
}

const between = (lo: number, hi: number) => lo + rand() * (hi - lo);
/** Network time between two services (ms). */
const net = () => between(0.3, 1.2);
/** The span works on its own for `ms` milliseconds. */
function work(o: Open, ms: number): void {
  o.at += Math.round(ms * 1000);
}

class Trace {
  readonly id = hex(32);
  readonly spans: SpanInput[] = [];
  readonly segments: TraceSegment[] = [];

  /** The span a service starts its part of the trace with (server or consumer). */
  entry(s: Service, h: Host, parent: Open | null, kind: SpanKind, resource: string, attributes: Record<string, unknown>, startUs: number): Open {
    const v2 = startUs / 1000 >= h.deployAt;
    const span = this.add(s, h, s.versions[v2 ? 1 : 0], parent?.span.spanId ?? null, kind, resource, resource, attributes, startUs);
    return { span, service: s, host: h, v2, rootId: span.spanId, endpoint: resource, key: '', start: startUs, at: startUs, nested: 0, parent: null };
  }

  child(o: Open, kind: SpanKind, name: string, resource: string, key: string, attributes: Record<string, unknown>): Open {
    const span = this.add(o.service, o.host, o.span.version ?? '', o.span.spanId, kind, name, resource, attributes, o.at);
    return { span, service: o.service, host: o.host, v2: o.v2, rootId: o.rootId, endpoint: o.endpoint, key, start: o.at, at: o.at, nested: 0, parent: o };
  }

  end(o: Open, error?: string): void {
    const dur = Math.max(1, o.at - o.start);
    o.span.durationUs = dur;
    if (error) {
      o.span.status = 'error';
      o.span.statusMessage = error;
    }
    this.segments.push({ traceId: this.id, rootId: o.rootId, spanId: o.span.spanId, key: o.key, endpoint: o.endpoint, ms: Math.max(0, dur - o.nested) / 1000, service: o.service.name, host: o.host.name });
    if (o.parent) {
      o.parent.at = Math.max(o.parent.at, o.start + dur);
      o.parent.nested += dur;
    }
  }

  private add(s: Service, h: Host, version: string, parentSpanId: string | null, kind: SpanKind, name: string, resource: string, attributes: Record<string, unknown>, startUs: number): SpanInput {
    const span: SpanInput = {
      traceId: this.id,
      spanId: hex(16),
      parentSpanId,
      service: s.name,
      name,
      resource,
      kind,
      startUs: Math.round(startUs),
      durationUs: 0,
      status: 'unset',
      statusMessage: null,
      env: ENV,
      host: h.name,
      version,
      attributes,
      resourceAttributes: resourceOf(s, h, version),
      events: [],
      links: [],
    };
    this.spans.push(span);
    return span;
  }
}

/** A span without children that works for `ms`. */
function leaf(tr: Trace, o: Open, kind: SpanKind, name: string, resource: string, key: string, attributes: Record<string, unknown>, ms: number, error?: string): void {
  const c = tr.child(o, kind, name, resource, key, attributes);
  work(c, ms);
  tr.end(c, error);
}
function sql(tr: Trace, o: Open, key: string, statement: string, ms: number): void {
  const op = statement.split(' ')[0]!;
  const table = /(?:FROM|INTO|UPDATE)\s+(\w+)/.exec(statement)?.[1] ?? '';
  const attributes = { 'db.system': 'postgresql', 'db.name': 'shop', 'db.operation': op, 'db.sql.table': table, 'db.statement': statement, 'server.address': 'shop-db.internal', 'server.port': 5432 };
  leaf(tr, o, 'client', `${op} shop.${table}`, statement, key, attributes, ms);
}
function opensearchCall(tr: Trace, o: Open, op: 'search' | 'get', ms: number): void {
  const attributes = { 'db.system': 'opensearch', 'db.name': 'products', 'db.operation': op, 'server.address': 'search-cluster.internal', 'server.port': 9200 };
  leaf(tr, o, 'client', `${op} products`, op === 'search' ? 'POST /products/_search' : 'GET /products/_doc/?', 'opensearch', attributes, ms);
}
/** A call to a system that sends no traces (payment provider, inventory API). */
function external(tr: Trace, o: Open, key: string, method: string, url: string, ms: number, status = 200): number {
  const u = new URL(url);
  const attributes = { 'http.request.method': method, 'url.full': url, 'server.address': u.hostname, 'http.response.status_code': status };
  leaf(tr, o, 'client', method, `${method} ${u.pathname}`, key, attributes, ms, status >= 400 ? `${status} from ${u.hostname}` : undefined);
  return status;
}
/** An HTTP call to another traced service: a client span here, a server span there. */
function http(tr: Trace, from: Open, method: string, target: Service, route: string, path: string, serve: (srv: Open) => number): number {
  const client = tr.child(from, 'client', method, `${method} ${route}`, 'upstream', {
    'http.request.method': method,
    'url.full': `http://${target.name}.internal${path}`,
    'server.address': `${target.name}.internal`,
    'peer.service': target.name,
  });
  work(client, net());
  const [urlPath, query] = path.split('?');
  const srv = tr.entry(target, instanceOf(target), client, 'server', `${method} ${route}`, { 'http.request.method': method, 'http.route': route, 'url.path': urlPath, ...(query ? { 'url.query': query } : {}), 'url.scheme': 'http' }, client.at);
  const status = serve(srv);
  srv.span.attributes['http.response.status_code'] = status;
  tr.end(srv, status >= 500 ? `HTTP ${status}` : undefined);
  client.at = srv.at;
  work(client, net());
  client.span.attributes['http.response.status_code'] = status;
  tr.end(client, status >= 400 ? `HTTP ${status}` : undefined);
  return status;
}
/** A page or API request from a browser to the Next.js frontend. */
function browser(tr: Trace, method: string, route: string, path: string, startUs: number): Open {
  const [urlPath, query] = path.split('?');
  return tr.entry(frontend, instanceOf(frontend), null, 'server', `${method} ${route}`, { 'http.request.method': method, 'http.route': route, 'url.path': urlPath, ...(query ? { 'url.query': query } : {}), 'url.scheme': 'https' }, startUs);
}
function respondWith(tr: Trace, root: Open, status: number): void {
  root.span.attributes['http.response.status_code'] = status;
  tr.end(root, status >= 500 ? `HTTP ${status}` : undefined);
}

const PRODUCTS = Array.from({ length: 400 }, (_, i) => 1000 + i * 7);
const TERMS = ['running shoes', 'rain jacket', 'espresso machine', 'usb-c cable', 'yoga mat', 'standing desk', 'headphones', 'cast iron pan', 'backpack', 'desk lamp'];
const CART_SELECT = 'SELECT id, items, currency FROM carts WHERE id = $1';

/** Checkout: frontend → checkout (cart, pricing, payment, order, event) → order-worker via Kafka. */
function checkoutJourney(tr: Trace, startUs: number): void {
  const root = browser(tr, 'POST', '/api/checkout', '/api/checkout', startUs);
  work(root, between(2, 5));
  // A holder rather than a `let`: TypeScript doesn't see assignments made inside the callback.
  const published: { span: Open | null } = { span: null };
  const status = http(tr, root, 'POST', checkout, '/api/checkout', '/api/checkout', (srv) => {
    work(srv, between(1, 3));
    sql(tr, srv, 'db.cart', CART_SELECT, between(2, 6));
    leaf(tr, srv, 'internal', 'pricing.quote', 'pricing.quote', 'pricing', { 'code.function': 'Quote', 'code.namespace': 'pricing.(*Engine)' }, srv.v2 ? between(90, 200) : between(15, 35));
    if (external(tr, srv, 'payments', 'POST', 'https://api.acmepay.com/v1/authorizations', between(80, 180), chance(0.03) ? 502 : 201) >= 500) {
      work(srv, between(0.5, 1.5));
      return 502;
    }
    sql(tr, srv, 'db.order', 'INSERT INTO orders (id, cart_id, total, currency, status) VALUES ($1, $2, $3, $4, $5)', between(3, 8));
    const pub = tr.child(srv, 'producer', 'orders.created publish', 'orders.created', 'kafka', { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders.created', 'messaging.operation': 'publish' });
    work(pub, between(2, 6));
    tr.end(pub);
    published.span = pub;
    if (srv.v2) work(srv, between(6, 12));
    work(srv, between(1, 3));
    return 201;
  });
  work(root, between(1, 3));
  respondWith(tr, root, status);

  const pub = published.span;
  if (!pub) return;
  const consumer = tr.entry(
    orderWorker,
    instanceOf(orderWorker),
    pub,
    'consumer',
    'process orders.created',
    { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders.created', 'messaging.operation': 'process', 'messaging.kafka.consumer.group': 'order-worker' },
    pub.start + pub.span.durationUs + Math.round(between(5, 40) * 1000),
  );
  work(consumer, between(1, 3));
  const proc = tr.child(consumer, 'internal', 'OrderProcessor.process', 'OrderProcessor.process', 'order.process', { 'code.function': 'process', 'code.namespace': 'com.acme.orders.service.OrderProcessor' });
  work(proc, consumer.v2 ? between(14, 26) : between(6, 12));
  external(tr, proc, 'inventory', 'POST', 'http://inventory.internal/v1/reservations', between(15, 45));
  sql(tr, proc, 'db', 'INSERT INTO order_events (order_id, type, payload) VALUES ($1, $2, $3)', between(2, 5));
  work(proc, between(0.5, 1.5));
  tr.end(proc);
  work(consumer, between(0.5, 1.5));
  tr.end(consumer);
}
/** Product page: frontend → search (product document) → checkout (price quote). */
function productJourney(tr: Trace, startUs: number): void {
  const id = pick(PRODUCTS);
  const root = browser(tr, 'GET', '/product/[id]', `/product/${id}`, startUs);
  work(root, between(1, 3));
  const found = http(tr, root, 'GET', search, '/products/<int:product_id>', `/products/${id}`, (srv) => {
    work(srv, between(1, 3));
    opensearchCall(tr, srv, 'get', between(3, 12));
    if (chance(0.05)) {
      work(srv, between(0.5, 1.5));
      return 404;
    }
    work(srv, srv.v2 ? between(2, 5) : between(4, 9));
    return 200;
  });
  if (found === 200) {
    http(tr, root, 'GET', checkout, '/api/quote', `/api/quote?product=${id}`, (srv) => {
      work(srv, between(0.5, 1.5));
      leaf(tr, srv, 'internal', 'pricing.quote', 'pricing.quote', 'pricing', { 'code.function': 'Quote', 'code.namespace': 'pricing.(*Engine)' }, srv.v2 ? between(40, 90) : between(8, 16));
      work(srv, between(0.5, 1.5));
      return 200;
    });
  }
  work(root, root.v2 ? between(35, 70) : between(25, 55));
  respondWith(tr, root, found === 200 ? 200 : 404);
}
/** Search page: frontend → search (query, OpenSearch, ranking). */
function searchJourney(tr: Trace, startUs: number): void {
  const q = encodeURIComponent(pick(TERMS));
  const root = browser(tr, 'GET', '/search', `/search?q=${q}`, startUs);
  work(root, between(1, 2));
  http(tr, root, 'GET', search, '/search', `/search?q=${q}`, (srv) => {
    work(srv, srv.v2 ? between(3, 8) : between(8, 18));
    opensearchCall(tr, srv, 'search', between(15, 45));
    work(srv, srv.v2 ? between(6, 12) : between(10, 22));
    return 200;
  });
  work(root, root.v2 ? between(20, 40) : between(15, 35));
  respondWith(tr, root, 200);
}
/** Cart page: frontend → checkout (LRU cache, sometimes the database). */
function cartJourney(tr: Trace, startUs: number): void {
  const root = browser(tr, 'GET', '/cart', '/cart', startUs);
  work(root, between(1, 2));
  http(tr, root, 'GET', checkout, '/api/cart/{id}', `/api/cart/c_${hex(12)}`, (srv) => {
    work(srv, between(0.3, 1));
    if (chance(0.5)) sql(tr, srv, 'db.cart', CART_SELECT, between(2, 6));
    work(srv, between(0.5, 1.5));
    return 200;
  });
  work(root, between(8, 20));
  respondWith(tr, root, 200);
}
/** Add to cart: frontend API route → checkout (load, save). */
function addItemJourney(tr: Trace, startUs: number): void {
  const root = browser(tr, 'POST', '/api/cart/items', '/api/cart/items', startUs);
  work(root, between(1, 2));
  const status = http(tr, root, 'POST', checkout, '/api/cart/{id}/items', `/api/cart/c_${hex(12)}/items`, (srv) => {
    work(srv, between(1, 2));
    sql(tr, srv, 'db.cart', CART_SELECT, between(2, 6));
    sql(tr, srv, 'db.update', 'UPDATE carts SET items = $2, updated_at = now() WHERE id = $1', between(2, 6));
    work(srv, srv.v2 ? between(5, 10) : between(1, 3));
    return 200;
  });
  work(root, between(1, 3));
  respondWith(tr, root, status);
}

/** Traced requests per minute (at the wave's mean) for each journey. */
const JOURNEYS: Array<[number, (tr: Trace, startUs: number) => void]> = [
  [2, checkoutJourney],
  [2, productJourney],
  [2, searchJourney],
  [1, cartJourney],
  [1, addItemJourney],
];

// ---------------------------------------------------------------- uploads

/** One minute of one host: the model its version runs, what it sampled, and which spans ran. */
interface HostMinute {
  service: Service;
  host: Host;
  t: number;
  version: string;
  model: Model;
  sim: Sim;
  att: Attribution;
  segments: TraceSegment[];
}
interface Upload {
  path: string;
  headers: Record<string, string>;
  /** Datadog profilers send the key in DD-API-KEY, the others as a bearer token. */
  auth: 'dd' | 'bearer';
  body: Buffer;
}
interface Decoded {
  upload: DecodedUpload;
  meta: ProfileMeta;
}
/** One HTTP request of a profiler: live minutes send it, history decodes it the way the intake does. */
interface Payload {
  request(): Upload;
  decode(): Decoded[];
}

const pprofDecode = (gz: Buffer, opts: PprofConvertOptions): DecodedUpload => pprofToUpload(decodePprof(gunzipSync(gz)), opts);
const minuteMeta = (hm: HostMinute, runtime: string, source: string, tags: Record<string, string>, sizeBytes: number): ProfileMeta => ({
  service: hm.service.name,
  env: ENV,
  version: hm.version,
  host: hm.host.name,
  runtime,
  tags,
  source,
  startMs: hm.t,
  durationMs: MIN,
  sizeBytes,
});

const DD_GO_VERSION = 'v1.62.0';
/** dd-trace-go: an event part plus one pprof per profile type (POST /profiling/v1/input via the Agent). */
function datadogGo(hm: HostMinute): Payload[] {
  const { model: m, sim, att, t, host: h } = hm;
  const files: Array<[string, PprofExport, ProfileHint]> = [
    [
      'cpu.pprof',
      pprofOf(m, [{ type: 'samples', unit: 'count', values: sim.cpu, group: 'cpu', div: PERIOD }, { type: 'cpu', unit: 'nanoseconds', values: sim.cpu, group: 'cpu' }], att, 'dd', t, { type: 'cpu', unit: 'nanoseconds', value: PERIOD }),
      null,
    ],
    [
      'delta-heap.pprof',
      pprofOf(
        m,
        [
          { type: 'alloc_objects', unit: 'count', values: sim.allocObjects },
          { type: 'alloc_space', unit: 'bytes', values: sim.allocSpace },
          { type: 'inuse_objects', unit: 'count', values: sim.inuseObjects },
          { type: 'inuse_space', unit: 'bytes', values: sim.inuseSpace },
        ],
        null,
        'dd',
        t,
        { type: 'space', unit: 'bytes', value: 512 * 1024 },
      ),
      null,
    ],
    ['delta-mutex.pprof', pprofOf(m, [{ type: 'contentions', unit: 'count', values: sim.lockCount }, { type: 'delay', unit: 'nanoseconds', values: sim.lockTime }], null, 'dd', t, { type: 'contentions', unit: 'count', value: 1 }), 'mutex'],
    ['goroutines.pprof', pprofOf(m, [{ type: 'goroutine', unit: 'count', values: sim.gor }], null, 'dd', t, { type: 'goroutine', unit: 'count', value: 1 }), null],
  ];
  const encoded = files.map(([name, x, hint]) => ({ name, gz: encodePprof(x), hint }));
  const profilerTags: Record<string, string> = {
    service: hm.service.name,
    version: hm.version,
    runtime: 'go',
    language: 'go',
    profiler_version: DD_GO_VERSION,
    runtime_version: 'go1.22.4',
    runtime_os: 'linux',
    runtime_arch: 'amd64',
    region: REGION,
    az: h.az,
    ...h.tags,
    profile_seq: String(h.seq++),
  };
  const endpointCounts: Record<string, number> = {};
  for (const s of hm.segments) if (!s.key) endpointCounts[s.endpoint] = (endpointCounts[s.endpoint] ?? 0) + TRACE_WEIGHT;
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  return [
    {
      request() {
        const event: Json = {
          attachments: [...encoded.map((e) => e.name), 'metrics.json'],
          tags_profiler: Object.entries(profilerTags)
            .map(([k, v]) => `${k}:${v}`)
            .join(','),
          start: new Date(t).toISOString(),
          end: new Date(t + MIN).toISOString(),
          family: 'go',
          version: '4',
          endpoint_counts: endpointCounts,
        };
        const metrics = [
          ['go_alloc_bytes_per_sec', Math.round(sum(sim.allocSpace) / 60)],
          ['go_goroutines', sum(sim.gor)],
          ['go_gcs_per_sec', 0.4],
        ];
        const { body, contentType } = multipart([
          { name: 'event', filename: 'event.json', type: 'application/json', data: JSON.stringify(event) },
          ...encoded.map((e) => ({ name: e.name, filename: e.name, type: 'application/octet-stream', data: e.gz })),
          { name: 'metrics.json', filename: 'metrics.json', type: 'application/json', data: JSON.stringify(metrics) },
        ]);
        return {
          path: '/profiling/v1/input',
          auth: 'dd',
          headers: { 'content-type': contentType, 'x-datadog-additional-tags': `host:${h.name},default_env:${ENV}`, 'dd-evp-origin': 'dd-trace-go', 'dd-evp-origin-version': DD_GO_VERSION },
          body,
        };
      },
      decode() {
        // As the intake does: service, env, version and host become dimensions, the rest tags.
        const { service: _s, version: _v, profile_seq: _q, ...tags } = profilerTags;
        const uploadId = randomUUID();
        return encoded.map((e) => ({ upload: pprofDecode(e.gz, { hint: e.hint }), meta: { ...minuteMeta(hm, 'go', 'datadog', tags, e.gz.length), uploadId } }));
      },
    },
  ];
}

/** A gzipped pprof for POST /v1/profiles (Datadog's Java and Node.js profilers write these labels too). */
function nativePprof(hm: HostMinute, runtime: string, x: PprofExport): Payload {
  const gz = encodePprof(x);
  const tags = { region: REGION, az: hm.host.az, ...hm.host.tags };
  return {
    request() {
      const q = new URLSearchParams({
        service: hm.service.name,
        env: ENV,
        version: hm.version,
        host: hm.host.name,
        runtime,
        start: String(hm.t),
        duration: String(MIN),
        tags: Object.entries(tags)
          .map(([k, v]) => `${k}:${v}`)
          .join(','),
      });
      return { path: `/v1/profiles?${q}`, auth: 'bearer', headers: { 'content-type': 'application/octet-stream' }, body: gz };
    },
    decode: () => [{ upload: pprofDecode(gz, { hint: null }), meta: minuteMeta(hm, normalizeRuntime(runtime), 'pprof', tags, gz.length) }],
  };
}
function javaWorker(hm: HostMinute): Payload[] {
  const { model: m, sim, att, t } = hm;
  const cols: Column[] = [
    { type: 'cpu-time', unit: 'nanoseconds', values: sim.cpu, group: 'cpu' },
    { type: 'wall-time', unit: 'nanoseconds', values: sim.wall, group: 'wall' },
    { type: 'alloc-samples', unit: 'count', values: sim.allocObjects },
    { type: 'alloc-size', unit: 'bytes', values: sim.allocSpace },
    { type: 'lock-acquire', unit: 'count', values: sim.lockCount },
    { type: 'lock-acquire-wait', unit: 'nanoseconds', values: sim.lockTime },
  ];
  return [nativePprof(hm, 'java', pprofOf(m, cols, att, 'dd', t, { type: 'wall', unit: 'nanoseconds', value: PERIOD }))];
}
function nodeFrontend(hm: HostMinute): Payload[] {
  const { model: m, sim, att, t } = hm;
  const wall: Column[] = [
    { type: 'sample', unit: 'count', values: sim.wall, group: 'wall', div: PERIOD },
    { type: 'wall', unit: 'nanoseconds', values: sim.wall, group: 'wall' },
    { type: 'cpu', unit: 'nanoseconds', values: sim.cpu, group: 'cpu' },
  ];
  const heap: Column[] = [
    { type: 'objects', unit: 'count', values: sim.inuseObjects },
    { type: 'space', unit: 'bytes', values: sim.inuseSpace },
  ];
  return [
    nativePprof(hm, 'nodejs', pprofOf(m, wall, att, 'dd', t, { type: 'wall', unit: 'nanoseconds', value: PERIOD })),
    nativePprof(hm, 'nodejs', pprofOf(m, heap, null, 'dd', t, { type: 'space', unit: 'bytes', value: 512 * 1024 })),
  ];
}

/** pyroscope-io (py-spy): cpu as a multipart pprof with span labels, other types as folded stacks. */
function pyroscopePython(hm: HostMinute): Payload[] {
  const { model: m, sim, att, t, host: h } = hm;
  const extra = Object.entries(h.tags)
    .map(([k, v]) => `,${k}=${v}`)
    .join('');
  const labels = `env=${ENV},version=${hm.version},host=${h.name},region=${REGION},az=${h.az}${extra},__session_id__=${h.session}`;
  const query = (suffix: string, extra: Record<string, string> = {}) =>
    new URLSearchParams({ name: `${hm.service.name}.${suffix}{${labels}}`, from: String(t / 1000), until: String((t + MIN) / 1000), spyName: 'pyspy', sampleRate: '100', ...extra });
  const tags = { region: REGION, az: h.az, ...h.tags };
  const out: Payload[] = [];

  const gz = encodePprof(pprofOf(m, [{ type: 'samples', unit: 'count', values: sim.cpu, group: 'cpu', div: PERIOD }], att, 'pyro', t, { type: 'cpu', unit: 'nanoseconds', value: PERIOD }));
  const config = JSON.stringify({ samples: { units: 'samples', 'display-name': 'cpu' } });
  out.push({
    request() {
      const { body, contentType } = multipart([
        { name: 'profile', filename: 'profile.pprof', type: 'application/octet-stream', data: gz },
        { name: 'sample_type_config', filename: 'sample_type_config.json', type: 'application/json', data: config },
      ]);
      return { path: `/ingest?${query('cpu', { format: 'pprof' })}`, auth: 'bearer', headers: { 'content-type': contentType }, body };
    },
    decode: () => [{ upload: pprofDecode(gz, { hint: null, onlyTypes: new Set(['samples']) }), meta: minuteMeta(hm, 'python', 'pyroscope', tags, gz.length) }],
  });

  const folded: Array<[string, string]> = [
    ['wall', foldedOf(m, sim.wall, PERIOD)],
    ['alloc_space', foldedOf(m, sim.allocSpace)],
    ['exceptions', foldedOf(m, sim.exc)],
  ];
  for (const [suffix, text] of folded) {
    if (!text) continue;
    out.push({
      request: () => ({ path: `/ingest?${query(suffix)}`, auth: 'bearer', headers: { 'content-type': 'binary/octet-stream' }, body: Buffer.from(text) }),
      decode() {
        const { type, unit } = PYROSCOPE_SUFFIXES[suffix]!;
        const time = type === 'cpu' || type === 'wall';
        const upload = parseFolded(text, { type, unit, scale: time ? PERIOD : 1 });
        if (time) upload.profiles[0]!.period = PERIOD;
        return [{ upload, meta: minuteMeta(hm, 'python', 'pyroscope', tags, Buffer.byteLength(text)) }];
      },
    });
  }
  return out;
}

const PAYLOADS: Record<SimModel, (hm: HostMinute) => Payload[]> = { checkout: datadogGo, 'order-worker': javaWorker, search: pyroscopePython, frontend: nodeFrontend };

/** Everything one minute produces: its traces, and each host's profiler uploads. */
function minuteOf(t: number): { spans: SpanInput[]; traces: number; payloads: Payload[]; labelled: Array<{ service: string; traceId: string; spanId: string; samples: number }> } {
  const traces: Trace[] = [];
  if (withTraces) {
    for (const [rate, journey] of JOURNEYS) {
      const n = poisson(rate * wave(t));
      for (let i = 0; i < n; i++) {
        const tr = new Trace();
        journey(tr, (t + rand() * 58_000) * 1000);
        traces.push(tr);
      }
    }
  }
  const byHost = new Map<string, TraceSegment[]>();
  for (const tr of traces) {
    for (const seg of tr.segments) {
      const key = `${seg.service}|${seg.host}`;
      const list = byHost.get(key);
      if (list) list.push(seg);
      else byHost.set(key, [seg]);
    }
  }
  const payloads: Payload[] = [];
  const labelled: Array<{ service: string; traceId: string; spanId: string; samples: number }> = [];
  for (const s of services) {
    for (const h of s.hosts) {
      const v2 = t >= h.deployAt;
      const model = s.models[v2 ? 1 : 0];
      const segments = byHost.get(`${s.name}|${h.name}`) ?? [];
      const sim = simulate(model, loadOf(h, t), s.threads);
      const att = attribute(model, sim, segments, s.shares, s.style);
      for (const [key, samples] of att.samples) {
        const [traceId, spanId] = key.split('/') as [string, string];
        labelled.push({ service: s.name, traceId, spanId, samples });
      }
      payloads.push(...PAYLOADS[s.model]({ service: s, host: h, t, version: s.versions[v2 ? 1 : 0], model, sim, att, segments }));
    }
  }
  return { spans: traces.flatMap((tr) => tr.spans), traces: traces.length, payloads, labelled };
}

// ---------------------------------------------------------------- the simulator

export interface SimHostOption {
  name: string;
  az: string;
  /** When the host starts running the second version (Infinity: never). */
  deployAt: number;
  /** Extra profile tags (Kubernetes pod, cluster, namespace …). */
  tags?: Record<string, string>;
}
export interface SimServiceOption {
  /** The simulated program. */
  model: SimModel;
  /** Service name (default: the program's). */
  name?: string;
  /** The two versions (default: the program's). */
  versions?: [string, string];
  /** Its hosts (default: the program's, with a rolling deploy inside the history). */
  hosts?: SimHostOption[];
}
export interface ProfilingSimOptions {
  /** Hours of history before `now` (1-24). */
  hours: number;
  /** Seed of the generator, so runs are comparable (default 42). */
  seed?: number;
  /** End of the history and start of the live feed (default: now). */
  now?: number;
  /** Generate the traces the profile samples point to (code hotspots). Needs all four programs. Default true. */
  traces?: boolean;
  /** The programs to run (default: all four with their own names, versions and hosts). */
  services?: SimServiceOption[];
}
/** An upload as the profiler would POST it, without its credentials. */
export interface SimRequest {
  /** Path and query, e.g. `/v1/profiles?service=…`. */
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}
/** POSTs an upload to Opsvorn and resolves with the response status and body. */
export type SimPost = (req: SimRequest) => Promise<{ status: number; body: string }>;
export interface SimStats {
  uploads: number;
  profiles: number;
  traces: number;
  ms: number;
}
export interface SimExample {
  traceId: string;
  spanId: string;
  samples: number;
}
export interface ProfilingSim {
  /** Hours of history. */
  readonly hours: number;
  /** The simulated services: name, runtime and host count. */
  readonly services: ReadonlyArray<{ name: string; runtime: string; hosts: number }>;
  readonly stats: SimStats;
  /**
   * Writes the history straight to the profile store (decoded as the intake decodes it), with its
   * traces, then rolls it up. `progress` is called at every 10 % with the elapsed time.
   */
  seedHistory(ctx: Ctx, progress?: (pct: number, ms: number) => void): Promise<SimStats>;
  /**
   * Uploads each finished minute through the HTTP intake, a few seconds after it ends (as profilers
   * do), from the end of the history until stop(). Traces are written to `ctx`.
   */
  startLive(opts: { ctx: Ctx; token: string; post: SimPost; warn?: (message: string) => void }): void;
  stop(): void;
  /** Per service: runtime and transport, versions and rollout, CPU and memory per version, notable functions. */
  describe(): string[];
  /** Per service, the entry span with the most profile samples in the last 30 minutes of history. */
  examples(): Map<string, SimExample>;
}

const DEFAULT_MODELS: SimModel[] = ['checkout', 'order-worker', 'search', 'frontend'];
let created = false;

/** The simulated fleet. Its state is module-level: one per process. */
export function createProfilingSim(opts: ProfilingSimOptions): ProfilingSim {
  if (created) throw new Error('createProfilingSim: only one simulator per process');
  created = true;
  HOURS = Math.min(24, Math.max(1, Math.round(opts.hours)));
  rngState = (opts.seed ?? 42) >>> 0 || 42;
  nowMinute = Math.floor((opts.now ?? Date.now()) / MIN) * MIN;
  firstMinute = nowMinute - HOURS * 60 * MIN;
  withTraces = opts.traces ?? true;

  const chosen: SimServiceOption[] = opts.services ?? DEFAULT_MODELS.map((model) => ({ model }));
  const names = new Set<string>();
  services = chosen.map((o) => {
    const spec = MODELS[o.model];
    if (!spec) throw new Error(`createProfilingSim: unknown program "${String(o.model)}"`);
    const name = o.name ?? o.model;
    if (names.has(name)) throw new Error(`createProfilingSim: service "${name}" twice`);
    names.add(name);
    // Hosts first, then the models: the order the generator has always drawn its numbers in.
    const hosts = o.hosts
      ? o.hosts.map((h): Host => ({
          name: h.name,
          az: h.az,
          deployAt: Number.isFinite(h.deployAt) ? Math.round(h.deployAt / MIN) * MIN : Infinity,
          skew: 0.85 + 0.3 * rand(),
          session: hex(16),
          seq: 0,
          tags: { ...h.tags },
        }))
      : spec.hosts();
    if (!hosts.length) throw new Error(`createProfilingSim: service "${name}" has no hosts`);
    return { name, model: o.model, runtime: spec.runtime, transport: spec.transport, versions: o.versions ?? spec.versions, hosts, threads: spec.threads, models: spec.models(), style: spec.style, shares: spec.shares };
  });
  const byModel = (m: SimModel) => services.find((s) => s.model === m);
  if (withTraces) {
    const missing = DEFAULT_MODELS.filter((m) => !byModel(m));
    if (missing.length) throw new Error(`createProfilingSim: traces need all four programs (missing ${missing.join(', ')})`);
    [checkout, orderWorker, search, frontend] = DEFAULT_MODELS.map((m) => byModel(m)!) as [Service, Service, Service, Service];
  }

  const stats: SimStats = { uploads: 0, profiles: 0, traces: 0, ms: 0 };
  const examples = new Map<string, SimExample>();
  const noteExamples = (labelled: ReturnType<typeof minuteOf>['labelled']) => {
    for (const l of labelled) {
      const best = examples.get(l.service);
      if (!best || l.samples > best.samples) examples.set(l.service, { traceId: l.traceId, spanId: l.spanId, samples: l.samples });
    }
  };

  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function seedHistory(ctx: Ctx, progress?: (pct: number, ms: number) => void): Promise<SimStats> {
    const began = Date.now();
    const minutes = (nowMinute - firstMinute) / MIN;
    let pending: SpanInput[] = [];
    const flush = async () => {
      if (!pending.length) return;
      await writeSpans(ctx, pending, { weight: TRACE_WEIGHT });
      pending = [];
    };
    let shown = 0;
    for (let i = 0; i < minutes && !stopped; i++) {
      const t = firstMinute + i * MIN;
      const m = minuteOf(t);
      stats.traces += m.traces;
      // Examples come from the last half hour, inside the UI's default time range.
      if (t >= nowMinute - 30 * MIN) noteExamples(m.labelled);
      pending.push(...m.spans);
      if (pending.length >= 2000) await flush();
      for (const p of m.payloads) {
        for (const d of p.decode()) {
          const r = await writeProfiles(ctx, d.upload, d.meta);
          stats.profiles += r.profiles.length;
        }
        stats.uploads++;
      }
      const pct = Math.floor(((i + 1) * 10) / minutes) * 10;
      if (pct > shown && pct < 100) {
        shown = pct;
        progress?.(pct, Date.now() - began);
      }
    }
    await flush();
    for (let i = 0; i < 100 && !stopped; i++) if ((await rollupProfiles(ctx)).profiles === 0) break;
    stats.ms = Date.now() - began;
    return stats;
  }

  function startLive(o: { ctx: Ctx; token: string; post: SimPost; warn?: (message: string) => void }): void {
    if (timer || stopped) return;
    const warn = o.warn ?? ((m: string) => console.warn(m));
    const send = async (p: Payload) => {
      const u = p.request();
      const headers = { ...u.headers, ...(u.auth === 'dd' ? { 'dd-api-key': o.token } : { authorization: `Bearer ${o.token}` }) };
      const res = await o.post({ path: u.path, headers, body: u.body });
      const route = u.path.split('?')[0];
      if (res.status >= 300) {
        warn(`  ! POST ${route} -> ${res.status} ${res.body.slice(0, 200)}`);
        return;
      }
      let warnings: unknown;
      try {
        warnings = (JSON.parse(res.body) as { warnings?: unknown }).warnings;
      } catch {
        // Pyroscope answers with an empty body.
      }
      if (Array.isArray(warnings) && warnings.length) warn(`  ! POST ${route}: ${warnings.join('; ').slice(0, 300)}`);
    };
    let next = nowMinute;
    let ticking = false;
    const tick = async () => {
      if (ticking || stopped) return;
      ticking = true;
      try {
        const now = Date.now();
        if (now - next > 6 * MIN) next = Math.floor(now / MIN) * MIN - MIN; // the machine slept: skip ahead
        while (!stopped && Date.now() >= next + MIN + 1500) {
          const t = next;
          next += MIN;
          try {
            const m = minuteOf(t);
            if (m.spans.length) await writeSpans(o.ctx, m.spans, { weight: TRACE_WEIGHT });
            for (const p of m.payloads) await send(p);
          } catch (err) {
            if (!stopped) warn(`  ! profiles for ${new Date(t).toTimeString().slice(0, 5)}: ${errorMessage(err)}`);
          }
        }
      } finally {
        ticking = false;
      }
    };
    timer = setInterval(() => void tick(), 5000);
    timer.unref?.();
  }

  function describe(): string[] {
    const hhmm = (ms: number) => new Date(ms).toTimeString().slice(0, 5);
    const cores = (ms: number) => (ms / MIN).toFixed(2);
    const lines: string[] = [];
    for (const s of services) {
      const [a, b] = s.models;
      const ta = totals(a);
      const tb = totals(b);
      const deploys = s.hosts.map((h) => h.deployAt).filter((d) => d <= nowMinute);
      lines.push(`  ${s.name.padEnd(13)} ${s.runtime.padEnd(7)} ${TRANSPORTS[s.transport]}`);
      if (!deploys.length) {
        lines.push(`  ${''.padEnd(21)} ${s.versions[0]} on ${s.hosts.length} hosts, no deploy`);
        continue;
      }
      lines.push(`  ${''.padEnd(21)} ${s.versions[0]} → ${s.versions[1]}, rolled out ${hhmm(Math.min(...deploys))}-${hhmm(Math.max(...deploys))} on ${deploys.length} of ${s.hosts.length} hosts`);
      // Node only reports the live heap; the other runtimes report allocations.
      const memory =
        s.runtime === 'node' ? `heap ${Math.round(ta.heap)} → ${Math.round(tb.heap)} MB` : `alloc ${(ta.alloc / 60).toFixed(1)} → ${(tb.alloc / 60).toFixed(1)} MB/s`;
      lines.push(`  ${''.padEnd(21)} CPU ${cores(ta.cpu)} → ${cores(tb.cpu)} cores per host · ${memory}`);
      const fa = cpuByFunction(a);
      const fb = cpuByFunction(b);
      const added = onlyIn(fb, fa);
      const gone = onlyIn(fa, fb);
      if (added) lines.push(`  ${''.padEnd(21)} new in ${s.versions[1]}: ${added[0]} (+${cores(added[1])} cores)`);
      if (gone) lines.push(`  ${''.padEnd(21)} gone in ${s.versions[1]}: ${gone[0]} (−${cores(gone[1])} cores)`);
    }
    return lines;
  }

  return {
    hours: HOURS,
    services: services.map((s) => ({ name: s.name, runtime: s.runtime, hosts: s.hosts.length })),
    stats,
    seedHistory,
    startLive,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
    describe,
    examples: () => new Map(examples),
  };
}

const TRANSPORTS: Record<Transport, string> = {
  datadog: 'Datadog profiler  POST /profiling/v1/input',
  pyroscope: 'Pyroscope         POST /ingest',
  pprof: 'pprof             POST /v1/profiles',
};
/** Inclusive CPU (ms per minute at load 1) per function. */
function cpuByFunction(m: Model): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of m.stacks) {
    if (!s.cpu) continue;
    const seen = new Set<string>();
    for (const fr of s.frames) {
      const file = fr.file.split('/').pop() ?? '';
      const key = m.runtime === 'python' || m.runtime === 'node' ? (file ? `${fr.name} (${file})` : fr.name) : fr.name;
      if (seen.has(key)) continue;
      seen.add(key);
      out.set(key, (out.get(key) ?? 0) + s.cpu);
    }
  }
  return out;
}
/** The function with the most CPU among those only one version has. */
function onlyIn(a: Map<string, number>, b: Map<string, number>): [string, number] | null {
  let best: [string, number] | null = null;
  for (const [k, v] of a) if (!b.has(k) && (!best || v > best[1])) best = [k, v];
  return best;
}
