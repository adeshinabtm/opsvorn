// Paging demo data (owned by the paging team): routing rules, inbound sources fed with real payload shapes,
// grouping and support hours, Slack identities, a hotline, a paging canary and 14 days of paging history for the
// noise report. The history is simulated with the rules the engine follows (routing, grouping, urgency, escalation
// with empty-step skips, delivery and retries, acknowledgements and grouping cascades) and written in bulk so the
// seed stays fast. A handful of live events then go through the real engine and keep changing while the demo runs.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { applyIntegrationEvent } from '../src/api/integrations';
import {
  alertLogs,
  alerts,
  channels,
  checkResults,
  contactMethods,
  escalationPolicies,
  escalationSteps,
  integrationKeys,
  monitorDailyStats,
  monitorEvents,
  monitors,
  notificationRules,
  notifications,
  pagingAlertState,
  pagingCanaries,
  pagingCanaryRuns,
  pagingHotlines,
  pagingReceipts,
  pagingRules,
  pagingSources,
  scheduleOverrides,
  schedules,
  services,
  users,
} from '../src/db/schema';
import { createdText, exhaustedText, stepPagedText, stepSkippedText } from '../src/engine/alert-text';
import { ackAlert } from '../src/engine/alerts';
import type { Ctx } from '../src/engine/context';
import { onCallAt, type OverrideInput } from '../src/engine/oncall';
import { sha256 } from '../src/lib/crypto';
import { errorMessage } from '../src/lib/util';
import { inWindow, jaccard, nextWindowStart, summaryTokens } from '../src/paging/conditions';
import { contentKey, effectiveUrgency, loadServiceSettings, LOUD_TYPES, quietMessage } from '../src/paging/gate';
import { handleInboundEmail } from '../src/paging/inbound';
import { mapEvent } from '../src/paging/mapping';
import { allRuleSets, decisionOf, evaluateRules, toDecision } from '../src/paging/routing';
import { sourceLabel } from '../src/paging/sources';
import { deliverableMethod } from '../src/paging/verify';
import type { InboundSample, PagingDecision, ServicePagingSettings, SourceInfo, SourceMapping } from '../src/shared/paging';
import type { EscalationTarget, ScheduleLayer } from '../src/shared/types';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';

type Json = Record<string, unknown>;

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const HISTORY_DAYS = 14;
/** The first rule created: when it exists the paging demo data is already there. */
const MARKER_RULE = 'Tag environment and cloud region';

const COMPAT_ALERT_SOURCES = new Set(['datadog', 'newrelic', 'sentry', 'uptimerobot', 'pagerduty', 'alertmanager', 'grafana', 'opsgenie', 'dynatrace', 'splunk']);
/** Keep the preset for routing and intake; ordinary sample alert rows name the channel, not the vendor. */
export const demoAlertSource = (source: string): string => COMPAT_ALERT_SOURCES.has(source) ? 'webhook' : source;

const CRON_MAPPING: SourceMapping = {
  summary: '{{job}} failed on {{host}}',
  details: '{{output}}',
  severity: "{{severity || 'warning'}}",
  dedupKey: 'cron:{{job}}:{{host}}',
  resolveWhen: { path: 'status', values: ['ok', 'success'] },
  meta: { job: '{{job}}', host: '{{host}}' },
};

const SLACK_IDS = { ada: 'U02ADA1LOV', grace: 'U02GRC7HOP', alan: 'U02ALN4TRG', katherine: 'U02KTJ9NSA' } as const;

/** Small deterministic PRNG so the history looks the same on every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------ configuration (through the API)

interface DemoSource {
  keyId: string;
  name: string;
  preset: string;
  serviceId: string;
  token: string;
  path: string;
  email: string | null;
  mapping: SourceMapping;
}

interface Setup {
  services: { storefront: string; infrastructure: string; checkout: string; payments: string; search: string; batch: string };
  sources: Record<'datadog' | 'sentry' | 'uptimerobot' | 'newrelic' | 'email' | 'cron', DemoSource>;
  cart: { id: string; name: string; url: string; serviceId: string; severity: string; runbookUrl: string };
  hotline: { id: string; name: string; phone: string; serviceId: string };
  canaryId: string;
  ruleCount: number;
  configIds: { scheduleId: string; policyId: string };
}

async function configure(kit: DemoKit): Promise<Setup> {
  const { ctx, api, story } = kit;
  const { ada, grace, alan, katherine } = story.people;
  const serviceRows = await ctx.db.select({ id: services.id, name: services.name }).from(services);
  const service = (name: string): string => {
    const id = serviceRows.find((s) => s.name === name)?.id;
    if (!id) throw new Error(`the core demo has no "${name}" service`);
    return id;
  };
  const storefront = service('Storefront');
  const infrastructure = service('Infrastructure');
  const { checkout, payments, search } = story.services;
  const [platformPolicy] = await ctx.db.select({ id: escalationPolicies.id }).from(escalationPolicies).where(eq(escalationPolicies.name, 'Platform default'));
  const [platformSchedule] = await ctx.db.select({ id: schedules.id }).from(schedules).where(eq(schedules.name, 'Platform primary'));
  if (!platformPolicy || !platformSchedule) throw new Error('the core on-call story (Platform default / Platform primary) is missing');

  await api('PUT', '/paging/settings', { inboundDomain: 'alerts.acme.example', healthChannelIds: [story.opsChannelId], healthPolicyId: platformPolicy.id });

  // Batch jobs: the data team covers London office hours; nights and weekends fall through to Platform primary.
  const officeStart = DateTime.now().setZone('Europe/London').startOf('week').set({ hour: 9 }).minus({ weeks: 4 });
  const dataTeam = await api<Json>('POST', '/schedules', {
    name: 'Data team business hours',
    description: 'Alan and Ada look after the batch jobs during London office hours.',
    timezone: 'Europe/London',
    layers: [
      {
        name: 'Office hours',
        rotationType: 'weekly',
        shiftLength: 1,
        startAt: officeStart.toUTC().toISO(),
        participants: [alan.id, ada.id],
        restrictions: [{ daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00' }],
      },
    ],
  });
  const batchPolicy = await api<Json>('POST', '/escalation-policies', {
    name: 'Batch jobs',
    description: 'The data team during office hours, then whoever is on Platform primary.',
    repeat: 1,
    steps: [
      { delayMinutes: 10, targets: [{ type: 'schedule', id: dataTeam.id }] },
      {
        delayMinutes: 15,
        targets: [
          { type: 'schedule', id: platformSchedule.id },
          { type: 'channel', id: story.opsChannelId },
        ],
      },
    ],
  });
  const batch = await api<Json>('POST', '/services', {
    name: 'Batch jobs',
    description: 'Nightly exports, syncs and backups run by cron on the ETL hosts.',
    escalationPolicyId: batchPolicy.id,
  });
  const batchId = String(batch.id);
  await api('PUT', `/paging/services/${batchId}/settings`, { groupingMode: 'time', groupingWindowMinutes: 10, urgency: 'high' });
  await api('PUT', `/paging/services/${search}/settings`, {
    groupingMode: 'smart',
    groupingWindowMinutes: 15,
    urgency: 'high',
    supportHours: { timezone: 'Europe/London', days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' },
  });

  const cartUrl = `${kit.shopUrl}/api/health?component=cart`;
  const cartRunbook = 'https://runbooks.example.com/cart-api';
  const cart = await api<Json>('POST', '/monitors', {
    type: 'http',
    name: 'Cart API health',
    intervalSeconds: 60,
    serviceId: checkout,
    severity: 'critical',
    tags: ['checkout', 'cart', 'prod'],
    runbookUrl: cartRunbook,
    config: { url: cartUrl, expectedStatus: '200-299' },
  });

  const source = async (serviceId: string, name: string, preset: string, mapping?: SourceMapping): Promise<DemoSource> => {
    const info = await api<SourceInfo>('POST', '/paging/sources', { serviceId, name, preset, ...(mapping ? { mapping } : {}) });
    return { keyId: info.id, name: info.name, preset: info.preset, serviceId, token: info.token, path: `/integrations/${info.token}/events`, email: info.email, mapping: info.mapping };
  };
  const sources = {
    datadog: await source(infrastructure, 'Infrastructure monitors', 'datadog'),
    sentry: await source(checkout, 'Storefront errors', 'sentry'),
    uptimerobot: await source(storefront, 'Storefront uptime', 'uptimerobot'),
    newrelic: await source(search, 'Search APM', 'newrelic'),
    email: await source(payments, 'Payments provider emails', 'email'),
    cron: await source(batchId, 'Cron jobs', 'custom', CRON_MAPPING),
  };

  for (const [who, slack] of [
    [ada, SLACK_IDS.ada],
    [grace, SLACK_IDS.grace],
    [alan, SLACK_IDS.alan],
    [katherine, SLACK_IDS.katherine],
  ] as const) {
    await api('PUT', `/paging/identities/${who.id}`, { slack });
  }
  // A phone number Ada added but never verified: Profile asks her to verify it and paging skips it until then.
  await ctx.db.insert(contactMethods).values({ userId: ada.id, name: 'Mobile', type: 'twilio_sms', config: { phone: '+14155550142' }, enabled: true });

  const hotline = await api<Json>('POST', '/paging/hotlines', {
    name: 'Payments hotline',
    phone: '+14155550100',
    serviceId: payments,
    greeting: 'You have reached the Acme payments hotline. We are paging the on-call engineer now.',
    connect: false,
  });
  const canary = await api<Json>('POST', '/paging/canaries', {
    name: 'Ops webhook canary',
    channelId: story.opsChannelId,
    intervalMinutes: 60,
    timeoutSeconds: 300,
    confirm: 'delivery',
    failureThreshold: 2,
  });

  const rules: Json[] = [
    {
      name: MARKER_RULE,
      description: 'Pulls env and region out of monitor tags so the rules below can match on meta.env and meta.region.',
      conditions: [{ field: 'source', op: 'equals', value: 'datadog' }],
      actions: [
        { type: 'extract', source: 'meta.tags', regex: '(?:^|,)\\s*env:(?<value>[\\w-]+)', target: 'env' },
        { type: 'extract', source: 'meta.tags', regex: '(?:^|,)\\s*region:(?<value>[\\w-]+)', target: 'region' },
      ],
      continueAfter: true,
    },
    {
      name: 'Drop staging and test alerts',
      description: 'Pre-production monitors share the same account. Nobody gets paged for them.',
      conditions: [
        { field: 'source', op: 'equals', value: 'datadog' },
        { field: 'meta.env', op: 'in', value: ['staging', 'test', 'dev'] },
      ],
      actions: [{ type: 'suppress', mode: 'drop' }],
    },
    {
      name: 'Real user monitoring goes to Storefront',
      description: 'RUM monitors describe the shopping experience, so the storefront team owns them.',
      conditions: [
        { field: 'source', op: 'equals', value: 'datadog' },
        { field: 'summary', op: 'starts_with', value: 'RUM:' },
      ],
      actions: [{ type: 'route', serviceId: storefront }],
    },
    {
      name: 'Card and payment provider errors go to Payments',
      description: 'Whatever tool notices it first, card and PSP errors belong to the payments on-call.',
      conditions: [
        { field: 'source', op: 'in', value: ['datadog', 'sentry', 'newrelic'] },
        { field: 'summary', op: 'matches', value: '\\b(stripe|adyen|card)' },
      ],
      actions: [
        { type: 'route', serviceId: payments },
        { type: 'note', text: 'The payments team owns card and payment provider errors.' },
      ],
    },
    {
      serviceId: search,
      name: 'Replica lag is low urgency',
      description: 'Search reads fall back to the primary, so replica lag can wait for office hours.',
      conditions: [
        { field: 'source', op: 'equals', value: 'newrelic' },
        { field: 'summary', op: 'contains', value: 'replica lag' },
      ],
      actions: [{ type: 'set_urgency', urgency: 'low' }],
    },
    {
      serviceId: search,
      name: 'One alert per reindex backlog',
      description: 'Search APM opens a new issue every few minutes while the reindex catches up.',
      conditions: [
        { field: 'source', op: 'equals', value: 'newrelic' },
        { field: 'summary', op: 'contains', value: 'reindex' },
      ],
      actions: [{ type: 'dedup_key', template: "search:reindex:{{meta.policy || 'all'}}" }],
    },
    {
      serviceId: checkout,
      name: 'Give slow transactions 5 minutes',
      description: 'Most slow-transaction issues clear on their own; page only if they are still open after 5 minutes.',
      conditions: [
        { field: 'source', op: 'equals', value: 'sentry' },
        { field: 'summary', op: 'starts_with', value: 'Slow transaction' },
      ],
      actions: [{ type: 'delay', minutes: 5 }],
    },
    {
      serviceId: infrastructure,
      name: 'Record disk warnings without paging',
      description: 'Disk warnings are reviewed in the weekly capacity meeting. Disk errors still page.',
      conditions: [
        { field: 'source', op: 'equals', value: 'datadog' },
        { field: 'summary', op: 'matches', value: 'disk (space|usage)' },
        { field: 'severity', op: 'equals', value: 'warning' },
      ],
      actions: [
        { type: 'suppress', mode: 'record' },
        { type: 'note', text: 'Recorded for the weekly capacity review.' },
      ],
    },
    {
      serviceId: infrastructure,
      name: 'Hold backup noise during the nightly window',
      description: 'Draft: backups retry on their own between 01:00 and 03:00 London time.',
      enabled: false,
      conditions: [
        { field: 'time', op: 'within', value: { timezone: 'Europe/London', days: [1, 2, 3, 4, 5, 6, 7], start: '01:00', end: '03:00' } },
        { field: 'summary', op: 'contains', value: 'backup' },
      ],
      actions: [{ type: 'delay', minutes: 30 }],
    },
    {
      serviceId: payments,
      name: 'Card declines are high severity',
      description: 'A spike in declines loses orders right away.',
      conditions: [
        { field: 'source', op: 'in', value: ['email', 'sentry', 'datadog'] },
        { field: 'summary', op: 'contains', value: 'decline' },
      ],
      actions: [
        { type: 'set_severity', severity: 'high' },
        { type: 'note', text: 'Declines cost orders right away, so they page as high severity.' },
      ],
    },
  ];
  for (const rule of rules) await api('POST', '/paging/rules', rule);

  return {
    services: { storefront, infrastructure, checkout, payments, search, batch: batchId },
    sources,
    cart: { id: String(cart.id), name: 'Cart API health', url: cartUrl, serviceId: checkout, severity: 'critical', runbookUrl: cartRunbook },
    hotline: { id: String(hotline.id), name: 'Payments hotline', phone: '+14155550100', serviceId: payments },
    canaryId: String(canary.id),
    ruleCount: rules.length,
    configIds: { scheduleId: String(dataTeam.id), policyId: String(batchPolicy.id) },
  };
}

// ------------------------------------------------------------------ the world the simulation pages into

type MethodRow = typeof contactMethods.$inferSelect;
type ChannelRow = typeof channels.$inferSelect;

interface World {
  people: Map<string, { id: string; name: string; email: string; methods: MethodRow[]; rules: { contactMethodId: string; delayMinutes: number }[] }>;
  channels: Map<string, ChannelRow>;
  services: Map<string, { id: string; name: string; policyId: string | null }>;
  policies: Map<string, { name: string; repeat: number; steps: { delayMinutes: number; targets: EscalationTarget[] }[] }>;
  settings: Map<string, ServicePagingSettings>;
  schedules: Map<string, { name: string; timezone: string; layers: ScheduleLayer[]; overrides: OverrideInput[] }>;
  rules: Awaited<ReturnType<typeof allRuleSets>>;
}

/** Moves a rotation's first handoff back by whole cycles so the same person is on call at any time, history included. */
function backShift(layer: ScheduleLayer, timezone: string, notAfter: number): ScheduleLayer {
  const start = DateTime.fromISO(layer.startAt, { zone: timezone });
  if (!start.isValid || start.toMillis() <= notAfter) return layer;
  const unit = layer.rotationType === 'hourly' ? 'hours' : layer.rotationType === 'daily' ? 'days' : 'weeks';
  const cycle = Math.max(1, layer.shiftLength) * Math.max(1, layer.participants.length);
  let shifted = start;
  for (let i = 0; i < 500 && shifted.toMillis() > notAfter; i++) shifted = shifted.minus({ [unit]: cycle });
  return { ...layer, startAt: shifted.toUTC().toISO() ?? layer.startAt };
}

async function loadWorld(ctx: Ctx, historyStart: number): Promise<World> {
  const [userRows, methodRows, ruleRows, channelRows, serviceRows, policyRows, stepRows, scheduleRows, overrideRows] = await Promise.all([
    ctx.db.select({ id: users.id, name: users.name, email: users.email }).from(users),
    ctx.db.select().from(contactMethods).where(eq(contactMethods.enabled, true)),
    ctx.db.select().from(notificationRules),
    ctx.db.select().from(channels),
    ctx.db.select({ id: services.id, name: services.name, policyId: services.escalationPolicyId }).from(services),
    ctx.db.select().from(escalationPolicies),
    ctx.db.select().from(escalationSteps).orderBy(asc(escalationSteps.position)),
    ctx.db.select().from(schedules),
    ctx.db.select().from(scheduleOverrides),
  ]);
  const settings = new Map<string, ServicePagingSettings>();
  for (const s of serviceRows) settings.set(s.id, await loadServiceSettings(ctx, s.id));
  return {
    people: new Map(
      userRows.map((u) => [
        u.id,
        {
          id: u.id,
          name: u.name,
          email: u.email,
          methods: methodRows.filter((m) => m.userId === u.id),
          rules: ruleRows.filter((r) => r.userId === u.id).map((r) => ({ contactMethodId: r.contactMethodId, delayMinutes: r.delayMinutes })),
        },
      ]),
    ),
    channels: new Map(channelRows.map((c) => [c.id, c])),
    services: new Map(serviceRows.map((s) => [s.id, s])),
    policies: new Map(
      policyRows.map((p) => [
        p.id,
        {
          name: p.name,
          repeat: p.repeat,
          steps: stepRows.filter((s) => s.policyId === p.id).map((s) => ({ delayMinutes: s.delayMinutes, targets: s.targets as EscalationTarget[] })),
        },
      ]),
    ),
    settings,
    schedules: new Map(
      scheduleRows.map((s) => [
        s.id,
        {
          name: s.name,
          timezone: s.timezone,
          layers: (s.layers as ScheduleLayer[]).map((l) => backShift(l, s.timezone, historyStart)),
          overrides: overrideRows.filter((o) => o.scheduleId === s.id),
        },
      ]),
    ),
    rules: await allRuleSets(ctx),
  };
}

// ------------------------------------------------------------------ the simulation

type Status = 'triggered' | 'acknowledged' | 'resolved';
interface SimActor {
  userId?: string | null;
  via: string;
  name?: string;
}

interface SimState {
  parent: SimAlert | null;
  groupKey: string | null;
  urgency: ReturnType<typeof effectiveUrgency>;
  suppressed: boolean;
  delayedUntil: number | null;
  quietUntil: number | null;
  quietNotifiedAt: number | null;
  gatedAt: number;
}

interface SimAlert {
  seq: number;
  id: number;
  serviceId: string;
  monitorId: string | null;
  dedupKey: string;
  summary: string;
  details: string;
  severity: string;
  source: string;
  status: Status;
  step: number;
  loops: number;
  next: number | null;
  ackBy: string | null;
  ackAt: number | null;
  resolvedBy: string | null;
  resolvedAt: number | null;
  dedupCount: number;
  lastEventAt: number;
  meta: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  state: SimState | null;
  children: SimAlert[];
  notifications: SimNotification[];
  lastPaged: string | null;
  pagedAny: boolean;
  failChannel: boolean;
  lastLogAt: number;
  /** The actor that resolves it if the simulation ends while it is still open. */
  closer: SimActor;
}

interface SimNotification {
  id: string;
  alert: SimAlert;
  userId: string | null;
  contactMethodId: string | null;
  channelId: string | null;
  scheduledAt: number;
  createdAt: number;
  status: 'pending' | 'sent' | 'cancelled';
  attempts: number;
  error: string | null;
  sentAt: number | null;
}

interface SimLog {
  alert: SimAlert;
  at: number;
  seq: number;
  event: string;
  message: () => string;
  userId: string | null;
  meta?: () => Record<string, unknown>;
}

interface SimSample {
  at: number;
  contentType: string;
  body: unknown;
  result: string | (() => string);
}

interface AlertInput {
  serviceId: string;
  monitorId?: string | null;
  summary: string;
  details?: string;
  severity?: string;
  source: string;
  dedupKey?: string | null;
  meta?: Record<string, unknown>;
}

interface Handle {
  alert: SimAlert | null;
}

type Verdict = { kind: 'proceed' } | { kind: 'stop' } | { kind: 'defer'; until: number } | { kind: 'quiet'; until: number | null; message: string };

interface Due {
  at: number;
  seq: number;
  run: () => void;
}
const before = (a: Due, b: Due) => a.at < b.at || (a.at === b.at && a.seq < b.seq);

/** Binary min-heap of timed events. */
class Timeline {
  private h: Due[] = [];
  push(d: Due): void {
    const h = this.h;
    h.push(d);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!before(h[i]!, h[p]!)) break;
      [h[i], h[p]] = [h[p]!, h[i]!];
      i = p;
    }
  }
  pop(): Due | undefined {
    const h = this.h;
    const top = h[0];
    const last = h.pop();
    if (h.length && last) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && before(h[l]!, h[m]!)) m = l;
        if (r < h.length && before(h[r]!, h[m]!)) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m]!, h[i]!];
        i = m;
      }
    }
    return top;
  }
}

const GROUPING: SimActor = { via: 'grouping', name: 'Alert grouping' };

class Sim {
  readonly alerts: SimAlert[] = [];
  readonly logs: SimLog[] = [];
  readonly notifications: SimNotification[] = [];
  readonly receipts: { n: SimNotification; at: number; provider: string }[] = [];
  readonly hits = new Map<string, { n: number; last: number }>();
  readonly samples = new Map<string, SimSample[]>();
  readonly hotlineCalls: number[] = [];
  private timeline = new Timeline();
  private seq = 0;
  clock = 0;

  constructor(
    private readonly w: World,
    readonly rnd: () => number,
    private readonly limit: number,
    private readonly fallbackUser: string,
  ) {}

  /** Schedules work at a point in simulated time. */
  at(at: number, run: () => void): void {
    this.timeline.push({ at: Math.round(at), seq: this.seq++, run });
  }

  run(): void {
    for (let e = this.timeline.pop(); e; e = this.timeline.pop()) {
      if (e.at > this.limit) continue;
      this.clock = Math.max(this.clock, e.at);
      e.run();
    }
  }

  /** Whatever is still open when the history ends (only right after midnight UTC) is closed by its source. */
  settle(): void {
    this.clock = Math.max(this.clock, this.limit);
    for (const a of this.alerts) if (a.status !== 'resolved') this.transition(a, 'resolved', a.closer);
  }

  // ---------------------------------------------------------------- intake

  fire(src: DemoSource, body: Json, at: number, opts: { subject?: string; failChannel?: boolean } = {}): Handle {
    const h: Handle = { alert: null };
    this.at(at, () => {
      h.alert = this.intake(src, body, opts.subject);
      if (h.alert && opts.failChannel) h.alert.failChannel = true;
    });
    return h;
  }

  private intake(src: DemoSource, body: Json, subject?: string): SimAlert | null {
    const email = src.preset === 'email';
    const ev = mapEvent(src.mapping, body, {}, email ? { subject: subject ?? String(body.subject ?? ''), preset: 'email' } : {});
    if ('error' in ev) {
      this.sample(src, body, `Rejected: ${ev.error}`);
      return null;
    }
    const label = sourceLabel(src.preset);
    const actor: SimActor = { via: demoAlertSource(label), name: src.name };
    if (ev.action === 'trigger') {
      const res = this.createAlert(
        {
          serviceId: src.serviceId,
          summary: ev.summary,
          details: ev.details,
          severity: ev.severity,
          source: label,
          dedupKey: ev.dedupKey,
          meta: { ...ev.meta, inboundSource: src.name, integrationKeyId: src.keyId },
        },
        actor,
      );
      res.alert.closer = actor;
      this.sample(src, body, () => `${res.created ? 'Created' : 'Deduplicated into'} alert #${res.alert.id} (${ev.severity}): ${ev.summary}`);
      return res.alert;
    }
    const open = this.alerts.filter(
      (a) => a.status !== 'resolved' && a.dedupKey === ev.dedupKey && (a.serviceId === src.serviceId || a.meta.integrationKeyId === src.keyId),
    );
    for (const a of open) this.transition(a, ev.action === 'ack' ? 'acknowledged' : 'resolved', actor);
    const n = open.length;
    this.sample(src, body, `${ev.action === 'ack' ? 'Acknowledged' : 'Resolved'} ${n} open alert${n === 1 ? '' : 's'} with key ${ev.dedupKey}`);
    return open[0] ?? null;
  }

  private sample(src: DemoSource, body: unknown, result: SimSample['result']): void {
    const list = this.samples.get(src.keyId) ?? [];
    list.push({ at: this.clock, contentType: src.preset === 'email' ? 'application/x-www-form-urlencoded' : 'application/json', body, result });
    this.samples.set(src.keyId, list);
  }

  monitorDown(m: Setup['cart'], at: number): Handle {
    const h: Handle = { alert: null };
    this.at(at, () => {
      const res = this.createAlert(
        {
          serviceId: m.serviceId,
          monitorId: m.id,
          summary: `${m.name} is down`,
          details: `Unexpected status 503 (expected 200-299)\n\nTarget: ${m.url}`,
          severity: m.severity,
          source: 'monitor',
          dedupKey: `monitor:${m.id}`,
          meta: { monitorType: 'http', runbookUrl: m.runbookUrl },
        },
        null,
      );
      res.alert.closer = { via: 'monitor recovery', name: 'Opsvorn' };
      h.alert = res.alert;
    });
    return h;
  }

  monitorUp(h: Handle, at: number): void {
    this.at(at, () => {
      if (h.alert) this.transition(h.alert, 'resolved', { via: 'monitor recovery', name: 'Opsvorn' });
    });
  }

  hotlineCall(line: Setup['hotline'], from: string, at: number): Handle {
    const h: Handle = { alert: null };
    this.at(at, () => {
      const sid = `CA${sha256(`${from}:${at}`).slice(0, 32)}`;
      const actor: SimActor = { via: 'hotline', name: line.name };
      const res = this.createAlert(
        {
          serviceId: line.serviceId,
          summary: `Hotline call from ${from}`,
          details: `${line.name} (${line.phone}) received a call from ${from}.\nCall SID: ${sid}`,
          severity: 'critical',
          source: 'hotline',
          dedupKey: `hotline:${sid}`,
          meta: { hotline: { id: line.id, name: line.name, from, callSid: sid } },
        },
        actor,
      );
      res.alert.closer = { via: 'web', userId: this.fallbackUser };
      this.hotlineCalls.push(this.clock);
      h.alert = res.alert;
    });
    return h;
  }

  /** A person acknowledges or resolves: whoever acknowledged it, else the last person paged, else Ada. */
  act(h: Handle, at: number, to: 'acknowledged' | 'resolved', via: string): void {
    this.at(at, () => {
      const a = h.alert;
      if (!a) return;
      const userId = (to === 'resolved' ? a.ackBy : null) ?? a.lastPaged ?? this.fallbackUser;
      this.transition(a, to, { userId, via });
    });
  }

  // ---------------------------------------------------------------- alerts (mirrors engine/alerts.ts and paging/routing.ts)

  private hit(ruleId: string, at: number): void {
    const h = this.hits.get(ruleId) ?? { n: 0, last: at };
    h.n++;
    h.last = at;
    this.hits.set(ruleId, h);
  }

  private newAlert(input: AlertInput, fields: Partial<SimAlert>): SimAlert {
    const now = this.clock;
    const a: SimAlert = {
      seq: this.alerts.length,
      id: 0,
      serviceId: input.serviceId,
      monitorId: input.monitorId ?? null,
      dedupKey: '',
      summary: '',
      details: '',
      severity: input.severity ?? 'critical',
      source: input.source,
      status: 'triggered',
      step: -1,
      loops: 0,
      next: now,
      ackBy: null,
      ackAt: null,
      resolvedBy: null,
      resolvedAt: null,
      dedupCount: 0,
      lastEventAt: now,
      meta: input.meta ?? {},
      createdAt: now,
      updatedAt: now,
      state: null,
      children: [],
      notifications: [],
      lastPaged: null,
      pagedAny: false,
      failChannel: false,
      lastLogAt: 0,
      closer: { via: 'web', userId: this.fallbackUser },
      ...fields,
    };
    this.alerts.push(a);
    return a;
  }

  createAlert(input: AlertInput, actor: SimActor | null): { alert: SimAlert; created: boolean } {
    const now = this.clock;
    let next = input;
    if (input.source !== 'paging-health') {
      const out = evaluateRules(
        {
          summary: input.summary,
          details: input.details ?? '',
          severity: input.severity ?? 'critical',
          source: input.source,
          serviceId: input.serviceId,
          dedupKey: input.dedupKey ?? null,
          monitor: null,
          meta: input.meta ?? {},
        },
        { now: new Date(now), rules: this.w.rules, onMatch: (rule) => this.hit(rule.id, now) },
      );
      if (out.matched.length) {
        const decision = toDecision(out);
        next = {
          ...input,
          serviceId: out.serviceId,
          summary: out.summary,
          details: out.details,
          severity: out.severity,
          dedupKey: out.dedupKey,
          meta: { ...out.meta, paging: decision },
        };
        if (out.suppress === 'drop') return this.recordDropped(next, decision, actor);
      }
    }
    const summary = next.summary.trim().slice(0, 500) || 'Untitled alert';
    const details = (next.details ?? '').slice(0, 10_000);
    const dedupKey = (next.dedupKey?.trim() || `auto:${sha256(`${summary}\n${details}`).slice(0, 32)}`).slice(0, 255);
    const open = this.alerts.find((a) => a.serviceId === next.serviceId && a.dedupKey === dedupKey && a.status !== 'resolved');
    if (open) {
      open.dedupCount++;
      open.lastEventAt = now;
      return { alert: open, created: false };
    }
    const a = this.newAlert(next, { summary, details, dedupKey });
    this.log(a, 'created', () => createdText(next.source, actor && this.actorName(actor)), actor?.userId ?? null);
    this.escalate(a);
    return { alert: a, created: true };
  }

  private recordDropped(input: AlertInput, decision: PagingDecision, actor: SimActor | null): { alert: SimAlert; created: boolean } {
    const now = this.clock;
    const summary = input.summary.trim().slice(0, 500) || 'Untitled alert';
    const details = (input.details ?? '').slice(0, 10_000);
    const dedupKey = (input.dedupKey?.trim() || `auto:${sha256(`${summary}\n${details}`).slice(0, 32)}`).slice(0, 255);
    const existing = [...this.alerts]
      .reverse()
      .find(
        (a) =>
          a.serviceId === input.serviceId &&
          a.dedupKey === dedupKey &&
          a.status === 'resolved' &&
          a.createdAt >= now - DAY &&
          decisionOf(a.meta)?.suppress === 'drop',
      );
    if (existing) {
      existing.dedupCount++;
      existing.lastEventAt = now;
      return { alert: existing, created: false };
    }
    const a = this.newAlert(input, { summary, details, dedupKey, status: 'resolved', next: null, resolvedAt: now });
    const rule = decision.rules.at(-1)?.name ?? 'a routing rule';
    this.log(a, 'created', () => createdText(input.source, actor?.name), actor?.userId ?? null);
    this.log(a, 'suppressed', () => `Dropped by routing rule "${rule}": nobody was paged. Repeats within 24h fold into this record.`, null, () => ({
      rules: decision.rules,
    }));
    return { alert: a, created: false };
  }

  private actorName(actor: SimActor): string {
    if (actor.userId) {
      const p = this.w.people.get(actor.userId);
      if (p) return p.name;
    }
    return actor.name ?? 'Opsvorn';
  }

  private log(a: SimAlert, event: string, message: () => string, userId: string | null = null, meta?: () => Record<string, unknown>): void {
    const at = Math.max(this.clock, a.lastLogAt + 1);
    a.lastLogAt = at;
    this.logs.push({ alert: a, at, seq: this.seq++, event, message, userId, ...(meta ? { meta } : {}) });
  }

  transition(a: SimAlert, to: 'acknowledged' | 'resolved', actor: SimActor): boolean {
    if (a.status === 'resolved' || a.status === to) return false;
    const now = this.clock;
    a.status = to;
    if (to === 'acknowledged') {
      a.ackAt = now;
      a.ackBy = actor.userId ?? null;
    } else {
      a.resolvedAt = now;
      a.resolvedBy = actor.userId ?? null;
    }
    a.next = null;
    a.updatedAt = now;
    for (const n of a.notifications) if (n.status === 'pending') n.status = 'cancelled';
    const name = this.actorName(actor);
    this.log(a, to, () => `${to === 'acknowledged' ? 'Acknowledged' : 'Resolved'} by ${name} via ${actor.via}`, actor.userId ?? null);
    if (a.children.length) {
      // paging/cascade.ts: open children follow the parent a moment later.
      const delay = to === 'acknowledged' ? 300 + this.rnd() * 600 : 700 + this.rnd() * 600;
      this.at(now + delay, () => {
        for (const c of a.children) {
          if (c.status === 'resolved' || (to === 'acknowledged' && c.status !== 'triggered')) continue;
          this.transition(c, to, GROUPING);
        }
      });
    }
    return true;
  }

  // ---------------------------------------------------------------- paging gate (mirrors paging/gate.ts)

  private settings(serviceId: string): ServicePagingSettings {
    return this.w.settings.get(serviceId) ?? { groupingMode: 'off', groupingWindowMinutes: 10, groupingFields: [], urgency: 'high', supportHours: null };
  }

  private firstPass(a: SimAlert): SimState {
    const now = this.clock;
    const settings = this.settings(a.serviceId);
    const d = decisionOf(a.meta);
    const urgency = effectiveUrgency(settings.urgency, a.severity, d?.urgency);
    const suppressed = d?.suppress === 'record';
    const delayMinutes = d?.delayMinutes ?? 0;
    const delayedUntil = delayMinutes ? a.createdAt + delayMinutes * MIN : null;
    if (d?.rules.length) {
      const names = d.rules.map((r) => `"${r.name}"`).join(', ');
      this.log(a, 'routed', () => `Routing rule${d.rules.length > 1 ? 's' : ''} ${names} matched`, null, () => ({ decision: d }));
    }
    if (d?.routedFrom) {
      const from = this.w.services.get(d.routedFrom)?.name ?? 'unknown';
      this.log(a, 'rerouted', () => `Re-routed from service "${from}"`);
    }
    for (const note of d?.notes ?? []) this.log(a, 'note', () => note, null, () => ({ source: 'rule' }));
    if (suppressed) this.log(a, 'suppressed', () => 'Suppressed by a routing rule: recorded without paging anyone. Escalate it to page.');
    if (delayedUntil !== null && delayedUntil > now) {
      const until = new Date(delayedUntil).toISOString();
      this.log(a, 'delayed', () => `Paging paused for ${delayMinutes} min (until ${until}); resolves in the meantime page nobody`);
    }
    const found = suppressed ? null : this.findParent(a, settings);
    a.state = { parent: found?.parent ?? null, groupKey: found?.key ?? null, urgency, suppressed, delayedUntil, quietUntil: null, quietNotifiedAt: null, gatedAt: now };
    if (found) {
      const p = found.parent;
      p.children.push(a);
      this.log(a, 'grouped', () => `Grouped into alert #${p.id} (${found.why}); not paged separately`, null, () => ({ parentAlertId: p.id }));
      this.log(p, 'group_child', () => `Alert #${a.id} grouped into this alert: ${a.summary.slice(0, 200)}`, null, () => ({ childAlertId: a.id }));
    }
    return a.state;
  }

  private findParent(a: SimAlert, s: ServicePagingSettings): { parent: SimAlert; key: string | null; why: string } | null {
    if (s.groupingMode === 'off') return null;
    const windowMs = Math.max(1, s.groupingWindowMinutes) * MIN;
    const eligible = this.alerts.filter(
      (c) =>
        c.seq < a.seq &&
        c.serviceId === a.serviceId &&
        c.status !== 'resolved' &&
        c.createdAt >= a.createdAt - windowMs &&
        !(c.state?.parent || c.state?.suppressed) &&
        decisionOf(c.meta)?.suppress === undefined,
    );
    const minutes = `${s.groupingWindowMinutes} min`;
    if (s.groupingMode === 'time') {
      const parent = eligible[0];
      return parent ? { parent, key: null, why: `time window of ${minutes}` } : null;
    }
    if (s.groupingMode === 'content') {
      const key = contentKey(a, s.groupingFields);
      const hit = eligible.find((c) => contentKey(c, s.groupingFields) === key);
      const fields = (s.groupingFields.length ? s.groupingFields : ['source', 'summary']).join(', ');
      return hit ? { parent: hit, key, why: `same ${fields} within ${minutes}` } : null;
    }
    const mine = summaryTokens(a.summary);
    let best: { parent: SimAlert; score: number } | null = null;
    for (const c of eligible) {
      const score = jaccard(mine, summaryTokens(c.summary));
      if (score >= 0.6 && (!best || score > best.score)) best = { parent: c, score };
    }
    return best ? { parent: best.parent, key: null, why: `similar summary (${Math.round(best.score * 100)}% alike) within ${minutes}` } : null;
  }

  private gate(a: SimAlert): Verdict {
    const now = this.clock;
    const st = a.state ?? this.firstPass(a);
    if (st.suppressed) return { kind: 'stop' };
    if (st.parent && st.parent.status !== 'resolved') return { kind: 'stop' };
    if (st.delayedUntil !== null && st.delayedUntil > now) return { kind: 'defer', until: st.delayedUntil };
    if (st.urgency !== 'low') return { kind: 'proceed' };
    const settings = this.settings(a.serviceId);
    const hours = settings.supportHours;
    if (hours && inWindow(new Date(now), hours)) return { kind: 'proceed' };
    const until = hours ? (nextWindowStart(new Date(now), hours)?.getTime() ?? null) : null;
    if (st.quietNotifiedAt === null && a.step < 0) return { kind: 'quiet', until, message: quietMessage(until === null ? null : new Date(until), settings) };
    return until !== null ? { kind: 'defer', until } : { kind: 'stop' };
  }

  // ---------------------------------------------------------------- escalation (mirrors engine/escalation.ts)

  private escalate(a: SimAlert): void {
    const now = this.clock;
    if (a.status !== 'triggered' || a.next === null || a.next > now) return;
    const service = this.w.services.get(a.serviceId);
    if (!service) return;
    const gate = this.gate(a);
    if (gate.kind === 'stop' || gate.kind === 'defer') {
      a.next = gate.kind === 'defer' ? gate.until : null;
      a.updatedAt = now;
      this.tick(a);
      return;
    }
    const stop = (event: string, message: string) => {
      a.next = null;
      a.updatedAt = now;
      this.log(a, event, () => message);
    };
    const policy = service.policyId ? this.w.policies.get(service.policyId) : undefined;
    if (!policy) return stop('escalation_stopped', 'Service has no escalation policy, so nobody was paged');
    if (!policy.steps.length) return stop('escalation_stopped', `Escalation policy "${policy.name}" has no steps`);
    if (gate.kind === 'quiet') {
      const notes = this.notifyTargets(a, policy.steps[0]!.targets, { quiet: true });
      a.next = gate.until;
      a.updatedAt = now;
      a.state!.quietNotifiedAt = now;
      a.state!.quietUntil = gate.until;
      this.log(a, 'quiet_notified', () => `${gate.message} → ${notes.join(', ') || 'no targets'}`);
      this.tick(a);
      return;
    }
    let from = { step: a.step, loops: a.loops };
    for (;;) {
      let step = from.step + 1;
      let loops = from.loops;
      if (step >= policy.steps.length) {
        if (loops >= policy.repeat) {
          return stop('escalation_exhausted', exhaustedText(a.pagedAny, policy.repeat + 1));
        }
        step = 0;
        loops += 1;
      }
      const current = policy.steps[step]!;
      a.step = step;
      a.loops = loops;
      a.next = now + Math.max(1, current.delayMinutes) * MIN;
      a.updatedAt = now;
      const tally = { queued: 0 };
      const notes = this.notifyTargets(a, current.targets, { tally });
      const position = { step, steps: policy.steps.length, loops };
      const meta = { step, loops };
      if (tally.queued > 0) {
        this.log(a, 'escalated', () => stepPagedText(position, notes), null, () => meta);
        this.tick(a);
        return;
      }
      this.log(a, 'escalation_skipped', () => stepSkippedText(position, notes), null, () => meta);
      from = { step, loops };
    }
  }

  /** The escalation loop notices a due alert a few seconds late. */
  private tick(a: SimAlert): void {
    if (a.next === null) return;
    this.at(a.next + (1 + Math.floor(this.rnd() * 9)) * SEC, () => this.escalate(a));
  }

  private notifyTargets(a: SimAlert, targets: EscalationTarget[], opts: { quiet?: boolean; tally?: { queued: number } }): string[] {
    const now = this.clock;
    const notes: string[] = [];
    const userIds = new Set<string>();
    for (const t of targets) {
      if (t.type === 'user') {
        userIds.add(t.id);
      } else if (t.type === 'schedule') {
        const s = this.w.schedules.get(t.id);
        if (!s) {
          notes.push('missing schedule');
          continue;
        }
        const active = s.overrides.filter((o) => o.startAt.getTime() <= now && o.endAt.getTime() > now);
        const oncall = onCallAt({ timezone: s.timezone, layers: s.layers }, active, new Date(now));
        if (!oncall.length) notes.push(`nobody on call for "${s.name}"`);
        for (const u of oncall) userIds.add(u);
      } else if (t.type === 'channel') {
        const ch = this.w.channels.get(t.id);
        if (!ch || !ch.enabled) {
          notes.push(ch ? `channel "${ch.name}" is disabled` : 'missing channel');
          continue;
        }
        if (opts.quiet && LOUD_TYPES.has(ch.type)) {
          notes.push(`channel "${ch.name}" skipped (low urgency)`);
          continue;
        }
        this.queue(a, { channelId: ch.id }, now);
        if (opts.tally) opts.tally.queued++;
        notes.push(`channel "${ch.name}"`);
      }
    }
    for (const userId of userIds) notes.push(this.notifyUser(a, userId, opts));
    return notes;
  }

  private notifyUser(a: SimAlert, userId: string, opts: { quiet?: boolean; tally?: { queued: number } }): string {
    const p = this.w.people.get(userId);
    if (!p) return 'unknown user';
    if (!p.methods.length) return `${p.name} (no contact methods)`;
    const verified = p.methods.filter((m) => deliverableMethod(m, p.email));
    if (!verified.length) return `${p.name} (no verified contact methods)`;
    const methods = opts.quiet ? verified.filter((m) => !LOUD_TYPES.has(m.type)) : verified;
    if (!methods.length) return `${p.name} (no quiet contact methods)`;
    const enabled = new Set(methods.map((m) => m.id));
    const rules = p.rules.filter((r) => enabled.has(r.contactMethodId));
    const plan = rules.length ? rules.map((r) => ({ id: r.contactMethodId, delay: r.delayMinutes })) : methods.map((m) => ({ id: m.id, delay: 0 }));
    for (const s of plan) this.queue(a, { userId, contactMethodId: s.id }, this.clock + Math.max(0, s.delay) * MIN);
    if (opts.tally) opts.tally.queued += plan.length;
    a.lastPaged = userId;
    return p.name;
  }

  // ---------------------------------------------------------------- delivery (mirrors engine/dispatcher.ts and paging/delivery.ts)

  private queue(a: SimAlert, dest: { userId?: string; contactMethodId?: string; channelId?: string }, scheduledAt: number): void {
    const n: SimNotification = {
      id: randomUUID(),
      alert: a,
      userId: dest.userId ?? null,
      contactMethodId: dest.contactMethodId ?? null,
      channelId: dest.channelId ?? null,
      scheduledAt,
      createdAt: this.clock,
      status: 'pending',
      attempts: 0,
      error: null,
      sentAt: null,
    };
    this.notifications.push(n);
    a.notifications.push(n);
    a.pagedAny = true;
    this.deliverAt(n, scheduledAt);
  }

  private deliverAt(n: SimNotification, at: number): void {
    this.at(at + 400 + this.rnd() * 2100, () => this.deliver(n));
  }

  private destination(n: SimNotification): { label: string; type: string; host: string } {
    if (n.contactMethodId) {
      const p = this.w.people.get(n.userId ?? '');
      const cm = p?.methods.find((m) => m.id === n.contactMethodId);
      return { label: `${p?.name ?? 'Someone'} via ${cm?.name ?? 'a contact method'} (${cm?.type ?? 'webhook'})`, type: cm?.type ?? 'webhook', host: hostOf(cm?.config) };
    }
    const ch = this.w.channels.get(n.channelId ?? '');
    return { label: `channel "${ch?.name ?? 'unknown'}"`, type: ch?.type ?? 'webhook', host: hostOf(ch?.config) };
  }

  private deliver(n: SimNotification): void {
    if (n.status !== 'pending') return;
    const now = this.clock;
    n.attempts++;
    const dest = this.destination(n);
    if (n.alert.failChannel && n.channelId && n.attempts === 1) {
      const message = `HTTP 502 from ${dest.host}: Bad Gateway`;
      n.error = message;
      n.scheduledAt = now + 2 ** n.attempts * 10 * SEC;
      this.log(n.alert, 'notification_failed', () => `Failed to notify ${dest.label}: ${message} (will retry)`);
      this.deliverAt(n, n.scheduledAt);
      return;
    }
    n.status = 'sent';
    n.sentAt = now;
    n.error = null;
    this.log(n.alert, 'notified', () => `Notified ${dest.label}`, n.contactMethodId ? n.userId : null);
    this.receipts.push({ n, at: now, provider: dest.type });
  }

  // ---------------------------------------------------------------- writing it all

  async flush(ctx: Ctx): Promise<void> {
    const date = (ms: number | null) => (ms === null ? null : new Date(ms));
    for (const a of this.alerts) {
      const [row] = await ctx.db
        .insert(alerts)
        .values({
          serviceId: a.serviceId,
          monitorId: a.monitorId,
          dedupKey: a.dedupKey,
          summary: a.summary,
          details: a.details,
          severity: a.severity,
          source: demoAlertSource(a.source),
          status: a.status,
          escalationStep: a.step,
          escalationLoops: a.loops,
          nextEscalationAt: date(a.next),
          acknowledgedBy: a.ackBy,
          acknowledgedAt: date(a.ackAt),
          resolvedBy: a.resolvedBy,
          resolvedAt: date(a.resolvedAt),
          dedupCount: a.dedupCount,
          lastEventAt: new Date(a.lastEventAt),
          meta: a.meta,
          createdAt: new Date(a.createdAt),
          updatedAt: new Date(a.updatedAt),
        })
        .returning({ id: alerts.id });
      a.id = row!.id;
    }
    const logs = [...this.logs].sort((x, y) => x.at - y.at || x.seq - y.seq);
    await chunked(logs, (part) =>
      ctx.db.insert(alertLogs).values(
        part.map((l) => ({ alertId: l.alert.id, event: l.event, message: l.message(), userId: l.userId, meta: l.meta?.() ?? null, createdAt: new Date(l.at) })),
      ),
    );
    await chunked(this.notifications, (part) =>
      ctx.db.insert(notifications).values(
        part.map((n) => ({
          id: n.id,
          kind: 'alert',
          alertId: n.alert.id,
          userId: n.userId,
          contactMethodId: n.contactMethodId,
          channelId: n.channelId,
          scheduledAt: new Date(n.scheduledAt),
          status: n.status,
          attempts: n.attempts,
          error: n.error,
          sentAt: date(n.sentAt),
          createdAt: new Date(n.createdAt),
        })),
      ),
    );
    await chunked(this.receipts, (part) =>
      ctx.db.insert(pagingReceipts).values(
        part.map((r) => ({
          notificationId: r.n.id,
          alertId: r.n.alert.id,
          contactMethodId: r.n.contactMethodId,
          channelId: r.n.channelId,
          userId: r.n.userId,
          provider: r.provider,
          providerMessageId: null,
          status: 'sent',
          detail: 'Accepted by the provider',
          createdAt: new Date(r.at),
          updatedAt: new Date(r.at),
        })),
      ),
    );
    const states = this.alerts.filter((a) => a.state);
    await chunked(states, (part) =>
      ctx.db.insert(pagingAlertState).values(
        part.map((a) => ({
          alertId: a.id,
          parentAlertId: a.state!.parent?.id ?? null,
          groupKey: a.state!.groupKey,
          urgency: a.state!.urgency,
          suppressed: a.state!.suppressed,
          delayedUntil: date(a.state!.delayedUntil),
          quietUntil: date(a.state!.quietUntil),
          quietNotifiedAt: date(a.state!.quietNotifiedAt),
          gatedAt: new Date(a.state!.gatedAt),
          createdAt: new Date(a.state!.gatedAt),
        })),
      ),
    );
    for (const [id, h] of this.hits) {
      await ctx.db
        .update(pagingRules)
        .set({ hits: sql`${pagingRules.hits} + ${h.n}`, lastMatchedAt: new Date(h.last) })
        .where(eq(pagingRules.id, id));
    }
    for (const [keyId, list] of this.samples) {
      if (!list.length) continue;
      const latest: InboundSample[] = list
        .slice(-10)
        .reverse()
        .map((s) => ({
          at: new Date(s.at).toISOString(),
          contentType: s.contentType,
          body: s.body,
          result: (typeof s.result === 'function' ? s.result() : s.result).slice(0, 300),
        }));
      await ctx.db
        .update(pagingSources)
        .set({ samples: latest, received: sql`${pagingSources.received} + ${list.length}`, lastReceivedAt: new Date(list.at(-1)!.at), lastError: null })
        .where(eq(pagingSources.integrationKeyId, keyId));
    }
  }
}

function hostOf(config: unknown): string {
  try {
    return new URL(String((config as { url?: unknown } | null)?.url ?? '')).host;
  } catch {
    return 'the webhook';
  }
}

async function chunked<T>(rows: T[], write: (part: T[]) => Promise<unknown>, size = 500): Promise<void> {
  for (let i = 0; i < rows.length; i += size) await write(rows.slice(i, i + size));
}

// ------------------------------------------------------------------ payloads, as each tool sends them

interface DatadogAlert {
  title: string;
  body: string;
  type: 'error' | 'warning';
  aggreg: string;
  monitorId: number;
  tags: string;
}

let datadogEventId = 7_731_400_000;
function datadog(o: DatadogAlert, at: number, recovered = false): Json {
  return {
    id: String(datadogEventId++),
    title: recovered ? `[Recovered] ${o.title}` : o.title,
    body: recovered ? `${o.title} recovered.` : o.body,
    alert_type: recovered ? 'success' : o.type,
    alert_transition: recovered ? 'Recovered' : 'Triggered',
    aggreg_key: o.aggreg,
    alert_id: String(o.monitorId),
    tags: o.tags,
    link: `https://app.datadoghq.com/monitors/${o.monitorId}`,
    event_type: 'query_alert_monitor',
    priority: 'normal',
    date: Math.floor(at / 1000),
  };
}

interface SentryIssue {
  id: string;
  title: string;
  culprit: string;
  level: 'error' | 'warning' | 'info';
}

function sentry(issue: SentryIssue, action: 'created' | 'resolved'): Json {
  const url = `https://acme.sentry.io/issues/${issue.id}/`;
  return {
    action,
    id: issue.id,
    project_slug: 'storefront-web',
    culprit: issue.culprit,
    url,
    level: issue.level,
    data: { issue: { id: issue.id, title: issue.title, level: issue.level, web_url: url, culprit: issue.culprit, status: action === 'resolved' ? 'resolved' : 'unresolved' } },
    event: { title: issue.title, level: issue.level, environment: 'production', release: 'storefront-web@2026.12.3', issue_id: issue.id },
  };
}

interface NewRelicIssue {
  id: string;
  title: string;
  priority: 'HIGH' | 'MEDIUM';
  policy: string;
  condition: string;
  entity: string;
}

function newrelic(issue: NewRelicIssue, state: 'ACTIVATED' | 'CLOSED', at: number): Json {
  return {
    id: issue.id,
    issueUrl: `https://one.newrelic.com/alerts-ai/issues/${issue.id}`,
    title: issue.title,
    priority: issue.priority,
    state,
    alertPolicyNames: [issue.policy],
    alertConditionNames: [issue.condition],
    impactedEntities: [issue.entity],
    totalIncidents: 1,
    createdAt: at,
    updatedAt: at,
  };
}

function uptimerobot(down: boolean, minutesDown = 0): Json {
  return {
    monitorID: '793418562',
    monitorURL: 'https://www.acme.example/',
    monitorFriendlyName: 'Storefront homepage',
    alertType: down ? '1' : '2',
    alertTypeFriendlyName: down ? 'Down' : 'Up',
    alertDetails: down ? 'Connection Timeout' : 'HTTP 200 - OK',
    ...(down ? {} : { alertDuration: String(minutesDown * 60) }),
  };
}

function cron(job: string, host: string, status: 'failed' | 'ok', output: string, severity?: string): Json {
  return { job, host, status, ...(severity ? { severity } : {}), output };
}

const PSP_SENDER = 'Payment risk alerts <risk-alerts@psp.example.net>';
function emailPayload(src: DemoSource, subject: string, text: string): Json {
  return { from: 'risk-alerts@psp.example.net', to: [src.email ?? 'payments@alerts.acme.example'], subject, text };
}

const HOSTS = ['web-01', 'web-02', 'api-01', 'api-02', 'worker-01', 'db-prod-01', 'cache-01'];
const REGIONS: Record<string, string> = {
  'web-01': 'us-east-1',
  'web-02': 'us-east-1',
  'api-01': 'us-east-1',
  'api-02': 'us-west-2',
  'worker-01': 'us-west-2',
  'db-prod-01': 'us-east-1',
  'db-prod-02': 'us-east-1',
  'cache-01': 'us-west-2',
  'backup-01': 'eu-west-1',
  'log-archive-01': 'eu-west-1',
};
const prodTags = (host: string) => `env:prod,region:${REGIONS[host] ?? 'us-east-1'},host:${host},team:platform`;

function cpu(host: string, pct: number, type: 'warning' | 'error' = 'warning'): DatadogAlert {
  return {
    title: type === 'error' ? `CPU usage above 95% on ${host}` : `CPU usage above 85% on ${host}`,
    body: `avg(last_5m):avg:system.cpu.user{host:${host}} > ${type === 'error' ? 95 : 85}\nCPU on ${host} has been at ${pct}% for 5 minutes.`,
    type,
    aggreg: `cpu-${host}`,
    monitorId: 41_250_873,
    tags: prodTags(host),
  };
}

function staging(title: string, aggreg: string, host: string): DatadogAlert {
  return { title, body: `${title}. Pre-production environment.`, type: 'warning', aggreg, monitorId: 41_250_990, tags: `env:staging,region:us-east-2,host:${host},team:platform` };
}

const STAGING = [
  staging('Memory usage above 90% on staging-api-01', 'mem-staging-api-01', 'staging-api-01'),
  staging('Pod restarts above 5 in 10m for checkout-api (staging)', 'pods-staging-checkout-api', 'staging-k8s'),
  staging('CPU usage above 85% on staging-worker-02', 'cpu-staging-worker-02', 'staging-worker-02'),
  staging('Queue depth above 10k on staging orders', 'queue-staging-orders', 'staging-mq-01'),
  staging('p99 latency above 2 s on staging-search', 'latency-staging-search', 'staging-search-01'),
];

const RUM: DatadogAlert[] = [
  ['RUM: p75 LCP above 4 s on /products', 'rum-lcp-products'],
  ['RUM: JavaScript error rate above 3% on /cart', 'rum-errors-cart'],
  ['RUM: p75 INP above 500 ms on /search', 'rum-inp-search'],
].map(([title, aggreg]) => ({
  title: title!,
  body: `${title} for the last 15 minutes (real user sessions).`,
  type: 'warning' as const,
  aggreg: aggreg!,
  monitorId: 41_251_200,
  tags: 'env:prod,service:storefront-web,team:web',
}));

const issue = (id: string, title: string, culprit: string, level: SentryIssue['level'] = 'error'): SentryIssue => ({ id, title, culprit, level });

const ERROR_ISSUES: SentryIssue[] = [
  issue('4471203981', "TypeError: Cannot read properties of undefined (reading 'items') in CartDrawer", 'src/components/CartDrawer.tsx in CartDrawer'),
  issue('4471203994', 'ChunkLoadError: Loading chunk 412 failed (/checkout)', 'webpack/runtime/jsonp chunk loading'),
  issue('4471204012', 'Error: POST /api/cart/items failed with status 500', 'src/api/cart.ts in addItem'),
  issue('4471204118', 'RangeError: Invalid time value in DeliveryEstimate', 'src/components/DeliveryEstimate.tsx in format'),
  issue('4471204230', 'TypeError: Failed to fetch (GET /api/shipping/rates)', 'src/api/shipping.ts in getRates'),
  issue('4471204351', 'Error: Hydration failed on /checkout/shipping', 'src/pages/checkout/shipping.tsx'),
  issue('4471204467', 'ReferenceError: analytics is not defined in CheckoutSteps', 'src/components/CheckoutSteps.tsx in track'),
  issue('4471204588', 'Error: Minified React error #185 in AddressForm', 'src/components/AddressForm.tsx'),
  issue('4471204602', "TypeError: Cannot read properties of null (reading 'total') in OrderSummary", 'src/components/OrderSummary.tsx in OrderSummary'),
  issue('4471204745', "SyntaxError: Unexpected token '<' in JSON from /api/promotions", 'src/api/promotions.ts in list'),
  issue('4471204861', 'AxiosError: Timeout of 10000ms exceeded (POST /api/orders)', 'src/api/orders.ts in placeOrder'),
  issue('4471204979', 'TypeError: shippingMethods.map is not a function in ShippingStep', 'src/components/ShippingStep.tsx in ShippingStep'),
];

const INFO_ISSUES: SentryIssue[] = [
  issue('4471301001', "Feature flag 'checkout-v2' evaluated before the client was ready", 'src/flags.ts in useFlag', 'info'),
  issue('4471301002', 'Web vitals: CLS above 0.1 on /checkout', 'src/vitals.ts in report', 'info'),
  issue('4471301003', 'Retrying GET /api/recommendations after a timeout', 'src/api/recommendations.ts in fetchWithRetry', 'info'),
  issue('4471301004', 'Analytics beacon dropped: send queue full', 'src/analytics/beacon.ts in enqueue', 'info'),
];

const SLOW: SentryIssue[] = [
  issue('4471402001', 'Slow transaction: POST /api/checkout/confirm', 'POST /api/checkout/confirm', 'warning'),
  issue('4471402002', 'Slow transaction: GET /api/checkout/summary', 'GET /api/checkout/summary', 'warning'),
];

const STRIPE = issue('4471500101', 'StripeCardError: Your card was declined', 'src/payments/stripe.ts in confirmPayment');

const NR_LATENCY: NewRelicIssue[] = [
  { id: '', title: 'Search p95 latency above 800 ms on search-api', priority: 'HIGH', policy: 'Search golden signals', condition: 'p95 latency', entity: 'search-api' },
  { id: '', title: 'Search p99 latency above 1500 ms on search-api', priority: 'HIGH', policy: 'Search golden signals', condition: 'p99 latency', entity: 'search-api' },
  { id: '', title: 'Search p95 latency above 900 ms on search-worker', priority: 'MEDIUM', policy: 'Search golden signals', condition: 'p95 latency', entity: 'search-worker' },
];
const NR_REPLICA: NewRelicIssue = { id: '', title: 'Replica lag above 30 s on search-db-replica-2', priority: 'MEDIUM', policy: 'Search database', condition: 'Replica lag', entity: 'search-db-replica-2' };
const NR_REINDEX: NewRelicIssue = { id: '', title: 'Search reindex job lagging behind writes', priority: 'HIGH', policy: 'Search indexing', condition: 'Reindex backlog', entity: 'search-indexer' };

// ------------------------------------------------------------------ 14 days of history

interface Flap {
  down: number;
  up: number;
}

function writeHistory(sim: Sim, setup: Setup, today0: number): { flaps: Flap[] } {
  const { rnd } = sim;
  const { sources: src } = setup;
  const span = (a: number, b: number) => (a + rnd() * (b - a)) * MIN;
  const day = (i: number) => today0 - (HISTORY_DAYS - i) * DAY;
  const at = (i: number, h: number, m: number) => day(i) + h * HOUR + m * MIN + Math.floor(rnd() * 50) * SEC;
  const weekday = (i: number) => new Date(day(i)).getUTCDay();
  const days = Array.from({ length: HISTORY_DAYS }, (_, i) => i);
  const wd = days.filter((i) => weekday(i) >= 1 && weekday(i) <= 5);
  const sat = days.filter((i) => weekday(i) === 6);
  let nrId = 2_731_000;
  const nr = (base: NewRelicIssue): NewRelicIssue => ({ ...base, id: `a1b2c3d4-${(nrId++).toString(16).padStart(8, '0')}` });

  // Infrastructure: CPU warnings that recover on their own (the noise report suggests a delay), a few at night.
  const CPU_TIMES = [
    [0, 2, 40], [1, 10, 20], [1, 15, 40], [2, 3, 15], [2, 11, 5], [3, 9, 45], [4, 4, 5], [4, 14, 30],
    [5, 10, 50], [6, 2, 55], [6, 16, 10], [7, 13, 25], [8, 5, 20], [8, 11, 35], [9, 9, 30], [9, 15, 5],
  ] as const;
  CPU_TIMES.forEach(([d, h, m], i) => {
    const t = at(wd[d]!, h, m);
    const alert = cpu(HOSTS[i % HOSTS.length]!, 86 + Math.floor(rnd() * 12));
    const handle = sim.fire(src.datadog, datadog(alert, t), t, { failChannel: i === 5 });
    if (i === 1 || i === 7 || i === 13) {
      sim.act(handle, t + span(3, 8), 'acknowledged', 'slack');
      const end = t + span(18, 40);
      sim.fire(src.datadog, datadog(alert, end, true), end);
    } else {
      const end = t + span(4, 14);
      sim.fire(src.datadog, datadog(alert, end, true), end);
    }
  });

  // Disk warnings are recorded without paging.
  for (const [d, h, m, host] of [
    [3, 7, 10, 'backup-01'],
    [7, 6, 30, 'log-archive-01'],
  ] as const) {
    const t = at(wd[d]!, h, m);
    const alert: DatadogAlert = {
      title: `Disk space below 15% free on ${host}`,
      body: `/var/lib on ${host} has ${11 + Math.floor(rnd() * 3)}% free.`,
      type: 'warning',
      aggreg: `disk-${host}`,
      monitorId: 41_250_911,
      tags: prodTags(host),
    };
    sim.fire(src.datadog, datadog(alert, t), t);
    const end = t + span(120, 180);
    sim.fire(src.datadog, datadog(alert, end, true), end);
  }

  // Staging noise is dropped; repeats within a day fold into one record.
  for (const [d, h, m, k] of [
    [0, 8, 15, 0], [0, 19, 40, 0], [9, 18, 10, 0], [3, 12, 20, 1], [5, 17, 45, 2], [6, 9, 5, 3], [6, 21, 30, 3], [8, 14, 55, 4],
  ] as const) {
    const t = at(wd[d]!, h, m);
    sim.fire(src.datadog, datadog(STAGING[k]!, t), t);
  }

  // Checkout: the Cart API flaps (flap suggestion).
  const flaps: Flap[] = [];
  for (const [d, h, m] of [
    [0, 3, 20], [2, 13, 45], [3, 22, 10], [5, 8, 55], [7, 18, 30], [9, 1, 40], [11, 12, 30],
  ] as const) {
    const down = at(d, h, m);
    const up = down + span(2, 9);
    sim.monitorUp(sim.monitorDown(setup.cart, down), up);
    flaps.push({ down, up });
  }

  // Checkout: bursts of front-end errors after deploys (grouping suggestion).
  [[1, 10, 5], [3, 15, 50], [5, 11, 20], [8, 16, 35]].forEach(([d, h, m], b) => {
    const t = at(wd[d!]!, h!, m!);
    [0, 1, 3].forEach((offset, j) => {
      const created = t + offset * MIN + Math.floor(rnd() * 40) * SEC;
      const handle = sim.fire(src.sentry, sentry(ERROR_ISSUES[b * 3 + j]!, 'created'), created);
      sim.act(handle, created + (b === 2 ? span(5.5, 6) : span(2, 3)), 'acknowledged', 'slack');
      sim.act(handle, created + span(25, 60), 'resolved', 'web');
    });
  });

  // Checkout: info-level issues that nobody acts on (suppress suggestion).
  [0, 2, 4, 6, 7, 9].forEach((d, n) => {
    for (const [slot, [h, m]] of [
      [0, [14, 10]],
      [1, [16, 35]],
    ] as const) {
      const k = n * 2 + slot;
      const t = at(wd[d]!, h, m + Math.floor(rnd() * 8));
      const info = INFO_ISSUES[k % INFO_ISSUES.length]!;
      sim.fire(src.sentry, sentry(info, 'created'), t);
      const end = t + span(8, 20);
      sim.fire(src.sentry, sentry(info, 'resolved'), end);
    }
  });

  // Checkout: slow transactions get 5 minutes and clear before anyone is paged.
  for (const [d, h, m, k] of [
    [2, 11, 40, 0],
    [5, 15, 10, 1],
    [8, 10, 25, 0],
  ] as const) {
    const t = at(wd[d]!, h, m);
    sim.fire(src.sentry, sentry(SLOW[k]!, 'created'), t);
    const end = t + span(2, 4);
    sim.fire(src.sentry, sentry(SLOW[k]!, 'resolved'), end);
  }

  // Storefront: RUM monitors routed from Datadog fire on Saturdays (urgency suggestion).
  for (const [n, [s, h, m]] of [
    [0, 12, 30], [0, 15, 10], [0, 18, 40], [1, 12, 30], [1, 15, 10], [1, 18, 40],
  ].map((v, n) => [n, v] as const)) {
    const t = at(sat[s!]!, h!, m!);
    const alert = RUM[n % RUM.length]!;
    const handle = sim.fire(src.datadog, datadog(alert, t), t);
    if (n === 1 || n === 4) {
      const end = t + span(6, 12);
      sim.fire(src.datadog, datadog(alert, end, true), end);
    } else {
      sim.act(handle, t + span(3, 9), 'acknowledged', 'slack');
      const end = t + span(20, 45);
      sim.fire(src.datadog, datadog(alert, end, true), end);
    }
  }

  // Storefront: UptimeRobot sees the homepage down twice.
  for (const [d, h, m] of [
    [4, 6, 12],
    [8, 22, 47],
  ] as const) {
    const t = at(wd[d]!, h, m);
    sim.fire(src.uptimerobot, uptimerobot(true), t);
    const minutes = 3 + rnd() * 3;
    sim.fire(src.uptimerobot, uptimerobot(false, Math.round(minutes)), t + minutes * MIN);
  }

  // Search: latency issues come in threes; smart grouping folds them into one page.
  for (const [d, h, m] of [
    [1, 13, 5],
    [4, 9, 40],
    [7, 15, 25],
  ] as const) {
    const t = at(wd[d]!, h, m);
    const parent = nr(NR_LATENCY[0]!);
    const handle = sim.fire(src.newrelic, newrelic(parent, 'ACTIVATED', t), t);
    for (const [k, offset] of [
      [1, 3],
      [2, 7],
    ] as const) {
      const ct = t + offset * MIN + Math.floor(rnd() * 30) * SEC;
      sim.fire(src.newrelic, newrelic(nr(NR_LATENCY[k]!), 'ACTIVATED', ct), ct);
    }
    sim.act(handle, t + span(4, 6), 'acknowledged', 'web');
    const end = t + span(35, 55);
    sim.fire(src.newrelic, newrelic(parent, 'CLOSED', end), end);
  }

  // Search: replica lag in the evening is low urgency outside support hours: a quiet heads-up, no page.
  for (const [d, h, m] of [
    [2, 19, 35],
    [5, 20, 50],
    [7, 22, 15],
  ] as const) {
    const t = at(wd[d]!, h, m);
    const lag = nr(NR_REPLICA);
    sim.fire(src.newrelic, newrelic(lag, 'ACTIVATED', t), t);
    const end = t + span(40, 90);
    sim.fire(src.newrelic, newrelic(lag, 'CLOSED', end), end);
  }

  // Search: the reindex backlog opens a new New Relic issue every few minutes; one alert carries them all.
  {
    const t = at(wd[3]!, 10, 15);
    let first: Handle | null = null;
    for (const offset of [0, 12, 25, 41, 58, 70]) {
      const ct = t + offset * MIN;
      const handle = sim.fire(src.newrelic, newrelic(nr(NR_REINDEX), 'ACTIVATED', ct), ct);
      first ??= handle;
    }
    sim.act(first!, t + 6 * MIN, 'acknowledged', 'web');
    sim.act(first!, t + 75 * MIN, 'resolved', 'web');
  }

  // Payments: the PSP's risk team emails about declines.
  {
    const t = at(wd[2]!, 18, 20);
    const subject = 'WARNING: Card decline rate above 8% for EU cards';
    const handle = sim.fire(
      src.email,
      emailPayload(src.email, subject, 'The card decline rate for EU-issued cards is 9.4% over the last 15 minutes (baseline 3.1%).\nTop reason: do_not_honor.'),
      t,
      { subject },
    );
    sim.act(handle, t + 4 * MIN, 'acknowledged', 'web');
    const end = t + 52 * MIN;
    const resolved = 'RESOLVED: Card decline rate above 8% for EU cards';
    sim.fire(src.email, emailPayload(src.email, resolved, 'The card decline rate for EU-issued cards is back to 3.0%.'), end, { subject: resolved });
  }

  // Payments: Stripe card errors reported by Sentry are routed from Checkout.
  for (const [d, h, m] of [
    [0, 12, 45],
    [6, 19, 5],
  ] as const) {
    const t = at(wd[d]!, h, m);
    const handle = sim.fire(src.sentry, sentry(STRIPE, 'created'), t);
    sim.act(handle, t + 3 * MIN + Math.floor(rnd() * 40) * SEC, 'acknowledged', 'slack');
    const end = t + span(25, 40);
    sim.fire(src.sentry, sentry(STRIPE, 'resolved'), end);
  }

  // Payments: an Adyen error rate monitor, routed from Infrastructure; the first channel delivery fails once.
  {
    const t = at(wd[4]!, 21, 30);
    const alert: DatadogAlert = {
      title: 'Adyen authorisation error rate above 5%',
      body: 'sum(last_10m):adyen.authorisation.errors / adyen.authorisation.total > 0.05\nError rate is 7.2%.',
      type: 'error',
      aggreg: 'adyen-auth-errors',
      monitorId: 41_252_310,
      tags: 'env:prod,region:eu-west-1,service:payments-gateway,team:payments',
    };
    const handle = sim.fire(src.datadog, datadog(alert, t), t, { failChannel: true });
    sim.act(handle, t + 4 * MIN, 'acknowledged', 'link');
    const end = t + 22 * MIN;
    sim.fire(src.datadog, datadog(alert, end, true), end);
  }

  // Payments: merchants call the hotline.
  for (const [day0, h, m, from] of [
    [wd[1]!, 16, 40, '+12025550134'],
    [wd[5]!, 9, 10, '+13125550178'],
    [sat[1]!, 11, 25, '+447700900123'],
  ] as const) {
    const t = at(day0, h, m);
    const handle = sim.hotlineCall(setup.hotline, from, t);
    sim.act(handle, t + span(2, 4), 'acknowledged', 'web');
    sim.act(handle, t + span(20, 45), 'resolved', 'web');
  }

  // Batch jobs: an export failure takes the inventory sync down with it (time grouping).
  for (const [d, h, m] of [
    [3, 14, 32],
    [7, 14, 28],
  ] as const) {
    const t = at(wd[d]!, h, m);
    const exportOut = 'Traceback (most recent call last):\n  File "export.py", line 88, in upload\nbotocore.exceptions.EndpointConnectionError: Could not connect to the endpoint URL';
    const handle = sim.fire(src.cron, cron('orders-export', 'etl-01', 'failed', exportOut, 'high'), t);
    const child = t + 2 * MIN + Math.floor(rnd() * 30) * SEC;
    sim.fire(src.cron, cron('inventory-sync', 'etl-02', 'failed', 'inventory-sync: upstream orders export missing for today; giving up after 3 retries'), child);
    sim.act(handle, t + span(5, 8), 'acknowledged', 'slack');
    const syncOk = t + span(25, 28);
    sim.fire(src.cron, cron('inventory-sync', 'etl-02', 'ok', 'inventory-sync: 18,204 SKUs updated'), syncOk);
    const exportOk = t + span(30, 50);
    sim.fire(src.cron, cron('orders-export', 'etl-01', 'ok', 'orders-export: 3,912 orders uploaded'), exportOk);
  }

  // Batch jobs: the Saturday night backup fails while nobody on the data team is on call: step 1 is skipped.
  {
    const t = at(sat[0]!, 3, 10);
    const out = 'pg_dump: error: could not write to output file: No space left on device';
    const handle = sim.fire(src.cron, cron('db-backup', 'backup-01', 'failed', out, 'critical'), t);
    sim.act(handle, t + span(5.5, 7), 'acknowledged', 'slack');
    const end = t + span(38, 44);
    sim.fire(src.cron, cron('db-backup', 'backup-01', 'ok', 'db-backup: 41.7 GB written to s3://acme-backups/2026/'), end);
  }

  return { flaps };
}

// ------------------------------------------------------------------ backfills around the history

async function backfillCanary(ctx: Ctx, canaryId: string, now: number, rnd: () => number): Promise<void> {
  const runs: (typeof pagingCanaryRuns.$inferInsert)[] = [];
  const RUNS = 7 * 24;
  for (let k = 0; k < RUNS; k++) {
    const startedAt = now - (RUNS - k) * HOUR + 2 * MIN + Math.floor(rnd() * 20) * SEC;
    if (k === 97) {
      runs.push({ canaryId, provider: 'webhook', status: 'failed', startedAt: new Date(startedAt), error: 'HTTP 502 from the ops webhook: Bad Gateway' });
      continue;
    }
    if (k === 41) {
      runs.push({ canaryId, provider: 'webhook', status: 'timeout', startedAt: new Date(startedAt), error: 'Not delivered within 300s' });
      continue;
    }
    const deliveryMs = 180 + Math.floor(rnd() * 720);
    runs.push({ canaryId, provider: 'webhook', status: 'delivered', startedAt: new Date(startedAt), deliveredAt: new Date(startedAt + deliveryMs), deliveryMs });
  }
  await chunked(runs, (part) => ctx.db.insert(pagingCanaryRuns).values(part));
  const last = runs.at(-1)!;
  await ctx.db
    .update(pagingCanaries)
    .set({
      createdAt: new Date(now - 7 * DAY - HOUR),
      lastRunAt: last.startedAt as Date,
      nextRunAt: new Date(now + 2 * MIN),
      lastStatus: 'delivered',
      lastLatencyMs: last.deliveryMs ?? null,
      consecutiveFailures: 0,
    })
    .where(eq(pagingCanaries.id, canaryId));
}

async function backfillCart(ctx: Ctx, cart: Setup['cart'], flaps: Flap[], now: number, rnd: () => number): Promise<void> {
  const created = now - 15 * DAY;
  const ok = () => {
    const ms = 28 + Math.floor(rnd() * 40);
    return { ms, message: `200 OK in ${ms}ms` };
  };
  const events: (typeof monitorEvents.$inferInsert)[] = [{ monitorId: cart.id, fromStatus: 'pending', toStatus: 'up', message: ok().message, createdAt: new Date(created + 30 * SEC) }];
  for (const f of flaps) {
    events.push({ monitorId: cart.id, fromStatus: 'up', toStatus: 'down', message: 'Unexpected status 503 (expected 200-299)', createdAt: new Date(f.down) });
    events.push({ monitorId: cart.id, fromStatus: 'down', toStatus: 'up', message: ok().message, createdAt: new Date(f.up) });
  }
  await ctx.db.insert(monitorEvents).values(events);

  const stats: (typeof monitorDailyStats.$inferInsert)[] = [];
  for (let d = DateTime.fromMillis(created, { zone: 'utc' }).startOf('day'); d.toMillis() <= now; d = d.plus({ days: 1 })) {
    const from = Math.max(d.toMillis(), created);
    const to = Math.min(d.plus({ days: 1 }).toMillis(), now);
    const total = Math.max(0, Math.floor((to - from) / MIN));
    if (!total) continue;
    const down = flaps.filter((f) => f.down >= from && f.down < to).reduce((n, f) => n + Math.max(1, Math.round((f.up - f.down) / MIN)), 0);
    const up = Math.max(0, total - down);
    stats.push({ monitorId: cart.id, day: d.toISODate()!, total, up, down, latencySum: up * 46, latencyMax: 180 + Math.floor(rnd() * 120) });
  }
  await ctx.db.insert(monitorDailyStats).values(stats).onConflictDoNothing();

  const checks: (typeof checkResults.$inferInsert)[] = [];
  for (let k = 288; k >= 1; k--) {
    const r = ok();
    checks.push({ monitorId: cart.id, locationId: 'local', status: 'up', latencyMs: r.ms, message: r.message, createdAt: new Date(now - k * 5 * MIN) });
  }
  await chunked(checks, (part) => ctx.db.insert(checkResults).values(part));
  const last = checks.at(-1)!;
  await ctx.db
    .update(monitors)
    .set({
      createdAt: new Date(created),
      status: 'up',
      statusChangedAt: new Date(flaps.at(-1)?.up ?? created),
      lastCheckAt: last.createdAt as Date,
      lastLatencyMs: last.latencyMs ?? null,
      lastMessage: last.message ?? null,
    })
    .where(eq(monitors.id, cart.id));
}

/** The configuration predates the history it produced. */
async function backdateConfig(ctx: Ctx, setup: Setup, sim: Sim): Promise<void> {
  const back = sql`interval '15 days'`;
  const keyIds = Object.values(setup.sources).map((s) => s.keyId);
  await ctx.db.update(pagingRules).set({ createdAt: sql`${pagingRules.createdAt} - ${back}` });
  await ctx.db.update(pagingSources).set({ createdAt: sql`${pagingSources.createdAt} - ${back}` }).where(inArray(pagingSources.integrationKeyId, keyIds));
  await ctx.db.update(integrationKeys).set({ createdAt: sql`${integrationKeys.createdAt} - ${back}` }).where(inArray(integrationKeys.id, keyIds));
  await ctx.db.update(services).set({ createdAt: sql`${services.createdAt} - ${back}` }).where(eq(services.id, setup.services.batch));
  await ctx.db.update(schedules).set({ createdAt: sql`${schedules.createdAt} - ${back}` }).where(eq(schedules.id, setup.configIds.scheduleId));
  await ctx.db.update(escalationPolicies).set({ createdAt: sql`${escalationPolicies.createdAt} - ${back}` }).where(eq(escalationPolicies.id, setup.configIds.policyId));
  const calls = sim.hotlineCalls;
  await ctx.db
    .update(pagingHotlines)
    .set({ createdAt: sql`${pagingHotlines.createdAt} - ${back}`, calls: sql`${pagingHotlines.calls} + ${calls.length}`, ...(calls.length ? { lastCallAt: new Date(calls.at(-1)!) } : {}) })
    .where(eq(pagingHotlines.id, setup.hotline.id));
}

// ------------------------------------------------------------------ live events through the real engine

interface Live {
  post: (src: DemoSource, body: Json) => Promise<Json>;
  email: (subject: string, text: string) => Promise<void>;
}

function liveFeed(kit: DemoKit, setup: Setup): Live {
  const { sources: src } = setup;
  const post = async (s: DemoSource, body: Json): Promise<Json> => {
    const result = await kit.api<Json>('POST', s.path, body);
    const id = typeof result.alertId === 'number' ? result.alertId : null;
    if (id !== null && demoAlertSource(s.preset) !== s.preset) {
      await kit.ctx.db.update(alerts).set({ source: demoAlertSource(s.preset) }).where(eq(alerts.id, id));
      await kit.ctx.db.update(alertLogs).set({ message: sql`replace(${alertLogs.message}, ${`(${s.preset})`}, '(webhook)')` })
        .where(and(eq(alertLogs.alertId, id), inArray(alertLogs.event, ['created', 'acknowledged', 'resolved']), sql`${alertLogs.message} like ${`%(${s.preset})%`}`));
    }
    return result;
  };
  return {
    post,
    email: async (subject, text) => {
      const mail = { recipient: src.email.email ?? '', sender: PSP_SENDER, subject, 'body-plain': text };
      await handleInboundEmail(kit.ctx, src.email.token, mail, 'application/x-www-form-urlencoded', applyIntegrationEvent);
    },
  };
}

async function lastPaged(ctx: Ctx, alertId: number, fallback: string): Promise<string> {
  const [row] = await ctx.db
    .select({ userId: notifications.userId })
    .from(notifications)
    .where(sql`${notifications.alertId} = ${alertId} and ${notifications.userId} is not null`)
    .orderBy(sql`${notifications.createdAt} desc`)
    .limit(1);
  return row?.userId ?? fallback;
}

async function seedLive(kit: DemoKit, setup: Setup, live: Live): Promise<Record<string, number | null>> {
  const { sources: src } = setup;
  const now = Date.now();
  const id = (res: Json) => (typeof res.alertId === 'number' ? res.alertId : null);
  const cpuNow = cpu('db-prod-02', 97, 'error');
  const ids: Record<string, number | null> = {};
  ids.cpu = id(await live.post(src.datadog, datadog(cpuNow, now)));
  const disk: DatadogAlert = {
    title: 'Disk usage above 90% on log-archive-01',
    body: '/var/log on log-archive-01 is 91% full.',
    type: 'warning',
    aggreg: 'disk-usage-log-archive-01',
    monitorId: 41_250_912,
    tags: prodTags('log-archive-01'),
  };
  await live.post(src.datadog, datadog(disk, now));
  await live.post(src.datadog, datadog(STAGING[0]!, now));
  ids.rum = id(await live.post(src.datadog, datadog({ ...RUM[0]!, title: 'RUM: p75 LCP above 4 s on /checkout', aggreg: 'rum-lcp-checkout' }, now)));
  ids.stripe = id(await live.post(src.sentry, sentry(STRIPE, 'created')));
  ids.coupon = id(
    await live.post(src.sentry, sentry(issue('4471600417', "TypeError: Cannot read properties of undefined (reading 'code') in CouponField", 'src/components/CouponField.tsx in apply'), 'created')),
  );
  ids.slow = id(await live.post(src.sentry, sentry(SLOW[1]!, 'created')));
  const latency = { ...NR_LATENCY[0]!, id: 'f7e2c9a1-0000-4000-8000-00000000a001' };
  ids.search = id(await live.post(src.newrelic, newrelic(latency, 'ACTIVATED', now)));
  await live.post(src.newrelic, newrelic({ ...NR_LATENCY[1]!, id: 'f7e2c9a1-0000-4000-8000-00000000a002' }, 'ACTIVATED', now));
  await live.post(src.newrelic, newrelic({ ...NR_REPLICA, id: 'f7e2c9a1-0000-4000-8000-00000000a003' }, 'ACTIVATED', now));
  await live.post(src.uptimerobot, uptimerobot(true));
  await live.post(src.cron, cron('orders-export', 'etl-01', 'failed', 'botocore.exceptions.EndpointConnectionError: Could not connect to the endpoint URL', 'high'));
  await live.post(src.cron, cron('inventory-sync', 'etl-02', 'failed', 'inventory-sync: upstream orders export missing for today; giving up after 3 retries'));
  await live.email('WARNING: Adyen card decline rate above 8% for EU cards', 'The card decline rate for EU-issued cards is 8.9% over the last 15 minutes (baseline 3.1%).\nTop reason: insufficient_funds.');
  return ids;
}

function liveTimers(kit: DemoKit, setup: Setup, live: Live, ids: Record<string, number | null>): Required<Pick<DemoPillar, 'start' | 'stop'>> {
  const { ctx } = kit;
  const { sources: src } = setup;
  const ada = kit.story.people.ada.id;
  const timers: NodeJS.Timeout[] = [];
  const later = (ms: number, fn: () => Promise<unknown>) => {
    timers.push(
      setTimeout(() => {
        fn().catch((err) => kit.log(`Paging demo: ${errorMessage(err)}`));
      }, ms),
    );
  };
  const ack = async (key: string, via: string) => {
    const alertId = ids[key];
    if (alertId) await ackAlert(ctx, alertId, { userId: await lastPaged(ctx, alertId, ada), via });
  };
  const cpuNow = cpu('db-prod-02', 97, 'error');
  const blipHosts = ['web-01', 'web-02', 'api-01', 'api-02', 'worker-01', 'cache-01'];
  let tick = 0;
  const stop = () => {
    for (const t of timers.splice(0)) {
      clearTimeout(t);
      clearInterval(t);
    }
  };
  const start = () => {
    later(40 * SEC, () => ack('coupon', 'slack'));
    later(60 * SEC, () => ack('cpu', 'slack'));
    later(7 * MIN, () => live.post(src.datadog, datadog(cpuNow, Date.now(), true)));
    later(75 * SEC, () => ack('stripe', 'slack'));
    later(90 * SEC, () => ack('search', 'web'));
    later(2 * MIN, () => live.post(src.sentry, sentry(SLOW[1]!, 'resolved')));
    later(3 * MIN, () => live.post(src.uptimerobot, uptimerobot(false, 3)));
    later(4 * MIN, async () => {
      await live.post(src.cron, cron('inventory-sync', 'etl-02', 'ok', 'inventory-sync: 18,204 SKUs updated'));
      await live.post(src.cron, cron('orders-export', 'etl-01', 'ok', 'orders-export: 3,912 orders uploaded'));
    });
    later(7 * MIN, () => live.post(src.datadog, datadog({ ...RUM[0]!, title: 'RUM: p75 LCP above 4 s on /checkout', aggreg: 'rum-lcp-checkout' }, Date.now(), true)));
    // A steady trickle keeps the noise report and the rule hit counters moving.
    timers.push(
      setInterval(() => {
        const n = tick++;
        const run = async () => {
          if (n % 2 === 0) {
            await live.post(src.datadog, datadog(STAGING[(n / 2) % STAGING.length]!, Date.now()));
            return;
          }
          const blip = cpu(blipHosts[Math.floor(n / 2) % blipHosts.length]!, 86 + Math.floor(Math.random() * 10));
          await live.post(src.datadog, datadog(blip, Date.now()));
          later(3 * MIN, () => live.post(src.datadog, datadog(blip, Date.now(), true)));
        };
        run().catch((err) => kit.log(`Paging demo: ${errorMessage(err)}`));
      }, 10 * MIN),
    );
  };
  return { start, stop };
}

// ------------------------------------------------------------------ the seed

async function bannerLine(ctx: Ctx): Promise<string> {
  const [rules] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(pagingRules);
  const [sources] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(pagingSources);
  return `Paging:       ${rules?.n ?? 0} routing rules, ${sources?.n ?? 0} inbound sources, a paging canary and ${HISTORY_DAYS} days of paging history for the noise report (/routing)`;
}

export const seed: DemoSeed = async (kit) => {
  const { ctx } = kit;
  const [seeded] = await ctx.db.select({ id: pagingRules.id }).from(pagingRules).where(eq(pagingRules.name, MARKER_RULE)).limit(1);
  if (seeded) return { lines: [await bannerLine(ctx)] };

  const setup = await configure(kit);
  const now = Date.now();
  const today0 = DateTime.fromMillis(now, { zone: 'utc' }).startOf('day').toMillis();
  const rnd = mulberry32(4011);

  try {
    const world = await loadWorld(ctx, today0 - (HISTORY_DAYS + 1) * DAY);
    const sim = new Sim(world, rnd, now - MIN, kit.story.people.ada.id);
    const { flaps } = writeHistory(sim, setup, today0);
    sim.run();
    sim.settle();
    await sim.flush(ctx);
    await backfillCart(ctx, setup.cart, flaps, now, rnd);
    await backdateConfig(ctx, setup, sim);
  } catch (err) {
    kit.log(`Paging history skipped: ${errorMessage(err)}`);
  }
  try {
    await backfillCanary(ctx, setup.canaryId, now, rnd);
  } catch (err) {
    kit.log(`Paging canary history skipped: ${errorMessage(err)}`);
  }

  const live = liveFeed(kit, setup);
  let ids: Record<string, number | null> = {};
  try {
    ids = await seedLive(kit, setup, live);
  } catch (err) {
    kit.log(`Paging live events skipped: ${errorMessage(err)}`);
  }
  const timers = liveTimers(kit, setup, live, ids);
  return { lines: [await bannerLine(ctx)], ...timers };
};
