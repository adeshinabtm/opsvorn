// The Datadog RUM intake format, as sent by the Datadog mobile SDKs (iOS, Android, React Native,
// Flutter, Kotlin Multiplatform, Unity) and the browser SDK: NDJSON events whose durations are in
// nanoseconds. Events are mapped to the Opsvorn RUM wire format (so sessions, views, actions,
// resources and errors show up in RUM) and to the mobile facts the mobile tables keep: sessions,
// screens and their vitals, app starts and crashes.
import type { BinaryImage, CrashKind, MobilePlatform } from '../../shared/mobile';
import type { RumDevice } from '../../shared/rum';
import { decimalIdToHex, normalizeSpanId, normalizeTraceId, parseTagList } from '../intake/common';
import { normalizeArch } from './native';

const DAY_MS = 86_400_000;
export const DD_MAX_EVENTS = 5000;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const str = (v: unknown, max = 500): string | null => {
  if (typeof v === 'string') {
    const s = v.trim();
    return s ? s.slice(0, max) : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};
const numOf = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** Nanoseconds (Datadog durations) to milliseconds, within a day. */
export function nsToMs(v: unknown): number | undefined {
  const n = numOf(v);
  if (n === null || n < 0) return undefined;
  return Math.min(DAY_MS, n / 1e6);
}

export interface DdPayload {
  events: Obj[];
  invalid: number;
  errors: string[];
}

/** NDJSON (one event per line, the SDK format) or a JSON array of events. */
export function parseDdRumPayload(buf: Buffer, maxEvents = DD_MAX_EVENTS): DdPayload {
  const out: DdPayload = { events: [], invalid: 0, errors: [] };
  const fail = (msg: string) => {
    out.invalid++;
    if (out.errors.length < 5 && !out.errors.includes(msg)) out.errors.push(msg);
  };
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const trimmed = text.trimStart();
  let items: unknown[];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      items = Array.isArray(parsed) ? parsed : [];
    } catch {
      fail('Invalid JSON array');
      return out;
    }
  } else {
    items = [];
    for (const line of text.split('\n')) {
      const l = line.trim();
      if (!l) continue;
      try {
        items.push(JSON.parse(l));
      } catch {
        items.push(undefined);
      }
    }
  }
  for (const item of items) {
    if (!isObj(item)) {
      fail('Each line must be a JSON object');
      continue;
    }
    if (out.events.length >= maxEvents) {
      fail(`At most ${maxEvents} events per request`);
      continue;
    }
    out.events.push(item);
  }
  return out;
}

// ---------------------------------------------------------------------------- normalized events

export interface DdEvent {
  raw: Obj;
  type: string;
  /** Epoch milliseconds. */
  ts: number;
  applicationId: string | null;
  sessionId: string;
  /** user | synthetics | ci_test */
  sessionType: string;
  /** android | ios | browser | flutter | react-native | kotlin-multiplatform | unity | roku */
  source: string;
  service: string | null;
  env: string | null;
  version: string | null;
  build: string | null;
  /** Android build id (matches the uploaded R8 mapping). */
  buildId: string | null;
  os: string | null;
  osVersion: string | null;
  deviceType: string | null;
  deviceModel: string | null;
  deviceBrand: string | null;
  arch: string | null;
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  viewId: string;
  viewName: string | null;
  viewUrl: string;
  viewReferrer: string | null;
  context: Obj | null;
}

export interface DdDefaults {
  /** `ddsource` query parameter. */
  source?: string | null;
  /** `ddtags` query parameter (service, version, env, sdk_version…). */
  tags?: string | null;
}

const SYNTHETIC_SESSIONS = new Set(['synthetics', 'ci_test']);

export function isSyntheticEvent(e: DdEvent): boolean {
  return SYNTHETIC_SESSIONS.has(e.sessionType);
}

/** Validates the common fields of one event; returns an error message for unusable events. */
export function normalizeDdEvent(raw: Obj, defaults: DdDefaults = {}): DdEvent | string {
  const type = str(raw.type, 40);
  if (!type) return 'missing "type"';
  const ts = numOf(raw.date);
  if (ts === null || ts <= 0) return `${type}: missing "date"`;
  const session = obj(raw.session);
  const sessionId = str(session.id, 64);
  if (!sessionId || !ID_RE.test(sessionId)) return `${type}: missing or invalid "session.id"`;
  const tags = parseTagList(str(defaults.tags, 2000) ?? '');
  const own = typeof raw.ddtags === 'string' ? parseTagList(raw.ddtags) : {};
  const tag = (k: string) => str(own[k], 200) ?? str(tags[k], 200);
  const os = obj(raw.os);
  const device = obj(raw.device);
  const usr = obj(raw.usr);
  const view = obj(raw.view);
  const app = obj(raw.application);
  const viewId = str(view.id, 64);
  const ctx = isObj(raw.context) && Object.keys(raw.context).length ? raw.context : null;
  return {
    raw,
    type,
    ts: Math.round(ts),
    applicationId: str(app.id, 100)?.toLowerCase() ?? null,
    sessionId,
    sessionType: str(session.type, 20) ?? (isObj(raw.synthetics) ? 'synthetics' : isObj(raw.ci_test) ? 'ci_test' : 'user'),
    source: (str(raw.source, 40) ?? str(defaults.source, 40) ?? 'browser').toLowerCase(),
    service: str(raw.service, 100) ?? tag('service'),
    env: str(raw.env, 100) ?? tag('env'),
    version: str(raw.version, 100) ?? tag('version'),
    build: str(raw.build_version, 100) ?? tag('build_version'),
    buildId: str(raw.build_id, 100),
    os: str(os.name, 50),
    osVersion: str(os.version, 50),
    deviceType: str(device.type, 30),
    deviceModel: str(device.model, 100) ?? str(device.name, 100),
    deviceBrand: str(device.brand, 100),
    arch: normalizeArch(str(device.architecture, 32)),
    userId: str(usr.id, 200) ?? str(usr.anonymous_id, 200),
    userName: str(usr.name, 200),
    userEmail: str(usr.email, 200),
    viewId: viewId && ID_RE.test(viewId) ? viewId : sessionId,
    viewName: str(view.name, 200),
    viewUrl: str(view.url, 2000) ?? str(view.name, 2000) ?? 'unknown',
    viewReferrer: str(view.referrer, 2000),
    context: ctx,
  };
}

// ---------------------------------------------------------------------------- platform and client

const PLATFORMS: Record<string, MobilePlatform> = {
  ios: 'ios',
  android: 'android',
  'react-native': 'react-native',
  flutter: 'flutter',
  'kotlin-multiplatform': 'kmp',
  kmp: 'kmp',
  unity: 'unity',
  roku: 'other',
};

/** The mobile platform of a Datadog `source`; null for browser traffic. */
export function mobilePlatformOf(source: string | null | undefined): MobilePlatform | null {
  const s = (source ?? '').toLowerCase();
  if (!s || s === 'browser') return null;
  return PLATFORMS[s] ?? 'other';
}

const CLIENT_LABELS: Record<MobilePlatform, string> = {
  ios: 'iOS app',
  android: 'Android app',
  'react-native': 'React Native',
  flutter: 'Flutter',
  kmp: 'Kotlin Multiplatform',
  unity: 'Unity',
  other: 'Mobile app',
};

export interface ClientInfo {
  browser: string;
  browserVersion: string | null;
  os: string;
  osVersion: string | null;
  device: RumDevice;
}

function rumDevice(type: string | null): RumDevice {
  switch ((type ?? '').toLowerCase()) {
    case 'mobile':
      return 'mobile';
    case 'tablet':
      return 'tablet';
    case 'desktop':
      return 'desktop';
    case 'bot':
      return 'bot';
    default:
      return 'other';
  }
}

/** What RUM shows instead of a browser for app sessions (the SDK's user agent is not a browser). */
export function clientInfo(e: DdEvent, platform: MobilePlatform): ClientInfo {
  return {
    browser: CLIENT_LABELS[platform],
    browserVersion: null,
    os: e.os ?? (platform === 'ios' ? 'iOS' : platform === 'android' ? 'Android' : 'Other'),
    osVersion: e.osVersion,
    device: e.deviceType ? rumDevice(e.deviceType) : 'mobile',
  };
}

// ---------------------------------------------------------------------------- wire mapping

function loadingType(v: unknown): 'initial_load' | 'route_change' | undefined {
  const s = str(v, 40);
  if (!s) return undefined;
  if (s === 'initial_load' || s.endsWith('_display')) return 'initial_load';
  if (s === 'route_change' || s.endsWith('_redisplay')) return 'route_change';
  return undefined;
}

const ERROR_SOURCES: Record<string, 'source' | 'network' | 'console' | 'custom'> = {
  source: 'source',
  network: 'network',
  console: 'console',
  logger: 'console',
  agent: 'source',
  webview: 'source',
  custom: 'custom',
  report: 'custom',
};

const RESOURCE_KINDS: Record<string, string> = {
  document: 'document',
  xhr: 'xhr',
  fetch: 'fetch',
  native: 'fetch',
  beacon: 'other',
  css: 'css',
  js: 'script',
  image: 'image',
  font: 'font',
  media: 'media',
  other: 'other',
};

/** A Datadog trace id: decimal (64-bit, older SDKs) or hex (128-bit). */
export function ddTraceId(v: unknown): string | undefined {
  const s = str(v, 64);
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return decimalIdToHex(s, 32) ?? undefined;
  return normalizeTraceId(s) ?? undefined;
}

export function ddSpanId(v: unknown): string | undefined {
  const s = str(v, 64);
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return decimalIdToHex(s, 16) ?? undefined;
  return normalizeSpanId(s) ?? undefined;
}

function frustrations(v: unknown): Array<'rage_click' | 'error_click'> | undefined {
  const list = Array.isArray(obj(v).type) ? (obj(v).type as unknown[]) : [];
  const out = new Set<'rage_click' | 'error_click'>();
  for (const t of list) {
    if (t === 'rage_click' || t === 'rage_tap') out.add('rage_click');
    else if (t === 'error_click' || t === 'error_tap') out.add('error_click');
  }
  return out.size ? [...out] : undefined;
}

/** The Opsvorn RUM wire event for a Datadog event; null for events RUM does not keep (vitals, telemetry…). */
export function toWireEvent(e: DdEvent): Obj | null {
  const base = {
    ts: e.ts,
    session_id: e.sessionId,
    view_id: e.viewId,
    view: { url: e.viewUrl, ...(e.viewName ? { name: e.viewName } : {}), ...(e.viewReferrer ? { referrer: e.viewReferrer } : {}) },
  };
  const r = e.raw;
  switch (e.type) {
    case 'view': {
      const v = obj(r.view);
      const cls = numOf(v.cumulative_layout_shift);
      return {
        type: 'view',
        ...base,
        loading_type: loadingType(v.loading_type),
        active: typeof v.is_active === 'boolean' ? v.is_active : undefined,
        time_spent: nsToMs(v.time_spent),
        loading_time: nsToMs(v.loading_time),
        lcp: nsToMs(v.largest_contentful_paint),
        fcp: nsToMs(v.first_contentful_paint),
        inp: nsToMs(v.interaction_to_next_paint),
        ttfb: nsToMs(v.first_byte),
        cls: cls !== null && cls >= 0 && cls <= 1000 ? cls : undefined,
      };
    }
    case 'action': {
      const a = obj(r.action);
      const kind = str(a.type, 40) ?? 'custom';
      const target = str(obj(a.target).name, 200);
      const name = kind === 'application_start' ? 'Application start' : (target ?? kind);
      return {
        type: 'action',
        ...base,
        action: {
          type: kind === 'tap' || kind === 'click' ? 'click' : 'custom',
          name,
          ...(target && target !== name ? { target } : {}),
          frustration: frustrations(a.frustration),
          duration: nsToMs(a.loading_time),
        },
      };
    }
    case 'error': {
      const er = obj(r.error);
      const res = isObj(er.resource) ? er.resource : null;
      const message = str(er.message, 2000) ?? str(er.type, 200) ?? 'Error';
      return {
        type: 'error',
        ...base,
        error: {
          message,
          type: str(er.type, 200) ?? undefined,
          stack: str(er.stack, 16_000) ?? undefined,
          source: ERROR_SOURCES[str(er.source, 20) ?? 'source'] ?? 'source',
          handling: er.handling === 'handled' || er.handling === 'unhandled' ? er.handling : er.is_crash === true ? 'unhandled' : undefined,
          resource: res
            ? {
                method: str(res.method, 16) ?? undefined,
                url: str(res.url, 2000) ?? '',
                status: (() => {
                  const s = numOf(res.status_code);
                  return s !== null && s >= 0 && s <= 999 ? Math.round(s) : undefined;
                })(),
              }
            : undefined,
        },
        attributes: errorAttributes(e),
      };
    }
    case 'resource': {
      const rs = obj(r.resource);
      const dd = obj(r._dd);
      const status = numOf(rs.status_code);
      const size = numOf(rs.size);
      return {
        type: 'resource',
        ...base,
        resource: {
          type: RESOURCE_KINDS[str(rs.type, 20) ?? 'other'] ?? 'other',
          method: str(rs.method, 16) ?? undefined,
          url: str(rs.url, 2000) ?? 'unknown',
          status: status !== null && status >= 0 && status <= 999 ? Math.round(status) : undefined,
          duration: nsToMs(rs.duration) ?? 0,
          size: size !== null && size >= 0 ? size : undefined,
          trace_id: ddTraceId(dd.trace_id),
          span_id: ddSpanId(dd.span_id),
        },
      };
    }
    case 'long_task': {
      const lt = obj(r.long_task);
      return { type: 'long_task', ...base, long_task: { duration: nsToMs(lt.duration) ?? 0 } };
    }
    default:
      return null;
  }
}

function errorAttributes(e: DdEvent): Obj | undefined {
  const er = obj(e.raw.error);
  const out: Obj = {};
  const category = str(er.category, 50);
  if (category) out.category = category;
  if (er.is_crash === true) out.is_crash = true;
  const st = str(er.source_type, 30);
  if (st) out.source_type = st;
  if (e.build) out.build_version = e.build;
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------------------- mobile facts

export interface ViewFact {
  viewId: string;
  sessionId: string;
  ts: number;
  name: string;
  documentVersion: number;
  timeSpentMs: number | null;
  loadingTimeMs: number | null;
  frozenFrames: number;
  slowFrames: number;
  refreshRateAvg: number | null;
  refreshRateMin: number | null;
  cpuTicksPerSec: number | null;
  memoryAvg: number | null;
  memoryMax: number | null;
  crashCount: number;
  errorCount: number;
}

const count = (v: unknown): number => {
  const n = numOf(obj(v).count);
  return n !== null && n > 0 ? Math.min(1e6, Math.round(n)) : 0;
};
const finite = (v: unknown, max = 1e12): number | null => {
  const n = numOf(v);
  return n !== null && n >= 0 && n <= max ? n : null;
};

export function viewFact(e: DdEvent): ViewFact | null {
  if (e.type !== 'view') return null;
  const v = obj(e.raw.view);
  const dd = obj(e.raw._dd);
  return {
    viewId: e.viewId,
    sessionId: e.sessionId,
    ts: e.ts,
    name: (e.viewName ?? e.viewUrl).slice(0, 200),
    documentVersion: Math.max(0, Math.round(numOf(dd.document_version) ?? 0)),
    timeSpentMs: nsToMs(v.time_spent) ?? null,
    loadingTimeMs: nsToMs(v.loading_time) ?? null,
    frozenFrames: count(v.frozen_frame),
    slowFrames: Array.isArray(v.slow_frames) ? Math.min(1e6, v.slow_frames.length) : 0,
    refreshRateAvg: finite(v.refresh_rate_average, 1000),
    refreshRateMin: finite(v.refresh_rate_min, 1000),
    cpuTicksPerSec: finite(v.cpu_ticks_per_second, 1e9),
    memoryAvg: finite(v.memory_average),
    memoryMax: finite(v.memory_max),
    crashCount: count(v.crash),
    errorCount: count(v.error),
  };
}

export interface AppStartFact {
  sessionId: string;
  ts: number;
  startType: 'cold' | 'warm' | 'prewarm';
  durationMs: number;
}

/** App launches: `application_start` actions (time to initial display) and `app_launch` vitals. */
export function appStartFact(e: DdEvent): AppStartFact | null {
  if (e.type === 'action') {
    const a = obj(e.raw.action);
    if (a.type !== 'application_start') return null;
    const d = nsToMs(a.loading_time);
    return d === undefined || d <= 0 ? null : { sessionId: e.sessionId, ts: e.ts, startType: 'cold', durationMs: d };
  }
  if (e.type === 'vital') {
    const v = obj(e.raw.vital);
    if (v.type !== 'app_launch' || (v.app_launch_metric !== undefined && v.app_launch_metric !== 'ttid')) return null;
    const d = nsToMs(v.duration);
    if (d === undefined || d <= 0) return null;
    const startType = v.is_prewarmed === true ? 'prewarm' : v.startup_type === 'warm_start' ? 'warm' : 'cold';
    return { sessionId: e.sessionId, ts: e.ts, startType, durationMs: d };
  }
  return null;
}

export interface CrashFact {
  eventId: string | null;
  sessionId: string;
  viewId: string;
  viewName: string | null;
  ts: number;
  kind: CrashKind;
  fatal: boolean;
  platform: string;
  sourceType: string | null;
  errorType: string;
  message: string;
  stack: string;
  threads: Array<{ name: string | null; crashed: boolean; stack: string; state: string | null }>;
  binaryImages: BinaryImage[];
  meta: Obj;
  fingerprint: string | null;
  buildId: string | null;
  arch: string | null;
  state: Obj;
}

const CRASH_CATEGORIES: Record<string, CrashKind> = {
  anr: 'anr',
  'app hang': 'app_hang',
  'watchdog termination': 'watchdog',
};

const MAX_STACK = 64_000;

/**
 * Whether a RUM error's attributes (from `errorAttributes`) mark a crash, ANR, app hang or watchdog
 * termination, which mobile ingest stores as a crash fact.
 */
export function isCrashAttributes(attributes: Record<string, unknown> | null | undefined): boolean {
  if (!attributes) return false;
  if (attributes.is_crash === true) return true;
  return typeof attributes.category === 'string' && attributes.category.toLowerCase() in CRASH_CATEGORIES;
}

/** The Android SDK reports ANRs as its internal `ANRException`: they read better as "ANR". */
export function crashTypeOf(kind: CrashKind, type: string): string {
  return (kind === 'anr' && /(?:^|[.$])ANRException$/.test(type) ? 'ANR' : type).slice(0, 200);
}

/** Fatal crashes, ANRs, app hangs and watchdog terminations; null for other errors. */
export function crashFact(e: DdEvent): CrashFact | null {
  if (e.type !== 'error') return null;
  const er = obj(e.raw.error);
  const category = (str(er.category, 50) ?? '').toLowerCase();
  const categoryKind = CRASH_CATEGORIES[category];
  const isCrash = er.is_crash === true;
  if (!isCrash && !categoryKind) return null;
  const kind: CrashKind = categoryKind ?? 'crash';
  const threads = (Array.isArray(er.threads) ? er.threads : []).filter(isObj).slice(0, 64).map((t) => ({
    name: str(t.name, 200),
    crashed: t.crashed === true,
    stack: (typeof t.stack === 'string' ? t.stack : '').slice(0, MAX_STACK),
    state: str(t.state, 50),
  }));
  const binaryImages: BinaryImage[] = (Array.isArray(er.binary_images) ? er.binary_images : [])
    .filter(isObj)
    .slice(0, 2000)
    .map((b) => ({
      name: str(b.name, 300) ?? 'unknown',
      uuid: str(b.uuid, 64),
      arch: normalizeArch(str(b.arch, 32)),
      loadAddress: str(b.load_address, 32),
      maxAddress: str(b.max_address, 32),
      isSystem: b.is_system === true,
    }));
  const device = obj(e.raw.device);
  const conn = obj(e.raw.connectivity);
  const state: Obj = {};
  const connStatus = str(conn.status, 30);
  if (connStatus) state.connectivity = connStatus;
  if (Array.isArray(conn.interfaces) && conn.interfaces.length) state.network = conn.interfaces.filter((i) => typeof i === 'string').slice(0, 5);
  const cell = str(obj(conn.cellular).technology, 50);
  if (cell) state.cellular = cell;
  for (const [k, key] of [
    ['battery_level', 'batteryLevel'],
    ['power_saving_mode', 'powerSaving'],
    ['brightness_level', 'brightness'],
    ['locale', 'locale'],
    ['time_zone', 'timeZone'],
  ] as const) {
    if (device[k] !== undefined && device[k] !== null) state[key] = device[k];
  }
  const viewport = obj(obj(e.raw.display).viewport);
  if (numOf(viewport.width) && numOf(viewport.height)) state.viewport = `${numOf(viewport.width)}x${numOf(viewport.height)}`;
  const freeze = nsToMs(obj(e.raw.freeze).duration);
  if (freeze !== undefined) state.freezeMs = Math.round(freeze);
  if (e.context) {
    const json = JSON.stringify(e.context);
    if (json.length <= 8192) state.context = e.context;
  }
  const meta = isObj(er.meta) ? er.meta : {};
  const errorType = crashTypeOf(
    kind,
    str(er.type, 200) ?? (kind === 'anr' ? 'ANR' : kind === 'app_hang' ? 'App Hang' : kind === 'watchdog' ? 'Watchdog Termination' : 'Crash'),
  );
  return {
    eventId: str(er.id, 100),
    sessionId: e.sessionId,
    viewId: e.viewId,
    viewName: e.viewName ?? e.viewUrl,
    ts: e.ts,
    kind,
    fatal: isCrash,
    platform: e.source,
    sourceType: str(er.source_type, 30)?.toLowerCase() ?? null,
    errorType,
    message: str(er.message, 2000) ?? '',
    stack: (typeof er.stack === 'string' ? er.stack : '').slice(0, MAX_STACK),
    threads,
    binaryImages,
    meta: JSON.stringify(meta).length <= 16_384 ? meta : {},
    fingerprint: str(er.fingerprint, 500),
    buildId: e.buildId,
    arch: e.arch ?? binaryImages.find((b) => !b.isSystem && b.arch)?.arch ?? null,
    state,
  };
}
