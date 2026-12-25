// AWS integration API (under /api/v1):
//   GET  /aws/setup                        endpoints, principal and downloads for the setup wizard
//   GET  /aws/cloudformation.yaml, /aws/terraform/:file, /aws/setup.sh   the deploy/aws files (public)
//   GET  /aws/accounts/:id/role-setup      external id and policies of an account's polling role
//   GET  /aws/activity                     what AWS accounts pushed and what the polls found
//   GET  /aws/namespaces                   CloudWatch namespaces with metrics in a time range
//   GET  /aws/lambda                       per-function Lambda summary
//   POST /integrations/:token/cloudwatch   CloudWatch alarms (SNS or EventBridge) → alerts
import { eq, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RateLimiter, requireRole } from '../auth';
import { cloudAccounts } from '../db/schema';
import { errorMessage, HttpError, notFound } from '../lib/util';
import {
  AWS_LAMBDA_ENHANCED,
  AWS_NAMESPACES,
  AWS_STAT_GAUGE_SUFFIX,
  type AwsActivityResponse,
  type AwsLambdaResponse,
  type AwsLambdaRow,
  type AwsNamespaceInfo,
  type AwsNamespaceSummary,
  type AwsNamespacesResponse,
  type AwsRoleSetup,
  type AwsSetupInfo,
  type AwsSnsSubscription,
  awsDimensionTag,
  awsMetricName,
  awsMetricPrefix,
  awsPollingPolicy,
  awsTrustPolicy,
  parseArn,
} from '../shared/aws';
import type { MetricSeries } from '../shared/metrics';
import { alarmDedupKey, alarmEvent, alarmFromEventBridge, alarmFromSns, type CloudWatchAlarm, type InsufficientDataAction } from '../telemetry/aws/alarms';
import { parseAwsConfig } from '../telemetry/aws/config';
import { AWS_MAX_PAST_MS } from '../telemetry/aws/metrics';
import { deletePollState, forgetAwsAccount, pollSummaries } from '../telemetry/aws/poll';
import { awsExternalId, organizationExternalId, opsvornPrincipalArn } from '../telemetry/aws/session';
import { confirmSnsSubscription, parseSnsMessage, SnsError, type SnsMessage, verifySnsMessage } from '../telemetry/aws/sns';
import { awsState } from '../telemetry/aws/state';
import { AWS_TEMPLATES, awsTemplate } from '../telemetry/aws/templates';
import { loadCloudAccount } from '../telemetry/cloud/accounts';
import { num, query } from '../telemetry/metrics/db';
import { MetricRequestError, queryMetricSeries } from '../telemetry/metrics/query';
import { type IntegrationEvent, type IntegrationKey, applyIntegrationEvent, lookupIntegrationKey, mapSeverity, str } from './integrations';
import { audit, clampInt, parse, pid, type Routes } from './helpers';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const MAX_RANGE_MS = 31 * DAY;

const rangeSchema = z.object({
  from: z.coerce.number().int().positive().optional(),
  to: z.coerce.number().int().positive().optional(),
});

/** [from, to) in epoch ms from the query string (default: the last hour). */
function timeRange(q: unknown, now = Date.now()): { from: number; to: number } {
  const r = parse(rangeSchema, q);
  const to = Math.min(r.to ?? now, now + 60_000);
  const from = r.from ?? to - HOUR;
  if (to <= from) throw new HttpError(400, 'to must be after from');
  if (to - from > MAX_RANGE_MS) throw new HttpError(400, 'The time range is too long (max 31 days)');
  return { from, to };
}

const cloudwatchQuery = z.object({
  insufficient_data: z.enum(['ignore', 'trigger', 'resolve']).optional(),
  severity: z.string().max(30).optional(),
  aws_account: z
    .string()
    .regex(/^\d{12}(,\d{12})*$/, 'aws_account must be 12-digit AWS account ids separated by commas')
    .optional(),
});

export const awsRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const limiter = new RateLimiter(600, 60_000);
  const state = awsState(ctx);

  // SNS posts JSON as text/plain; take any content type as text and parse it here.
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  // ---------------------------------------------------------------- setup

  app.get('/aws/setup', viewer, async (): Promise<AwsSetupInfo> => {
    const base = ctx.config.baseUrl;
    return {
      baseUrl: base,
      firehoseUrl: `${base}/aws/firehose`,
      eventsUrl: `${base}/aws/events`,
      principalArn: opsvornPrincipalArn(),
      externalId: organizationExternalId(ctx),
      files: AWS_TEMPLATES.map((t) => ({ name: t.name, title: t.title, url: `${base}/api/v1/aws/${t.route}`, available: awsTemplate(t.route) !== null })),
    };
  });

  // The same files as deploy/aws in the repository: public, so `curl -O` works from any shell.
  const sendTemplate = (route: string) => async (_req: FastifyRequest, reply: FastifyReply) => {
    const t = awsTemplate(route);
    if (!t) throw notFound('Template');
    const filename = t.template.name.split('/').pop()!;
    return reply
      .header('content-type', t.template.contentType)
      .header('content-disposition', `inline; filename="${filename}"`)
      .header('cache-control', 'no-cache')
      .header('x-content-type-options', 'nosniff')
      .send(t.body);
  };
  app.get('/aws/cloudformation.yaml', sendTemplate('cloudformation.yaml'));
  app.get('/aws/setup.sh', sendTemplate('setup.sh'));
  app.get('/aws/terraform/:file', async (req, reply) => {
    const file = (req.params as { file: string }).file;
    if (!/^[a-z0-9_-]+\.tf$/.test(file)) throw notFound('Template');
    return sendTemplate(`terraform/${file}`)(req, reply);
  });

  app.get('/aws/accounts/:id/role-setup', admin, async (req): Promise<AwsRoleSetup> => {
    const row = await loadCloudAccount(ctx, pid(req));
    if (!row || row.provider !== 'aws') throw notFound('AWS account');
    let roleExternalId: string | undefined;
    try {
      roleExternalId = parseAwsConfig(row.config).roleExternalId;
    } catch {
      roleExternalId = undefined;
    }
    const externalId = awsExternalId(ctx, row.id, { roleExternalId });
    const principalArn = opsvornPrincipalArn();
    return { externalId, principalArn, trustPolicy: awsTrustPolicy(principalArn, externalId), permissionsPolicy: awsPollingPolicy() };
  });

  // ---------------------------------------------------------------- activity

  app.get('/aws/activity', viewer, async (req): Promise<AwsActivityResponse> => {
    const hours = clampInt((req.query as { hours?: unknown } | undefined)?.hours, 24, 1, 24 * 30);
    const [subscriptions, polls, accounts] = await Promise.all([
      state.snsSubscriptions(),
      pollSummaries(ctx),
      ctx.db.select({ id: cloudAccounts.id }).from(cloudAccounts).where(eq(cloudAccounts.provider, 'aws')),
    ]);
    const live = new Set(accounts.map((a) => a.id));
    // Accounts deleted since their last poll (account deletion is handled by the shared cloud API).
    for (const p of polls) {
      if (live.has(p.cloudAccountId)) continue;
      forgetAwsAccount(ctx, p.cloudAccountId);
      await deletePollState(ctx, p.cloudAccountId).catch((err) => ctx.log.warn(`aws: could not delete the poll state of ${p.cloudAccountId}: ${errorMessage(err)}`));
    }
    return { ...state.activity(Date.now() - hours * HOUR), snsSubscriptions: subscriptions, polls: polls.filter((p) => live.has(p.cloudAccountId)) };
  });

  // ---------------------------------------------------------------- namespaces

  app.get('/aws/namespaces', viewer, async (req): Promise<AwsNamespacesResponse> => {
    const { from, to } = timeRange(req.query);
    return { from, to, namespaces: await namespaceSummaries(ctx, from, to) };
  });

  // ---------------------------------------------------------------- Lambda

  app.get('/aws/lambda', viewer, async (req, reply) => {
    const { from, to } = timeRange(req.query);
    try {
      return await lambdaSummary(ctx, from, to);
    } catch (err) {
      if (err instanceof MetricRequestError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });

  // ---------------------------------------------------------------- CloudWatch alarms

  app.post('/integrations/:token/cloudwatch', async (req) => {
    const key = await lookupIntegrationKey(ctx, limiter, (req.params as { token: string }).token);
    const q = parse(cloudwatchQuery, req.query);
    const allowed = q.aws_account ? new Set(q.aws_account.split(',')) : null;
    const opts: AlarmOptions = {
      insufficientData: q.insufficient_data ?? 'ignore',
      severity: q.severity ? mapSeverity(q.severity) : null,
      allowed,
    };
    const body = jsonBody(req.body);
    const sns = parseSnsMessage(body);
    if (sns) return handleSns(req, key, sns, opts);

    // Unsigned deliveries: an EventBridge API destination or a direct post (the token authenticates them).
    const alarm = alarmFromEventBridge(body) ?? alarmFromSns(body);
    if (!alarm) {
      throw new HttpError(400, 'Expected an SNS message, a CloudWatch alarm notification or an EventBridge "CloudWatch Alarm State Change" event');
    }
    return applyAlarm(key, alarm, opts, null);
  });

  interface AlarmOptions {
    insufficientData: InsufficientDataAction;
    severity: IntegrationEvent['severity'] | null;
    allowed: Set<string> | null;
  }

  async function handleSns(req: FastifyRequest, key: IntegrationKey, m: SnsMessage, opts: AlarmOptions) {
    const topic = parseArn(m.TopicArn);
    if (opts.allowed && (!topic || !opts.allowed.has(topic.account))) {
      throw new HttpError(403, `SNS topic ${m.TopicArn || '(none)'} is not in an allowed AWS account (aws_account=${[...opts.allowed].join(',')})`);
    }
    try {
      await verifySnsMessage(m);
    } catch (err) {
      if (err instanceof SnsError) throw new HttpError(err.status, `SNS message rejected: ${err.message}`);
      throw err;
    }
    const subscription = (status: AwsSnsSubscription['status'], subscriptionArn: string | null, error: string | null): AwsSnsSubscription => ({
      topicArn: m.TopicArn,
      subscriptionArn,
      status,
      at: new Date().toISOString(),
      error,
      integrationKeyId: key.id,
      awsAccountId: topic?.account ?? null,
      region: topic?.region ?? null,
    });

    if (m.Type === 'SubscriptionConfirmation') {
      let arn: string | null;
      try {
        arn = await confirmSnsSubscription(m);
      } catch (err) {
        const message = errorMessage(err);
        await state.recordSnsSubscription(subscription('failed', null, message));
        if (err instanceof SnsError) throw new HttpError(err.status, message);
        throw err;
      }
      await state.recordSnsSubscription(subscription('confirmed', arn, null));
      await audit(ctx, req, 'integration.sns_subscribed', 'integration_key', key.id, { topicArn: m.TopicArn, subscriptionArn: arn });
      ctx.log.info(`aws: confirmed the SNS subscription of ${m.TopicArn} to integration key "${key.name}"`);
      return { ok: true, confirmed: true, topicArn: m.TopicArn, subscriptionArn: arn };
    }
    if (m.Type === 'UnsubscribeConfirmation') {
      await state.recordSnsSubscription(subscription('unsubscribed', null, null));
      return { ok: true, ignored: 'unsubscribe confirmation' };
    }

    const inner = parseJson(m.Message);
    const alarm = inner ? (alarmFromSns(inner) ?? alarmFromEventBridge(inner)) : null;
    if (alarm) return applyAlarm(key, alarm, opts, m.TopicArn);

    // Anything else published to the topic (AWS Health, Budgets, custom messages) triggers an alert.
    const firstLine = m.Message.split('\n').find((l) => l.trim())?.trim() ?? '';
    const summary = str(m.Subject || firstLine || `SNS notification from ${m.TopicArn}`, 300);
    const result = await applyIntegrationEvent(ctx, key, 'cloudwatch', {
      action: 'trigger',
      dedupKey: str(`sns:${m.TopicArn}:${m.Subject || m.MessageId}`, 255),
      summary,
      details: [m.Message, '', `Topic: ${m.TopicArn}`, `Message id: ${m.MessageId}`].join('\n'),
      severity: opts.severity ?? 'warning',
      meta: { sns: { topicArn: m.TopicArn, messageId: m.MessageId, subject: m.Subject ?? null } },
    });
    if (topic) state.note(topic.account, 'alarms', 1, { regions: [topic.region] });
    return { ok: true, action: 'trigger', ...result };
  }

  async function applyAlarm(key: IntegrationKey, alarm: CloudWatchAlarm, opts: AlarmOptions, topicArn: string | null) {
    if (opts.allowed && (!alarm.account || !opts.allowed.has(alarm.account))) {
      throw new HttpError(403, `Alarm "${alarm.name}" is not in an allowed AWS account (aws_account=${[...opts.allowed].join(',')})`);
    }
    const ev = alarmEvent(alarm, { insufficientData: opts.insufficientData, severity: opts.severity, topicArn });
    state.note(alarm.account, 'alarms', 1, { regions: alarm.region ? [alarm.region] : [] });
    if (!ev) return { ok: true, ignored: `state ${alarm.state}`, alarm: alarm.name };

    // SNS does not guarantee order: skip a change older than the last one applied for this alarm.
    const orderKey = `${key.id}|${alarmDedupKey(alarm)}`;
    const last = state.alarmTransitions.get(orderKey);
    if (alarm.changedAt !== null && last !== undefined && alarm.changedAt < last) {
      return { ok: true, ignored: 'an older state change than the last one received', alarm: alarm.name };
    }
    const result = await applyIntegrationEvent(ctx, key, 'cloudwatch', ev);
    if (alarm.changedAt !== null) state.alarmTransitions.set(orderKey, Math.max(alarm.changedAt, last ?? 0));
    return { ok: true, action: ev.action, alarm: alarm.name, state: alarm.state, ...result };
  }
};

function parseJson(text: string): Record<string, unknown> | null {
  const t = text.trim();
  if (!t.startsWith('{')) return null;
  try {
    const v = JSON.parse(t) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function jsonBody(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  const parsed = typeof raw === 'string' ? parseJson(raw) : null;
  if (!parsed) throw new HttpError(400, 'Expected a JSON object (an SNS message or a CloudWatch alarm event)');
  return parsed;
}

// ---------------------------------------------------------------- namespaces

interface NamespaceAcc {
  info: AwsNamespaceInfo | null;
  namespace: string;
  label: string;
  prefix: string;
  names: string[];
  series: number;
  lastSeen: number;
}

/**
 * Namespaces with series written to in [from, to) (series times are when data arrived, and AWS
 * data arrives at most AWS_MAX_PAST_MS late). Metric names carry the namespace as a prefix
 * (aws.ec2.cpuutilization); custom namespaces (MyApp/Orders → myapp.orders.*) are recognized by
 * the aws_account tag every CloudWatch metric carries.
 */
export async function namespaceSummaries(ctx: Parameters<typeof query>[0], from: number, to: number): Promise<AwsNamespaceSummary[]> {
  const seenSince = new Date(from);
  const createdBefore = new Date(to + AWS_MAX_PAST_MS);
  const rows = await query<{ name: string; series: unknown; last_seen: unknown }>(
    ctx,
    sql`select name, count(*) as series, max(last_seen_at) as last_seen
        from metric_series
        where last_seen_at >= ${seenSince} and created_at < ${createdBefore} and (name like 'aws.%' or tags->>'aws_account' is not null)
        group by name
        order by name
        limit 20000`,
  );
  const known = AWS_NAMESPACES.map((info) => ({ info, prefix: awsMetricPrefix(info.namespace) })).sort((a, b) => b.prefix.length - a.prefix.length);
  const groups = new Map<string, NamespaceAcc>();
  for (const r of rows) {
    const match = known.find((k) => r.name.startsWith(`${k.prefix}.`));
    let prefix: string;
    let info: AwsNamespaceInfo | null = null;
    if (match) {
      prefix = match.prefix;
      info = match.info;
    } else {
      const base = r.name.replace(AWS_STAT_GAUGE_SUFFIX, '');
      const parts = (base.includes('.') ? base : r.name).split('.');
      if (parts.length < 2) continue;
      prefix = parts[0] === 'aws' ? parts.slice(0, 2).join('.') : parts.slice(0, -1).join('.');
    }
    let g = groups.get(prefix);
    if (!g) {
      g = { info, namespace: info?.namespace ?? prefix, label: info?.label ?? prefix, prefix, names: [], series: 0, lastSeen: 0 };
      groups.set(prefix, g);
    }
    g.names.push(r.name);
    g.series += num(r.series);
    const seen = r.last_seen instanceof Date ? r.last_seen.getTime() : Date.parse(String(r.last_seen));
    if (Number.isFinite(seen)) g.lastSeen = Math.max(g.lastSeen, seen);
  }

  const out: AwsNamespaceSummary[] = [];
  for (const g of groups.values()) {
    let resources = 0;
    const dim = g.info?.resourceDimension;
    if (dim) {
      const [row] = await query<{ n: unknown }>(
        ctx,
        sql`select count(distinct tags->>${awsDimensionTag(dim)}) as n from metric_series
            where name = any(string_to_array(${g.names.join('\u0001')}, ${'\u0001'})) and last_seen_at >= ${seenSince} and created_at < ${createdBefore}`,
      );
      resources = num(row?.n);
    }
    const metrics = new Set(g.names.map((n) => n.replace(AWS_STAT_GAUGE_SUFFIX, ''))).size;
    out.push({
      namespace: g.namespace,
      label: g.label,
      prefix: g.prefix,
      metrics,
      series: g.series,
      resources,
      lastSeenAt: g.lastSeen ? new Date(g.lastSeen).toISOString() : null,
      sample: sampleQuery(g),
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

function sampleQuery(g: NamespaceAcc): AwsNamespaceSummary['sample'] {
  if (g.info) {
    const name = awsMetricName(g.info.namespace, g.info.sample.metric);
    if (g.names.includes(name)) return { query: `${g.info.sample.aggregator}:${name}{*}`, title: g.info.sample.title };
  }
  const first = g.names.find((n) => !n.startsWith('aws.lambda.enhanced.') && !AWS_STAT_GAUGE_SUFFIX.test(n)) ?? g.names[0];
  return first ? { query: `avg:${first}{*}`, title: first } : null;
}

// ---------------------------------------------------------------- Lambda

const LAMBDA_BY = 'by {functionname,region,aws_account}';
const CW = {
  invocations: awsMetricName('AWS/Lambda', 'Invocations'),
  errors: awsMetricName('AWS/Lambda', 'Errors'),
  duration: awsMetricName('AWS/Lambda', 'Duration'),
};
const MAX_FUNCTIONS = 500;
/** The quantiles of each interval that windowP95 combines. */
const P95_PROBES = [0.5, 0.75, 0.9, 0.95, 0.99] as const;
const NICE_STEPS_S = [10, 20, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400];

/** A step of about range/points that is a whole number of 10 s (and of 5 min from 5 min up). */
function niceStep(rangeMs: number, points: number): number {
  const want = rangeMs / points;
  return (NICE_STEPS_S.find((s) => s * 1000 >= want) ?? 86_400) * 1000;
}

type Totals = Map<string, { group: Record<string, string>; sum: number; max: number | null }>;

/** Each series' total (Σ of its points) by function. */
function totals(series: MetricSeries[]): Totals {
  const out: Totals = new Map();
  for (const s of series) out.set(rowKey(s.group), { group: s.group, sum: s.stats.sum ?? 0, max: s.stats.max });
  return out;
}

const rowKey = (g: Record<string, string>) => `${g.functionname ?? 'N/A'}|${g.region ?? 'N/A'}|${g.aws_account ?? 'N/A'}`;
const tagValue = (v: string | undefined) => (v && v !== 'N/A' ? v : null);

/**
 * Per-function totals over [from, to): Lambda enhanced metrics (REPORT lines) where present,
 * otherwise the AWS/Lambda CloudWatch metrics. Windows are aligned to whole steps so sums are
 * exact; p95 is estimated from the quantiles of about 12 intervals (see windowP95).
 */
export async function lambdaSummary(ctx: Parameters<typeof queryMetricSeries>[0], from: number, to: number, now = Date.now()): Promise<AwsLambdaResponse> {
  const fine = niceStep(to - from, 300);
  const f = Math.ceil(from / fine) * fine;
  // whole steps only (a live query would complete its last, partial step with older data)
  const t = Math.max(f + fine, Math.floor(Math.min(to, now) / fine) * fine);
  const coarse = niceStep(t - f, 12);
  const cf = Math.floor(f / coarse) * coarse;
  const ct = Math.max(cf + coarse, Math.ceil(t / coarse) * coarse);
  let truncated = false;
  const run = async (expr: string, step = fine, range: [number, number] = [f, t]) => {
    const res = await queryMetricSeries(ctx, { query: expr, from: range[0], to: range[1], step, maxSeries: MAX_FUNCTIONS });
    if (res.series.length >= MAX_FUNCTIONS) truncated = true;
    return res.series;
  };
  const M = AWS_LAMBDA_ENHANCED;
  const [inv, err, tmo, cold, cost, dsum, dcnt, mem, pn, pmax, cwInv, cwErr, cwDsum, cwDcnt, ...probes] = await Promise.all([
    run(`sum:${M.invocations}{*} ${LAMBDA_BY}`),
    run(`sum:${M.errors}{*} ${LAMBDA_BY}`),
    run(`sum:${M.timeouts}{*} ${LAMBDA_BY}`),
    run(`sum:${M.coldStarts}{*} ${LAMBDA_BY}`),
    run(`sum:${M.estimatedCost}{*} ${LAMBDA_BY}`),
    run(`sum:${M.duration}{*} ${LAMBDA_BY}.fill(null)`),
    run(`count:${M.duration}{*} ${LAMBDA_BY}.fill(null)`),
    run(`max:${M.memorySize}{*} ${LAMBDA_BY}.fill(null)`),
    run(`count:${M.duration}{*} ${LAMBDA_BY}.fill(null)`, coarse, [cf, ct]),
    run(`max:${M.duration}{*} ${LAMBDA_BY}.fill(null)`, coarse, [cf, ct]),
    run(`sum:${CW.invocations}{*} ${LAMBDA_BY}.fill(null)`),
    run(`sum:${CW.errors}{*} ${LAMBDA_BY}.fill(null)`),
    run(`sum:${CW.duration}{*} ${LAMBDA_BY}.fill(null)`),
    run(`count:${CW.duration}{*} ${LAMBDA_BY}.fill(null)`),
    ...P95_PROBES.map((q) => run(`p${Math.round(q * 100)}:${M.duration}{*} ${LAMBDA_BY}.fill(null)`, coarse, [cf, ct])),
  ]);

  const enh = { inv: totals(inv), err: totals(err), tmo: totals(tmo), cold: totals(cold), cost: totals(cost), dsum: totals(dsum), dcnt: totals(dcnt), mem: totals(mem) };
  const p95ByKey = windowP95(
    pn,
    pmax,
    P95_PROBES.map((q, i) => [q, probes[i]!] as const),
  );
  const cw = { inv: totals(cwInv), err: totals(cwErr), dsum: totals(cwDsum), dcnt: totals(cwDcnt) };

  const rows = new Map<string, AwsLambdaRow>();
  const base = (g: Record<string, string>) => ({ functionName: g.functionname ?? 'N/A', region: tagValue(g.region), awsAccount: tagValue(g.aws_account) });
  for (const [key, v] of enh.inv) {
    const invocations = Math.round(v.sum);
    const errors = Math.round(enh.err.get(key)?.sum ?? 0);
    const count = enh.dcnt.get(key)?.sum ?? 0;
    rows.set(key, {
      ...base(v.group),
      invocations,
      errors,
      errorRate: invocations > 0 ? errors / invocations : null,
      timeouts: Math.round(enh.tmo.get(key)?.sum ?? 0),
      coldStarts: Math.round(enh.cold.get(key)?.sum ?? 0),
      avgDurationMs: count > 0 ? ((enh.dsum.get(key)?.sum ?? 0) / count) * 1000 : null,
      p95DurationMs: p95ByKey.has(key) ? p95ByKey.get(key)! * 1000 : null,
      costUsd: enh.cost.get(key)?.sum ?? null,
      memorySizeMb: enh.mem.get(key)?.max ?? null,
      source: 'enhanced',
    });
  }
  for (const [key, v] of cw.inv) {
    if (rows.has(key)) continue;
    const invocations = Math.round(v.sum);
    const errors = Math.round(cw.err.get(key)?.sum ?? 0);
    const count = cw.dcnt.get(key)?.sum ?? 0;
    rows.set(key, {
      ...base(v.group),
      invocations,
      errors,
      errorRate: invocations > 0 ? errors / invocations : null,
      timeouts: null,
      coldStarts: null,
      avgDurationMs: count > 0 ? (cw.dsum.get(key)?.sum ?? 0) / count : null,
      p95DurationMs: null,
      costUsd: null,
      memorySizeMb: null,
      source: 'cloudwatch',
    });
  }
  const functions = [...rows.values()].sort((a, b) => b.invocations - a.invocations || a.functionName.localeCompare(b.functionName));
  return { from: f, to: t, functions, truncated };
}

/**
 * Each function's p95 over the whole window, from its intervals' counts, quantiles and maxima.
 * A sketch's q-quantile is the observation of rank ⌊q(n−1)⌋ and the max the last one, so each
 * known value v of an interval says how many of its observations are ≤ v; the p95 is the smallest
 * known value where the intervals together reach rank ⌊0.95(N−1)⌋. Unlike averaging the
 * intervals' p95s, this keeps a function's few slow invocations (3 timeouts in 30) in its p95.
 */
function windowP95(counts: MetricSeries[], maxes: MetricSeries[], probes: ReadonlyArray<readonly [number, MetricSeries[]]>): Map<string, number> {
  const pointsByKey = (list: MetricSeries[]) => new Map(list.map((s) => [rowKey(s.group), s.points]));
  const max = pointsByKey(maxes);
  const quantiles = probes.map(([q, list]) => [q, pointsByKey(list)] as const);
  const out = new Map<string, number>();
  for (const s of counts) {
    const key = rowKey(s.group);
    // [value, interval, observations of the interval ≤ value]
    const known: Array<[number, number, number]> = [];
    let total = 0;
    let probed = false;
    s.points.forEach(([, c], i) => {
      const n = Math.round(c ?? 0);
      if (!(n > 0)) return;
      total += n;
      for (const [q, points] of quantiles) {
        const v = points.get(key)?.[i]?.[1];
        if (v === null || v === undefined) continue;
        known.push([v, i, Math.floor(q * (n - 1)) + 1]);
        probed = true;
      }
      const m = max.get(key)?.[i]?.[1];
      if (m !== null && m !== undefined) known.push([m, i, n]);
    });
    if (!probed) continue;
    const need = Math.floor(0.95 * (total - 1)) + 1;
    known.sort((a, b) => a[0] - b[0]);
    const below = new Map<number, number>();
    let reached = 0;
    for (let k = 0; k < known.length; k++) {
      const [v, i, n] = known[k]!;
      const was = below.get(i) ?? 0;
      if (n > was) {
        below.set(i, n);
        reached += n - was;
      }
      if (reached >= need && known[k + 1]?.[0] !== v) {
        out.set(key, v);
        break;
      }
    }
  }
  return out;
}
