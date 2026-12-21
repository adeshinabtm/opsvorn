import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { createIntelList, deleteIndicators, deleteIntelList, getIntelList, importIndicatorCsv, importIndicators, listIndicators, listIntelLists, lookupIntel, normalizeIndicator, updateIntelList } from '../security/siem/intel';
import { backtestRule, previewRule, runRuleNow, runSiemOnce } from '../security/siem/engine';
import { forwardAuditLog, forwarderStatus } from '../security/siem/forwarder';
import { entityDetail, listPacks, mitreCoverage, setPackEnabled, siemOverview, topEntities } from '../security/siem/investigate';
import {
  cloneRule,
  createRule,
  deleteRule,
  exportRules,
  getRule,
  importRules,
  listRules,
  listVersions,
  parseDefinition,
  parseRuleInput,
  restoreDefault,
  restoreVersion,
  setRuleEnabled,
  updateRule,
} from '../security/siem/rules';
import { getSiemSettings, saveSiemSettings } from '../security/siem/settings';
import { addComment, bulkUpdateSignals, getSignal, listSignals, pageSignal, signalFacets, signalHistogram, updateSignal, type SignalFilter } from '../security/siem/signals';
import { createSuppression, deleteSuppression, listSuppressions, updateSuppression } from '../security/siem/suppressions';
import { badRequest } from '../lib/util';
import { ARCHIVE_REASONS, ENTITY_TYPES, SIEM_SEVERITIES, SIGNAL_STATUSES } from '../shared/siem';
import { audit, parse, pid, zId, type Routes } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const zMs = z.coerce.number().finite().nonnegative();
const csvOf = <T extends string>(values: readonly T[]) =>
  z
    .string()
    .max(2000)
    .optional()
    .transform((s, c) => {
      const out: T[] = [];
      for (const part of (s ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
        if (!(values as readonly string[]).includes(part)) {
          c.addIssue({ code: 'custom', message: `Unknown value "${part}" (expected ${values.join(', ')})` });
          return z.NEVER;
        }
        out.push(part as T);
      }
      return out;
    });
const csvList = z
  .string()
  .max(5000)
  .optional()
  .transform((s) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 100));
const csvIds = csvList.refine((ids) => ids.every((id) => zId.safeParse(id).success), 'Invalid id');

function range(q: { from?: number; to?: number }, def: number, max: number): { from: number; to: number } {
  const to = q.to || Date.now();
  let from = q.from || to - def;
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > max) from = to - max;
  return { from, to };
}

const userId = (req: FastifyRequest) => req.user?.id ?? null;

const signalQuery = z.object({
  from: zMs.optional(),
  to: zMs.optional(),
  q: z.string().max(500).optional(),
  status: csvOf(SIGNAL_STATUSES),
  severity: csvOf(SIEM_SEVERITIES),
  rule: csvIds,
  tactic: csvList,
  entityType: csvOf(ENTITY_TYPES),
  entity: z.string().max(1000).optional(),
  assignee: csvList.refine((ids) => ids.every((id) => id === 'none' || zId.safeParse(id).success), 'Invalid assignee'),
  source: csvList,
  sort: z.enum(['lastSeen', 'firstSeen', 'severity', 'count']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().max(20).optional(),
  step: zMs.optional(),
});

function signalFilter(q: z.infer<typeof signalQuery>): SignalFilter {
  return {
    ...range(q, 7 * DAY, 90 * DAY),
    q: q.q,
    status: q.status,
    severity: q.severity,
    rule: q.rule,
    tactic: q.tactic,
    entityType: q.entityType,
    entity: q.entity,
    assignee: q.assignee,
    source: q.source,
  };
}

const signalPatch = z.object({
  status: z.enum(SIGNAL_STATUSES).optional(),
  archiveReason: z.enum(ARCHIVE_REASONS).nullish(),
  assigneeId: zId.nullish(),
  severity: z.enum(SIEM_SEVERITIES).optional(),
  comment: z.string().max(10_000).optional(),
});

const rangeBody = { from: z.number().finite().nonnegative().optional(), to: z.number().finite().nonnegative().optional() };

const previewBody = z.object({
  definition: z.unknown(),
  suppression: z.object({ query: z.string().max(4000).optional() }).optional(),
  ...rangeBody,
});

const backtestBody = z.object({
  rule: z.unknown(),
  ruleId: zId.nullish(),
  ...rangeBody,
});

const listBody = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  enabled: z.boolean().optional(),
  severity: z.enum(SIEM_SEVERITIES).optional(),
});

const indicatorsBody = z.object({
  indicators: z
    .array(
      z.object({
        value: z.string().trim().min(1).max(500),
        threat: z.string().max(200).optional(),
        confidence: z.number().int().min(0).max(100).nullish(),
        description: z.string().max(1000).optional(),
      }),
    )
    .min(1)
    .max(10_000),
  replace: z.boolean().optional(),
});

const suppressionBody = z.object({
  name: z.string().trim().min(1).max(200),
  ruleId: zId.nullish(),
  query: z.string().trim().min(1).max(4000),
  reason: z.string().max(2000).optional(),
  enabled: z.boolean().optional(),
  expiresAt: z.number().finite().positive().nullish(),
});

/** Cloud SIEM under /api/v1/security: signals, detection rules, threat intel and the investigator. */
export const securityRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ overview

  app.get('/security/overview', viewer, async (req) => {
    const q = parse(z.object({ from: zMs.optional(), to: zMs.optional() }), req.query);
    return siemOverview(ctx, range(q, DAY, 90 * DAY));
  });

  app.post('/security/run', admin, async (req) => {
    const stats = await runSiemOnce(ctx);
    await audit(ctx, req, 'siem.run', 'siem', null, { rules: stats.rules, signals: stats.signalsCreated });
    return stats;
  });

  // ------------------------------------------------------------ signals

  app.get('/security/signals', viewer, async (req) => {
    const q = parse(signalQuery, req.query);
    return listSignals(ctx, signalFilter(q), { sort: q.sort, limit: q.limit, cursor: q.cursor });
  });

  app.get('/security/signals/facets', viewer, async (req) => signalFacets(ctx, signalFilter(parse(signalQuery, req.query))));

  app.get('/security/signals/histogram', viewer, async (req) => {
    const q = parse(signalQuery, req.query);
    return signalHistogram(ctx, signalFilter(q), q.step);
  });

  app.post('/security/signals/bulk', responder, async (req) => {
    const b = parse(signalPatch.extend({ ids: z.array(zId).min(1).max(500) }), req.body);
    const { ids, ...patch } = b;
    const updated = await bulkUpdateSignals(ctx, ids, patch, userId(req));
    await audit(ctx, req, 'siem.signal.bulk_update', 'siem_signal', null, { count: updated, status: patch.status ?? null });
    return { updated };
  });

  app.get('/security/signals/:id', viewer, async (req) => getSignal(ctx, pid(req)));

  app.patch('/security/signals/:id', responder, async (req) => {
    const id = pid(req);
    const patch = parse(signalPatch, req.body);
    await updateSignal(ctx, id, patch, userId(req));
    if (patch.status) await audit(ctx, req, 'siem.signal.status', 'siem_signal', id, { status: patch.status, reason: patch.archiveReason ?? null });
    return getSignal(ctx, id);
  });

  app.post('/security/signals/:id/comments', responder, async (req, reply) => {
    const { text } = parse(z.object({ text: z.string().trim().min(1).max(10_000) }), req.body);
    return reply.code(201).send(await addComment(ctx, pid(req), text, userId(req)));
  });

  app.post('/security/signals/:id/page', responder, async (req) => {
    const id = pid(req);
    const { serviceId } = parse(z.object({ serviceId: zId.nullish() }), req.body);
    const detail = await pageSignal(ctx, id, serviceId ?? null, userId(req));
    await audit(ctx, req, 'siem.signal.page', 'siem_signal', id, { alertId: detail.alertId });
    return detail;
  });

  // ------------------------------------------------------------ rules

  app.get('/security/rules', viewer, async () => ({ rules: await listRules(ctx) }));

  app.post('/security/rules', admin, async (req, reply) => {
    const rule = await createRule(ctx, parseRuleInput(req.body), userId(req));
    await audit(ctx, req, 'siem.rule.create', 'siem_rule', rule.id, { name: rule.name });
    return reply.code(201).send(rule);
  });

  app.get('/security/rules/export', viewer, async (req) => {
    const q = parse(z.object({ ids: csvIds }), req.query);
    return exportRules(ctx, q.ids);
  });

  app.post('/security/rules/import', admin, async (req) => {
    const res = await importRules(ctx, req.body, userId(req));
    await audit(ctx, req, 'siem.rule.import', 'siem_rule', null, { created: res.created.length, errors: res.errors.length });
    return res;
  });

  app.post('/security/rules/preview', viewer, async (req) => {
    const b = parse(previewBody, req.body);
    const definition = parseDefinition(b.definition);
    return previewRule(ctx, definition, b.suppression ?? {}, range(b, DAY, 7 * DAY));
  });

  app.post('/security/rules/backtest', viewer, async (req) => {
    const b = parse(backtestBody, req.body);
    const input = parseRuleInput(b.rule);
    return backtestRule(ctx, { ...input, ruleId: b.ruleId ?? null }, range(b, DAY, 7 * DAY));
  });

  app.get('/security/rules/:id', viewer, async (req) => getRule(ctx, pid(req)));

  app.put('/security/rules/:id', admin, async (req) => {
    const id = pid(req);
    const rule = await updateRule(ctx, id, parseRuleInput(req.body), userId(req));
    await audit(ctx, req, 'siem.rule.update', 'siem_rule', id, { name: rule.name, version: rule.version });
    return rule;
  });

  app.delete('/security/rules/:id', admin, async (req, reply) => {
    const id = pid(req);
    await deleteRule(ctx, id);
    await audit(ctx, req, 'siem.rule.delete', 'siem_rule', id);
    return reply.code(204).send();
  });

  app.post('/security/rules/:id/enable', admin, async (req) => {
    const id = pid(req);
    const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
    const rule = await setRuleEnabled(ctx, id, enabled);
    await audit(ctx, req, enabled ? 'siem.rule.enable' : 'siem.rule.disable', 'siem_rule', id, { name: rule.name });
    return rule;
  });

  app.post('/security/rules/:id/clone', admin, async (req, reply) => {
    const rule = await cloneRule(ctx, pid(req), userId(req));
    await audit(ctx, req, 'siem.rule.create', 'siem_rule', rule.id, { name: rule.name, clonedFrom: pid(req) });
    return reply.code(201).send(rule);
  });

  app.post('/security/rules/:id/restore-default', admin, async (req) => {
    const id = pid(req);
    const rule = await restoreDefault(ctx, id, userId(req));
    await audit(ctx, req, 'siem.rule.restore_default', 'siem_rule', id, { name: rule.name });
    return rule;
  });

  app.get('/security/rules/:id/versions', viewer, async (req) => ({ versions: await listVersions(ctx, pid(req)) }));

  app.post('/security/rules/:id/versions/:version/restore', admin, async (req) => {
    const p = parse(z.object({ id: zId, version: z.coerce.number().int().positive() }), req.params);
    const rule = await restoreVersion(ctx, p.id, p.version, userId(req));
    await audit(ctx, req, 'siem.rule.restore_version', 'siem_rule', p.id, { version: p.version });
    return rule;
  });

  app.post('/security/rules/:id/run', admin, async (req) => {
    const id = pid(req);
    const b = parse(z.object({ since: z.number().finite().nonnegative().optional() }), req.body);
    return runRuleNow(ctx, id, { since: b.since });
  });

  // ------------------------------------------------------------ content packs & MITRE

  app.get('/security/packs', viewer, async () => ({ packs: await listPacks(ctx) }));

  app.post('/security/packs/:pack/enable', admin, async (req) => {
    const { pack } = parse(z.object({ pack: z.string().min(1).max(100) }), req.params);
    const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
    const changed = await setPackEnabled(ctx, pack, enabled);
    await audit(ctx, req, enabled ? 'siem.pack.enable' : 'siem.pack.disable', 'siem_pack', pack, { rules: changed });
    return { changed };
  });

  app.get('/security/mitre', viewer, async (req) => {
    const q = parse(z.object({ from: zMs.optional(), to: zMs.optional() }), req.query);
    return mitreCoverage(ctx, range(q, 30 * DAY, 90 * DAY));
  });

  // ------------------------------------------------------------ investigator

  app.get('/security/entities', viewer, async (req) => {
    const q = parse(
      z.object({
        from: zMs.optional(),
        to: zMs.optional(),
        type: z.enum(ENTITY_TYPES).optional(),
        q: z.string().max(500).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
      }),
      req.query,
    );
    return { entities: await topEntities(ctx, range(q, 7 * DAY, 90 * DAY), { type: q.type, q: q.q, limit: q.limit }) };
  });

  app.get('/security/entities/:type/:value', viewer, async (req) => {
    const p = parse(z.object({ type: z.enum(ENTITY_TYPES), value: z.string().min(1).max(1000) }), req.params);
    const q = parse(z.object({ from: zMs.optional(), to: zMs.optional() }), req.query);
    return entityDetail(ctx, p.type, p.value, range(q, 7 * DAY, 31 * DAY));
  });

  // ------------------------------------------------------------ threat intel

  app.get('/security/intel/lists', viewer, async () => ({ lists: await listIntelLists(ctx) }));

  app.post('/security/intel/lists', admin, async (req, reply) => {
    const list = await createIntelList(ctx, parse(listBody, req.body));
    await audit(ctx, req, 'siem.intel_list.create', 'siem_intel_list', list.id, { name: list.name });
    return reply.code(201).send(list);
  });

  app.get('/security/intel/lists/:id', viewer, async (req) => getIntelList(ctx, pid(req)));

  app.patch('/security/intel/lists/:id', admin, async (req) => {
    const id = pid(req);
    const list = await updateIntelList(ctx, id, parse(listBody.partial(), req.body));
    await audit(ctx, req, 'siem.intel_list.update', 'siem_intel_list', id, { name: list.name });
    return list;
  });

  app.delete('/security/intel/lists/:id', admin, async (req, reply) => {
    const id = pid(req);
    await deleteIntelList(ctx, id);
    await audit(ctx, req, 'siem.intel_list.delete', 'siem_intel_list', id);
    return reply.code(204).send();
  });

  app.get('/security/intel/lists/:id/indicators', viewer, async (req) => {
    const id = pid(req);
    await getIntelList(ctx, id);
    const q = parse(z.object({ q: z.string().max(500).optional(), limit: z.coerce.number().int().min(1).max(1000).default(100), cursor: z.string().max(500).optional() }), req.query);
    return listIndicators(ctx, id, { q: q.q?.trim() || undefined, limit: q.limit, after: q.cursor || null });
  });

  app.post('/security/intel/lists/:id/indicators', admin, async (req) => {
    const id = pid(req);
    const b = parse(indicatorsBody, req.body);
    const errors: { line: number; message: string }[] = [];
    const items = b.indicators.flatMap((it, i) => {
      const norm = normalizeIndicator(it.value);
      if ('error' in norm) {
        errors.push({ line: i + 1, message: norm.error });
        return [];
      }
      return [{ ...norm, threat: it.threat ?? '', confidence: it.confidence ?? null, description: it.description ?? '' }];
    });
    const res = await importIndicators(ctx, id, items, { replace: b.replace });
    await audit(ctx, req, 'siem.intel.import', 'siem_intel_list', id, { added: res.added, updated: res.updated });
    return { ...res, skipped: b.indicators.length - res.added - res.updated, errors, total: b.indicators.length };
  });

  app.post('/security/intel/lists/:id/indicators/delete', admin, async (req) => {
    const id = pid(req);
    const { values } = parse(z.object({ values: z.array(z.string().min(1).max(500)).min(1).max(10_000) }), req.body);
    await getIntelList(ctx, id);
    const deleted = await deleteIndicators(ctx, id, values);
    await audit(ctx, req, 'siem.intel.delete', 'siem_intel_list', id, { deleted });
    return { deleted };
  });

  app.post('/security/intel/lists/:id/import', admin, async (req) => {
    const id = pid(req);
    const b = parse(z.object({ csv: z.string().max(5_000_000), replace: z.boolean().optional() }), req.body);
    const res = await importIndicatorCsv(ctx, id, b.csv, { replace: b.replace });
    await audit(ctx, req, 'siem.intel.import', 'siem_intel_list', id, { added: res.added, updated: res.updated, replace: !!b.replace });
    return res;
  });

  app.get('/security/intel/lookup', viewer, async (req) => {
    const { value } = parse(z.object({ value: z.string().trim().min(1).max(1000) }), req.query);
    const values = value
      .split(/[\s,]+/)
      .map((v) => v.trim())
      .filter(Boolean)
      .slice(0, 100);
    return { matches: await lookupIntel(ctx, values) };
  });

  // ------------------------------------------------------------ suppressions

  app.get('/security/suppressions', viewer, async () => ({ suppressions: await listSuppressions(ctx) }));

  app.post('/security/suppressions', admin, async (req, reply) => {
    const s = await createSuppression(ctx, parse(suppressionBody, req.body), userId(req));
    await audit(ctx, req, 'siem.suppression.create', 'siem_suppression', s.id, { name: s.name, query: s.query });
    return reply.code(201).send(s);
  });

  app.patch('/security/suppressions/:id', admin, async (req) => {
    const id = pid(req);
    const s = await updateSuppression(ctx, id, parse(suppressionBody.partial(), req.body));
    await audit(ctx, req, 'siem.suppression.update', 'siem_suppression', id, { name: s.name });
    return s;
  });

  app.delete('/security/suppressions/:id', admin, async (req, reply) => {
    const id = pid(req);
    await deleteSuppression(ctx, id);
    await audit(ctx, req, 'siem.suppression.delete', 'siem_suppression', id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ settings & audit forwarder

  app.get('/security/settings', viewer, async () => ({ settings: await getSiemSettings(ctx), forwarder: await forwarderStatus(ctx) }));

  app.put('/security/settings', admin, async (req) => {
    const settings = await saveSiemSettings(ctx, req.body);
    await audit(ctx, req, 'siem.settings', 'siem', null, req.body as Record<string, unknown>);
    return { settings, forwarder: await forwarderStatus(ctx) };
  });

  app.post('/security/forwarder/run', admin, async () => {
    const res = await forwardAuditLog(ctx, { force: true });
    return { ...res, forwarder: await forwarderStatus(ctx) };
  });

  app.post('/security/rules/validate', viewer, async (req) => {
    try {
      parseRuleInput(req.body);
      return { ok: true, errors: [] as string[] };
    } catch (err) {
      return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
    }
  });
};

/** No root-level routes: the SIEM reads logs already ingested by the log intake. */
export const securityRootRoutes: Routes = () => {};
