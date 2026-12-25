import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { channels, services } from '../db/schema';
import { badRequest, conflict, errorMessage } from '../lib/util';
import { attackPaths } from '../security/posture/attackpaths';
import { complianceDetail, complianceReportHtml, frameworkSummaries, loadEvalRows } from '../security/posture/compliance';
import {
  createCustomRule,
  customRuleSchema,
  deleteCustomRule,
  previewRule,
  ruleDetailById,
  ruleOverrideSchema,
  setRuleOverride,
  updateCustomRule,
} from '../security/posture/customrules';
import {
  CSV_LIMIT,
  findingDetail,
  findingsCsv,
  groupFindings,
  listFindings,
  matchingFindingIds,
  muteFindings,
  parseFindingQuery,
  ruleCounts,
  unmuteFindings,
} from '../security/posture/findings';
import { IAC_MAX_FILES, iacScanDetail, listIacScans, runIacScan, type IacScanInput } from '../security/posture/iac';
import { identityRisks } from '../security/posture/identity';
import { getAccount, listAccounts, listResources, listScans, parseResourceQuery, postureMeta, postureOverview, resourceDetail, updateAccount } from '../security/posture/inventory';
import { loadCatalog, ruleSummary, type Catalog } from '../security/posture/rules';
import { refreshScores, runScan, scanRunning } from '../security/posture/scan';
import { loadSettings, saveSettings } from '../security/posture/settings';
import { utcDay } from '../security/posture/util';
import { FRAMEWORK_IDS, IAC_FORMATS, POSTURE_SEVERITIES, type FindingState } from '../shared/posture';
import type { Ctx } from '../engine/context';
import { audit, clampInt, parse, pid, UUID_RE, zId, type Routes } from './helpers';

// Cloud security posture management: findings, inventory, compliance, identity risks, attack paths,
// rules (built-in overrides and custom rules), IaC scans, accounts and settings.

const zIso = z.iso.datetime({ offset: true });
/** Bulk actions select at most this many findings. */
const MAX_BULK = 5000;
const IAC_BODY_LIMIT = 10 * 1024 * 1024;
/** A manual scan answers with its result when it finishes within this, else 202. */
const SCAN_WAIT_MS = 8000;
const DAY_MS = 86_400_000;

const ruleIdParams = z.object({ ruleId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/i, 'Invalid rule id') });
const fwParams = z.object({ fw: z.enum(FRAMEWORK_IDS) });

/** Explorer filters, the same parameters as GET /posture/findings. */
const findingFilters = z.record(z.string(), z.union([z.string().max(2000), z.array(z.string().max(500)).max(100), z.number(), z.boolean()]));

const selection = {
  ids: z.array(zId).max(MAX_BULK).optional(),
  query: findingFilters.optional(),
};
const hasSelection = (b: { ids?: string[]; query?: unknown }) => (b.ids?.length ?? 0) > 0 || b.query !== undefined;

const muteSchema = z
  .object({
    ...selection,
    reason: z.string().trim().min(1, 'A reason is required').max(500),
    until: zIso.nullable().optional(),
    durationDays: z.number().int().min(1).max(365).optional(),
  })
  .strict()
  .refine(hasSelection, 'Pass ids or a query')
  .refine((b) => !(b.until && b.durationDays), 'Pass until or durationDays, not both');

const unmuteSchema = z.object(selection).strict().refine(hasSelection, 'Pass ids or a query');

const severityOrOff = z.enum([...POSTURE_SEVERITIES, 'off']);
const settingsSchema = z
  .object({
    scanIntervalMinutes: z.number().int().min(15).max(10_080).optional(),
    notifyMinSeverity: severityOrOff.optional(),
    pageMinSeverity: severityOrOff.optional(),
    channelIds: z.array(zId).max(25).optional(),
    defaultServiceId: zId.nullable().optional(),
    digestEnabled: z.boolean().optional(),
    digestHour: z.number().int().min(0).max(23).optional(),
    snapshotRetentionDays: z.number().int().min(7).max(730).optional(),
    configChangeEvents: z.boolean().optional(),
  })
  .strict();

const accountPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    serviceId: zId.nullable().optional(),
    owner: z.string().trim().max(200).nullable().optional(),
  })
  .strict();

const iacSource = {
  repo: z.string().trim().max(300).optional(),
  branch: z.string().trim().max(300).optional(),
  commit: z.string().trim().max(100).optional(),
  pullRequest: z.string().trim().max(300).optional(),
  url: z.string().trim().max(1000).optional(),
  ci: z.string().trim().max(100).optional(),
};
const failOnSchema = z.enum([...POSTURE_SEVERITIES, 'none']);

const iacScanSchema = z
  .object({
    name: z.string().trim().max(200).optional(),
    files: z
      .array(
        z
          .object({
            path: z.string().trim().min(1).max(500),
            content: z.string().max(IAC_BODY_LIMIT),
            format: z.enum(IAC_FORMATS).optional(),
          })
          .strict(),
      )
      .min(1, 'Pass at least one file')
      .max(IAC_MAX_FILES, `At most ${IAC_MAX_FILES} files per scan`),
    failOn: failOnSchema.optional(),
    source: z.object(iacSource).strict().optional(),
  })
  .strict();

/** Options of a raw upload (a plan, template or manifest as the body), from the query string. */
const iacQuerySchema = z.object({
  ...iacSource,
  name: z.string().trim().max(200).optional(),
  path: z.string().trim().min(1).max(500).optional(),
  failOn: failOnSchema.optional(),
});

const YAML_TYPES = ['application/yaml', 'application/x-yaml', 'text/yaml', 'text/x-yaml'];
/** Terraform source (HCL) uploaded instead of a plan: answered with how to produce the plan. */
const HCL_RE = /^\s*(resource|module|provider|terraform|variable|data|locals|output)\b[^\n{]*\{/m;

/** Scan input from `{files: [...]}` or from a raw Terraform plan, CloudFormation template or manifest. */
function iacInput(body: unknown, query: unknown): IacScanInput {
  if (body && typeof body === 'object' && !Array.isArray(body) && 'files' in body) return parse(iacScanSchema, body);
  const { name, path, failOn, ...source } = parse(iacQuerySchema, query);
  let content: string;
  let fallbackPath: string;
  if (typeof body === 'string') {
    content = body;
    fallbackPath = /^\s*[{[]/.test(body) ? 'input.json' : HCL_RE.test(body) ? 'main.tf' : 'manifest.yaml';
  } else if (body && typeof body === 'object') {
    content = JSON.stringify(body);
    const keys = Object.keys(body);
    fallbackPath = keys.includes('Resources') || keys.includes('AWSTemplateFormatVersion') ? 'template.json' : keys.includes('kind') ? 'manifest.json' : 'plan.json';
  } else {
    throw badRequest('Send {"files": [{"path", "content"}]}, or a Terraform plan (terraform show -json), CloudFormation template or Kubernetes manifest as the body');
  }
  if (!content.trim()) throw badRequest('The request body is empty');
  const src = Object.fromEntries(Object.entries(source).filter(([, v]) => v));
  return { name, failOn, files: [{ path: path ?? fallbackPath, content }], source: Object.keys(src).length ? src : undefined };
}

/** The value of `work` when it settles within `ms`, else null (it keeps running in the background). */
async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The findings a bulk action applies to: explicit ids, or every finding matching explorer filters. */
async function selectFindings(ctx: Ctx, catalog: Catalog, body: { ids?: string[]; query?: Record<string, unknown> }, state: FindingState): Promise<string[]> {
  if (body.ids?.length) return body.ids;
  return matchingFindingIds(ctx, parseFindingQuery({ ...body.query, state }), catalog, MAX_BULK);
}

export const postureRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // Raw YAML uploads of IaC (CloudFormation templates, Kubernetes manifests); scoped to these routes.
  app.addContentTypeParser(YAML_TYPES, { parseAs: 'string', bodyLimit: IAC_BODY_LIMIT }, (_req, body, done) => done(null, body));

  // ---------------------------------------------------------------------------------- overview

  app.get('/posture/overview', viewer, async () => postureOverview(ctx, await loadCatalog(ctx)));
  app.get('/posture/meta', viewer, async () => postureMeta(ctx, await loadCatalog(ctx)));

  // ---------------------------------------------------------------------------------- findings

  app.get('/posture/findings', viewer, async (req, reply) => {
    const raw = (req.query ?? {}) as Record<string, unknown>;
    const catalog = await loadCatalog(ctx);
    if (raw.format === 'csv') {
      const csv = await findingsCsv(ctx, parseFindingQuery(raw, { limit: CSV_LIMIT }), catalog);
      reply
        .type('text/csv; charset=utf-8')
        .header('cache-control', 'no-store')
        .header('content-disposition', `attachment; filename="opsvorn-cspm-findings-${utcDay(Date.now())}.csv"`);
      return csv;
    }
    if (raw.format !== undefined && raw.format !== 'json') throw badRequest('format must be json or csv');
    const q = parseFindingQuery(raw);
    if (raw.groupBy === 'rule' || raw.groupBy === 'resource') return groupFindings(ctx, q, raw.groupBy, catalog);
    if (raw.groupBy !== undefined && raw.groupBy !== '' && raw.groupBy !== 'none') throw badRequest('groupBy must be rule or resource');
    return listFindings(ctx, q, catalog);
  });

  app.get('/posture/findings/:id', viewer, async (req) => findingDetail(ctx, pid(req), await loadCatalog(ctx)));

  app.post('/posture/findings/mute', responder, async (req) => {
    const body = parse(muteSchema, req.body);
    const until = body.until ? new Date(body.until) : body.durationDays ? new Date(Date.now() + body.durationDays * DAY_MS) : null;
    if (until && until.getTime() <= Date.now()) throw badRequest('A mute must end in the future');
    const catalog = await loadCatalog(ctx);
    const ids = await selectFindings(ctx, catalog, body, 'open');
    const muted = await muteFindings(ctx, ids, { reason: body.reason, until }, req.user!.id);
    if (muted.length) {
      await refreshScores(ctx, catalog);
      await audit(ctx, req, 'mute', 'posture_finding', muted.length === 1 ? muted[0] : null, {
        count: muted.length,
        reason: body.reason,
        until: until?.toISOString() ?? null,
      });
    }
    return { count: muted.length, ids: muted };
  });

  app.post('/posture/findings/unmute', responder, async (req) => {
    const body = parse(unmuteSchema, req.body);
    const catalog = await loadCatalog(ctx);
    const ids = await selectFindings(ctx, catalog, body, 'muted');
    const unmuted = await unmuteFindings(ctx, ids, req.user!.id, catalog);
    if (unmuted.length) {
      await refreshScores(ctx, catalog);
      await audit(ctx, req, 'unmute', 'posture_finding', unmuted.length === 1 ? unmuted[0] : null, { count: unmuted.length });
    }
    return { count: unmuted.length, ids: unmuted };
  });

  // ---------------------------------------------------------------------------------- inventory

  app.get('/posture/resources', viewer, async (req) => listResources(ctx, parseResourceQuery((req.query ?? {}) as Record<string, unknown>), await loadCatalog(ctx)));
  app.get('/posture/resources/:id', viewer, async (req) => resourceDetail(ctx, pid(req), await loadCatalog(ctx)));

  app.get('/posture/identity', viewer, async () => identityRisks(ctx, await loadCatalog(ctx)));
  app.get('/posture/attack-paths', viewer, async () => attackPaths(ctx));

  // ---------------------------------------------------------------------------------- compliance

  app.get('/posture/compliance', viewer, async () => {
    const [catalog, evalRows] = await Promise.all([loadCatalog(ctx), loadEvalRows(ctx)]);
    return frameworkSummaries(evalRows, catalog);
  });

  app.get('/posture/compliance/:fw', viewer, async (req) => complianceDetail(ctx, await loadCatalog(ctx), parse(fwParams, req.params).fw));

  /** A printable, self-contained HTML report (print to PDF from the browser). */
  app.get('/posture/compliance/:fw/report', viewer, async (req, reply) => {
    const { fw } = parse(fwParams, req.params);
    const html = await complianceReportHtml(ctx, await loadCatalog(ctx), fw);
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store');
    if ((req.query as { download?: string } | undefined)?.download) {
      reply.header('content-disposition', `attachment; filename="opsvorn-${fw}-report-${utcDay(Date.now())}.html"`);
    }
    return html;
  });

  // ---------------------------------------------------------------------------------- rules

  app.get('/posture/rules', viewer, async () => {
    const [catalog, counts] = await Promise.all([loadCatalog(ctx), ruleCounts(ctx)]);
    return catalog.rules.map((r) => ruleSummary(r, catalog, counts.get(r.id)));
  });

  app.get('/posture/rules/:ruleId', viewer, async (req) => ruleDetailById(ctx, parse(ruleIdParams, req.params).ruleId));

  /** Enables, disables or re-grades any rule (`severity: null` restores a built-in default). */
  app.patch('/posture/rules/:ruleId', responder, async (req) => {
    const { ruleId } = parse(ruleIdParams, req.params);
    const body = parse(ruleOverrideSchema, req.body);
    const res = await setRuleOverride(ctx, ruleId, body, req.user!.id);
    await audit(ctx, req, 'update', 'posture_rule', ruleId, body);
    return res;
  });

  app.post('/posture/rules/preview', viewer, async (req) => previewRule(ctx, parse(customRuleSchema, req.body)));

  app.post('/posture/rules/custom', responder, async (req, reply) => {
    const body = parse(customRuleSchema, req.body);
    const res = await createCustomRule(ctx, body, req.user!.id);
    await audit(ctx, req, 'create', 'posture_rule', res.rule.id, { title: body.title, resourceType: body.resourceType, severity: body.severity });
    reply.code(201);
    return res;
  });

  app.put('/posture/rules/custom/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(customRuleSchema, req.body);
    const res = await updateCustomRule(ctx, id, body, req.user!.id);
    await audit(ctx, req, 'update', 'posture_rule', res.rule.id, { title: body.title, resourceType: body.resourceType, severity: body.severity });
    return res;
  });

  app.delete('/posture/rules/custom/:id', responder, async (req) => {
    const { ruleId } = await deleteCustomRule(ctx, pid(req));
    await audit(ctx, req, 'delete', 'posture_rule', ruleId);
    return { ok: true, ruleId };
  });

  // ---------------------------------------------------------------------------------- IaC

  app.get('/posture/iac/scans', viewer, async (req) => listIacScans(ctx, clampInt((req.query as { limit?: string } | undefined)?.limit, 50, 1, 200)));
  app.get('/posture/iac/scans/:id', viewer, async (req) => iacScanDetail(ctx, pid(req)));

  /**
   * Scans Terraform plans, CloudFormation templates and Kubernetes manifests before they are applied.
   * CI posts `{files, failOn, source}` (or a raw plan as the body) with an API key and fails the build
   * on `exitCode`.
   */
  app.post('/posture/iac/scans', { bodyLimit: IAC_BODY_LIMIT, ...responder }, async (req, reply) => {
    const input = iacInput(req.body, req.query);
    const scan = await runIacScan(ctx, await loadCatalog(ctx), input, req.user!.id);
    await audit(ctx, req, 'create', 'posture_iac_scan', scan.id, { name: scan.name, findings: scan.findingCount, passed: scan.passed });
    reply.code(201);
    return scan;
  });

  // ---------------------------------------------------------------------------------- accounts and scans

  app.get('/posture/accounts', viewer, async () => listAccounts(ctx, { sync: true }));
  app.get('/posture/accounts/:id', viewer, async (req) => getAccount(ctx, pid(req)));

  /** Enables or disables scanning, and sets the service and owner findings route to. */
  app.patch('/posture/accounts/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(accountPatchSchema, req.body);
    const { account, changed } = await updateAccount(ctx, id, body);
    if (changed) await refreshScores(ctx);
    await audit(ctx, req, 'update', 'posture_account', id, { name: account.name, ...body });
    return getAccount(ctx, id);
  });

  /** Scans an account now: the scan when it finishes within a few seconds, else 202 while it runs. */
  app.post('/posture/accounts/:id/scan', responder, async (req, reply) => {
    const id = pid(req);
    const account = await getAccount(ctx, id);
    if (!account.enabled) throw badRequest('Scanning is disabled for this account: enable it first');
    if (scanRunning(id)) throw conflict('A scan of this account is already running');
    const work = runScan(ctx, id, { trigger: 'manual' });
    work.catch((err) => ctx.log.warn(`cspm: manual scan of ${account.name} failed: ${errorMessage(err)}`));
    await audit(ctx, req, 'scan', 'posture_account', id, { name: account.name });
    const scan = await within(work, SCAN_WAIT_MS);
    if (scan) return scan;
    reply.code(202);
    return { running: true };
  });

  app.get('/posture/scans', viewer, async (req) => {
    const q = (req.query ?? {}) as { account?: string; limit?: string };
    if (q.account && !UUID_RE.test(q.account)) return [];
    return listScans(ctx, { accountId: q.account || undefined, limit: clampInt(q.limit, 50, 1, 200) });
  });

  // ---------------------------------------------------------------------------------- settings

  app.get('/posture/settings', viewer, async () => loadSettings(ctx));

  app.put('/posture/settings', admin, async (req) => {
    const body = parse(settingsSchema, req.body);
    if (body.channelIds?.length) {
      const wanted = [...new Set(body.channelIds)];
      const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, wanted));
      if (found.length !== wanted.length) throw badRequest('Unknown notification channel');
    }
    if (body.defaultServiceId) {
      const found = await ctx.db.select({ id: services.id }).from(services).where(inArray(services.id, [body.defaultServiceId]));
      if (!found.length) throw badRequest('Unknown service');
    }
    const settings = await saveSettings(ctx, body);
    await audit(ctx, req, 'update', 'posture_settings', 'default', { fields: Object.keys(body) });
    return settings;
  });
};

/** Root-level routes (public pages, webhooks, intake, compatibility APIs) with their own auth. */
export const postureRootRoutes: Routes = () => {};
