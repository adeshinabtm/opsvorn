import type { FastifyReply, FastifyRequest } from 'fastify';
import { asc, count, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { appsecOsvCache, appsecVulns, channels, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, HttpError, notFound } from '../lib/util';
import { acceptsNotices, recentCves } from '../security/appsec/cve-notices';
import { addDenylistEntry, denylistDocument, denylistValue, listDenylist, removeDenylistEntry, updateDenylistEntry, type DenylistFormat } from '../security/appsec/denylist';
import { digestPreview, getDigestState, sendDigest } from '../security/appsec/digest';
import { findingDetail, listFindings, pickCaseProject, setFindingCase, updateFindings, vulnRecord } from '../security/appsec/findings';
import { iacRuleList, listScans, MAX_SCAN_BYTES, runScan } from '../security/appsec/scans';
import { apiInventory, deleteSpec, getSpec, listSpecs, MAX_SPEC_BYTES, putSpec } from '../security/appsec/inventory';
import { normalizeCidr, normalizeIp } from '../security/appsec/ip';
import { importOsvDump } from '../security/appsec/osv';
import { appsecOverview } from '../security/appsec/overview';
import { MANIFEST_FORMATS, type ManifestFormat } from '../security/appsec/parsers';
import { detectPayloads } from '../security/appsec/rules';
import {
  deleteSbom,
  ingestManifest,
  licenseSummaries,
  listLibraries,
  listRuntimeDependencies,
  listSboms,
  MAX_MANIFEST_BYTES,
  relicenseAll,
  rescanService,
  sbomPackages,
  syncAll,
} from '../security/appsec/sca';
import { runAppsecScan, SPAN_LAG_MS, splitTarget } from '../security/appsec/scanner';
import { SECRET_RULES } from '../security/appsec/secrets';
import { appsecSettings, getOsvState, getScanState, saveAppsecSettings } from '../security/appsec/settings';
import { attackStats, getSignal, ipSummary, listAttackEvents, listSignals, RULE_LIST, signalDetail, updateSignal } from '../security/appsec/signals';
import {
  APPSEC_SEVERITIES,
  ATTACK_RULES,
  ENDPOINT_STATUSES,
  FINDING_KINDS,
  FINDING_STATUSES,
  SIGNAL_STATUSES,
  type AppsecSettings,
  type AppsecSettingsResponse,
  type AppsecSeverity,
  type DenylistEntry,
} from '../security/appsec/types';
import { audit, parse, pid, zId, type Routes } from './helpers';

const MB = 1024 * 1024;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_RANGE = 31 * DAY;

const ENDPOINT_TAGS = ['unauthenticated', 'pii', 'public', 'under_attack', 'deprecated', 'errors'] as const;
const DENYLIST_FORMATS = ['json', 'text', 'nginx', 'haproxy', 'envoy'] as const satisfies readonly DenylistFormat[];
const IAC_FORMATS = ['kubernetes', 'terraform-plan', 'dockerfile'] as const;
const manifestFormats = Object.keys(MANIFEST_FORMATS) as [ManifestFormat, ...ManifestFormat[]];

// Case priority for a finding severity (cases use P1–P5).
const CASE_PRIORITY: Record<AppsecSeverity, string> = { critical: 'P1', high: 'P2', medium: 'P3', low: 'P4' };

// ------------------------------------------------------------------------------------------ parsing

const split = (s: string | undefined) =>
  (s ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/** Comma-separated list restricted to known values. */
const csv = <T extends string>(values: readonly T[]) =>
  z
    .string()
    .max(1000)
    .optional()
    .transform((s, c) => {
      const out: T[] = [];
      for (const part of split(s)) {
        if (!(values as readonly string[]).includes(part)) {
          c.addIssue({ code: 'custom', message: `Unknown value "${part}" (expected ${values.join(', ')})` });
          return z.NEVER;
        }
        out.push(part as T);
      }
      return out.length ? out : undefined;
    });

/** Comma-separated free-form names (services, teams, ecosystems). */
const names = z
  .string()
  .max(4000)
  .optional()
  .transform((s) => {
    const out = split(s).map((x) => x.slice(0, 200));
    return out.length ? out : undefined;
  });

const zBool = z
  .enum(['1', '0', 'true', 'false'])
  .optional()
  .transform((v) => (v === undefined ? undefined : v === '1' || v === 'true'));
const zText = (max: number) => z.string().trim().max(max);
const zOptText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);
const zLimit = (def: number, max: number) => z.coerce.number().int().min(1).max(max).default(def);
const zOffset = z.coerce.number().int().min(0).max(1_000_000).default(0);

/** Epoch milliseconds or an ISO timestamp. */
const zWhen = z
  .string()
  .max(40)
  .optional()
  .transform((v, c) => {
    if (!v) return undefined;
    const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
    if (!Number.isFinite(n)) {
      c.addIssue({ code: 'custom', message: `Invalid time "${v}"` });
      return z.NEVER;
    }
    return new Date(n);
  });

/** A future instant given as minutes from now or an ISO timestamp (null clears it). */
function expiry(b: { minutes?: number | null; expiresAt?: string | null }): Date | null | undefined {
  if (b.minutes !== undefined) return b.minutes === null ? null : new Date(Date.now() + b.minutes * 60_000);
  if (b.expiresAt === undefined) return undefined;
  if (b.expiresAt === null) return null;
  const d = new Date(b.expiresAt);
  if (Number.isNaN(d.getTime())) throw badRequest('expiresAt must be an ISO timestamp');
  return d;
}

function range(q: { from?: Date; to?: Date }, def: number): { from: Date; to: Date } {
  const to = q.to ?? new Date();
  const from = q.from ?? new Date(to.getTime() - def);
  if (from.getTime() >= to.getTime()) throw badRequest('from must be before to');
  if (to.getTime() - from.getTime() > MAX_RANGE) throw badRequest('the time range is limited to 31 days');
  return { from, to };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !Buffer.isBuffer(v);

/** The request body as text, whatever parser produced it. */
function rawText(body: unknown): string {
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  if (typeof body === 'string') return body;
  if (body === undefined || body === null) return '';
  return JSON.stringify(body);
}

/** True when the request body wraps the document as `{content: "...", ...metadata}`. */
const isEnvelope = (body: unknown): body is Record<string, unknown> & { content: string } => isObj(body) && typeof body.content === 'string';

const userOf = (req: FastifyRequest) => req.user!;
const sourceOf = (req: FastifyRequest) => (req.user?.via === 'api_key' ? 'api' : 'ui');

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const list = (Array.isArray(header) ? header.join(',') : header).split(',').map((s) => s.trim().replace(/^W\//, ''));
  return list.includes('*') || list.includes(etag);
}

async function sendDenylist(ctx: Ctx, req: FastifyRequest, reply: FastifyReply, format: DenylistFormat) {
  const doc = await denylistDocument(ctx, await appsecSettings(ctx), format);
  reply.header('etag', doc.etag).header('cache-control', 'no-cache');
  if (etagMatches(req.headers['if-none-match'], doc.etag)) return reply.code(304).send();
  return reply.type(doc.contentType).send(doc.body);
}

// ------------------------------------------------------------------------------------------ schemas

const sev = z.enum(APPSEC_SEVERITIES);
const cveFilter = z.object({
  minSeverity: z.enum([...APPSEC_SEVERITIES, 'all']),
  keywords: z.array(z.string().trim().min(1).max(50)).max(20),
});

const settingsBody = z.object({
  osvMode: z.enum(['online', 'offline']).optional(),
  osvUrl: z
    .string()
    .trim()
    .max(500)
    .regex(/^https?:\/\/[^\s/]+\S*$/i, 'osvUrl must be an http(s) URL')
    .optional(),
  osvCacheHours: z.number().int().min(1).max(720).optional(),
  licenseDeny: z.array(zText(100).min(1)).max(200).optional(),
  pagingServiceId: zId.nullable().optional(),
  pageSeverity: sev.optional(),
  detection: z
    .object({
      enabled: z.boolean(),
      logs: z.boolean(),
      windowMinutes: z.number().int().min(1).max(1440),
      bruteForceThreshold: z.number().int().min(3).max(100_000),
      credentialStuffingUsers: z.number().int().min(2).max(10_000),
      autoResolveHours: z.number().int().min(1).max(24 * 90),
      allowlist: z.array(zText(64).min(1)).max(500),
    })
    .partial()
    .optional(),
  denylist: z
    .object({
      enabled: z.boolean(),
      autoBlock: z.boolean(),
      autoBlockSeverity: sev,
      autoBlockMinutes: z.number().int().min(5).max(60 * 24 * 90),
    })
    .partial()
    .optional(),
  cveNotices: cveFilter.extend({ enabled: z.boolean(), channelIds: z.array(zId).max(20) }).partial().optional(),
  digest: z
    .object({
      enabled: z.boolean(),
      channelIds: z.array(zId).max(50),
      dayOfWeek: z.number().int().min(0).max(6),
      hour: z.number().int().min(0).max(23),
    })
    .partial()
    .optional(),
});

const findingQuery = z.object({
  kind: csv(FINDING_KINDS),
  status: csv(FINDING_STATUSES),
  severity: csv(APPSEC_SEVERITIES),
  service: names,
  team: names,
  ecosystem: names,
  reachable: zBool,
  assignee: zOptText(64),
  rule: zOptText(300),
  q: zOptText(200),
  sort: z.enum(['severity', 'score', 'first_seen', 'last_seen', 'service']).optional(),
  limit: zLimit(50, 500),
  offset: zOffset,
});

const findingPatch = z.object({
  status: z.enum(FINDING_STATUSES).optional(),
  reason: zText(2000).nullish(),
  until: z.string().max(40).nullish(),
  assigneeId: zId.nullish(),
});

const bulkBody = findingPatch.extend({ ids: z.array(zId).min(1).max(1000) });

const caseBody = z.object({
  title: zOptText(300),
  priority: z.enum(['P1', 'P2', 'P3', 'P4', 'P5']).optional(),
  projectId: zOptText(100),
});

const sbomMeta = {
  service: zOptText(200),
  manifest: zOptText(300),
  filename: zOptText(300),
  format: z.enum(manifestFormats).optional(),
  version: zOptText(100),
};
const sbomQuery = z.object({ ...sbomMeta, source: z.enum(['ci', 'api']).optional() });
const sbomEnvelope = z.object({ ...sbomMeta, content: z.string().min(1, 'content is empty') });

const libraryQuery = z.object({
  q: zOptText(200),
  ecosystem: names,
  service: names,
  license: zOptText(100),
  vulnerable: zBool,
  direct: zBool,
  limit: zLimit(100, 1000),
  offset: zOffset,
});

const serviceParam = z.object({ service: zText(200).min(1) });

const inventoryQuery = z.object({ service: names, status: csv(ENDPOINT_STATUSES), tag: csv(ENDPOINT_TAGS), q: zOptText(200) });

const signalQuery = z.object({
  status: csv(SIGNAL_STATUSES),
  rule: csv(ATTACK_RULES),
  severity: csv(APPSEC_SEVERITIES),
  service: zOptText(200),
  ip: zOptText(64),
  q: zOptText(200),
  from: zWhen,
  to: zWhen,
  limit: zLimit(50, 500),
  offset: zOffset,
});

const signalPatch = z.object({ status: z.enum(SIGNAL_STATUSES).optional(), note: zText(2000).nullish() });

const blockBody = z.object({ minutes: z.number().int().min(1).max(525_600).nullish(), reason: zOptText(500) });

const eventQuery = z.object({
  from: zWhen,
  to: zWhen,
  rule: csv(ATTACK_RULES),
  ip: zOptText(64),
  service: zOptText(200),
  signal: zId.optional(),
  limit: zLimit(100, 1000),
  before: z.coerce.number().int().positive().optional(),
});

const statsQuery = z.object({ from: zWhen, to: zWhen, service: zOptText(200) });

const ruleTestBody = z.object({
  url: z.string().max(8192).optional(),
  path: z.string().max(8192).optional(),
  query: z.string().max(8192).optional(),
  userAgent: z.string().max(2048).optional(),
  headers: z.record(z.string().max(100), z.string().max(8192)).optional(),
  body: z.string().max(65_536).optional(),
  status: z.number().int().min(100).max(599).optional(),
});

const denyAdd = z
  .object({
    value: zOptText(64),
    values: z.array(zText(64).min(1)).max(500).optional(),
    reason: zOptText(500),
    minutes: z.number().int().min(1).max(525_600).nullish(),
    expiresAt: z.string().max(40).nullish(),
  })
  .refine((b) => b.value || b.values?.length, 'value is required');

const denyPatch = z.object({
  reason: zText(500).optional(),
  minutes: z.number().int().min(1).max(525_600).nullish(),
  expiresAt: z.string().max(40).nullish(),
});

const formatQuery = z.object({ format: z.enum(DENYLIST_FORMATS).default('json') });

const scanMeta = {
  service: zOptText(200),
  filename: zOptText(300),
  format: z.enum(IAC_FORMATS).optional(),
};
const scanQuery = z.object({ ...scanMeta, kind: z.enum(['iac', 'secrets']).optional(), source: z.enum(['ci', 'api']).optional() });
const scanEnvelope = z.object({ ...scanMeta, kind: z.enum(['iac', 'secrets']), content: z.string().min(1, 'content is empty') });
const scanListQuery = z.object({ kind: z.enum(['iac', 'secrets']).optional(), limit: zLimit(50, 500), offset: zOffset });

const vulnParam = z.object({ id: zText(100).regex(/^[A-Za-z0-9._:-]{3,}$/, 'Invalid vulnerability id') });

/** Runs a service call and turns plain errors (parsers, archives) into 400s. */
async function asBadRequest<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw badRequest((err as Error).message);
  }
}

// ------------------------------------------------------------------------------------------- routes

export const appsecRoutes: Routes = (app, { ctx, engine }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // Raw uploads (SBOMs, lockfiles, specs, IaC, OSV dumps) arrive with whatever content type the CI tool
  // picks; these parsers only apply to this module's routes.
  app.addContentTypeParser(['application/zip', 'application/x-zip-compressed', 'application/octet-stream'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  // ------------------------------------------------------------------------------------- overview

  app.get('/appsec/overview', viewer, async () => appsecOverview(ctx));

  app.get('/appsec/settings', viewer, async (): Promise<AppsecSettingsResponse> => {
    const [settings, osv, scan, digest, [vulns], [cached], svc, ch] = await Promise.all([
      appsecSettings(ctx),
      getOsvState(ctx),
      getScanState(ctx),
      getDigestState(ctx),
      ctx.db.select({ n: count() }).from(appsecVulns),
      ctx.db.select({ n: count() }).from(appsecOsvCache),
      ctx.db.select({ id: services.id, name: services.name }).from(services).orderBy(asc(services.name)),
      ctx.db.select({ id: channels.id, name: channels.name, type: channels.type, enabled: channels.enabled }).from(channels).orderBy(asc(channels.name)),
    ]);
    return {
      settings,
      status: {
        osv: { vulns: Number(vulns?.n ?? 0), cached: Number(cached?.n ?? 0), lastSyncAt: osv.lastSyncAt, lastError: osv.lastError },
        scanner: { spansWatermark: scan.spans?.ts ?? null, logsWatermark: scan.logs, lastRunAt: scan.lastRunAt, lastError: scan.lastError },
        digest: { lastSentAt: digest.lastSentAt },
      },
      services: svc,
      channels: ch.map((c) => ({ id: c.id, type: c.type, name: c.name, acceptsNotices: acceptsNotices(c) })),
    };
  });

  app.put('/appsec/settings', admin, async (req) => {
    const body = parse(settingsBody, req.body);
    const patch = body as Partial<AppsecSettings>;
    if (body.detection?.allowlist) {
      patch.detection = {
        ...body.detection,
        allowlist: body.detection.allowlist.map((v) => {
          const net = normalizeCidr(v);
          if (!net) throw badRequest(`allowlist: "${v}" is not an IP address or CIDR block`);
          return net;
        }),
      } as AppsecSettings['detection'];
    }
    if (body.licenseDeny) patch.licenseDeny = [...new Set(body.licenseDeny)];
    if (body.pagingServiceId) {
      const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, body.pagingServiceId));
      if (!s) throw badRequest('unknown paging service');
    }
    if (body.digest?.channelIds?.length) {
      const known = new Set((await ctx.db.select({ id: channels.id }).from(channels)).map((c) => c.id));
      const missing = body.digest.channelIds.find((id) => !known.has(id));
      if (missing) throw badRequest(`unknown notification channel ${missing}`);
    }
    const before = await appsecSettings(ctx);
    if (body.cveNotices) {
      const watch = { ...before.cveNotices, ...body.cveNotices };
      watch.channelIds = [...new Set(watch.channelIds)];
      watch.keywords = [...new Set(watch.keywords)];
      if (watch.enabled) {
        const available = await ctx.db.select({ id: channels.id, type: channels.type, enabled: channels.enabled }).from(channels);
        const eligible = new Set(available.filter(acceptsNotices).map((c) => c.id));
        if (!watch.channelIds.length || watch.channelIds.some((id) => !eligible.has(id))) throw badRequest('Choose enabled, non-paging channels for CVE notices.');
      }
      patch.cveNotices = watch;
    }
    const settings = await saveAppsecSettings(ctx, patch);
    if (JSON.stringify(before.licenseDeny) !== JSON.stringify(settings.licenseDeny)) await relicenseAll(ctx, settings);
    await audit(ctx, req, 'appsec.settings.update', 'appsec_settings', null, { fields: Object.keys(body) });
    if (settings.cveNotices.enabled && JSON.stringify(before.cveNotices) !== JSON.stringify(settings.cveNotices)) engine.trigger('appsec-cve-notices');
    return { settings };
  });

  app.post('/appsec/cve-notices/preview', admin, async (req) => {
    const items = await recentCves(ctx.db, parse(cveFilter, req.body));
    return { total: items.length, items: items.slice(0, 10) };
  });

  app.get('/appsec/digest/preview', viewer, async () => digestPreview(ctx));

  app.post('/appsec/digest/send', admin, async (req) => {
    const out = await sendDigest(ctx);
    await audit(ctx, req, 'appsec.digest.send', 'appsec_settings', null, { channels: out.results.length, failed: out.results.filter((r) => !r.ok && !r.skipped).length });
    return out;
  });

  // ---------------------------------------------------------------------------------- dependencies

  // The body is the manifest itself (CI: `curl --data-binary @bom.json '…/sbom?service=checkout'`) or a
  // JSON envelope `{service, content, filename?, format?, manifest?, version?}` (the web upload).
  // `/appsec/sbom` is the documented CI endpoint, `/appsec/sboms` the collection the web app uses.
  const uploadSbom = async (req: FastifyRequest, reply: FastifyReply) => {
    const q = parse(sbomQuery, req.query);
    const meta = isEnvelope(req.body) ? parse(sbomEnvelope, { ...q, ...req.body }) : { ...q, content: rawText(req.body) };
    const result = await ingestManifest(ctx, {
      service: meta.service ?? null,
      manifest: meta.manifest ?? null,
      filename: meta.filename ?? null,
      format: meta.format ?? null,
      version: meta.version ?? null,
      content: meta.content,
      source: q.source ?? sourceOf(req),
      userId: userOf(req).id,
    });
    await audit(ctx, req, 'appsec.sbom.upload', 'appsec_sbom', result.sbom.id, {
      service: result.sbom.service,
      manifest: result.sbom.manifest,
      format: result.sbom.format,
      packages: result.packages,
    });
    reply.code(201);
    return result;
  };
  app.post('/appsec/sboms', { ...responder, bodyLimit: MAX_MANIFEST_BYTES + MB }, uploadSbom);
  app.post('/appsec/sbom', { ...responder, bodyLimit: MAX_MANIFEST_BYTES + MB }, uploadSbom);

  app.get('/appsec/sboms', viewer, async (req) => {
    const q = parse(z.object({ service: zOptText(200), current: zBool, limit: zLimit(50, 500), offset: zOffset }), req.query);
    return listSboms(ctx, { service: q.service, currentOnly: q.current ?? false, limit: q.limit, offset: q.offset });
  });

  app.get('/appsec/sboms/:id', viewer, async (req) => sbomPackages(ctx, pid(req)));

  app.delete('/appsec/sboms/:id', responder, async (req) => {
    const id = pid(req);
    const out = await deleteSbom(ctx, id);
    await audit(ctx, req, 'appsec.sbom.delete', 'appsec_sbom', id, out);
    return out;
  });

  app.post('/appsec/services/:service/rescan', responder, async (req) => {
    const { service } = parse(serviceParam, req.params);
    const settings = await appsecSettings(ctx);
    const out = await ctx.mutex.run(`appsec-sca:${service}`, () => rescanService(ctx, service, settings));
    await audit(ctx, req, 'appsec.service.rescan', 'appsec_service', service, out.findings as unknown as Record<string, unknown>);
    return out;
  });

  app.get('/appsec/libraries', viewer, async (req) => {
    const q = parse(libraryQuery, req.query);
    return listLibraries(ctx, q);
  });

  app.get('/appsec/licenses', viewer, async () => {
    const settings = await appsecSettings(ctx);
    return { deny: settings.licenseDeny, licenses: await licenseSummaries(ctx, settings.licenseDeny) };
  });

  app.get('/appsec/runtime-dependencies', viewer, async (req) => {
    const q = parse(z.object({ service: zOptText(200) }), req.query);
    return { dependencies: await listRuntimeDependencies(ctx, q.service) };
  });

  app.get('/appsec/vulnerabilities/:id', viewer, async (req) => {
    const { id } = parse(vulnParam, req.params);
    const [v] = await ctx.db
      .select()
      .from(appsecVulns)
      .where(or(eq(appsecVulns.id, id), sql`${appsecVulns.aliases} @> ${JSON.stringify([id])}::jsonb`))
      .limit(1);
    if (!v) throw notFound('Vulnerability');
    const affected = await listFindings(ctx, { kind: ['vulnerability'], ruleId: v.id, sort: 'severity', limit: 200, offset: 0 });
    return { vuln: vulnRecord(v), findings: affected.findings, total: affected.total };
  });

  // An OSV export (all.zip of an ecosystem, a JSON array or JSON lines) for air-gapped installs.
  app.post('/appsec/osv/import', { ...admin, bodyLimit: 200 * MB }, async (req) => {
    const input = Buffer.isBuffer(req.body) ? req.body : rawText(req.body);
    if (!input.length) throw badRequest('the body is empty: post an OSV zip, a JSON array or JSON lines');
    const imported = await asBadRequest(() => importOsvDump(ctx, input));
    const sync = await syncAll(ctx);
    await audit(ctx, req, 'appsec.osv.import', 'appsec_settings', null, { ...imported, bytes: input.length });
    return { ...imported, sync };
  });

  app.post('/appsec/osv/sync', admin, async (req) => {
    const b = parse(z.object({ force: z.boolean().optional() }), req.body ?? {});
    const out = await syncAll(ctx, { force: b.force });
    await audit(ctx, req, 'appsec.osv.sync', 'appsec_settings', null, { services: out.services, error: out.error });
    return out;
  });

  // -------------------------------------------------------------------------------------- findings

  app.get('/appsec/findings', viewer, async (req) => {
    const q = parse(findingQuery, req.query);
    const assigneeId = q.assignee === 'me' ? userOf(req).id : q.assignee ? parse(zId, q.assignee) : undefined;
    return listFindings(ctx, {
      kind: q.kind,
      status: q.status,
      severity: q.severity,
      service: q.service,
      team: q.team,
      ecosystem: q.ecosystem,
      reachable: q.reachable,
      assigneeId,
      ruleId: q.rule,
      q: q.q,
      sort: q.sort,
      limit: q.limit,
      offset: q.offset,
    });
  });

  app.get('/appsec/findings/:id', viewer, async (req) => findingDetail(ctx, pid(req)));

  app.patch('/appsec/findings/:id', responder, async (req) => {
    const id = pid(req);
    const patch = parse(findingPatch, req.body);
    if (!Object.values(patch).some((v) => v !== undefined)) throw badRequest('nothing to change');
    const changed = await updateFindings(ctx, [id], patch, userOf(req).id);
    if (!changed) throw notFound('Finding');
    await audit(ctx, req, 'appsec.finding.update', 'appsec_finding', id, patch);
    return findingDetail(ctx, id);
  });

  app.post('/appsec/findings/bulk', responder, async (req) => {
    const { ids, ...patch } = parse(bulkBody, req.body);
    if (!Object.values(patch).some((v) => v !== undefined)) throw badRequest('nothing to change');
    const updated = await updateFindings(ctx, [...new Set(ids)], patch, userOf(req).id);
    await audit(ctx, req, 'appsec.finding.bulk', 'appsec_finding', null, { ...patch, count: updated });
    return { updated };
  });

  // Opens a case through the Cases API (same server, same credentials) and links it to the finding.
  // Contract: GET /api/v1/case-projects (a list of { id, key, name, archived }) and POST /api/v1/cases
  // ({ projectId, title, description, priority P1–P5, labels, source: { kind: 'finding', ref, title, url } },
  // answering the case with its id). The Cases API links the finding from the source.
  app.post('/appsec/findings/:id/case', responder, async (req, reply) => {
    const id = pid(req);
    const body = parse(caseBody, req.body ?? {});
    const detail = await findingDetail(ctx, id);
    const f = detail.finding;
    if (f.caseId) return { caseId: f.caseId, caseUrl: f.caseUrl, created: false };
    const headers: Record<string, string> = { accept: 'application/json' };
    for (const h of ['cookie', 'authorization', 'origin', 'referer', 'host', 'x-forwarded-host', 'x-forwarded-proto', 'sec-fetch-site', 'user-agent']) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    const cases = async (method: 'GET' | 'POST', path: string, payload?: unknown) => {
      const res = await app.inject({
        method,
        url: `/api/v1${path}`,
        headers: payload === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
      });
      let json: unknown = null;
      try {
        json = res.json();
      } catch {
        // not JSON
      }
      if (res.statusCode < 400) return json;
      const out = isObj(json) ? json : {};
      const msg = typeof out.error === 'string' ? out.error : typeof out.message === 'string' ? out.message : `HTTP ${res.statusCode}`;
      throw new HttpError(res.statusCode >= 500 ? 502 : res.statusCode, `The case could not be created: ${msg}`);
    };
    const projects = await cases('GET', '/case-projects').catch((err: unknown) => {
      if (err instanceof HttpError && (err.statusCode === 404 || err.statusCode === 405)) {
        throw new HttpError(501, 'Case management is not available on this server: copy the finding as Markdown instead');
      }
      throw err;
    });
    const project = pickCaseProject(projects, body.projectId);
    if (!project) {
      if (body.projectId) throw notFound('Case project');
      throw conflict('There is no case project yet: create one under Cases, then open the case again');
    }
    const url = `${ctx.config.baseUrl.replace(/\/+$/, '')}/app-security/findings?id=${f.id}`;
    const out = await cases('POST', '/cases', {
      projectId: project.id,
      title: body.title ?? `[AppSec] ${f.title}${f.service ? ` (${f.service})` : ''}`.slice(0, 300),
      description: detail.markdown.slice(0, 50_000),
      priority: body.priority ?? CASE_PRIORITY[f.severity],
      labels: ['appsec', f.kind, ...(f.service ? [`service:${f.service}`.slice(0, 100)] : [])],
      source: { kind: 'finding', ref: f.id, title: f.title.slice(0, 300), url },
      ...(f.assignee ? { assigneeId: f.assignee.id } : {}),
      ...(f.team ? { team: f.team.slice(0, 80) } : {}),
    });
    const c = isObj(out) ? out : {};
    const caseId = typeof c.id === 'string' || typeof c.id === 'number' ? String(c.id) : '';
    if (!caseId) throw new HttpError(502, 'The Cases API returned no case id');
    // The id survives project key renames, unlike the case key (SEC-12).
    const caseUrl = `/cases/${encodeURIComponent(caseId)}`;
    await setFindingCase(ctx, id, caseId, caseUrl);
    await audit(ctx, req, 'appsec.finding.case', 'appsec_finding', id, { caseId });
    reply.code(201);
    return { caseId, caseUrl, created: true };
  });

  // --------------------------------------------------------------------------------- API inventory

  app.get('/appsec/api/endpoints', viewer, async (req) => {
    const q = parse(inventoryQuery, req.query);
    return apiInventory(ctx, { service: q.service, status: q.status, tag: q.tag, q: q.q });
  });

  app.get('/appsec/api/specs', viewer, async () => ({ specs: await listSpecs(ctx) }));

  app.get('/appsec/api/specs/:service', viewer, async (req) => getSpec(ctx, parse(serviceParam, req.params).service));

  // The body is the OpenAPI / Swagger document (JSON or YAML) or `{content: "..."}`.
  app.put('/appsec/api/specs/:service', { ...responder, bodyLimit: MAX_SPEC_BYTES + MB }, async (req) => {
    const { service } = parse(serviceParam, req.params);
    const raw = isEnvelope(req.body) && !('openapi' in req.body) && !('swagger' in req.body) ? req.body.content : rawText(req.body);
    if (!raw.trim()) throw badRequest('the spec is empty');
    const spec = await putSpec(ctx, service, raw, userOf(req).id);
    await audit(ctx, req, 'appsec.spec.put', 'appsec_spec', service, { operations: spec.operations, version: spec.version });
    return spec;
  });

  app.delete('/appsec/api/specs/:service', responder, async (req, reply) => {
    const { service } = parse(serviceParam, req.params);
    await deleteSpec(ctx, service);
    await audit(ctx, req, 'appsec.spec.delete', 'appsec_spec', service);
    return reply.code(204).send();
  });

  // --------------------------------------------------------------------------------------- attacks

  app.get('/appsec/signals', viewer, async (req) => {
    const q = parse(signalQuery, req.query);
    return listSignals(ctx, q);
  });

  app.get('/appsec/signals/:id', viewer, async (req) => signalDetail(ctx, pid(req)));

  app.patch('/appsec/signals/:id', responder, async (req) => {
    const id = pid(req);
    const patch = parse(signalPatch, req.body);
    if (patch.status === undefined && patch.note === undefined) throw badRequest('nothing to change');
    const signal = await updateSignal(ctx, id, patch, userOf(req).id);
    await audit(ctx, req, 'appsec.signal.update', 'appsec_signal', id, patch);
    return signal;
  });

  app.post('/appsec/signals/:id/block', responder, async (req, reply) => {
    const id = pid(req);
    const b = parse(blockBody, req.body ?? {});
    const signal = await getSignal(ctx, id);
    if (!normalizeIp(signal.ip)) throw badRequest('this signal has no client IP address to block');
    const { entry, created } = await addDenylistEntry(ctx, {
      value: signal.ip,
      reason: b.reason ?? `${signal.ruleName}: ${signal.title}`,
      expiresAt: b.minutes === undefined ? undefined : b.minutes === null ? null : new Date(Date.now() + b.minutes * 60_000),
      signalId: signal.id,
      source: 'manual',
      userId: userOf(req).id,
    });
    await audit(ctx, req, 'appsec.denylist.add', 'appsec_denylist', entry.id, { value: entry.value, signalId: signal.id });
    reply.code(created ? 201 : 200);
    return { entry: await denylistEntry(ctx, entry.id), created };
  });

  app.get('/appsec/attacks', viewer, async (req) => {
    const q = parse(eventQuery, req.query);
    const { from, to } = range(q, DAY);
    return listAttackEvents(ctx, { from, to, rule: q.rule, ip: q.ip, service: q.service, signalId: q.signal, limit: q.limit, before: q.before });
  });

  app.get('/appsec/attacks/stats', viewer, async (req) => {
    const q = parse(statsQuery, req.query);
    const { from, to } = range(q, DAY);
    return attackStats(ctx, { from, to, service: q.service });
  });

  app.get('/appsec/ips/:ip', viewer, async (req) => {
    const { ip } = parse(z.object({ ip: zText(64) }), req.params);
    const norm = normalizeIp(ip);
    if (!norm) throw badRequest(`"${ip}" is not an IP address`);
    return ipSummary(ctx, norm);
  });

  app.get('/appsec/rules', viewer, async () => ({
    attack: RULE_LIST,
    iac: iacRuleList(),
    secrets: SECRET_RULES.map((r) => ({ id: r.id, title: r.title, severity: r.severity, remediation: r.remediation })),
  }));

  // Tries the payload rules on a request (rule tuning, "would this be flagged?").
  app.post('/appsec/rules/test', viewer, async (req) => {
    const b = parse(ruleTestBody, req.body);
    const target = b.url ? splitTarget(b.url) : { path: b.path ?? null, query: b.query ?? null };
    const headers = Object.fromEntries(Object.entries(b.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const matches = detectPayloads({
      path: target.path ?? b.path ?? null,
      query: target.query ?? b.query ?? null,
      userAgent: b.userAgent ?? headers['user-agent'] ?? null,
      headers,
      body: b.body ?? null,
      status: b.status ?? null,
    });
    return { matches };
  });

  // -------------------------------------------------------------------------------------- denylist

  app.get('/appsec/denylist', viewer, async () => {
    const settings = await appsecSettings(ctx);
    return { enabled: settings.denylist.enabled, autoBlock: settings.denylist.autoBlock, entries: await listDenylist(ctx) };
  });

  app.post('/appsec/denylist', responder, async (req, reply) => {
    const b = parse(denyAdd, req.body);
    const values = [...new Set([...(b.value ? [b.value] : []), ...(b.values ?? [])])];
    values.forEach((v) => denylistValue(v));
    const expiresAt = expiry(b);
    let created = 0;
    const ids: string[] = [];
    for (const value of values) {
      const r = await addDenylistEntry(ctx, { value, reason: b.reason, expiresAt, source: 'manual', userId: userOf(req).id });
      if (r.created) created++;
      ids.push(r.entry.id);
      await audit(ctx, req, 'appsec.denylist.add', 'appsec_denylist', r.entry.id, { value: r.entry.value, created: r.created });
    }
    const all = await listDenylist(ctx);
    reply.code(created ? 201 : 200);
    return { created, updated: values.length - created, entries: all.filter((e) => ids.includes(e.id)) };
  });

  app.patch('/appsec/denylist/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(denyPatch, req.body);
    await updateDenylistEntry(ctx, id, { reason: b.reason, expiresAt: expiry(b) });
    await audit(ctx, req, 'appsec.denylist.update', 'appsec_denylist', id, b);
    const entry = await denylistEntry(ctx, id);
    if (!entry) throw notFound('Denylist entry');
    return entry;
  });

  app.delete('/appsec/denylist/:id', responder, async (req, reply) => {
    const id = pid(req);
    const row = await removeDenylistEntry(ctx, id);
    await audit(ctx, req, 'appsec.denylist.remove', 'appsec_denylist', id, { value: row.value });
    return reply.code(204).send();
  });

  // In-app preview of the edge feed (the proxies poll /appsec/v1/denylist).
  app.get('/appsec/denylist/export', viewer, async (req, reply) => sendDenylist(ctx, req, reply, parse(formatQuery, req.query).format));

  // ----------------------------------------------------------------------------------- IaC & secrets

  // The body is the artifact (`?kind=iac&service=…&filename=…&source=ci`) or `{kind, content, service?, filename?, format?}`.
  app.post('/appsec/scans', { ...responder, bodyLimit: MAX_SCAN_BYTES + MB }, async (req, reply) => {
    const q = parse(scanQuery, req.query);
    const meta = isEnvelope(req.body) ? parse(scanEnvelope, { ...q, ...req.body }) : parse(scanEnvelope, { ...q, content: rawText(req.body) });
    const result = await runScan(ctx, {
      kind: meta.kind,
      service: meta.service ?? null,
      filename: meta.filename ?? null,
      content: meta.content,
      format: meta.format ?? null,
      source: q.source ?? sourceOf(req),
      userId: userOf(req).id,
    });
    await audit(ctx, req, 'appsec.scan', 'appsec_scan', result.scan.id, { kind: meta.kind, service: meta.service, filename: result.scan.filename, findings: result.issues.length });
    reply.code(201);
    return result;
  });

  app.get('/appsec/scans', viewer, async (req) => {
    const q = parse(scanListQuery, req.query);
    return listScans(ctx, q);
  });

  // Runs the trace/log scanner now (the background loop runs it every 30 s).
  app.post('/appsec/scanner/run', admin, async (req) => {
    const b = parse(z.object({ lagMs: z.number().int().min(0).max(HOUR).optional() }), req.body ?? {});
    return runAppsecScan(ctx, { lagMs: b.lagMs ?? SPAN_LAG_MS });
  });
};

async function denylistEntry(ctx: Ctx, id: string): Promise<DenylistEntry | null> {
  return (await listDenylist(ctx)).find((e) => e.id === id) ?? null;
}

/**
 * Edge enforcement feed polled by proxies and middleware with an API key:
 * `GET /appsec/v1/denylist?format=json|text|nginx|haproxy|envoy` (ETag / If-None-Match → 304).
 */
export const appsecRootRoutes: Routes = (app, { ctx }) => {
  app.get('/appsec/v1/denylist', { preHandler: requireRole(ctx, 'viewer') }, async (req, reply) => sendDenylist(ctx, req, reply, parse(formatQuery, req.query).format));
};
