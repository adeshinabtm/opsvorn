// Paging API: routing rules and the simulator, grouping and urgency, inbound sources, paging canaries,
// the noise report, hotlines and settings, plus the public provider webhooks (Twilio, Slack, inbound email).
import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, isNull, max, or } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { assertSelfOrAdmin, hasRole, RateLimiter, requireRole } from '../auth';
import {
  alerts,
  channels,
  contactMethods,
  escalationPolicies,
  integrationKeys,
  pagingAlertState,
  pagingCanaries,
  pagingCanaryRuns,
  pagingHotlines,
  pagingIdentities,
  pagingRules,
  pagingServiceSettings,
  pagingSources,
  services,
  users,
} from '../db/schema';
import { loadSystemSettings } from '../engine/context';
import { twilioSignature, verifyToken } from '../lib/crypto';
import { badRequest, conflict, errorMessage, HttpError, notFound } from '../lib/util';
import { confirmationPage as page, escapeHtml } from '../notify/messages';
import { canaryTarget, confirmRun, presentRun, providerHealth, runCanary, type CanaryRow } from '../paging/canary';
import { alertDeliveries, handleTwilioStatus } from '../paging/delivery';
import { loadServiceSettings } from '../paging/gate';
import { hotlineCall, hotlineDialResult, hotlineResponders, normalizePhone } from '../paging/hotline';
import { handleInboundEmail, parseMultipart } from '../paging/inbound';
import { mapEvent, PRESET_IDS, PRESETS, presetMapping } from '../paging/mapping';
import { applySuggestion, noiseReport } from '../paging/noise';
import { decisionOf, invalidateRules, listRules, previewConditions, type RuleRow } from '../paging/routing';
import { inboundAddress, loadPagingSettings, savePagingSettings, SECRET_KEYS, type PagingSettings } from '../paging/settings';
import { simulate } from '../paging/simulate';
import { handleSlackInteraction, verifySlack } from '../paging/slack';
import { createSource, effectiveMapping, ingestMapped, isCustomMapping, parseBody } from '../paging/sources';
import { verificationState } from '../paging/verify';
import {
  CONDITION_FIELDS,
  CONDITION_OPS,
  type AlertPaging,
  type CanaryInfo,
  type HotlineInfo,
  type PagingDestination,
  type PagingOverview,
  type PagingSettingsView,
  type RoutingRule,
  type RuleAction,
  type RuleCondition,
  type ServicePagingSettings,
  type SimulationAlert,
  type SourceInfo,
  type SourceMapping,
  type SourcePreset,
  type TimeWindow,
  type Urgency,
} from '../shared/paging';
import type { Severity } from '../shared/types';
import { applyIntegrationEvent } from './integrations';
import { audit, clampInt, parse, pid, zId, zSeverity, type Deps, type Routes } from './helpers';
import { integrationUrl } from './services';

const MASK = '••••••••';
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
type RawRequest = FastifyRequest & { rawBody?: string };

// ------------------------------------------------------------------ validation

const zTime = z.string().trim().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24h)');
const zTimezone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((tz) => DateTime.local().setZone(tz).isValid, 'Unknown timezone');
const zWindow = z.object({
  timezone: zTimezone,
  days: z.array(z.number().int().min(1).max(7)).min(1, 'Pick at least one day').max(7),
  start: zTime,
  end: zTime,
});

const KNOWN_FIELDS = new Set(CONDITION_FIELDS.map((f) => f.value).filter((f) => f !== 'meta.'));
const META_PATH = /^meta\.[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+|\[\d+\])*$/;

export const zCondition = z.object({
  field: z.string().trim().min(1).max(200),
  op: z.enum(CONDITION_OPS),
  value: z.union([z.string().max(2000), z.number(), z.array(z.string().max(500)).max(200), zWindow]).optional(),
  caseSensitive: z.boolean().optional(),
});

const zAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('route'), serviceId: zId }),
  z.object({ type: z.literal('set_severity'), severity: zSeverity }),
  z.object({ type: z.literal('set_urgency'), urgency: z.enum(['high', 'low']) }),
  z.object({ type: z.literal('suppress'), mode: z.enum(['drop', 'record']) }),
  z.object({ type: z.literal('dedup_key'), template: z.string().trim().min(1).max(300) }),
  z.object({ type: z.literal('set_summary'), template: z.string().trim().min(1).max(500) }),
  z.object({
    type: z.literal('extract'),
    source: z.string().trim().min(1).max(200),
    regex: z.string().min(1).max(500),
    target: z
      .string()
      .trim()
      .max(100)
      .regex(/^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/, 'Target must be a field name like team or labels.team'),
  }),
  z.object({ type: z.literal('note'), text: z.string().trim().min(1).max(500) }),
  z.object({ type: z.literal('delay'), minutes: z.number().int().min(1).max(1440) }),
]);

const ruleFields = {
  serviceId: zId.nullable(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(1000),
  enabled: z.boolean(),
  matchMode: z.enum(['all', 'any']),
  conditions: z.array(zCondition).max(25),
  actions: z.array(zAction).min(1, 'Add at least one action').max(20),
  continueAfter: z.boolean(),
};
const createRuleSchema = z.object({
  ...ruleFields,
  serviceId: ruleFields.serviceId.optional(),
  description: ruleFields.description.optional(),
  enabled: ruleFields.enabled.optional(),
  matchMode: ruleFields.matchMode.optional(),
  conditions: ruleFields.conditions.optional(),
  continueAfter: ruleFields.continueAfter.optional(),
});
const patchRuleSchema = z.object(ruleFields).partial();

function validRegex(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

/** Semantic checks zod cannot express; returns conditions with values normalized for their operator. */
export function normalizeConditions(list: z.infer<typeof zCondition>[]): RuleCondition[] {
  return list.map((c, i) => {
    const where = `Condition ${i + 1}`;
    if (!KNOWN_FIELDS.has(c.field) && !META_PATH.test(c.field)) throw badRequest(`${where}: unknown field "${c.field}" (use meta.<path> for payload fields)`);
    const isWindow = c.value !== undefined && typeof c.value === 'object' && !Array.isArray(c.value);
    if (c.field === 'time') {
      if (c.op !== 'within' && c.op !== 'outside') throw badRequest(`${where}: time of day supports "is within" and "is outside"`);
      if (!isWindow) throw badRequest(`${where}: pick days and hours`);
      return { field: c.field, op: c.op, value: c.value as TimeWindow };
    }
    if (c.op === 'within' || c.op === 'outside') throw badRequest(`${where}: "${c.op}" only applies to time of day`);
    if (isWindow) throw badRequest(`${where}: a time window only applies to time of day`);
    const base = { field: c.field, op: c.op, ...(c.caseSensitive ? { caseSensitive: true } : {}) };
    switch (c.op) {
      case 'exists':
      case 'not_exists':
        return base;
      case 'in':
      case 'not_in': {
        const values = (Array.isArray(c.value) ? c.value : String(c.value ?? '').split(','))
          .map((v) => String(v).trim())
          .filter(Boolean);
        if (!values.length) throw badRequest(`${where}: list at least one value`);
        return { ...base, value: values };
      }
      case 'gt':
      case 'lt': {
        const n = Number(c.value);
        if (c.value === undefined || c.value === '' || !Number.isFinite(n)) throw badRequest(`${where}: enter a number`);
        return { ...base, value: n };
      }
      case 'matches':
      case 'not_matches': {
        const source = String(c.value ?? '');
        if (!source || source.length > 500 || !validRegex(source)) throw badRequest(`${where}: invalid regular expression`);
        return { ...base, value: source };
      }
      default: {
        const value = Array.isArray(c.value) ? c.value.join(',') : String(c.value ?? '');
        return { ...base, value };
      }
    }
  });
}

const zMatchList = z.object({ path: z.string().trim().min(1).max(200), values: z.array(z.string().trim().min(1).max(100)).min(1).max(50) });
const zMapping = z.object({
  summary: z.string().trim().min(1, 'The summary template is required').max(1000),
  details: z.string().max(4000).optional(),
  severity: z.string().max(500).optional(),
  dedupKey: z.string().max(500).optional(),
  action: z.string().max(500).optional(),
  resolveWhen: zMatchList.optional(),
  ackWhen: zMatchList.optional(),
  severityMap: z.record(z.string().max(100), zSeverity).optional(),
  meta: z.record(z.string().regex(/^[A-Za-z_][\w-]{0,63}$/, 'Meta field names must be simple identifiers'), z.string().max(500)).optional(),
  email: z
    .object({ resolveSubject: z.string().max(500).optional(), severitySubject: z.string().max(500).optional(), dedupSubject: z.string().max(500).optional() })
    .optional(),
});

function checkMapping(m: SourceMapping): SourceMapping {
  for (const [k, v] of Object.entries(m.email ?? {})) if (v && !validRegex(v)) throw badRequest(`Invalid regular expression in email.${k}`);
  return m;
}

const zPreset = z.enum(Object.keys(PRESETS) as [SourcePreset, ...SourcePreset[]]);

const zServiceSettings = z
  .object({
    groupingMode: z.enum(['off', 'time', 'content', 'smart']),
    groupingWindowMinutes: z.number().int().min(1).max(1440),
    groupingFields: z
      .array(
        z
          .string()
          .trim()
          .refine((f) => ['source', 'severity', 'summary', 'details', 'dedupKey'].includes(f) || META_PATH.test(f), 'Grouping fields are source, severity, summary, details, dedupKey or meta.<path>'),
      )
      .max(10),
    urgency: z.enum(['high', 'low', 'severity']),
    supportHours: zWindow.nullable(),
  })
  .partial();

const canaryFields = {
  name: z.string().trim().min(1).max(200),
  contactMethodId: zId.nullable(),
  channelId: zId.nullable(),
  intervalMinutes: z.number().int().min(5).max(10_080),
  timeoutSeconds: z.number().int().min(30).max(3600),
  confirm: z.enum(['delivery', 'confirm']),
  failureThreshold: z.number().int().min(1).max(10),
  enabled: z.boolean(),
};

const hotlineFields = {
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().min(5).max(40),
  serviceId: zId,
  greeting: z.string().max(500),
  connect: z.boolean(),
  enabled: z.boolean(),
};

const SLACK_MEMBER = /^[UW][A-Z0-9]{2,20}$/;

// ------------------------------------------------------------------ presenters

function presentRule(r: RuleRow): RoutingRule {
  return {
    id: r.id,
    serviceId: r.serviceId,
    name: r.name,
    description: r.description,
    position: r.position,
    enabled: r.enabled,
    matchMode: r.matchMode === 'any' ? 'any' : 'all',
    conditions: r.conditions,
    actions: r.actions,
    continueAfter: r.continueAfter,
    hits: r.hits,
    lastMatchedAt: iso(r.lastMatchedAt),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

const twiml = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;

function formParams(body: unknown): Record<string, string> {
  if (!body || typeof body !== 'object') return {};
  return Object.fromEntries(Object.entries(body as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]));
}

function maskSettings(s: PagingSettings, baseUrl: string): PagingSettingsView {
  const masked = Object.fromEntries(SECRET_KEYS.map((k) => [k, s[k] ? MASK : ''])) as Record<(typeof SECRET_KEYS)[number], string>;
  return {
    inboundDomain: s.inboundDomain,
    inboundToken: s.inboundToken,
    ...masked,
    healthChannelIds: s.healthChannelIds,
    healthPolicyId: s.healthPolicyId,
    healthServiceId: s.healthServiceId,
    urls: {
      inboundWebhook: `${baseUrl}/inbound/email/${s.inboundToken}`,
      slackInteractions: `${baseUrl}/api/v1/integrations/slack/interactions`,
      twilioStatus: `${baseUrl}/api/v1/twilio/status`,
      twilioHotline: `${baseUrl}/api/v1/twilio/hotline`,
      twilioSms: `${baseUrl}/api/v1/twilio/sms`,
    },
  };
}

// ------------------------------------------------------------------ routes under /api/v1

export const pagingRoutes: Routes = async (app, deps) => {
  const { ctx } = deps;
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const publicLimiter = new RateLimiter(600, 60_000);

  // Twilio and Slack post forms; Slack signs the raw body, so keep it.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (req, body, done) => {
    (req as RawRequest).rawBody = String(body);
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });

  const loadService = async (id: string) => {
    const [s] = await ctx.db.select().from(services).where(eq(services.id, id));
    if (!s) throw badRequest('Unknown service');
    return s;
  };

  // -------------------------------------------------------------- overview

  app.get('/paging/overview', viewer, async (): Promise<PagingOverview> => {
    const [ruleRows, svcRows, settingsRows, srcRows, canaryRows, hotlineRows, methodRows, slackChannels, settings, system] = await Promise.all([
      ctx.db.select({ enabled: pagingRules.enabled, serviceId: pagingRules.serviceId }).from(pagingRules),
      ctx.db.select({ id: services.id }).from(services),
      ctx.db.select().from(pagingServiceSettings),
      ctx.db
        .select({ lastError: pagingSources.lastError, type: integrationKeys.type, src: pagingSources.integrationKeyId })
        .from(integrationKeys)
        .leftJoin(pagingSources, eq(pagingSources.integrationKeyId, integrationKeys.id))
        .where(or(inArray(integrationKeys.type, [...PRESET_IDS]), isNotNull(pagingSources.integrationKeyId))),
      ctx.db.select({ enabled: pagingCanaries.enabled, failures: pagingCanaries.consecutiveFailures, threshold: pagingCanaries.failureThreshold }).from(pagingCanaries),
      ctx.db.select({ id: pagingHotlines.id }).from(pagingHotlines),
      ctx.db
        .select({ type: contactMethods.type, config: contactMethods.config, verifiedAt: contactMethods.verifiedAt, enabled: contactMethods.enabled, email: users.email })
        .from(contactMethods)
        .innerJoin(users, eq(users.id, contactMethods.userId))
        .where(inArray(contactMethods.type, ['twilio_sms', 'twilio_voice', 'email'])),
      ctx.db.select({ config: channels.config }).from(channels).where(eq(channels.type, 'slack')),
      loadPagingSettings(ctx),
      loadSystemSettings(ctx.db),
    ]);
    const unverified = methodRows.filter((m) => m.enabled && verificationState(m, m.email) === 'unverified').length;
    const tw = system.twilio;
    const slackReady = Boolean(settings.slackSigningSecret) || slackChannels.some((c) => Boolean((c.config as Record<string, unknown>)?.signingSecret));
    const canariesOn = canaryRows.filter((c) => c.enabled);
    return {
      rules: { total: ruleRows.length, enabled: ruleRows.filter((r) => r.enabled).length, global: ruleRows.filter((r) => !r.serviceId).length },
      services: {
        total: svcRows.length,
        grouping: settingsRows.filter((s) => s.groupingMode !== 'off').length,
      },
      sources: { total: srcRows.length, failing: srcRows.filter((s) => s.lastError).length },
      canaries: { total: canaryRows.length, failing: canariesOn.filter((c) => c.failures >= Math.max(1, c.threshold)).length },
      hotlines: hotlineRows.length,
      unverifiedMethods: unverified,
      setup: [
        {
          id: 'email',
          label: 'Connect email',
          done: Boolean(system.smtp.host),
          hint: 'Email pages, invitations, reports and status page updates.',
          to: '/settings',
        },
        {
          id: 'twilio',
          label: 'Connect Twilio',
          done: Boolean(tw.accountSid && tw.authToken && tw.fromNumber),
          hint: 'Texts and calls, reply codes like "1a", delivery receipts with fallback, and hotlines.',
          to: '/settings',
        },
        {
          id: 'slack',
          label: 'Make Slack buttons work',
          done: slackReady,
          hint: 'Acknowledge, resolve and escalate from the alert message in Slack.',
          to: '/routing/settings',
        },
        {
          id: 'inbound',
          label: 'Receive email',
          done: Boolean(settings.inboundDomain),
          hint: 'Reply "ack" to a page by email, and turn alert emails into alerts.',
          to: '/routing/settings',
        },
        {
          id: 'verified',
          label: 'Verify phones and emails',
          done: unverified === 0,
          hint: unverified ? `${unverified} contact method${unverified === 1 ? ' is' : 's are'} not verified and will not be paged.` : 'Every phone and email has been verified.',
          to: '/profile?tab=notifications',
        },
        {
          id: 'canary',
          label: 'Add a paging canary',
          done: canariesOn.length > 0,
          hint: 'A scheduled test page that proves paging works end to end, before a real incident does.',
          to: '/routing/health',
        },
        {
          id: 'rules',
          label: 'Write a routing rule',
          done: ruleRows.length > 0,
          hint: 'Route, enrich, suppress or delay alerts before anyone is paged.',
          to: '/routing/rules',
        },
      ],
    };
  });

  // -------------------------------------------------------------- routing rules

  const loadRule = async (id: string): Promise<RuleRow> => {
    const [r] = await ctx.db.select().from(pagingRules).where(eq(pagingRules.id, id));
    if (!r) throw notFound('Rule');
    return r;
  };

  const checkActions = async (serviceId: string | null, actions: RuleAction[]) => {
    for (const a of actions) {
      if (a.type === 'route') {
        if (serviceId) throw badRequest('Only global rules can route to another service');
        await loadService(a.serviceId);
      }
      if (a.type === 'extract' && !validRegex(a.regex)) throw badRequest('Invalid regular expression in the extract action');
    }
    return actions;
  };

  const nextPosition = async (serviceId: string | null) => {
    const [row] = await ctx.db
      .select({ pos: max(pagingRules.position) })
      .from(pagingRules)
      .where(serviceId ? eq(pagingRules.serviceId, serviceId) : isNull(pagingRules.serviceId));
    return (row?.pos ?? -1) + 1;
  };

  app.get('/paging/rules', viewer, async (req) => {
    const q = req.query as { scope?: string };
    const scope = !q.scope || q.scope === 'all' || q.scope === 'global' ? (q.scope ?? 'all') : parse(zId, q.scope);
    return { rules: (await listRules(ctx, scope)).map(presentRule) };
  });

  app.post('/paging/rules', admin, async (req) => {
    const body = parse(createRuleSchema, req.body);
    const serviceId = body.serviceId ?? null;
    if (serviceId) await loadService(serviceId);
    const conditions = normalizeConditions(body.conditions ?? []);
    const actions = await checkActions(serviceId, body.actions as RuleAction[]);
    const [rule] = await ctx.db
      .insert(pagingRules)
      .values({
        serviceId,
        name: body.name,
        description: body.description ?? '',
        enabled: body.enabled ?? true,
        matchMode: body.matchMode ?? 'all',
        conditions,
        actions,
        continueAfter: body.continueAfter ?? false,
        position: await nextPosition(serviceId),
        createdBy: req.user?.id ?? null,
      })
      .returning();
    invalidateRules(ctx);
    await audit(ctx, req, 'create', 'paging_rule', rule!.id, { name: rule!.name, serviceId });
    return presentRule(rule!);
  });

  app.patch('/paging/rules/:id', admin, async (req) => {
    const current = await loadRule(pid(req));
    const body = parse(patchRuleSchema, req.body);
    const serviceId = body.serviceId !== undefined ? body.serviceId : current.serviceId;
    if (body.serviceId) await loadService(body.serviceId);
    const conditions = body.conditions ? normalizeConditions(body.conditions) : current.conditions;
    const actions = await checkActions(serviceId, (body.actions as RuleAction[] | undefined) ?? current.actions);
    const moved = body.serviceId !== undefined && body.serviceId !== current.serviceId;
    const [rule] = await ctx.db
      .update(pagingRules)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.matchMode !== undefined ? { matchMode: body.matchMode } : {}),
        ...(body.continueAfter !== undefined ? { continueAfter: body.continueAfter } : {}),
        ...(moved ? { serviceId, position: await nextPosition(serviceId) } : {}),
        conditions,
        actions,
        updatedAt: new Date(),
      })
      .where(eq(pagingRules.id, current.id))
      .returning();
    invalidateRules(ctx);
    await audit(ctx, req, 'update', 'paging_rule', current.id, { fields: Object.keys(body) });
    return presentRule(rule!);
  });

  app.delete('/paging/rules/:id', admin, async (req) => {
    const rule = await loadRule(pid(req));
    await ctx.db.delete(pagingRules).where(eq(pagingRules.id, rule.id));
    invalidateRules(ctx);
    await audit(ctx, req, 'delete', 'paging_rule', rule.id, { name: rule.name });
    return { ok: true };
  });

  app.post('/paging/rules/reorder', admin, async (req) => {
    const body = parse(z.object({ serviceId: zId.nullable(), ids: z.array(zId).min(1).max(1000) }), req.body);
    const scope = await ctx.db
      .select({ id: pagingRules.id })
      .from(pagingRules)
      .where(body.serviceId ? eq(pagingRules.serviceId, body.serviceId) : isNull(pagingRules.serviceId))
      .orderBy(asc(pagingRules.position), asc(pagingRules.createdAt));
    const known = new Set(scope.map((r) => r.id));
    if (body.ids.some((id) => !known.has(id))) throw badRequest('Every rule must belong to the same rule set');
    const order = [...new Set(body.ids), ...scope.map((r) => r.id).filter((id) => !body.ids.includes(id))];
    for (const [i, id] of order.entries()) await ctx.db.update(pagingRules).set({ position: i }).where(eq(pagingRules.id, id));
    invalidateRules(ctx);
    await audit(ctx, req, 'reorder', 'paging_rule', null, { serviceId: body.serviceId, ids: order });
    return { rules: (await listRules(ctx, body.serviceId ?? 'global')).map(presentRule) };
  });

  app.post('/paging/rules/preview', viewer, async (req) => {
    const body = parse(z.object({ serviceId: zId.nullable().optional(), matchMode: z.enum(['all', 'any']).default('all'), conditions: z.array(zCondition).max(25) }), req.body);
    const conditions = normalizeConditions(body.conditions);
    const res = await previewConditions(ctx, { matchMode: body.matchMode, conditions }, body.serviceId ?? null);
    return { ...res, examples: res.examples.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })) };
  });

  app.post('/paging/simulate', viewer, async (req) => {
    const body = parse(
      z.object({
        alertId: z.number().int().positive().optional(),
        serviceId: zId.optional(),
        summary: z.string().max(500).optional(),
        details: z.string().max(10_000).optional(),
        severity: zSeverity.optional(),
        source: z.string().trim().max(100).optional(),
        dedupKey: z.string().max(255).nullable().optional(),
        monitorId: zId.nullable().optional(),
        meta: z.record(z.string(), z.unknown()).optional(),
        at: z.string().max(40).optional(),
      }),
      req.body,
    );
    let base: SimulationAlert | null = null;
    if (body.alertId) {
      const [a] = await ctx.db.select().from(alerts).where(eq(alerts.id, body.alertId));
      if (!a) throw notFound('Alert');
      const meta = { ...(a.meta ?? {}) } as Record<string, unknown>;
      const decision = decisionOf(meta);
      delete meta.paging;
      delete meta.integrationKeyId;
      base = {
        serviceId: decision?.routedFrom ?? a.serviceId,
        summary: a.summary,
        details: a.details,
        severity: a.severity as Severity,
        source: a.source,
        dedupKey: a.dedupKey.startsWith('auto:') ? null : a.dedupKey,
        monitorId: a.monitorId,
        meta,
      };
    }
    const input: SimulationAlert = {
      serviceId: body.serviceId ?? base?.serviceId ?? '',
      summary: (body.summary ?? base?.summary ?? '').trim(),
      details: body.details ?? base?.details ?? '',
      severity: body.severity ?? base?.severity ?? 'critical',
      source: body.source || base?.source || 'api',
      dedupKey: body.dedupKey !== undefined ? body.dedupKey || null : (base?.dedupKey ?? null),
      monitorId: body.monitorId !== undefined ? body.monitorId : (base?.monitorId ?? null),
      meta: body.meta ?? base?.meta ?? {},
    };
    if (!input.serviceId) throw badRequest('Pick a service');
    if (!input.summary) throw badRequest('Enter a summary');
    const at = body.at ? new Date(body.at) : new Date();
    if (Number.isNaN(at.getTime())) throw badRequest('Invalid time');
    return simulate(ctx, input, at, body.alertId);
  });

  // -------------------------------------------------------------- grouping and urgency per service

  app.get('/paging/services', viewer, async () => {
    const list = await ctx.db
      .select({ id: services.id, name: services.name, policyId: services.escalationPolicyId, policyName: escalationPolicies.name })
      .from(services)
      .leftJoin(escalationPolicies, eq(escalationPolicies.id, services.escalationPolicyId))
      .orderBy(asc(services.name));
    const ruleRows = await ctx.db.select({ serviceId: pagingRules.serviceId }).from(pagingRules).where(isNotNull(pagingRules.serviceId));
    const counts = new Map<string, number>();
    for (const r of ruleRows) counts.set(r.serviceId!, (counts.get(r.serviceId!) ?? 0) + 1);
    const out = [];
    for (const s of list) out.push({ ...s, rules: counts.get(s.id) ?? 0, settings: await loadServiceSettings(ctx, s.id) });
    return { services: out };
  });

  app.put('/paging/services/:id/settings', admin, async (req) => {
    const service = await loadService(pid(req));
    const patch = parse(zServiceSettings, req.body);
    const next: ServicePagingSettings = { ...(await loadServiceSettings(ctx, service.id)), ...patch } as ServicePagingSettings;
    const values = {
      groupingMode: next.groupingMode,
      groupingWindowMinutes: next.groupingWindowMinutes,
      groupingFields: next.groupingFields,
      urgency: next.urgency,
      supportHours: next.supportHours,
      updatedAt: new Date(),
    };
    await ctx.db
      .insert(pagingServiceSettings)
      .values({ serviceId: service.id, ...values })
      .onConflictDoUpdate({ target: pagingServiceSettings.serviceId, set: values });
    await audit(ctx, req, 'update', 'paging_service_settings', service.id, { fields: Object.keys(patch) });
    return loadServiceSettings(ctx, service.id);
  });

  // -------------------------------------------------------------- inbound sources

  const sourceInfos = async (req: FastifyRequest, keyId?: string): Promise<SourceInfo[]> => {
    const showSecrets = hasRole(req.user, 'responder');
    const settings = await loadPagingSettings(ctx);
    const list = await ctx.db
      .select({ key: integrationKeys, src: pagingSources, serviceName: services.name })
      .from(integrationKeys)
      .innerJoin(services, eq(services.id, integrationKeys.serviceId))
      .leftJoin(pagingSources, eq(pagingSources.integrationKeyId, integrationKeys.id))
      .where(
        and(
          or(inArray(integrationKeys.type, [...PRESET_IDS]), isNotNull(pagingSources.integrationKeyId)),
          keyId ? eq(integrationKeys.id, keyId) : undefined,
        ),
      )
      .orderBy(asc(services.name), asc(integrationKeys.createdAt));
    return list.map(({ key, src, serviceName }) => {
      const preset = ((src?.preset ?? key.type) in PRESETS ? (src?.preset ?? key.type) : 'custom') as SourcePreset;
      const mapping = effectiveMapping(key, src ?? undefined);
      const url = preset === 'email' ? `${ctx.config.baseUrl}/inbound/email/${key.token}` : integrationUrl(ctx.config.baseUrl, 'generic', key.token);
      return {
        id: key.id,
        name: key.name,
        serviceId: key.serviceId,
        serviceName,
        preset,
        token: showSecrets ? key.token : '',
        url: showSecrets ? url : '',
        email: showSecrets && preset === 'email' ? inboundAddress(settings, key.token) : null,
        mapping,
        custom: isCustomMapping(preset, mapping),
        received: src?.received ?? 0,
        lastReceivedAt: iso(src?.lastReceivedAt),
        lastError: src?.lastError ?? null,
        samples: showSecrets ? (src?.samples ?? []) : [],
        createdAt: key.createdAt.toISOString(),
      };
    });
  };

  const loadSourceKey = async (id: string) => {
    const [key] = await ctx.db.select().from(integrationKeys).where(eq(integrationKeys.id, id));
    if (!key) throw notFound('Source');
    return key;
  };

  app.get('/paging/presets', viewer, async () => ({ presets: Object.values(PRESETS) }));

  app.get('/paging/sources', viewer, async (req) => ({ sources: await sourceInfos(req) }));

  app.post('/paging/sources', admin, async (req) => {
    const body = parse(z.object({ serviceId: zId, name: z.string().trim().min(1).max(100), preset: zPreset, mapping: zMapping.optional() }), req.body);
    await loadService(body.serviceId);
    const { key } = await createSource(ctx, { serviceId: body.serviceId, name: body.name, preset: body.preset, mapping: body.mapping ? checkMapping(body.mapping) : undefined });
    await audit(ctx, req, 'create', 'paging_source', key.id, { preset: body.preset, serviceId: body.serviceId });
    return (await sourceInfos(req, key.id))[0];
  });

  app.patch('/paging/sources/:id', admin, async (req) => {
    const key = await loadSourceKey(pid(req));
    const body = parse(z.object({ name: z.string().trim().min(1).max(100).optional(), serviceId: zId.optional(), mapping: zMapping.nullable().optional() }), req.body);
    if (body.name || body.serviceId) {
      if (body.serviceId) await loadService(body.serviceId);
      await ctx.db
        .update(integrationKeys)
        .set({ ...(body.name ? { name: body.name } : {}), ...(body.serviceId ? { serviceId: body.serviceId } : {}) })
        .where(eq(integrationKeys.id, key.id));
    }
    if (body.mapping !== undefined) {
      const [row] = await ctx.db.select().from(pagingSources).where(eq(pagingSources.integrationKeyId, key.id));
      const preset = row?.preset ?? (PRESET_IDS.has(key.type) ? key.type : 'custom');
      const mapping = body.mapping ? checkMapping(body.mapping) : presetMapping(preset);
      await ctx.db
        .insert(pagingSources)
        .values({ integrationKeyId: key.id, preset, mapping })
        .onConflictDoUpdate({ target: pagingSources.integrationKeyId, set: { mapping, updatedAt: new Date() } });
    }
    await audit(ctx, req, 'update', 'paging_source', key.id, { fields: Object.keys(body) });
    return (await sourceInfos(req, key.id))[0];
  });

  app.delete('/paging/sources/:id', admin, async (req) => {
    const key = await loadSourceKey(pid(req));
    await ctx.db.delete(integrationKeys).where(eq(integrationKeys.id, key.id));
    await audit(ctx, req, 'delete', 'paging_source', key.id, { name: key.name });
    return { ok: true };
  });

  /** Maps a payload without creating anything: powers the live preview in the mapping editor. */
  app.post('/paging/sources/preview', viewer, async (req) => {
    const body = parse(
      z.object({ preset: zPreset.optional(), mapping: zMapping.optional(), body: z.unknown(), query: z.record(z.string(), z.unknown()).optional(), subject: z.string().max(500).optional() }),
      req.body,
    );
    const preset = body.preset ?? 'custom';
    const mapping = body.mapping ? checkMapping(body.mapping) : presetMapping(preset);
    const payload = parseBody(body.body);
    const subject = preset === 'email' ? (body.subject ?? String((payload as { subject?: unknown })?.subject ?? '')) : undefined;
    const res = mapEvent(mapping, payload, body.query ?? {}, subject !== undefined ? { subject, preset: 'email' } : {});
    return 'error' in res ? { ok: false, error: res.error } : { ok: true, event: res };
  });

  /** Sends the preset's example payload through the source: creates a real alert, like a test event. */
  app.post('/paging/sources/:id/test', admin, async (req) => {
    const key = await loadSourceKey(pid(req));
    const [row] = await ctx.db.select().from(pagingSources).where(eq(pagingSources.integrationKeyId, key.id));
    const preset = (row?.preset ?? key.type) as SourcePreset;
    const sample = structuredClone((PRESETS[preset] ?? PRESETS.custom).sample) as Record<string, unknown>;
    const res = await ingestMapped(ctx, key, row, { body: sample, contentType: 'application/json', subject: String(sample?.subject ?? '') }, applyIntegrationEvent);
    await audit(ctx, req, 'test', 'paging_source', key.id);
    return res;
  });

  // -------------------------------------------------------------- chat identities

  app.get('/paging/identities/:userId', viewer, async (req) => {
    const userId = parse(zId, (req.params as { userId: string }).userId);
    assertSelfOrAdmin(req.user!, userId);
    const list = await ctx.db.select().from(pagingIdentities).where(eq(pagingIdentities.userId, userId));
    return { slack: list.find((i) => i.provider === 'slack')?.externalId ?? null };
  });

  app.put('/paging/identities/:userId', viewer, async (req) => {
    const userId = parse(zId, (req.params as { userId: string }).userId);
    assertSelfOrAdmin(req.user!, userId);
    const body = parse(z.object({ slack: z.string().trim().max(32).nullable() }), req.body);
    const slack = body.slack ? body.slack.toUpperCase() : null;
    if (slack && !SLACK_MEMBER.test(slack)) throw badRequest('A Slack member ID looks like U012AB3CD (Profile → ⋯ → Copy member ID)');
    await ctx.db.transaction(async (tx) => {
      await tx.delete(pagingIdentities).where(and(eq(pagingIdentities.userId, userId), eq(pagingIdentities.provider, 'slack')));
      if (!slack) return;
      const [taken] = await tx
        .select()
        .from(pagingIdentities)
        .where(and(eq(pagingIdentities.provider, 'slack'), eq(pagingIdentities.externalId, slack)));
      if (taken) throw conflict('That Slack member is already linked to another Opsvorn user');
      await tx.insert(pagingIdentities).values({ userId, provider: 'slack', externalId: slack });
    });
    await audit(ctx, req, 'update', 'paging_identity', userId, { provider: 'slack', linked: Boolean(slack) });
    return { slack };
  });

  // -------------------------------------------------------------- paging canaries

  const canaryInfos = async (where?: ReturnType<typeof eq>): Promise<CanaryInfo[]> => {
    const list = await ctx.db.select().from(pagingCanaries).where(where).orderBy(asc(pagingCanaries.name));
    if (!list.length) return [];
    // Per canary, so a frequent canary cannot crowd the others out of their recent history.
    const recentRuns = await Promise.all(
      list.map((c) =>
        ctx.db.select().from(pagingCanaryRuns).where(eq(pagingCanaryRuns.canaryId, c.id)).orderBy(desc(pagingCanaryRuns.startedAt)).limit(20),
      ),
    );
    const out: CanaryInfo[] = [];
    for (const [i, c] of list.entries()) {
      const t = await canaryTarget(ctx, c);
      let owner: string | null = null;
      if (t?.userId) owner = (await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, t.userId)))[0]?.name ?? null;
      out.push({
        id: c.id,
        name: c.name,
        contactMethodId: c.contactMethodId,
        channelId: c.channelId,
        target: t ? { provider: t.provider, label: t.label, owner } : null,
        intervalMinutes: c.intervalMinutes,
        timeoutSeconds: c.timeoutSeconds,
        confirm: c.confirm === 'confirm' ? 'confirm' : 'delivery',
        failureThreshold: c.failureThreshold,
        enabled: c.enabled,
        lastRunAt: iso(c.lastRunAt),
        nextRunAt: iso(c.nextRunAt),
        lastStatus: (c.lastStatus as CanaryInfo['lastStatus']) ?? null,
        lastLatencyMs: c.lastLatencyMs,
        consecutiveFailures: c.consecutiveFailures,
        recent: (recentRuns[i] ?? []).map(presentRun),
      });
    }
    return out;
  };

  const loadCanary = async (id: string): Promise<CanaryRow> => {
    const [c] = await ctx.db.select().from(pagingCanaries).where(eq(pagingCanaries.id, id));
    if (!c) throw notFound('Canary');
    return c;
  };

  const checkDestination = async (contactMethodId: string | null, channelId: string | null) => {
    if (Boolean(contactMethodId) === Boolean(channelId)) throw badRequest('Pick exactly one destination: a contact method or a channel');
    if (contactMethodId) {
      const [cm] = await ctx.db
        .select({ cm: contactMethods, email: users.email })
        .from(contactMethods)
        .innerJoin(users, eq(users.id, contactMethods.userId))
        .where(eq(contactMethods.id, contactMethodId));
      if (!cm) throw badRequest('Unknown contact method');
      if (verificationState(cm.cm, cm.email) === 'unverified') throw badRequest(`${cm.cm.name} is not verified yet; its owner must verify it before it can be paged`);
    } else {
      const [ch] = await ctx.db.select({ id: channels.id }).from(channels).where(eq(channels.id, channelId!));
      if (!ch) throw badRequest('Unknown channel');
    }
  };

  app.get('/paging/destinations', admin, async (): Promise<{ destinations: PagingDestination[] }> => {
    const cms = await ctx.db
      .select({ cm: contactMethods, owner: users.name, email: users.email })
      .from(contactMethods)
      .innerJoin(users, eq(users.id, contactMethods.userId))
      .orderBy(asc(users.name), asc(contactMethods.name));
    const chs = await ctx.db.select().from(channels).orderBy(asc(channels.name));
    return {
      destinations: [
        ...cms.map(({ cm, owner, email }) => ({
          kind: 'contact_method' as const,
          id: cm.id,
          label: cm.name,
          type: cm.type,
          owner,
          verified: verificationState(cm, email) !== 'unverified',
          enabled: cm.enabled,
        })),
        ...chs.map((ch) => ({ kind: 'channel' as const, id: ch.id, label: ch.name, type: ch.type, owner: null, verified: true, enabled: ch.enabled })),
      ],
    };
  });

  app.get('/paging/canaries', viewer, async () => ({ canaries: await canaryInfos() }));

  app.post('/paging/canaries', admin, async (req) => {
    const body = parse(
      z.object({
        ...canaryFields,
        contactMethodId: canaryFields.contactMethodId.optional(),
        channelId: canaryFields.channelId.optional(),
        intervalMinutes: canaryFields.intervalMinutes.optional(),
        timeoutSeconds: canaryFields.timeoutSeconds.optional(),
        confirm: canaryFields.confirm.optional(),
        failureThreshold: canaryFields.failureThreshold.optional(),
        enabled: canaryFields.enabled.optional(),
      }),
      req.body,
    );
    await checkDestination(body.contactMethodId ?? null, body.channelId ?? null);
    const [c] = await ctx.db
      .insert(pagingCanaries)
      .values({
        name: body.name,
        contactMethodId: body.contactMethodId ?? null,
        channelId: body.channelId ?? null,
        intervalMinutes: body.intervalMinutes ?? 60,
        timeoutSeconds: body.timeoutSeconds ?? 300,
        confirm: body.confirm ?? 'delivery',
        failureThreshold: body.failureThreshold ?? 2,
        enabled: body.enabled ?? true,
        // The first run happens on the next tick so a broken setup shows up right away.
        nextRunAt: new Date(),
        createdBy: req.user?.id ?? null,
      })
      .returning();
    await audit(ctx, req, 'create', 'paging_canary', c!.id, { name: c!.name });
    return (await canaryInfos(eq(pagingCanaries.id, c!.id)))[0];
  });

  app.patch('/paging/canaries/:id', admin, async (req) => {
    const current = await loadCanary(pid(req));
    const body = parse(z.object(canaryFields).partial(), req.body);
    const cmId = body.contactMethodId !== undefined ? body.contactMethodId : current.contactMethodId;
    const chId = body.channelId !== undefined ? body.channelId : current.channelId;
    if (body.contactMethodId !== undefined || body.channelId !== undefined) await checkDestination(cmId, chId);
    const set: Partial<typeof pagingCanaries.$inferInsert> = { ...body, contactMethodId: cmId, channelId: chId };
    if (body.intervalMinutes && current.lastRunAt) set.nextRunAt = new Date(current.lastRunAt.getTime() + body.intervalMinutes * 60_000);
    if (body.enabled === true && !current.enabled) set.nextRunAt = new Date();
    await ctx.db.update(pagingCanaries).set(set).where(eq(pagingCanaries.id, current.id));
    await audit(ctx, req, 'update', 'paging_canary', current.id, { fields: Object.keys(body) });
    return (await canaryInfos(eq(pagingCanaries.id, current.id)))[0];
  });

  app.delete('/paging/canaries/:id', admin, async (req) => {
    const c = await loadCanary(pid(req));
    await ctx.db.delete(pagingCanaries).where(eq(pagingCanaries.id, c.id));
    await audit(ctx, req, 'delete', 'paging_canary', c.id, { name: c.name });
    return { ok: true };
  });

  app.post('/paging/canaries/:id/run', admin, async (req) => {
    const c = await loadCanary(pid(req));
    const run = await runCanary(ctx, c, { force: true });
    await audit(ctx, req, 'run', 'paging_canary', c.id);
    return { run: run ? presentRun(run) : null };
  });

  app.get('/paging/canaries/:id/runs', viewer, async (req) => {
    const c = await loadCanary(pid(req));
    const runs = await ctx.db.select().from(pagingCanaryRuns).where(eq(pagingCanaryRuns.canaryId, c.id)).orderBy(desc(pagingCanaryRuns.startedAt)).limit(100);
    return { runs: runs.map(presentRun) };
  });

  app.get('/paging/health', viewer, async (req) => {
    const days = clampInt((req.query as { days?: string }).days, 7, 1, 30);
    return { days, providers: await providerHealth(ctx, days), canaries: await canaryInfos() };
  });

  /** GET only shows a button, so link scanners and mail prefetchers cannot confirm a test page. */
  app.get('/paging/canary/confirm/:token', async (req, reply) => {
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    const t = verifyToken<{ a: string; r: string; exp: number }>((req.params as { token: string }).token, ctx.secret);
    if (!t || t.a !== 'canary') return reply.code(400).send(page('Link expired', '<h1>This test page link is invalid or has expired</h1>'));
    return page('Confirm test page', '<h1>Paging canary</h1><p>This is a scheduled test page from Opsvorn. Confirm that it reached you.</p><form method="post"><button type="submit">Confirm receipt</button></form>');
  });

  app.post('/paging/canary/confirm/:token', async (req, reply) => {
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store');
    publicLimiter.check(`canary:${req.ip}`);
    const t = verifyToken<{ a: string; r: string; exp: number }>((req.params as { token: string }).token, ctx.secret);
    if (!t || t.a !== 'canary') return reply.code(400).send(page('Link expired', '<h1>This test page link is invalid or has expired</h1>'));
    const res = await confirmRun(ctx, t.r, 'link');
    return reply.code(res.ok ? 200 : 410).send(page('Paging canary', `<h1>${res.ok ? 'Thank you' : 'Too late'}</h1><p>${escapeHtml(res.message)}</p>`));
  });

  // -------------------------------------------------------------- noise report

  app.get('/paging/noise', viewer, async (req) => {
    const q = req.query as { days?: string; timezone?: string };
    const tz = q.timezone && DateTime.local().setZone(q.timezone).isValid ? q.timezone : (req.user?.timezone ?? 'UTC');
    return noiseReport(ctx, { days: clampInt(q.days, 30, 1, 90), timezone: tz });
  });

  app.post('/paging/noise/apply', admin, async (req) => {
    const body = parse(z.object({ id: z.string().min(1).max(300), days: z.number().int().min(1).max(90).optional(), timezone: z.string().max(64).optional() }), req.body);
    const tz = body.timezone && DateTime.local().setZone(body.timezone).isValid ? body.timezone : (req.user?.timezone ?? 'UTC');
    const res = await applySuggestion(ctx, body.id, { days: body.days ?? 30, timezone: tz, userId: req.user?.id ?? null });
    await audit(ctx, req, 'apply_suggestion', 'paging_noise', res.ruleId ?? res.suggestion.serviceId, { id: body.id, kind: res.suggestion.kind });
    return res;
  });

  // -------------------------------------------------------------- hotlines

  const hotlineInfos = async (id?: string): Promise<HotlineInfo[]> => {
    const list = await ctx.db
      .select({ h: pagingHotlines, serviceName: services.name })
      .from(pagingHotlines)
      .innerJoin(services, eq(services.id, pagingHotlines.serviceId))
      .where(id ? eq(pagingHotlines.id, id) : undefined)
      .orderBy(asc(pagingHotlines.name));
    const out: HotlineInfo[] = [];
    for (const { h, serviceName } of list) {
      const who = await hotlineResponders(ctx, h.serviceId).catch(() => ({ responders: [], onCall: [] as string[] }));
      out.push({
        id: h.id,
        name: h.name,
        phone: h.phone,
        serviceId: h.serviceId,
        serviceName,
        greeting: h.greeting,
        connect: h.connect,
        enabled: h.enabled,
        calls: h.calls,
        lastCallAt: iso(h.lastCallAt),
        onCall: who.onCall,
        reachable: who.responders.length,
      });
    }
    return out;
  };

  const e164 = (raw: string) => {
    const phone = normalizePhone(raw);
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) throw badRequest('Enter the number in international format, e.g. +14155550123');
    return phone;
  };

  const saveHotline = async (fn: () => Promise<{ id: string }[]>) => {
    try {
      return await fn();
    } catch (err) {
      if (/unique|duplicate/i.test(errorMessage(err))) throw conflict('Another hotline already uses this number');
      throw err;
    }
  };

  app.get('/paging/hotlines', viewer, async () => ({ hotlines: await hotlineInfos() }));

  app.post('/paging/hotlines', admin, async (req) => {
    const body = parse(
      z.object({ ...hotlineFields, greeting: hotlineFields.greeting.optional(), connect: hotlineFields.connect.optional(), enabled: hotlineFields.enabled.optional() }),
      req.body,
    );
    await loadService(body.serviceId);
    const phone = e164(body.phone);
    const [h] = await saveHotline(() =>
      ctx.db
        .insert(pagingHotlines)
        .values({ name: body.name, phone, serviceId: body.serviceId, greeting: body.greeting ?? '', connect: body.connect ?? true, enabled: body.enabled ?? true })
        .returning({ id: pagingHotlines.id }),
    );
    await audit(ctx, req, 'create', 'paging_hotline', h!.id, { name: body.name });
    return (await hotlineInfos(h!.id))[0];
  });

  app.patch('/paging/hotlines/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(z.object(hotlineFields).partial(), req.body);
    if (body.serviceId) await loadService(body.serviceId);
    const set = { ...body, ...(body.phone ? { phone: e164(body.phone) } : {}) };
    const updated = await saveHotline(() => ctx.db.update(pagingHotlines).set(set).where(eq(pagingHotlines.id, id)).returning({ id: pagingHotlines.id }));
    if (!updated.length) throw notFound('Hotline');
    await audit(ctx, req, 'update', 'paging_hotline', id, { fields: Object.keys(body) });
    return (await hotlineInfos(id))[0];
  });

  app.delete('/paging/hotlines/:id', admin, async (req) => {
    const id = pid(req);
    const [h] = await ctx.db.delete(pagingHotlines).where(eq(pagingHotlines.id, id)).returning();
    if (!h) throw notFound('Hotline');
    await audit(ctx, req, 'delete', 'paging_hotline', id, { name: h.name });
    return { ok: true };
  });

  // -------------------------------------------------------------- settings

  app.get('/paging/settings', admin, async () => maskSettings(await loadPagingSettings(ctx, true), ctx.config.baseUrl));

  app.put('/paging/settings', admin, async (req) => {
    const body = parse(
      z.object({
        inboundDomain: z
          .string()
          .trim()
          .toLowerCase()
          .max(200)
          .refine((d) => d === '' || /^(?=.{3,200}$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(d.replace(/^@/, '')), 'Enter a domain like alerts.example.com')
          .optional(),
        slackSigningSecret: z.string().trim().max(200).optional(),
        slackBotToken: z.string().trim().max(300).optional(),
        mailgunSigningKey: z.string().trim().max(200).optional(),
        healthChannelIds: z.array(zId).max(20).optional(),
        healthPolicyId: zId.nullable().optional(),
        rotateInboundToken: z.boolean().optional(),
      }),
      req.body,
    );
    const patch: Partial<PagingSettings> = {};
    if (body.inboundDomain !== undefined) patch.inboundDomain = body.inboundDomain.replace(/^@/, '');
    for (const k of SECRET_KEYS) if (body[k] !== undefined && body[k] !== MASK) patch[k] = body[k];
    if (body.healthChannelIds) {
      const found = body.healthChannelIds.length ? await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, body.healthChannelIds)) : [];
      if (found.length !== new Set(body.healthChannelIds).size) throw badRequest('Unknown channel');
      patch.healthChannelIds = [...new Set(body.healthChannelIds)];
    }
    if (body.healthPolicyId !== undefined) {
      if (body.healthPolicyId) {
        const [p] = await ctx.db.select({ id: escalationPolicies.id }).from(escalationPolicies).where(eq(escalationPolicies.id, body.healthPolicyId));
        if (!p) throw badRequest('Unknown escalation policy');
      }
      patch.healthPolicyId = body.healthPolicyId;
    }
    if (body.rotateInboundToken) patch.inboundToken = crypto.randomBytes(18).toString('base64url');
    const next = await savePagingSettings(ctx, patch);
    if (patch.healthPolicyId !== undefined && next.healthServiceId) {
      await ctx.db.update(services).set({ escalationPolicyId: next.healthPolicyId }).where(eq(services.id, next.healthServiceId));
    }
    await audit(ctx, req, 'update', 'paging_settings', null, { fields: Object.keys(patch) });
    return maskSettings(next, ctx.config.baseUrl);
  });

  // -------------------------------------------------------------- alert detail

  app.get('/paging/alerts/:id', viewer, async (req): Promise<AlertPaging> => {
    const id = parse(z.coerce.number().int().positive(), (req.params as { id: string }).id);
    const [alert] = await ctx.db.select().from(alerts).where(eq(alerts.id, id));
    if (!alert) throw notFound('Alert');
    const [state] = await ctx.db.select().from(pagingAlertState).where(eq(pagingAlertState.alertId, id));
    const [parent] = state?.parentAlertId
      ? await ctx.db.select({ id: alerts.id, summary: alerts.summary, status: alerts.status }).from(alerts).where(eq(alerts.id, state.parentAlertId))
      : [];
    const children = await ctx.db
      .select({ id: alerts.id, summary: alerts.summary, status: alerts.status, severity: alerts.severity, createdAt: alerts.createdAt })
      .from(pagingAlertState)
      .innerJoin(alerts, eq(alerts.id, pagingAlertState.alertId))
      .where(eq(pagingAlertState.parentAlertId, id))
      .orderBy(asc(alerts.id))
      .limit(200);
    return {
      decision: decisionOf(alert.meta),
      state: state
        ? {
            urgency: (state.urgency === 'low' ? 'low' : 'high') as Urgency,
            suppressed: state.suppressed,
            delayedUntil: iso(state.delayedUntil),
            quietUntil: iso(state.quietUntil),
            quietNotifiedAt: iso(state.quietNotifiedAt),
            groupKey: state.groupKey,
          }
        : null,
      parent: parent ?? null,
      children: children.map((c) => ({ ...c, severity: c.severity as Severity, createdAt: c.createdAt.toISOString() })),
      deliveries: await alertDeliveries(ctx, id),
    };
  });

  // -------------------------------------------------------------- provider webhooks (public, signed)

  const verifyTwilio = async (req: FastifyRequest): Promise<boolean> => {
    const { authToken } = (await loadSystemSettings(ctx.db)).twilio;
    const signature = req.headers['x-twilio-signature'];
    if (!authToken || typeof signature !== 'string') return false;
    const expected = twilioSignature(authToken, `${ctx.config.baseUrl}${req.url}`, formParams(req.body));
    return expected.length === signature.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  };

  app.post('/twilio/status', async (req, reply) => {
    if (!(await verifyTwilio(req))) return reply.code(403).send({ error: 'Invalid signature' });
    const updated = await handleTwilioStatus(ctx, formParams(req.body));
    return { ok: true, updated };
  });

  app.post('/twilio/hotline', async (req, reply) => {
    reply.type('text/xml');
    if (!(await verifyTwilio(req))) return reply.code(403).send(twiml(''));
    const dial = (req.query as { dial?: string }).dial;
    const params = formParams(req.body);
    if (dial) return twiml(await hotlineDialResult(ctx, dial, params));
    return twiml(await hotlineCall(ctx, params, `${ctx.config.baseUrl}/api/v1/twilio/hotline`));
  });

  app.post('/integrations/slack/interactions', async (req, reply) => {
    const raw = (req as RawRequest).rawBody ?? '';
    if (!(await verifySlack(ctx, req.headers as Record<string, unknown>, raw))) return reply.code(401).send({ error: 'Invalid Slack signature' });
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(String((req.body as { payload?: string })?.payload ?? '')) as Record<string, unknown>;
    } catch {
      throw badRequest('Missing interaction payload');
    }
    try {
      const res = await handleSlackInteraction(ctx, payload);
      return reply.code(200).send(res.ok ? '' : { text: res.message, response_type: 'ephemeral', replace_original: false });
    } catch (err) {
      ctx.log.warn(`slack interaction failed: ${errorMessage(err)}`);
      return reply.code(200).send({ text: `Opsvorn could not complete that: ${errorMessage(err)}`, response_type: 'ephemeral', replace_original: false });
    }
  });
};

// ------------------------------------------------------------------ root routes

const INBOUND_LIMIT = 10 * 1024 * 1024;

/** Inbound email webhooks (Mailgun routes, SendGrid Inbound Parse, Postmark) at /inbound/email/:token. */
export const pagingRootRoutes: Routes = async (app, { ctx }: Deps) => {
  const limiter = new RateLimiter(300, 60_000);
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: INBOUND_LIMIT }, (req, body, done) => {
    try {
      done(null, parseMultipart(body as Buffer, String(req.headers['content-type'] ?? '')));
    } catch (err) {
      done(err as Error, undefined);
    }
  });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: INBOUND_LIMIT }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });

  app.post('/inbound/email/:token', { bodyLimit: INBOUND_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    const token = String((req.params as { token: string }).token ?? '');
    if (!token || token.length > 128) throw new HttpError(404, 'Unknown inbound address');
    limiter.check(`inbound:${token}`);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const outcomes = await handleInboundEmail(ctx, token, body, String(req.headers['content-type'] ?? ''), applyIntegrationEvent);
    return reply.send({ ok: true, outcomes });
  });
};
