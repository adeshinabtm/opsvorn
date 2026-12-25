// Mobile RUM and crash reporting. `mobileRoutes` (under /api/v1/mobile): apps and their client tokens,
// release health (overview, crash issues, crashes, vitals, releases), symbol files and release-health
// monitors. `mobileRootRoutes` (at the root): the Datadog-compatible intake that the Datadog mobile
// SDKs (iOS, Android, React Native, Flutter, KMP, Unity) and the browser SDK post to when configured
// with a custom endpoint (/api/v2/rum, /api/v2/rum/logs, /api/v2/rum/spans), and the datadog-ci /
// Gradle plugin symbol upload (/api/v2/srcmap).
import { eq, inArray } from 'drizzle-orm';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { channels, services } from '../db/schema';
import { badRequest, errorMessage, HttpError, notFound, unauthorized } from '../lib/util';
import {
  CRASH_KINDS,
  MOBILE_ISSUE_STATUSES,
  type MobileAppsResponse,
  type MobileEndpoints,
  type MobileMonitorEvaluation,
  SYMBOL_KINDS,
  type SymbolKind,
  type SymbolUploadResult,
  VITAL_BREAKDOWNS,
} from '../shared/mobile';
import { decodeBody, type IntakeLimits, intakeLimits, looksLikeJson, mediaType, registerRawBodies, unsupportedType } from '../telemetry/intake/body';
import { type DatadogLogDefaults, parseDatadogLogs } from '../telemetry/intake/datadog';
import { deliver, type Delivery } from '../telemetry/intake/deliver';
import { authenticateKey, extractKeyFrom, INGEST_KEY_PREFIX, type IntakePrincipal } from '../telemetry/intake/keys';
import {
  appByToken,
  createMobileApp,
  deleteMobileApp,
  getMobileApp,
  listMobileApps,
  requireMobileApp,
  type ResolvedApp,
  rotateMobileAppToken,
  updateMobileApp,
  zMobileAppInput,
  zMobileAppPatch,
} from '../telemetry/mobile/apps';
import { DD_MAX_EVENTS, parseDdRumPayload } from '../telemetry/mobile/ddrum';
import { parseDatadogSpans } from '../telemetry/mobile/ddspans';
// Importing ingest also registers the re-symbolicator that symbol uploads run.
import { type IntakeAuth, ingestDatadogRum, resymbolicateStoredCrash } from '../telemetry/mobile/ingest';
import { setIssueStatus, toMobileIssue } from '../telemetry/mobile/issues';
import {
  createMobileMonitor,
  deleteMobileMonitor,
  evaluateMobileMonitorById,
  listMobileMonitors,
  updateMobileMonitor,
  zMobileMonitorInput,
  zMobileMonitorPatch,
} from '../telemetry/mobile/monitors';
import { boundaryOf, MultipartError, type MultipartPart, parseMultipart } from '../telemetry/mobile/multipart';
import {
  compareMobileReleases,
  getMobileCrash,
  getMobileIssue,
  listMobileIssues,
  MOBILE_ISSUE_SORTS,
  type MobileRange,
  mobileOverview,
  mobileReleases,
  mobileVitals,
} from '../telemetry/mobile/queries';
import { deleteSymbolFile, listSymbolFiles, storeSymbols, symbolMaxBytes, type SymbolUploadMeta } from '../telemetry/mobile/symbols';
import { applyRumCors, countryOf } from '../telemetry/rum/cors';
import { TokenBucketLimiter } from '../telemetry/rum/ratelimit';
import { audit, parse, pid, type Routes, zId } from './helpers';

const MB = 1024 * 1024;
const DAY = 86_400_000;
/** Longest range a read endpoint accepts. */
const MAX_RANGE = 90 * DAY;

export const MOBILE_PATHS = {
  rum: '/api/v2/rum',
  logs: '/api/v2/rum/logs',
  traces: '/api/v2/rum/spans',
  srcmap: '/api/v2/srcmap',
} as const;

export function mobileEndpoints(baseUrl: string): MobileEndpoints {
  return {
    rum: `${baseUrl}${MOBILE_PATHS.rum}`,
    logs: `${baseUrl}${MOBILE_PATHS.logs}`,
    traces: `${baseUrl}${MOBILE_PATHS.traces}`,
    symbolIntake: baseUrl,
    symbols: `${baseUrl}/api/v1/mobile/symbols`,
  };
}

/** Symbol uploads: one file up to symbolMaxBytes(), or a datadog-ci body (source map plus minified file). */
function symbolLimits(): IntakeLimits {
  const max = symbolMaxBytes();
  return { maxBodyBytes: 2 * max + MB, maxDecompressedBytes: 2 * max + MB };
}

// ---------------------------------------------------------------- query parameters

/** Optional query parameter: an empty value counts as absent. */
const opt = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' || v === null ? undefined : v), schema.optional());
const zText = (max: number) => opt(z.string().trim().max(max));
const zMs = opt(z.coerce.number().int().min(0).max(8.64e15));
const zLimit = (max: number) => opt(z.coerce.number().int().min(1).max(max));

const zRange = z.object({ from: zMs, to: zMs, version: zText(100) });
type RangeInput = z.infer<typeof zRange>;

/** Time range (default: the last `defaultMs`, a day unless stated) of a read request. */
function rangeOf(input: RangeInput, defaultMs = DAY, now = Date.now()): MobileRange {
  const to = input.to ?? now;
  const from = input.from ?? to - defaultMs;
  if (from >= to) throw badRequest('"from" must be before "to"');
  return { from: Math.max(from, to - MAX_RANGE), to, version: input.version ?? null };
}

const zIssuesQuery = zRange.extend({
  status: opt(z.enum([...MOBILE_ISSUE_STATUSES, 'all'])),
  kind: opt(z.enum(CRASH_KINDS)),
  query: zText(200),
  sort: opt(z.enum(MOBILE_ISSUE_SORTS)),
  limit: zLimit(500),
});
const zVitalsQuery = zRange.extend({ by: opt(z.enum(VITAL_BREAKDOWNS)), limit: zLimit(100) });
const zCompareQuery = zRange.extend({ base: z.string().trim().min(1).max(100), target: z.string().trim().min(1).max(100) });
const zIssuePatch = z.object({ status: z.enum(MOBILE_ISSUE_STATUSES), resolvedInVersion: z.string().trim().max(100).nullish() }).strict();
const zIssueParams = z.object({ id: zId, issueId: zId });
const zCrashParams = z.object({ id: zId, crashId: z.string().regex(/^\d{1,15}$/, 'Invalid crash id') });
const zMonitorParams = z.object({ id: zId, monitorId: zId });
const zSymbolsQuery = z.object({ kind: opt(z.enum(SYMBOL_KINDS)), service: zText(100), version: zText(100), q: zText(200), limit: zLimit(500) });
const zUploadMeta = z.object({
  kind: opt(z.enum(SYMBOL_KINDS)),
  platform: zText(50),
  service: zText(100),
  version: zText(100),
  build: zText(100),
  name: zText(500),
  debugId: zText(100),
  arch: zText(50),
});

function multipartOf(body: Buffer, boundary: string): MultipartPart[] {
  try {
    return parseMultipart(body, boundary);
  } catch (err) {
    if (err instanceof MultipartError) throw badRequest(`Invalid multipart body: ${err.message}`);
    throw err;
  }
}

/** A raw body (query parameters describe it) or multipart/form-data with a "file" part and fields. */
async function readSymbolUpload(req: FastifyRequest, limits: IntakeLimits): Promise<{ data: Buffer; meta: z.infer<typeof zUploadMeta> }> {
  const query = parse(zUploadMeta, req.query);
  const { buffer } = await decodeBody(req, limits);
  const boundary = boundaryOf(String(req.headers['content-type'] ?? ''));
  if (!boundary) return { data: buffer, meta: query };
  const parts = multipartOf(buffer, boundary);
  const file = parts.find((p) => p.name === 'file') ?? parts.find((p) => p.filename !== null);
  if (!file) throw badRequest('The multipart body has no file: send the symbols in a part named "file"');
  const fields: Record<string, string> = {};
  for (const p of parts) if (p !== file && p.filename === null && p.data.length <= 1000) fields[p.name] = p.data.toString('utf8');
  const meta = parse(zUploadMeta, { ...(req.query as Record<string, unknown>), ...fields });
  return { data: file.data, meta: { ...meta, name: meta.name ?? file.filename ?? undefined } };
}

/** Query, management and setup API under /api/v1/mobile. */
export const mobileRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  async function assertRefs(serviceId: string | null | undefined, channelIds?: string[]): Promise<void> {
    if (serviceId) {
      const [found] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
      if (!found) throw badRequest('Service not found');
    }
    const ids = [...new Set(channelIds ?? [])];
    if (ids.length) {
      const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, ids));
      if (found.length !== ids.length) throw badRequest('One or more notification channels do not exist');
    }
  }

  // ------------------------------------------------------------ applications

  app.get('/mobile/apps', viewer, async (): Promise<MobileAppsResponse> => ({
    apps: await listMobileApps(ctx),
    baseUrl: ctx.config.baseUrl,
    endpoints: mobileEndpoints(ctx.config.baseUrl),
    symbolMaxBytes: symbolMaxBytes(),
  }));

  app.get('/mobile/apps/:id', viewer, async (req) => {
    const found = await getMobileApp(ctx, pid(req));
    if (!found) throw notFound('Mobile app');
    return found;
  });

  app.post('/mobile/apps', responder, async (req, reply) => {
    const input = parse(zMobileAppInput, req.body);
    await assertRefs(input.serviceId);
    const created = await createMobileApp(ctx, input, req.user?.id ?? null);
    await audit(ctx, req, 'mobile_app.create', 'mobile_app', created.id, { name: created.name, platform: created.platform, service: created.service });
    return reply.code(201).send(created);
  });

  app.patch('/mobile/apps/:id', responder, async (req) => {
    const id = pid(req);
    const patch = parse(zMobileAppPatch, req.body);
    await assertRefs(patch.serviceId);
    const updated = await updateMobileApp(ctx, id, patch);
    await audit(ctx, req, 'mobile_app.update', 'mobile_app', id, { fields: Object.keys(patch) });
    return updated;
  });

  app.post('/mobile/apps/:id/rotate-token', responder, async (req) => {
    const id = pid(req);
    const rotated = await rotateMobileAppToken(ctx, id);
    await audit(ctx, req, 'mobile_app.rotate_token', 'mobile_app', id);
    return rotated;
  });

  // Deleting an app deletes its sessions, crashes, issues, releases and monitors (symbol files stay).
  app.delete('/mobile/apps/:id', admin, async (req) => {
    const id = pid(req);
    const deleted = await deleteMobileApp(ctx, id);
    await audit(ctx, req, 'mobile_app.delete', 'mobile_app', id, { name: deleted.name });
    return { ok: true };
  });

  // ------------------------------------------------------------ release health

  app.get('/mobile/apps/:id/overview', viewer, async (req) => mobileOverview(ctx, pid(req), rangeOf(parse(zRange, req.query))));

  app.get('/mobile/apps/:id/issues', viewer, async (req) => {
    const id = pid(req);
    const q = parse(zIssuesQuery, req.query);
    await requireMobileApp(ctx, id);
    return { issues: await listMobileIssues(ctx, id, { ...rangeOf(q), status: q.status, kind: q.kind, query: q.query, sort: q.sort, limit: q.limit }) };
  });

  app.get('/mobile/apps/:id/issues/:issueId', viewer, async (req) => {
    const { id, issueId } = parse(zIssueParams, req.params);
    await requireMobileApp(ctx, id);
    return getMobileIssue(ctx, id, issueId, rangeOf(parse(zRange, req.query), 7 * DAY));
  });

  app.patch('/mobile/apps/:id/issues/:issueId', responder, async (req) => {
    const { id, issueId } = parse(zIssueParams, req.params);
    const change = parse(zIssuePatch, req.body);
    await requireMobileApp(ctx, id);
    const row = await setIssueStatus(ctx, id, issueId, change);
    await audit(ctx, req, 'mobile_issue.status', 'mobile_issue', issueId, { status: change.status, resolvedInVersion: change.resolvedInVersion ?? null });
    return toMobileIssue(row);
  });

  app.get('/mobile/apps/:id/crashes/:crashId', viewer, async (req) => {
    const { id, crashId } = parse(zCrashParams, req.params);
    await requireMobileApp(ctx, id);
    return getMobileCrash(ctx, id, crashId);
  });

  // Re-runs symbolication of one crash with the symbols uploaded so far.
  app.post('/mobile/apps/:id/crashes/:crashId/symbolicate', responder, async (req) => {
    const { id, crashId } = parse(zCrashParams, req.params);
    await requireMobileApp(ctx, id);
    await getMobileCrash(ctx, id, crashId);
    const result = await resymbolicateStoredCrash(ctx, Number(crashId));
    return { ...result, crash: await getMobileCrash(ctx, id, crashId) };
  });

  app.get('/mobile/apps/:id/vitals', viewer, async (req) => {
    const id = pid(req);
    const q = parse(zVitalsQuery, req.query);
    await requireMobileApp(ctx, id);
    return mobileVitals(ctx, id, { ...rangeOf(q), by: q.by, limit: q.limit });
  });

  app.get('/mobile/apps/:id/releases', viewer, async (req) => {
    const id = pid(req);
    const range = rangeOf(parse(zRange, req.query), 14 * DAY);
    await requireMobileApp(ctx, id);
    return mobileReleases(ctx, id, range);
  });

  app.get('/mobile/apps/:id/releases/compare', viewer, async (req) => {
    const id = pid(req);
    const q = parse(zCompareQuery, req.query);
    await requireMobileApp(ctx, id);
    return compareMobileReleases(ctx, id, q.base, q.target, rangeOf({ from: q.from, to: q.to }, 14 * DAY));
  });

  // ------------------------------------------------------------ symbol files

  app.get('/mobile/symbols', viewer, async (req) => {
    const q = parse(zSymbolsQuery, req.query);
    return { files: await listSymbolFiles(ctx, q), maxBytes: symbolMaxBytes() };
  });

  app.delete('/mobile/symbols/:id', admin, async (req) => {
    const id = pid(req);
    const deleted = await deleteSymbolFile(ctx, id);
    if (!deleted) throw notFound('Symbol file');
    await audit(ctx, req, 'mobile_symbols.delete', 'mobile_symbol_file', id, { kind: deleted.kind, name: deleted.name, service: deleted.service, version: deleted.version });
    return { ok: true };
  });

  // Uploads take raw bodies (any content type) far larger than the JSON API's: their own scope, and
  // authentication before the body is read.
  const limits = symbolLimits();
  app.register(async (raw) => {
    registerRawBodies(raw, limits);
    raw.post('/mobile/symbols', { onRequest: requireRole(ctx, 'responder'), bodyLimit: limits.maxBodyBytes }, async (req, reply) => {
      const { data, meta } = await readSymbolUpload(req, limits);
      const outcome: SymbolUploadResult = await storeSymbols(ctx, data, { ...meta, source: 'ui', userId: req.user?.id ?? null });
      await audit(ctx, req, 'mobile_symbols.upload', 'mobile_symbol_file', outcome.files[0]?.id ?? null, {
        files: outcome.files.length,
        kinds: [...new Set(outcome.files.map((f) => f.kind))],
        service: meta.service ?? null,
        version: meta.version ?? null,
      });
      return reply.code(201).send(outcome);
    });
  });

  // ------------------------------------------------------------ monitors

  app.get('/mobile/monitors', viewer, async () => ({ monitors: await listMobileMonitors(ctx) }));

  app.get('/mobile/apps/:id/monitors', viewer, async (req) => {
    const id = pid(req);
    await requireMobileApp(ctx, id);
    return { monitors: await listMobileMonitors(ctx, id) };
  });

  app.post('/mobile/apps/:id/monitors', responder, async (req, reply) => {
    const id = pid(req);
    const input = parse(zMobileMonitorInput, req.body);
    await assertRefs(input.serviceId, input.channelIds);
    const created = await createMobileMonitor(ctx, id, { ...input, channelIds: [...new Set(input.channelIds)] }, req.user?.id ?? null);
    await audit(ctx, req, 'mobile_monitor.create', 'mobile_monitor', created.id, { appId: id, name: created.name, kind: created.kind, threshold: created.threshold });
    return reply.code(201).send(created);
  });

  app.patch('/mobile/apps/:id/monitors/:monitorId', responder, async (req) => {
    const { id, monitorId } = parse(zMonitorParams, req.params);
    const patch = parse(zMobileMonitorPatch, req.body);
    await assertRefs(patch.serviceId, patch.channelIds);
    const updated = await updateMobileMonitor(ctx, id, monitorId, patch.channelIds ? { ...patch, channelIds: [...new Set(patch.channelIds)] } : patch);
    await audit(ctx, req, 'mobile_monitor.update', 'mobile_monitor', monitorId, { appId: id, fields: Object.keys(patch) });
    return updated;
  });

  app.delete('/mobile/apps/:id/monitors/:monitorId', responder, async (req) => {
    const { id, monitorId } = parse(zMonitorParams, req.params);
    const deleted = await deleteMobileMonitor(ctx, id, monitorId);
    await audit(ctx, req, 'mobile_monitor.delete', 'mobile_monitor', monitorId, { appId: id, name: deleted.name });
    return { ok: true };
  });

  // Evaluates now (pages or notifies like the background loop would).
  app.post('/mobile/apps/:id/monitors/:monitorId/evaluate', responder, async (req): Promise<MobileMonitorEvaluation> => {
    const { id, monitorId } = parse(zMonitorParams, req.params);
    return evaluateMobileMonitorById(ctx, id, monitorId);
  });
};

// ---------------------------------------------------------------- Datadog-compatible intake

const PUBLIC_PATHS = new Set<string>([MOBILE_PATHS.rum, MOBILE_PATHS.logs, MOBILE_PATHS.traces]);
const ALLOWED_HEADERS = 'content-type, content-encoding, dd-api-key, dd-evp-origin, dd-evp-origin-version, dd-request-id, x-opsvorn-rum-token';
const RUM_LIMITS: IntakeLimits = { maxBodyBytes: 8 * MB, maxDecompressedBytes: 32 * MB };
const KEY_PREFIXES = [INGEST_KEY_PREFIX, 'vgl_'];
const CLIENT_TOKEN_PREFIX = 'vrc_';

type Query = Record<string, string>;

/**
 * Query parameters of an intake request. The browser SDK's `proxy` option sends everything to one
 * URL with the real path and parameters in `ddforward` (`/api/v2/rum?ddsource=browser&…`).
 */
function intakeQuery(req: FastifyRequest): { forward: string | null; query: Query } {
  const raw = (req.query ?? {}) as Record<string, unknown>;
  const query: Query = {};
  for (const [k, v] of Object.entries(raw)) {
    const s = Array.isArray(v) ? (v[0] as unknown) : v;
    if (typeof s === 'string' && k !== 'ddforward') query[k] = s;
  }
  if (typeof raw.ddforward !== 'string' || !raw.ddforward) return { forward: null, query };
  let url: URL;
  try {
    url = new URL(raw.ddforward, 'http://ddforward.invalid');
  } catch {
    throw badRequest('Invalid ddforward parameter');
  }
  for (const [k, v] of url.searchParams) query[k] = v;
  return { forward: url.pathname.replace(/\/+$/, '') || '/', query };
}

/** The client token or key: DD-API-KEY (mobile SDKs), ?dd-api-key= (browser SDK), X-Opsvorn-RUM-Token, ?token=… */
function credentialOf(req: FastifyRequest, query: Query): string | null {
  const header = req.headers['x-opsvorn-rum-token'];
  const opsvorn = (Array.isArray(header) ? header[0] : header)?.trim();
  return opsvorn || extractKeyFrom(req.headers, query) || query.token?.trim() || null;
}

const headerOf = (req: FastifyRequest, name: string): string | null => {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? null;
};

const joinTags = (...lists: Array<string | null | undefined>): string | undefined => lists.filter((s) => s && s.trim()).join(',') || undefined;

interface Caller {
  auth: IntakeAuth;
  app: ResolvedApp | null;
  /** Rate-limit bucket. */
  bucket: string;
}

/** 202 `{}` like Datadog; 400 when nothing in the payload was usable. */
function datadogReply(reply: FastifyReply, d: Delivery, invalid: number) {
  if (d.received > 0 && invalid >= d.received) {
    const error = d.errors.join('; ') || 'No valid data in payload';
    return reply.code(400).send({ error, errors: d.errors.length ? d.errors : [error] });
  }
  return reply.code(202).send({});
}

const SRCMAP_TYPES: Record<string, { part: string; kind: SymbolKind | null; platform: string | null }> = {
  js_sourcemap: { part: 'source_map', kind: 'sourcemap', platform: 'browser' },
  react_native_sourcemap: { part: 'source_map', kind: 'sourcemap', platform: null },
  jvm_mapping_file: { part: 'jvm_mapping_file', kind: 'r8', platform: 'android' },
  ios_symbols: { part: 'symbols_archive', kind: null, platform: 'ios' },
  ndk_symbol_file: { part: 'ndk_symbol_file', kind: 'elf', platform: 'ndk' },
  flutter_symbol_file: { part: 'flutter_symbol_file', kind: 'elf', platform: 'flutter' },
  elf_symbol_file: { part: 'elf_symbol_file', kind: 'elf', platform: null },
};

/** The SymbolUploadMeta of a datadog-ci / Gradle plugin upload (`event` part plus the file part). */
export function srcmapUploadOf(parts: MultipartPart[]): { type: string; data: Buffer; meta: SymbolUploadMeta } {
  const eventPart = parts.find((p) => p.name === 'event');
  if (!eventPart) throw badRequest('Missing the "event" part');
  let event: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(eventPart.data.toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    event = parsed as Record<string, unknown>;
  } catch {
    throw badRequest('The "event" part must be a JSON object');
  }
  const type = typeof event.type === 'string' ? event.type : '';
  const spec = SRCMAP_TYPES[type];
  if (!spec) throw badRequest(`Unsupported upload type "${type}" (supported: ${Object.keys(SRCMAP_TYPES).join(', ')})`);
  const file = parts.find((p) => p.name === spec.part);
  if (!file) throw badRequest(`Missing the "${spec.part}" part`);
  const s = (k: string): string | null => {
    const v = event[k];
    return (typeof v === 'string' || typeof v === 'number') && String(v).trim() ? String(v).trim() : null;
  };
  const name =
    type === 'js_sourcemap'
      ? (s('minified_url') ?? file.filename)
      : type === 'react_native_sourcemap'
        ? (s('bundle_name') ?? file.filename)
        : type === 'elf_symbol_file'
          ? (s('filename') ?? file.filename)
          : type === 'ios_symbols'
            ? (s('name') ?? file.filename)
            : file.filename;
  const meta: SymbolUploadMeta = {
    kind: spec.kind,
    platform: spec.platform ?? (type === 'react_native_sourcemap' ? s('platform') : null),
    service: s('service'),
    version: s('version'),
    build: s('build') ?? s('build_number') ?? s('version_code'),
    name,
    // The NDK event's build_id is the app build's, not the library's GNU build id (read from the ELF).
    debugId: type === 'jvm_mapping_file' ? s('build_id') : type === 'elf_symbol_file' ? s('gnu_build_id') : null,
    arch: s('arch'),
    source: 'datadog-ci',
  };
  return { type, data: file.data, meta };
}

/**
 * Datadog-compatible endpoints, mounted at the root. Mobile SDKs configured with a custom endpoint
 * post here with the client token in DD-API-KEY; the browser SDK uses `?dd-api-key=` (CORS-simple
 * text/plain requests) or its `proxy` option (`?ddforward=`). Ingest keys work too (server-side
 * forwarders), as do Datadog `pub…` tokens for apps that accept their application id alone.
 */
export const mobileRootRoutes: Routes = (app, { ctx }) => {
  const limiter = new TokenBucketLimiter(ctx.config.rumRateLimit, ctx.config.rumRateLimit * 10);
  const telemetry = intakeLimits();
  const symbols = symbolLimits();
  const principals = new WeakMap<FastifyRequest, IntakePrincipal>();

  registerRawBodies(app, RUM_LIMITS);

  // The app (from the client token) decides CORS; resolving it first lets every response, body
  // parsing errors included, carry the right headers.
  app.addHook('onRequest', async (req, reply) => {
    if (!PUBLIC_PATHS.has(req.routeOptions.url ?? '')) return;
    let patterns: string[] | null = null;
    try {
      const token = credentialOf(req, intakeQuery(req).query);
      if (token?.startsWith(CLIENT_TOKEN_PREFIX)) patterns = (await appByToken(ctx, token))?.rum.allowedOrigins ?? null;
    } catch {
      // A malformed ddforward is reported by the handler.
    }
    applyRumCors(patterns, req, reply);
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    let status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    let message = err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      status = 413;
      message = 'Request body is too large';
    } else if (status >= 500 && !(err instanceof HttpError)) {
      // The URL may carry the client token: log the route pattern only.
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'mobile intake'} failed: ${errorMessage(err)}`, err);
      message = 'Internal server error';
    }
    if (status === 503) reply.header('retry-after', '30');
    return reply.code(status).send({ error: message });
  });

  async function callerOf(req: FastifyRequest, reply: FastifyReply, query: Query): Promise<Caller> {
    const token = credentialOf(req, query);
    if (token?.startsWith(CLIENT_TOKEN_PREFIX)) {
      const found = await appByToken(ctx, token);
      if (!found) throw unauthorized('Invalid or revoked client token');
      const origin = headerOf(req, 'origin');
      // Native SDKs send no Origin: CORS only concerns browsers.
      if (origin && !applyRumCors(found.rum.allowedOrigins, req, reply)) throw new HttpError(403, `Origin ${origin} is not allowed for this application`);
      return { auth: { mode: 'token', app: found }, app: found, bucket: `app:${found.rum.id}` };
    }
    if (token && KEY_PREFIXES.some((p) => token.startsWith(p))) {
      const principal = await authenticateKey(ctx, token);
      return { auth: { mode: 'key', principal }, app: null, bucket: `key:${principal.keyId ?? principal.name}` };
    }
    // A Datadog client token (pub…) or none: events resolve by application id (apps that allow it).
    return { auth: { mode: 'open' }, app: null, bucket: `open:${(token ?? '').slice(0, 64)}` };
  }

  function throttle(reply: FastifyReply, caller: Caller, cost: number): void {
    const wait = limiter.take(caller.bucket, Math.max(1, cost));
    if (wait > 0) {
      reply.header('retry-after', String(wait));
      throw new HttpError(429, `Rate limit exceeded: at most ${ctx.config.rumRateLimit} events per second per application (OPSVORN_RUM_RATE_LIMIT)`);
    }
  }

  function requireCredential(caller: Caller, what: string): void {
    if (caller.auth.mode === 'open') throw unauthorized(`${what} need an Opsvorn client token (vrc_…) or an ingest key in DD-API-KEY`);
  }

  async function rumEvents(req: FastifyRequest, reply: FastifyReply, caller: Caller, query: Query) {
    const { buffer } = await decodeBody(req, RUM_LIMITS);
    if (!buffer.length) throw badRequest('Request body is empty');
    const payload = parseDdRumPayload(buffer, DD_MAX_EVENTS);
    if (!payload.events.length) {
      const error = payload.errors[0] ?? 'No events in payload';
      return reply.code(400).send({ error, errors: payload.errors.length ? payload.errors : [error] });
    }
    throttle(reply, caller, payload.events.length);
    const result = await ingestDatadogRum(ctx, payload.events, {
      auth: caller.auth,
      source: query.ddsource ?? null,
      tags: query.ddtags ?? null,
      userAgent: headerOf(req, 'user-agent'),
      country: countryOf(req.headers),
    });
    const errors = [...payload.errors, ...(result.errors ?? [])].slice(0, 10);
    const rejected = result.rejected + payload.invalid;
    if (!result.accepted && !result.dropped) {
      const error = errors[0] ?? 'No valid events in payload';
      return reply.code(400).send({ error, errors: errors.length ? errors : [error] });
    }
    return reply.code(202).send({ accepted: result.accepted, rejected, dropped: result.dropped, ...(errors.length ? { errors } : {}) });
  }

  async function rumLogs(req: FastifyRequest, reply: FastifyReply, caller: Caller, query: Query) {
    requireCredential(caller, 'Logs');
    const defaults: DatadogLogDefaults = {
      ddsource: query.ddsource || undefined,
      ddtags: joinTags(caller.app ? `env:${caller.app.rum.env}` : null, query.ddtags),
      service: query.service || caller.app?.rum.service,
      hostname: query.hostname || undefined,
    };
    const { buffer } = await decodeBody(req, telemetry);
    // SDKs send JSON arrays or NDJSON, the browser SDK as text/plain: let the parser detect JSON.
    const c = parseDatadogLogs(buffer, looksLikeJson(buffer) ? '' : mediaType(req), defaults);
    throttle(reply, caller, c.records.length);
    return datadogReply(reply, await deliver(ctx, 'logs', 'datadog', c, buffer.length), c.invalid);
  }

  async function rumSpans(req: FastifyRequest, reply: FastifyReply, caller: Caller, query: Query) {
    requireCredential(caller, 'Traces');
    const { buffer } = await decodeBody(req, telemetry);
    const c = parseDatadogSpans(buffer, {
      service: caller.app?.rum.service ?? null,
      env: caller.app?.rum.env ?? null,
      source: query.ddsource ?? null,
      tags: query.ddtags ?? null,
    });
    throttle(reply, caller, c.records.length);
    return datadogReply(reply, await deliver(ctx, 'spans', 'datadog', c, buffer.length), c.invalid);
  }

  for (const path of PUBLIC_PATHS) {
    app.options(path, async (_req, reply) => {
      if (reply.hasHeader('access-control-allow-origin')) {
        reply.header('access-control-allow-methods', 'POST, OPTIONS');
        reply.header('access-control-allow-headers', ALLOWED_HEADERS);
        reply.header('access-control-max-age', '86400');
      }
      return reply.code(204).send();
    });
  }

  app.post(MOBILE_PATHS.rum, { bodyLimit: Math.max(RUM_LIMITS.maxBodyBytes, telemetry.maxBodyBytes) }, async (req, reply) => {
    const { forward, query } = intakeQuery(req);
    const caller = await callerOf(req, reply, query);
    switch (forward ?? MOBILE_PATHS.rum) {
      case MOBILE_PATHS.rum:
        return rumEvents(req, reply, caller, query);
      case '/api/v2/logs':
        return rumLogs(req, reply, caller, query);
      case '/api/v2/spans':
        return rumSpans(req, reply, caller, query);
      // Session replay and profiling are not stored; accept them so the SDK doesn't retry.
      case '/api/v2/replay':
      case '/api/v2/profile':
        return reply.code(202).send({});
      default:
        throw notFound(`Forwarded path ${forward}`);
    }
  });

  app.post(MOBILE_PATHS.logs, { bodyLimit: telemetry.maxBodyBytes }, async (req, reply) => {
    const { query } = intakeQuery(req);
    return rumLogs(req, reply, await callerOf(req, reply, query), query);
  });

  app.post(MOBILE_PATHS.traces, { bodyLimit: telemetry.maxBodyBytes }, async (req, reply) => {
    const { query } = intakeQuery(req);
    return rumSpans(req, reply, await callerOf(req, reply, query), query);
  });

  // datadog-ci (sourcemaps, react-native, dsyms, flutter-symbols, elf-symbols) and the Datadog Gradle
  // plugin: multipart with an `event` JSON part. The API key is checked before the body is read.
  app.post(
    MOBILE_PATHS.srcmap,
    {
      bodyLimit: symbols.maxBodyBytes,
      onRequest: async (req) => {
        const key = extractKeyFrom(req.headers, req.query);
        if (!key) throw unauthorized('Missing API key: set DATADOG_API_KEY to an Opsvorn ingest key (vgi_…)');
        principals.set(req, await authenticateKey(ctx, key));
      },
    },
    async (req, reply) => {
      const principal = principals.get(req);
      if (!principal) throw unauthorized();
      const boundary = boundaryOf(String(req.headers['content-type'] ?? ''));
      if (!boundary) throw unsupportedType(mediaType(req), 'multipart/form-data');
      const { buffer } = await decodeBody(req, symbols);
      const { type, data, meta } = srcmapUploadOf(multipartOf(buffer, boundary));
      const outcome = await storeSymbols(ctx, data, { ...meta, userId: principal.userId }, { waitMs: 2000 });
      await audit(ctx, req, 'mobile_symbols.upload', 'mobile_symbol_file', outcome.files[0]?.id ?? null, {
        source: 'datadog-ci',
        type,
        key: principal.name,
        files: outcome.files.length,
        service: meta.service ?? null,
        version: meta.version ?? null,
      });
      return reply.code(202).send({ files: outcome.files.length, replaced: outcome.replaced, resymbolication: outcome.resymbolication });
    },
  );
};
