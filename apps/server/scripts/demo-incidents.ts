// Incident management in the demo: the live card-payments incident behind the Stripe outage (see
// storyFor in demo-shop.ts), and last week's resolved search incident with its follow-ups and
// published postmortem.
//
// Every step goes through the real API as the person who took it. The rows a step writes are then
// moved back to the moment it happened (the virtual clock of dev-incidents.ts), so timelines,
// durations and MTTD/MTTA/MTTR read like real incidents.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../src/engine/context';
import { escalationTick } from '../src/engine/escalation';
import { incidentWorkIdle } from '../src/engine/incident-core';
import type { DemoApi } from './demo-observability';

type Json = Record<string, any>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Timestamp columns of the rows that incident API calls (and the pages they send) write. */
const SHIFT: Record<string, string[]> = {
  incidents: ['created_at', 'updated_at', 'detected_at', 'acknowledged_at', 'stabilized_at', 'resolved_at', 'impact_started_at', 'impact_ended_at'],
  incident_updates: ['created_at'],
  incident_timeline: ['created_at', 'updated_at'],
  incident_tasks: ['created_at', 'updated_at', 'done_at'],
  incident_alerts: ['linked_at'],
  incident_monitors: ['linked_at'],
  incident_responders: ['created_at'],
  incident_postmortems: ['created_at', 'updated_at', 'generated_at'],
  audit_log: ['created_at'],
  alerts: ['created_at', 'updated_at', 'last_event_at', 'acknowledged_at', 'resolved_at'],
  alert_logs: ['created_at'],
};

export interface DemoPerson {
  id: string;
  api: DemoApi;
}

export interface DemoIncidentsInput {
  ctx: Ctx;
  /** Ada is the owner; the others sign in with the demo password. */
  people: Record<'ada' | 'grace' | 'alan' | 'katherine', DemoPerson>;
  statusPage: { id: string; component: (name: string) => string };
  services: { checkout: string; payments: string; search: string };
  monitors: { payments: string; checkoutApi: string; search: string };
  /** Channel that SEV-1 and SEV-2 incidents notify. */
  opsChannelId: string;
  /** The demo's start: the Stripe outage began 34 minutes before it. */
  start: number;
}

const iso = (t: number) => new Date(t).toISOString();
const bullets = (items: string[]) => items.map((s) => `- ${s}`).join('\n');

export async function seedIncidents(input: DemoIncidentsInput): Promise<void> {
  const { ctx, people, statusPage, services, start } = input;
  const { ada, grace, alan, katherine } = people;

  /**
   * Runs `fn` now, lets the incident side effects and the first escalation step of new pages finish,
   * then moves every timestamp written since the call began back to `t`. Notifications still waiting
   * to be sent are marked as delivered: they belong to the past.
   */
  async function at<T>(t: number, fn: () => Promise<T>): Promise<T> {
    const since = `'${new Date(Date.now() - 1).toISOString()}'::timestamptz`;
    const out = await fn();
    await incidentWorkIdle(ctx);
    await escalationTick(ctx);
    await incidentWorkIdle(ctx);
    const to = `'${iso(Math.min(t, Date.now()))}'::timestamptz`;
    const moves = Object.entries(SHIFT).map(
      ([table, cols], i) =>
        `s${i} as (update ${table} set ${cols.map((c) => `${c} = case when ${c} >= ${since} then ${to} else ${c} end`).join(', ')} ` +
        `where ${cols.map((c) => `${c} >= ${since}`).join(' or ')})`,
    );
    moves.push(
      `n as (update notifications set status = case when status = 'pending' then 'sent' else status end, ` +
        `attempts = case when status = 'pending' then greatest(attempts, 1) else attempts end, ` +
        `sent_at = case when status = 'pending' or sent_at >= ${since} then ${to} else sent_at end, ` +
        `scheduled_at = case when scheduled_at >= ${since} then ${to} else scheduled_at end, ` +
        `created_at = ${to} where created_at >= ${since})`,
    );
    await ctx.db.execute(sql.raw(`with ${moves.join(', ')} select 1`));
    return out;
  }
  const note = (who: DemoPerson, ref: string, body: string, starred = false) => who.api('POST', `${ref}/timeline`, { body, starred });
  const link = (who: DemoPerson, ref: string, url: string, title: string, kind: string) => who.api('POST', `${ref}/timeline`, { type: 'link', url, title, kind });
  /** Acknowledges the incident's ringing page to `who`, as them. */
  const ackPage = async (ref: string, who: DemoPerson) => {
    for (const r of await who.api<Json[]>('GET', `${ref}/responders`)) {
      if (r.user?.id === who.id && r.alert?.status === 'triggered') await who.api('POST', `/alerts/${r.alert.id}/ack`, {});
    }
  };

  // Major incidents notify the ops channel when they are declared and whenever their state changes.
  await ada.api('POST', '/incidents/settings/rules', {
    name: 'Major incidents to the ops channel',
    match: { severities: ['SEV-1', 'SEV-2'] },
    actions: { channelIds: [input.opsChannelId], notifyStateChanges: true },
  });

  // ---------------------------------------------------------------- last week: slow search
  const p0 = start - (start % DAY) - 5 * DAY + 14 * HOUR + 5 * MINUTE;
  const P = (m: number) => p0 + m * MINUTE;
  const past = await at(P(0), () =>
    grace.api('POST', '/incidents', {
      title: 'Slow search results',
      severity: 'SEV-3',
      status: 'investigating',
      summary: 'Category pages and filtered searches took 4 to 8 seconds for about 45 minutes, after a database migration dropped the index they rely on.',
      customerImpact: true,
      impactScope: 'Category pages and filtered searches took 4–8 seconds. Plain text search was not affected.',
      impactStartedAt: iso(P(-12)),
      detectedAt: iso(P(-9)),
      serviceIds: [services.search],
      tags: ['team:platform', 'component:postgres'],
      commanderId: grace.id,
      roles: { operations_lead: alan.id },
      monitorIds: [input.monitors.search],
      statusPageId: statusPage.id,
      impact: 'minor',
      componentIds: [statusPage.component('Search')],
      message: 'Search is responding slowly. We are investigating.',
      page: { userIds: [alan.id], message: 'Search p95 is above 4 s. Can you take operations?' },
    }),
  );
  const pref = `/incidents/${past.id}`;
  await at(P(3), () => ackPage(pref, alan));
  await at(P(6), () => note(alan, pref, 'Every slow request runs the category listing query (`WHERE category_id = $1 ORDER BY updated_at DESC`) as a sequential scan over 2.4 million products.'));
  await at(P(8), () => link(alan, pref, '/apm/services/search', 'search: latency by endpoint', 'metric'));
  await at(P(12), () => note(alan, pref, 'Last night’s migration 0042 rebuilt the products table and did not recreate `products_category_updated_idx`.', true));
  const reindex = await at(P(13), () => grace.api('POST', `${pref}/tasks`, { title: 'Recreate products_category_updated_idx concurrently', assigneeId: alan.id }));
  await at(P(31), () => alan.api('PATCH', `${pref}/tasks/${reindex.id}`, { done: true }));
  await at(P(33), () => note(alan, pref, 'The index is back. p95 of category pages went from 6.2 s to 180 ms.', true));
  await at(P(40), () => grace.api('POST', `${pref}/updates`, { status: 'monitoring', message: 'A fix for an inefficient query has been deployed. We are monitoring.' }));
  await at(P(41), () => grace.api('PATCH', pref, { impactEndedAt: iso(P(33)) }));
  await at(P(75), () => grace.api('POST', `${pref}/updates`, { status: 'resolved', message: 'Search response times are back to normal.' }));
  await at(P(80), () =>
    grace.api('PATCH', pref, {
      rootCause:
        'Migration 0042 rebuilt `products` to change a column type and recreated its primary key but not `products_category_updated_idx`. Category pages and filtered searches sort by `updated_at` within a category, so without the index each one scanned the whole table. Search kept up overnight, when traffic is low, and slowed down when the European morning started.',
    }),
  );
  const followUps = [
    { title: 'Fail CI when a migration drops an index that production queries use', assignee: alan, dueDays: 14 },
    { title: 'Page on search p95 latency, not only on errors', assignee: grace, dueDays: 3, doneDays: 2 },
    { title: 'Add category pages to the release load test', assignee: katherine, dueDays: 21 },
  ];
  for (const f of followUps) {
    const task = await at(P(24 * 60), () => grace.api('POST', `${pref}/tasks`, { title: f.title, followUp: true, assigneeId: f.assignee.id, dueAt: iso(P(f.dueDays * 24 * 60)) }));
    if (f.doneDays !== undefined) await at(P(f.doneDays * 24 * 60), () => f.assignee.api('PATCH', `${pref}/tasks/${task.id}`, { done: true }));
  }
  await at(P(2 * 24 * 60 + 60), async () => {
    // Star the milestones so the postmortem's timeline tells the story without the noise.
    for (const e of await grace.api<Json[]>('GET', `${pref}/timeline`)) {
      if (!e.starred && ['declared', 'state', 'severity'].includes(e.type)) await grace.api('POST', `${pref}/timeline/${e.id}/star`, { starred: true });
    }
    const draft = String((await grace.api('POST', `${pref}/postmortem/generate`, {})).content ?? '');
    const cut = draft.indexOf('## Lessons learned');
    const lessons = [
      '## Lessons learned',
      `### What went well\n\n${bullets([
        'The synthetic search check caught the slowdown three minutes after it started, before any customer reported it.',
        'Alan found the missing index within ten minutes by comparing the slow query’s plan with the day before.',
      ])}`,
      `### What went wrong\n\n${bullets([
        'Nothing checks that a migration keeps the indexes production queries need.',
        'We only paged on search errors, so a slow but working search waited for the synthetic check.',
      ])}`,
      `### Where we got lucky\n\n${bullets(['The migration ran overnight, when search traffic is at its lowest.'])}`,
    ].join('\n\n');
    await grace.api('PUT', `${pref}/postmortem`, { content: `${cut >= 0 ? draft.slice(0, cut) : `${draft.trimEnd()}\n\n`}${lessons}\n`, status: 'in_review' });
  });
  await at(P(3 * 24 * 60), () => grace.api('PUT', `${pref}/postmortem`, { status: 'published' }));

  // ---------------------------------------------------------------- now: Stripe is timing out
  // The telemetry monitors and the overview dashboard exist when the telemetry demo is on.
  const allMonitors = await ada.api<Json[]>('GET', '/monitors');
  const telemetryMonitors = ['Payments error rate', 'Stripe charge failures in logs', 'Failed orders', 'Checkout revenue at risk']
    .map((name) => allMonitors.find((m) => m.name === name)?.id as string | undefined)
    .filter((id): id is string => Boolean(id));
  const overview = (await ada.api<{ dashboards: Json[] }>('GET', '/dashboards')).dashboards.find((d) => d.title === 'Acme Shop overview');

  const t0 = start - 34 * MINUTE;
  const T = (m: number) => t0 + m * MINUTE;
  const live = await at(T(7), () =>
    ada.api('POST', '/incidents', {
      title: 'Card payments failing for some customers',
      severity: 'SEV-2',
      status: 'investigating',
      summary: 'Charges to Stripe time out after 10 seconds, so about a quarter of card checkouts fail. Saved wallets are not affected.',
      customerImpact: true,
      impactScope: 'About 1 in 4 card checkouts fails with “payment failed”. Most customers who retry get through.',
      impactStartedAt: iso(t0),
      detectedAt: iso(T(1)),
      serviceIds: [services.payments, services.checkout],
      tags: ['team:payments', 'vendor:stripe'],
      commanderId: ada.id,
      roles: { operations_lead: katherine.id, communications_lead: grace.id },
      monitorIds: [input.monitors.payments, input.monitors.checkoutApi, ...telemetryMonitors],
      statusPageId: statusPage.id,
      impact: 'major',
      componentIds: [statusPage.component('Payments')],
      message: 'Some card payments are failing at checkout. We are investigating.',
      page: { userIds: [katherine.id, grace.id], message: 'Card payments are failing. Join the war room.' },
    }),
  );
  const ref = `/incidents/${live.id}`;
  await at(T(8), () => link(ada, ref, 'https://meet.example.com/acme-payments', 'Payments war room', 'war_room'));
  await at(T(9), () => ackPage(ref, katherine));
  await at(T(10), () => ackPage(ref, grace));
  if (overview) await at(T(10), () => link(ada, ref, `/dashboards/${overview.id}`, 'Acme Shop overview', 'dashboard'));
  await at(T(11), () =>
    note(
      katherine,
      ref,
      'payments → api.stripe.com: `POST /v1/charges` times out after 10 s (`processor_timeout`). Card declines and insufficient funds are at their usual rate, so this is not our traffic.',
      true,
    ),
  );
  await at(T(12), () => link(katherine, ref, '/apm/services/payments', 'payments: errors and latency by endpoint', 'metric'));
  await at(T(13), () => link(katherine, ref, `/logs?q=${encodeURIComponent('service:payments status:error')}`, 'Payment errors in the logs', 'log'));
  await at(T(14), () => link(grace, ref, 'https://status.stripe.com', 'Stripe status: elevated API errors', 'other'));
  await at(T(16), () =>
    grace.api('POST', `${ref}/updates`, {
      status: 'identified',
      message: 'Our card processor is timing out. We have identified the problem and are failing over to the backup processor.',
    }),
  );
  await at(T(17), () => ada.api('POST', `${ref}/tasks`, { title: 'Fail card payments over to the backup processor', assigneeId: katherine.id }));
  const ticket = await at(T(18), () => ada.api('POST', `${ref}/tasks`, { title: 'Open a Stripe support case and get an incident reference', assigneeId: grace.id }));
  await at(T(19), () =>
    katherine.api('POST', `${ref}/tasks`, {
      title: 'Cut the Stripe client timeout to 3 s and retry once with the same idempotency key',
      followUp: true,
      assigneeId: katherine.id,
      dueAt: iso(start + 7 * DAY),
    }),
  );
  await at(T(25), () => grace.api('PATCH', `${ref}/tasks/${ticket.id}`, { done: true }));
  await at(T(26), () => note(grace, ref, 'Stripe support confirmed degraded API performance in us-east-1 (case 4815-1623). No ETA yet.'));
  await at(T(29), () => note(katherine, ref, 'The backup processor is configured. Sending 10% of card payments through it before moving everything.'));
  // A page sent now, so it rings for real once the demo starts.
  await ada.api('POST', `${ref}/responders`, { userIds: [alan.id], message: 'Can you help Katherine move card payments to the backup processor?' });
}
