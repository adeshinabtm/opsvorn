// Profile intake, mounted inside the telemetry intake scope (ingest-key auth, raw Buffer bodies):
//   POST /api/v2/profile, /profiling/v1/input  Datadog profiler uploads (multipart, as forwarded by
//                                              the Datadog Agent or sent agentless by the tracers);
//                                              /profiling/v1/input is also on the APM agent port
//                                              (see agent-route.ts) for profilers pointed at an agent
//   POST /ingest                               Pyroscope ingest API (folded, lines or pprof)
//   POST /v1/profiles                          Opsvorn native: pprof, folded stacks or a .cpuprofile
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import type { IntakeSource } from '../../shared/intake';
import { isKnownProfileType, profileTypeInfo } from '../../shared/profiling';
import { decodeBody, type IntakeLimits, isJsonType, isProtobufType, looksLikeJson, mediaType, parseJsonBody, unsupportedType } from '../intake/body';
import { ProtoError } from '../intake/protobuf';
import { usageMeter } from '../intake/usage';
import { cpuProfileToUpload, isCpuProfile } from './cpuprofile';
import { parseFolded } from './folded';
import { type MultipartPart, multipartBoundary, parseMultipart } from './multipart';
import { decodePprof, isGzip, type Pprof, type PprofConvertOptions, pprofToUpload } from './pprof';
import { type ProfileMeta, type StoredProfile, writeProfiles } from './store';
import { type DecodedUpload, normalizeRuntime, type ProfileHint, PYROSCOPE_SUFFIXES, PYROSCOPE_UNITS, runtimeFromSpy, type TypeMapping } from './types';

const gunzip = promisify(zlib.gunzip);
const MB = 1024 * 1024;

/** Reply of the native endpoint (Datadog and Pyroscope reply like their originals). */
export interface ProfileIntakeSummary {
  uploadId: string;
  start: number;
  durationMs: number;
  profiles: Array<Omit<StoredProfile, 'id'>>;
  spanSamples: number;
  skippedTypes: string[];
  warnings: string[];
}

// ---------------------------------------------------------------- helpers

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

/** Epoch milliseconds from an ISO date or a unix timestamp in s, ms, µs or ns (by magnitude). */
export function parseTimestamp(raw: unknown): number | null {
  const s = str(raw);
  if (!s) return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (n < 1e11) return Math.round(n * 1000);
    if (n < 1e14) return Math.round(n);
    if (n < 1e17) return Math.round(n / 1e3);
    return Math.round(n / 1e6);
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/** "k:v,k2:v2" (Datadog tag lists); keys without a value are dropped. */
export function parseTagList(raw: string, into: Record<string, string> = {}): Record<string, string> {
  for (const item of raw.split(',')) {
    const i = item.indexOf(':');
    if (i <= 0) continue;
    const k = item.slice(0, i).trim();
    const v = item.slice(i + 1).trim();
    if (k && !(k in into)) into[k] = v;
  }
  return into;
}

/** Removes and returns the first present key. */
function take(tags: Record<string, string>, ...keys: string[]): string {
  let out = '';
  for (const k of keys) {
    if (!(k in tags)) continue;
    if (!out) out = tags[k] ?? '';
    delete tags[k];
  }
  return out;
}

const isJfr = (buf: Uint8Array) => buf.length > 4 && buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x52 && buf[3] === 0x00;

/** Printable text (folded stacks) rather than a binary protobuf. */
function looksLikeText(buf: Buffer): boolean {
  const n = Math.min(buf.length, 512);
  if (!n) return false;
  for (let i = 0; i < n; i++) {
    const c = buf[i]!;
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return false;
    if (c === 0x7f) return false;
  }
  return true;
}

function hintOf(text: string): ProfileHint {
  if (/block/i.test(text)) return 'block';
  if (/mutex|lock/i.test(text)) return 'mutex';
  return null;
}

async function gunzipPart(buf: Buffer, limits: IntakeLimits, what: string): Promise<Buffer> {
  if (!isGzip(buf)) return buf;
  try {
    return await gunzip(buf, { maxOutputLength: limits.maxDecompressedBytes });
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
      throw new HttpError(413, `${what} exceeds ${Math.round(limits.maxDecompressedBytes / MB)} MB when decompressed`);
    }
    throw new HttpError(400, `${what}: invalid gzip data (${errorMessage(err)})`);
  }
}

/** Decodes a (gzipped) pprof, naming it in errors. */
function decodePprofNamed(raw: Buffer, what: string): Pprof {
  try {
    return decodePprof(raw);
  } catch (err) {
    if (err instanceof ProtoError) throw new HttpError(400, `${what}: invalid pprof (${err.message})`);
    if (err instanceof HttpError) throw new HttpError(err.statusCode, `${what}: ${err.message}`);
    throw err;
  }
}

function convertNamed(p: Pprof, what: string, opts: PprofConvertOptions): DecodedUpload {
  try {
    return pprofToUpload(p, opts);
  } catch (err) {
    if (err instanceof HttpError) throw new HttpError(err.statusCode, `${what}: ${err.message}`);
    throw err;
  }
}

/** Drops profile types already stored for this upload by an earlier attachment. */
function dropSeenTypes(upload: DecodedUpload, seen: Set<string>, warnings: string[], name: string): void {
  const keep = upload.profiles.map((p, i) => (seen.has(p.type) ? -1 : i)).filter((i) => i >= 0);
  if (keep.length !== upload.profiles.length) {
    for (const p of upload.profiles) if (seen.has(p.type)) warnings.push(`${name}: duplicate ${p.type} profile skipped`);
    upload.profiles = keep.map((i) => upload.profiles[i]!);
    for (const g of upload.spanGroups) g.values = keep.map((i) => g.values[i]!);
  }
  for (const p of upload.profiles) seen.add(p.type);
}

/** Time units accepted for folded values of time types (`unit=` of the native endpoint). */
const TIME_SCALE: Record<string, number> = { nanoseconds: 1, ns: 1, microseconds: 1e3, us: 1e3, milliseconds: 1e6, ms: 1e6, seconds: 1e9, s: 1e9 };

// ---------------------------------------------------------------- Datadog

interface DatadogForm {
  tags: Record<string, string>;
  family: string;
  startMs: number | null;
  endMs: number | null;
  files: Array<{ name: string; data: Buffer; hint: ProfileHint }>;
}

/** Reads both the v4 layout (an "event" JSON part) and the older form-field layout. */
export function readDatadogForm(parts: MultipartPart[]): DatadogForm {
  const form: DatadogForm = { tags: {}, family: '', startMs: null, endMs: null, files: [] };
  const event = parts.find((p) => p.name === 'event');
  if (event) {
    let json: unknown;
    try {
      json = JSON.parse(event.data.toString('utf8'));
    } catch (err) {
      throw new HttpError(400, `Invalid "event" part: ${errorMessage(err)}`);
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new HttpError(400, 'Invalid "event" part: expected a JSON object');
    const e = json as Record<string, unknown>;
    parseTagList(str(e.tags_profiler), form.tags);
    form.family = str(e.family);
    form.startMs = parseTimestamp(e.start);
    form.endMs = parseTimestamp(e.end);
    const listed = new Set(Array.isArray(e.attachments) ? e.attachments.filter((a): a is string => typeof a === 'string') : []);
    for (const p of parts) {
      if (p === event) continue;
      const name = p.filename || p.name;
      if (!listed.has(p.name) && !listed.has(name) && !p.filename) continue;
      form.files.push({ name, data: p.data, hint: hintOf(name) });
    }
    return form;
  }
  // Older tracers: data[<key>] + types[<key>] parts, tags[] and recording-start/end fields.
  const fields = new Map<string, string>();
  for (const p of parts) {
    if (p.name === 'tags[]' || p.name === 'tags') parseTagList(p.data.toString('utf8'), form.tags);
    else if (!p.name.startsWith('data[')) fields.set(p.name, p.data.toString('utf8').trim());
  }
  for (const p of parts) {
    const m = /^data\[(.*)\]$/.exec(p.name);
    if (!m) continue;
    const key = m[1]!;
    const types = fields.get(`types[${key}]`) ?? '';
    const file = p.filename && p.filename !== 'pprof-data' ? p.filename : /\.\w+$/.test(key) ? key : `${key || 'profile'}.pprof`;
    form.files.push({ name: file, data: p.data, hint: hintOf(`${types} ${key} ${file}`) });
  }
  form.family = fields.get('family') ?? fields.get('runtime') ?? fields.get('language') ?? '';
  form.startMs = parseTimestamp(fields.get('recording-start') ?? fields.get('start'));
  form.endMs = parseTimestamp(fields.get('recording-end') ?? fields.get('end'));
  return form;
}

// ---------------------------------------------------------------- Pyroscope

export interface PyroscopeName {
  app: string;
  /** Known profile type suffix ("cpu", "alloc_space"…), or "". */
  suffix: string;
  labels: Record<string, string>;
}

/** "app.cpu{env=prod,region=eu}" → app, type suffix and labels. */
export function parsePyroscopeName(raw: string): PyroscopeName {
  const s = raw.trim();
  const brace = s.indexOf('{');
  let app = (brace >= 0 ? s.slice(0, brace) : s).trim();
  const labels: Record<string, string> = {};
  if (brace >= 0) {
    const body = s.slice(brace + 1, s.endsWith('}') ? -1 : undefined);
    for (const pair of body.split(',')) {
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const k = pair.slice(0, eq).trim();
      if (k) labels[k] = pair.slice(eq + 1).trim();
    }
  }
  let suffix = '';
  const dot = app.lastIndexOf('.');
  if (dot > 0 && PYROSCOPE_SUFFIXES[app.slice(dot + 1)]) {
    suffix = app.slice(dot + 1);
    app = app.slice(0, dot);
  }
  return { app, suffix, labels };
}

interface SampleTypeConfig {
  units?: string;
  aggregation?: string;
  'display-name'?: string;
  cumulative?: boolean;
}

/** Pyroscope's sample_type_config: which pprof sample types to keep, and their display names. */
function pyroscopeTypeOptions(p: Pprof, config: Record<string, SampleTypeConfig> | null, suffix: string): PprofConvertOptions {
  const opts: PprofConvertOptions = { hint: hintOf(suffix) };
  if (!config) return opts;
  opts.onlyTypes = new Set(Object.keys(config));
  const overrides = new Map<string, TypeMapping>();
  const units = new Map(p.sampleTypes.map((t) => [t.type, t.unit]));
  for (const [name, c] of Object.entries(config)) {
    const display = str(c?.['display-name']);
    if (!opts.hint && display) opts.hint = hintOf(display);
    const mapped = PYROSCOPE_SUFFIXES[display];
    // Only rename: a count can't become a time (CPU "samples" are scaled by mapSampleType).
    if (mapped && (mapped.unit !== 'nanoseconds' || units.get(name) === 'nanoseconds')) overrides.set(name, { ...mapped, scale: 1 });
  }
  if (overrides.size) opts.typeOverrides = overrides;
  return opts;
}

/** Profile type of a folded Pyroscope upload: name suffix, else `units` (+ aggregationType). */
function pyroscopeFoldedType(suffix: string, units: string, aggregation: string): { type: string; unit: string } {
  if (suffix) return PYROSCOPE_SUFFIXES[suffix]!;
  const avg = aggregation.toLowerCase() === 'average';
  if (avg && units === 'objects') return { type: 'inuse-objects', unit: 'count' };
  if (avg && units === 'bytes') return { type: 'inuse-space', unit: 'bytes' };
  return PYROSCOPE_UNITS[units] ?? { type: 'cpu', unit: 'nanoseconds' };
}

/** Pyroscope labels → profile dimensions (the rest become tags). */
function pyroscopeMeta(name: PyroscopeName): Pick<ProfileMeta, 'service' | 'env' | 'version' | 'host' | 'tags'> & { language: string } {
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(name.labels)) if (!k.startsWith('__')) labels[k] = v;
  const service = take(labels, 'service_name') || name.app;
  return {
    service,
    env: take(labels, 'env', 'environment', 'deployment.environment', 'deployment_environment'),
    version: take(labels, 'version', 'service_version', 'service.version'),
    host: take(labels, 'host', 'hostname', 'host.name', 'host_name'),
    language: take(labels, 'language', 'pyroscope_spy'),
    tags: labels,
  };
}

// ---------------------------------------------------------------- routes

/** Where Datadog profilers upload through an agent: served on the APM agent port and under /datadog/:apiKey too. */
export const DD_AGENT_PROFILE_PATH = '/profiling/v1/input';

/**
 * Profile uploads. With `agentPort`, only the Datadog Agent's endpoint (for the agent port's scope,
 * whose bodies arrive as raw Buffers); otherwise every intake route.
 */
export function registerProfilingIntake(
  app: FastifyInstance,
  ctx: Ctx,
  limits: IntakeLimits,
  body: { bodyLimit: number },
  opts: { agentPort?: boolean } = {},
): void {
  const usage = usageMeter(ctx);
  const warned = new Set<string>();
  const warnOnce = (key: string, message: string) => {
    if (warned.has(key) || warned.size > 1000) return;
    warned.add(key);
    ctx.log.warn(`profiling: ${message}`);
  };

  /** Records usage for the upload (a rejected upload counts as one rejected item). */
  async function metered<T>(source: IntakeSource, req: FastifyRequest, run: () => Promise<{ value: T; count: number; rejected: number; bytes: number }>): Promise<T> {
    try {
      const r = await run();
      usage.record('profiles', source, r.count + r.rejected, r.bytes, r.rejected);
      return r.value;
    } catch (err) {
      if ((err instanceof HttpError && err.statusCode < 500) || err instanceof ProtoError) {
        usage.record('profiles', source, 1, Buffer.isBuffer(req.body) ? req.body.length : 0, 1);
      }
      throw err;
    }
  }

  // ------------------------------------------------------------ Datadog

  async function datadogProfile(req: FastifyRequest) {
    const boundary = multipartBoundary(String(req.headers['content-type'] ?? ''));
    if (!boundary) throw unsupportedType(mediaType(req), 'multipart/form-data (a Datadog profiler upload)');
    const { buffer } = await decodeBody(req, limits);
    const form = readDatadogForm(parseMultipart(buffer, boundary));

    const tags = form.tags;
    const extra = parseTagList(String(req.headers['x-datadog-additional-tags'] ?? ''));
    const defaultEnv = take(extra, 'default_env');
    for (const [k, v] of Object.entries(extra)) if (!(k in tags) && !k.startsWith('_dd')) tags[k] = v;
    delete tags.profile_seq;
    const service = take(tags, 'service');
    const env = take(tags, 'env') || defaultEnv;
    const version = take(tags, 'version');
    const host = take(tags, 'host');
    const runtime = normalizeRuntime(form.family || tags.language || tags.runtime || '');

    const warnings: string[] = [];
    let rejected = 0;
    const decoded: Array<{ name: string; upload: DecodedUpload; size: number }> = [];
    for (const f of form.files) {
      const what = `Profile attachment "${f.name}"`;
      if (/\.json$/i.test(f.name)) continue; // code provenance, runtime metrics
      if (/\.jfr(\.\w+)?$/i.test(f.name)) {
        rejected++;
        warnings.push(`${f.name}: JFR recordings are not supported yet; the attachment was skipped`);
        warnOnce(`jfr:${service}`, `JFR profiles from service "${service}" are not supported and are dropped`);
        continue;
      }
      const raw = await gunzipPart(f.data, limits, what);
      if (isJfr(raw)) {
        rejected++;
        warnings.push(`${f.name}: JFR recordings are not supported yet; the attachment was skipped`);
        warnOnce(`jfr:${service}`, `JFR profiles from service "${service}" are not supported and are dropped`);
        continue;
      }
      if (looksLikeJson(raw)) continue;
      decoded.push({ name: f.name, upload: convertNamed(decodePprofNamed(raw, what), what, { hint: f.hint }), size: f.data.length });
    }

    const startMs = form.startMs ?? decoded.find((d) => d.upload.startMs !== null)?.upload.startMs ?? null;
    const durationMs =
      form.startMs !== null && form.endMs !== null && form.endMs >= form.startMs
        ? form.endMs - form.startMs
        : Math.max(0, ...decoded.map((d) => d.upload.durationMs ?? 0));
    const uploadId = randomUUID();
    const seen = new Set<string>();
    let count = 0;
    for (const d of decoded) {
      dropSeenTypes(d.upload, seen, warnings, d.name);
      if (!d.upload.profiles.length) continue;
      const r = await writeProfiles(ctx, d.upload, { service, env, version, host, runtime, tags, source: 'datadog', uploadId, startMs, durationMs, sizeBytes: d.size });
      count += r.profiles.length;
      for (const w of r.warnings) warnings.push(`${d.name}: ${w}`);
    }
    return { value: warnings, count, rejected, bytes: buffer.length };
  }

  for (const path of opts.agentPort ? [DD_AGENT_PROFILE_PATH] : ['/api/v2/profile', DD_AGENT_PROFILE_PATH]) {
    app.post(path, body, async (req, reply) => {
      const warnings = await metered('datadog', req, () => datadogProfile(req));
      return reply.code(202).send(warnings.length ? { warnings } : {});
    });
  }
  if (opts.agentPort) return;

  // ------------------------------------------------------------ Pyroscope

  app.post('/ingest', body, async (req, reply) => {
    await metered('pyroscope', req, async () => {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const rawName = str(q.name);
      if (!rawName) throw new HttpError(400, 'Missing "name" parameter (e.g. name=checkout.cpu{env=prod})');
      const name = parsePyroscopeName(rawName);
      const meta = pyroscopeMeta(name);
      const ct = String(req.headers['content-type'] ?? '');
      const mt = mediaType(req);
      let format = str(q.format).toLowerCase();
      if (!format) {
        if (mt.startsWith('multipart/')) format = 'pprof';
        else if (mt === 'binary/octet-stream+lines') format = 'lines';
        else if (mt === 'binary/octet-stream+trie' || mt === 'binary/octet-stream+tree') format = 'trie';
        else format = 'folded';
      }
      const until = parseTimestamp(q.until) ?? Date.now();
      const from = parseTimestamp(q.from) ?? until - 10_000;
      const { buffer } = await decodeBody(req, limits);

      let upload: DecodedUpload;
      if (format === 'folded' || format === 'lines') {
        const t = pyroscopeFoldedType(name.suffix, str(q.units), str(q.aggregationType));
        const timeType = t.type === 'cpu' || t.type === 'wall';
        const sampleRate = Math.min(1e6, Math.max(1, Number(q.sampleRate) || 100));
        upload = parseFolded(buffer.toString('utf8'), { type: t.type, unit: t.unit, scale: timeType ? 1e9 / sampleRate : 1, lines: format === 'lines' });
        if (timeType) upload.profiles[0]!.period = 1e9 / sampleRate;
      } else if (format === 'pprof') {
        let data = buffer;
        let config: Record<string, SampleTypeConfig> | null = null;
        const boundary = multipartBoundary(ct);
        if (boundary) {
          const parts = parseMultipart(buffer, boundary);
          const profile = parts.find((p) => p.name === 'profile');
          if (!profile) throw new HttpError(400, 'Missing "profile" part in the multipart body');
          data = profile.data;
          const cfg = parts.find((p) => p.name === 'sample_type_config');
          if (cfg) {
            try {
              const json = JSON.parse(cfg.data.toString('utf8')) as unknown;
              if (json && typeof json === 'object' && !Array.isArray(json)) config = json as Record<string, SampleTypeConfig>;
            } catch (err) {
              throw new HttpError(400, `Invalid "sample_type_config" part: ${errorMessage(err)}`);
            }
          }
        }
        const what = 'Profile';
        const p = decodePprofNamed(await gunzipPart(data, limits, what), what);
        upload = convertNamed(p, what, pyroscopeTypeOptions(p, config, name.suffix));
      } else if (format === 'jfr') {
        throw new HttpError(415, 'JFR profiles are not supported yet; send pprof (format=pprof) or folded stacks');
      } else {
        throw new HttpError(415, `Unsupported format "${format}"; send format=folded, lines or pprof`);
      }

      const runtime = runtimeFromSpy(str(q.spyName)) || normalizeRuntime(meta.language);
      const r = await writeProfiles(ctx, upload, {
        service: meta.service,
        env: meta.env,
        version: meta.version,
        host: meta.host,
        runtime,
        tags: meta.tags,
        source: 'pyroscope',
        startMs: from,
        durationMs: Math.max(0, until - from),
        sizeBytes: buffer.length,
      });
      return { value: r, count: r.profiles.length, rejected: 0, bytes: buffer.length };
    });
    return reply.code(200).send();
  });

  // ------------------------------------------------------------ native

  app.post('/v1/profiles', body, async (req, reply) => {
    const summary = await metered('pprof', req, async () => {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const { buffer } = await decodeBody(req, limits);
      if (!buffer.length) throw new HttpError(400, 'Request body is empty');
      const mt = mediaType(req);
      const type = str(q.type).toLowerCase();
      const durationParam = Number(q.duration);
      const durationMs = Number.isFinite(durationParam) && durationParam > 0 ? durationParam : null;
      const startMs = parseTimestamp(q.start);

      let upload: DecodedUpload;
      if (isJsonType(mt) || ((!mt || mt === 'application/octet-stream') && looksLikeJson(buffer))) {
        const json = parseJsonBody(buffer);
        if (!isCpuProfile(json)) throw new HttpError(400, 'JSON bodies must be a V8 / Chrome DevTools .cpuprofile ({nodes, startTime, endTime, samples, timeDeltas})');
        upload = cpuProfileToUpload(json, startMs);
      } else if (mt.startsWith('text/') || ((!mt || mt === 'application/octet-stream') && looksLikeText(buffer))) {
        const t = type || 'cpu';
        const unitParam = str(q.unit).toLowerCase();
        const info = profileTypeInfo(t, unitParam || 'count');
        let unit = unitParam || info.unit;
        let scale = 1;
        let period = 0;
        if (info.unit === 'nanoseconds' && isKnownProfileType(t)) {
          if (!unitParam || unitParam === 'samples') {
            const sampleRate = Math.min(1e6, Math.max(1, Number(q.sampleRate) || 100));
            scale = period = 1e9 / sampleRate;
          } else if (TIME_SCALE[unitParam]) scale = TIME_SCALE[unitParam];
          else throw new HttpError(400, `Unsupported unit "${unitParam}" for ${t} profiles; use samples (with sampleRate) or a time unit`);
          unit = 'nanoseconds';
        }
        upload = parseFolded(buffer.toString('utf8'), { type: t, unit, scale });
        upload.profiles[0]!.period = period;
      } else if (!mt || isProtobufType(mt)) {
        const p = decodePprofNamed(await gunzipPart(buffer, limits, 'Profile'), 'Profile');
        upload = convertNamed(p, 'Profile', { hint: hintOf(type) });
      } else {
        throw unsupportedType(mt, 'application/octet-stream (pprof, optionally gzipped), text/plain (folded stacks) or application/json (.cpuprofile)');
      }

      const tags = parseTagList(str(q.tags));
      const r = await writeProfiles(ctx, upload, {
        service: str(q.service),
        env: str(q.env),
        version: str(q.version),
        host: str(q.host),
        runtime: normalizeRuntime(str(q.runtime)),
        tags,
        source: 'pprof',
        startMs,
        durationMs,
        sizeBytes: buffer.length,
      });
      const value: ProfileIntakeSummary = {
        uploadId: r.uploadId,
        start: r.start,
        durationMs: r.durationMs,
        profiles: r.profiles.map(({ id: _id, ...p }) => p),
        spanSamples: r.spanSamples,
        skippedTypes: r.skippedTypes,
        warnings: r.warnings,
      };
      return { value, count: r.profiles.length, rejected: 0, bytes: buffer.length };
    });
    return reply.code(202).send(summary);
  });
}
