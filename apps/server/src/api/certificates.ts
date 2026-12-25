import { X509Certificate } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { channels, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import type { Engine } from '../engine/engine';
import { badRequest, errorMessage, HttpError, notFound } from '../lib/util';
import { chosenLocation, LocationUnavailable } from '../runner/calls';
import {
  CERT_ENDPOINT_KINDS,
  CERT_GRADES,
  formatConnectAddress,
  normalizeDomain,
  parseConnectAddress,
  parseImportText,
  type CertEndpointDetail,
  type CertListResponse,
  type CertSettings,
} from '../shared/certs';
import { acknowledgeCt, allowIssuer, listCt, pollCt } from '../telemetry/certs/ct';
import { discover } from '../telemetry/certs/discovery';
import { deleteEndpoint, markDue, scanEndpointById } from '../telemetry/certs/engine';
import { addDomain, createEndpoint, deleteDomain, importEndpoints, isValidSni, kindForPort, updateDomain, updateEndpoint } from '../telemetry/certs/inventory';
import { checkDomain } from '../telemetry/certs/rdap';
import { splitPemBundle } from '../telemetry/certs/scanner';
import { loadCertSettings, saveCertSettings } from '../telemetry/certs/settings';
import { domainDto, endpointDetail, listChanges, listDomains, listEndpoints, summarize } from '../telemetry/certs/store';
import { audit, parse, pid, zId, type Routes } from './helpers';

const zPort = z.coerce.number().int().min(1).max(65535);
const zKind = z.enum(CERT_ENDPOINT_KINDS);
const zSni = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine(isValidSni, 'Invalid SNI name (a hostname, not an IP address)');
const zAddress = z
  .string()
  .trim()
  .max(262)
  .refine((v) => v === '' || parseConnectAddress(v) !== null, 'Invalid address (a hostname or IP address, optionally with :port)')
  .transform((v) => {
    const a = parseConnectAddress(v);
    return a ? formatConnectAddress(a) : null;
  })
  .nullish();
const zLabel = z.string().trim().max(200).nullish();
const zTags = z.array(z.string().trim().min(1).max(64)).max(20);
const zIds = z.array(zId).max(10_000);

const createBody = z.object({
  host: z.string().trim().min(1, 'Enter a hostname or URL').max(2048),
  port: zPort.optional(),
  servername: zSni.optional(),
  address: zAddress,
  locationId: z.string().nullish(),
  label: zLabel,
  kind: zKind.optional(),
  tags: zTags.optional(),
  enabled: z.boolean().optional(),
  serviceId: zId.nullish(),
  /** Scan before answering (otherwise the scan is queued). */
  scanNow: z.boolean().optional(),
});

const patchBody = z.object({
  label: zLabel,
  address: zAddress,
  locationId: z.string().nullish(),
  kind: zKind.optional(),
  tags: zTags.optional(),
  enabled: z.boolean().optional(),
  serviceId: zId.nullish(),
});

const importBody = z.object({
  text: z.string().max(1_000_000),
  serviceId: zId.nullish(),
  locationId: z.string().nullish(),
  tags: zTags.optional(),
});

const changesQuery = z.object({
  since: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  unexpected: z.enum(['1', '0', 'true', 'false']).optional(),
  endpointId: zId.optional(),
});

const zIssuers = z.array(z.string().trim().min(1).max(200)).max(50);
const domainBody = z.object({
  domain: z.string().trim().min(1, 'Enter a domain name').max(253),
  serviceId: zId.nullish(),
  watchCt: z.boolean().optional(),
  allowedIssuers: zIssuers.optional(),
});
const domainPatch = z.object({
  serviceId: zId.nullish(),
  watchCt: z.boolean().optional(),
  allowedIssuers: zIssuers.optional(),
});

const ctQuery = z.object({
  domainId: zId.optional(),
  state: z.enum(['open', 'acknowledged', 'ok']).optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
});

const settingsBody = z
  .object({
    scanIntervalMinutes: z.number().int().min(5).max(7 * 24 * 60),
    concurrency: z.number().int().min(1).max(32),
    timeoutMs: z.number().int().min(1000).max(60_000),
    thresholds: z.array(z.number().int().min(1).max(365)).min(1).max(8),
    domainThresholds: z.array(z.number().int().min(1).max(365)).min(1).max(8),
    defaultServiceId: zId.nullable(),
    noticeChannelIds: z.array(zId).max(50),
    notifyOnChange: z.boolean(),
    pageOnTrustFailure: z.boolean(),
    minGrade: z.enum(CERT_GRADES).nullable(),
    renewalWindowDays: z.number().int().min(1).max(365),
    unreachableAfter: z.number().int().min(1).max(50),
    autoDiscover: z.boolean(),
    autoDiscoverDomains: z.boolean(),
    rdapEnabled: z.boolean(),
    rdapIntervalHours: z.number().int().min(1).max(24 * 7),
    rdapBootstrapUrl: z.string().trim().url().max(500),
    ctEnabled: z.boolean(),
    ctIntervalHours: z.number().int().min(1).max(24 * 7),
    ctBaseUrl: z.string().trim().url().max(500),
    extraCaPem: z.string().max(200_000),
    historyDays: z.number().int().min(1).max(3650),
  })
  .partial();

const isTrue = (v: string | undefined) => v === '1' || v === 'true';

async function assertService(ctx: Ctx, id: string | null | undefined): Promise<void> {
  if (!id) return;
  const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, id));
  if (!s) throw badRequest('Unknown service');
}

/** Validates internal CA certificates; returns how many there are. */
function checkCaPem(pem: string): number {
  if (!pem.trim()) return 0;
  const list = splitPemBundle(pem);
  if (!list.length) throw badRequest('Trusted CAs: paste PEM certificates (-----BEGIN CERTIFICATE-----)');
  list.forEach((p, i) => {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(p);
    } catch {
      throw badRequest(`Trusted CAs: certificate ${i + 1} is not valid PEM`);
    }
    if (!cert.ca) throw badRequest(`Trusted CAs: certificate ${i + 1} (${cert.subject.replace(/\n/g, ', ')}) is not a CA certificate`);
  });
  return list.length;
}

/** Starts the scan loop now (no-op when the engine is stopped, e.g. in tests). */
function kick(engine: Engine, loop: 'certs-scan' | 'certs-domains' | 'certs-evaluate') {
  if (engine.running) engine.trigger(loop);
}

const actor = (req: FastifyRequest) => req.user?.name || req.user?.email || 'Someone';

const csvCell = (v: unknown): string => {
  const s = v === null || v === undefined ? '' : String(v);
  // Leading =, +, - or @ would be evaluated as a formula by spreadsheet apps.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** Certificate & domain inventory under /api/v1/certificates. */
export const certificateRoutes: Routes = (app, { ctx, engine }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  const detailOr404 = async (id: string, settings?: CertSettings): Promise<CertEndpointDetail> => {
    const detail = await endpointDetail(ctx, id, settings ?? (await loadCertSettings(ctx.db)));
    if (!detail) throw notFound('Endpoint');
    return detail;
  };

  // ------------------------------------------------------------ inventory

  app.get('/certificates', viewer, async (): Promise<CertListResponse> => {
    const settings = await loadCertSettings(ctx.db);
    const endpoints = await listEndpoints(ctx, settings);
    const domains = await listDomains(ctx, endpoints);
    return { endpoints, summary: await summarize(ctx, endpoints, domains) };
  });

  app.post('/certificates', responder, async (req, reply) => {
    const b = parse(createBody, req.body);
    const parsed = parseImportText(b.host);
    const target = parsed.entries[0];
    if (!target || parsed.entries.length !== 1) throw badRequest(parsed.errors[0]?.error ?? 'Enter one hostname, host:port or https:// URL');
    await assertService(ctx, b.serviceId);
    const port = b.port ?? target.port;
    const id = await createEndpoint(ctx, {
      host: target.host,
      port,
      servername: b.servername ?? target.servername,
      address: b.address,
      locationId: await chosenLocation(ctx, b.locationId),
      label: b.label ?? target.label,
      kind: b.kind ?? (b.port !== undefined && b.port !== target.port ? kindForPort(port) : target.kind),
      tags: b.tags,
      enabled: b.enabled,
      serviceId: b.serviceId,
      source: 'manual',
    });
    await audit(ctx, req, 'certificates.create', 'cert_endpoint', id, { host: target.host, port });
    if (b.scanNow && b.enabled !== false) {
      // Its page says why an unavailable location couldn't scan it.
      await scanEndpointById(ctx, id).catch((err: unknown) => {
        if (!(err instanceof LocationUnavailable)) throw err;
      });
    } else kick(engine, 'certs-scan');
    return reply.code(201).send(await detailOr404(id));
  });

  app.post('/certificates/import', responder, async (req) => {
    const b = parse(importBody, req.body);
    await assertService(ctx, b.serviceId);
    if (b.text.split(/\r?\n/).length > 10_000) throw badRequest('Import at most 10,000 lines at a time');
    const result = await importEndpoints(ctx, b.text, { serviceId: b.serviceId, locationId: await chosenLocation(ctx, b.locationId), tags: b.tags });
    await audit(ctx, req, 'certificates.import', 'cert_endpoint', null, { created: result.created, existing: result.existing, errors: result.errors.length });
    if (result.created) kick(engine, 'certs-scan');
    return result;
  });

  app.get('/certificates/export', viewer, async (_req, reply) => {
    const settings = await loadCertSettings(ctx.db);
    const header = ['host', 'port', 'servername', 'label', 'status', 'grade', 'not_after', 'days_left', 'issuer', 'subject', 'serial', 'protocol', 'service', 'source', 'last_scan'];
    const lines = [header.join(',')];
    for (const e of await listEndpoints(ctx, settings)) {
      lines.push(
        [
          e.host,
          e.port,
          e.servername,
          e.label,
          e.status,
          e.grade,
          e.notAfter ? new Date(e.notAfter).toISOString() : '',
          e.notAfter ? Math.floor((e.notAfter - Date.now()) / 86_400_000) : '',
          e.issuer,
          e.subject,
          e.serial,
          e.protocol,
          e.serviceName,
          e.source,
          e.lastScanAt ? new Date(e.lastScanAt).toISOString() : '',
        ]
          .map(csvCell)
          .join(','),
      );
    }
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="certificates-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(`${lines.join('\n')}\n`);
  });

  app.post('/certificates/scan', responder, async (req) => {
    const b = parse(z.object({ ids: zIds.optional() }), req.body);
    const queued = await markDue(ctx, b.ids);
    await audit(ctx, req, 'certificates.scan', 'cert_endpoint', null, { queued, all: !b.ids });
    kick(engine, 'certs-scan');
    return { queued };
  });

  app.post('/certificates/discover', responder, async (req) => {
    const settings = await loadCertSettings(ctx.db);
    // Asked for explicitly: run even when automatic discovery is off.
    const result = await discover(ctx, { ...settings, autoDiscover: true, autoDiscoverDomains: true });
    await audit(ctx, req, 'certificates.discover', 'cert_endpoint', null, { ...result });
    if (result.created) kick(engine, 'certs-scan');
    if (result.domainsCreated) kick(engine, 'certs-domains');
    return result;
  });

  app.get('/certificates/changes', viewer, async (req) => {
    const q = parse(changesQuery, req.query);
    return { changes: await listChanges(ctx, { since: q.since, limit: q.limit, unexpectedOnly: isTrue(q.unexpected), endpointId: q.endpointId }) };
  });

  // ------------------------------------------------------------ domains

  app.get('/certificates/domains', viewer, async () => ({ domains: await listDomains(ctx) }));

  app.post('/certificates/domains', responder, async (req, reply) => {
    const b = parse(domainBody, req.body);
    const domain = normalizeDomain(b.domain);
    if (!domain) throw badRequest('Enter a domain name such as example.com');
    await assertService(ctx, b.serviceId);
    const row = await addDomain(ctx, { domain, serviceId: b.serviceId, watchCt: b.watchCt, allowedIssuers: b.allowedIssuers });
    await audit(ctx, req, 'certificates.domain.create', 'cert_domain', row.id, { domain });
    kick(engine, 'certs-domains');
    return reply.code(201).send(await domainDto(ctx, row));
  });

  app.patch('/certificates/domains/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(domainPatch, req.body);
    await assertService(ctx, b.serviceId);
    const row = await updateDomain(ctx, id, b);
    if (!row) throw notFound('Domain');
    await audit(ctx, req, 'certificates.domain.update', 'cert_domain', id, { domain: row.domain, ...b });
    if (b.watchCt) kick(engine, 'certs-domains');
    return domainDto(ctx, row);
  });

  app.delete('/certificates/domains/:id', responder, async (req, reply) => {
    const id = pid(req);
    if (!(await deleteDomain(ctx, id))) throw notFound('Domain');
    await audit(ctx, req, 'certificates.domain.delete', 'cert_domain', id);
    return reply.code(204).send();
  });

  app.post('/certificates/domains/:id/check', responder, async (req) => {
    const id = pid(req);
    const row = await checkDomain(ctx, id);
    if (!row) throw notFound('Domain');
    await audit(ctx, req, 'certificates.domain.check', 'cert_domain', id, { domain: row.domain, error: row.lastError });
    return domainDto(ctx, row);
  });

  app.post('/certificates/domains/:id/ct', responder, async (req) => {
    const id = pid(req);
    let result;
    try {
      result = await pollCt(ctx, id);
    } catch (err) {
      throw new HttpError(502, `Certificate transparency search failed: ${errorMessage(err)}`);
    }
    if (!result) throw notFound('Domain');
    await audit(ctx, req, 'certificates.ct.poll', 'cert_domain', id, { ...result });
    return result;
  });

  app.post('/certificates/domains/:id/allow-issuer', responder, async (req) => {
    const id = pid(req);
    const b = parse(z.object({ issuer: z.string().trim().min(1).max(1000) }), req.body);
    const row = await allowIssuer(ctx, id, b.issuer);
    if (!row) throw notFound('Domain');
    await audit(ctx, req, 'certificates.ct.allow_issuer', 'cert_domain', id, { domain: row.domain, issuer: b.issuer });
    return domainDto(ctx, row);
  });

  // ------------------------------------------------------------ certificate transparency

  app.get('/certificates/ct', viewer, async (req) => {
    const q = parse(ctQuery, req.query);
    return listCt(ctx, q);
  });

  app.post('/certificates/ct/ack', responder, async (req) => {
    const b = parse(z.object({ ids: zIds.min(1) }), req.body);
    const acknowledged = await acknowledgeCt(ctx, b.ids, actor(req));
    await audit(ctx, req, 'certificates.ct.acknowledge', 'cert_ct_entry', null, { ids: b.ids.slice(0, 100), acknowledged });
    return { acknowledged };
  });

  // ------------------------------------------------------------ settings

  app.get('/certificates/settings', viewer, async () => loadCertSettings(ctx.db));

  app.put('/certificates/settings', admin, async (req) => {
    const b = parse(settingsBody, req.body);
    await assertService(ctx, b.defaultServiceId);
    if (b.noticeChannelIds?.length) {
      const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, b.noticeChannelIds));
      if (found.length !== new Set(b.noticeChannelIds).size) throw badRequest('Unknown notification channel');
    }
    if (b.extraCaPem !== undefined) checkCaPem(b.extraCaPem);
    const before = await loadCertSettings(ctx.db);
    const next = await saveCertSettings(ctx.db, b);
    const changed = Object.keys(b).filter((k) => JSON.stringify(before[k as keyof CertSettings]) !== JSON.stringify(next[k as keyof CertSettings]));
    await audit(ctx, req, 'certificates.settings', 'settings', null, { changed });
    // New thresholds, default service or policy apply right away; trusted CAs need a rescan.
    kick(engine, 'certs-evaluate');
    if (changed.includes('extraCaPem')) {
      await markDue(ctx);
      kick(engine, 'certs-scan');
    }
    return next;
  });

  // ------------------------------------------------------------ one endpoint

  app.get('/certificates/:id', viewer, async (req) => detailOr404(pid(req)));

  app.patch('/certificates/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(patchBody, req.body);
    await assertService(ctx, b.serviceId);
    const res = await updateEndpoint(ctx, id, { ...b, ...(b.locationId !== undefined ? { locationId: await chosenLocation(ctx, b.locationId) } : {}) });
    if (!res) throw notFound('Endpoint');
    await audit(ctx, req, 'certificates.update', 'cert_endpoint', id, b);
    if (res.rescan) kick(engine, 'certs-scan');
    return detailOr404(id);
  });

  app.delete('/certificates/:id', responder, async (req, reply) => {
    const id = pid(req);
    const outcome = await deleteEndpoint(ctx, id);
    if (!outcome) throw notFound('Endpoint');
    await audit(ctx, req, 'certificates.delete', 'cert_endpoint', id, { outcome });
    return reply.code(204).send();
  });

  app.post('/certificates/:id/scan', responder, async (req) => {
    const id = pid(req);
    const settings = await loadCertSettings(ctx.db);
    const outcome = await scanEndpointById(ctx, id, { settings });
    if (!outcome) throw notFound('Endpoint');
    await audit(ctx, req, 'certificates.scan', 'cert_endpoint', id, { ok: outcome.result.ok, grade: outcome.result.grade });
    return detailOr404(id, settings);
  });
};

/** Root-level routes (public pages, webhooks, intake, compatibility APIs) with their own auth. */
export const certificateRootRoutes: Routes = () => {};
