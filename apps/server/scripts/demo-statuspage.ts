// Status pages in the demo: Acme Status set up the way a busy team runs it.
//
//   - components in groups: Stripe mirrored from its Statuspage-compatible page, and internal-only
//     infrastructure that only teammates and internal subscribers see
//   - brand color and logo, a verified custom domain (status.acme.test), SMS subscriptions on
//   - 46 subscribers: email in five languages, SMS, webhooks, Slack and two teammates; some pending,
//     some unsubscribed, a mailbox that bounces and a webhook disabled after ten failed deliveries
//   - a delivery history for every notice: last week's search incident, today's payments incident,
//     a completed failover drill, tomorrow's Redis upgrade and a test message
//   - 90 days of page views, visitors, API calls and referrers
//
// Opsvorn is not listening yet and the demo has no SMTP or Twilio, so the history is written directly.
// A small local server stands in for Stripe's status page, serves the logo and receives the webhook
// and Slack notifications, so third-party polling and new notifications work while the demo runs.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, asc, eq } from 'drizzle-orm';
import {
  incidents,
  incidentUpdates,
  maintenanceWindows,
  monitors,
  statusPageDailyStats,
  statusPageDeliveries,
  statusPageEvents,
  statusPageMaintenance,
  statusPages,
  statusPageSubscribers,
} from '../src/db/schema';
import { randomToken } from '../src/lib/crypto';
import { statusTranslator, type StatusEventKind, type SubscriberType } from '../src/shared/statuspages';
import { processStatusEvents, recordEvent, wants, type EventInput } from '../src/statuspages/events';
import { externalBase, pollExternal } from '../src/statuspages/external';
import { forgetHosts, pageLocale } from '../src/statuspages/pages';
import { invalidatePublic } from '../src/statuspages/public';
import { occurrenceOf, windowComponents, windowDescription, windowTitle } from '../src/statuspages/windows';
import type { DemoSeed } from './demo-kit';

type Json = Record<string, any>;
type SubscriberRow = typeof statusPageSubscribers.$inferSelect;
type DeliveryInsert = typeof statusPageDeliveries.$inferInsert;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HISTORY_DAYS = 90;
const DOMAIN = 'status.acme.test';
const BRAND = '#4f46e5';

/** Small deterministic PRNG so the demo looks the same every run. */
function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);

// ------------------------------------------------------------------ local stand-ins

const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${BRAND}"/><path d="M32 12 50.5 52h-9.2l-3.5-8H26.2l-3.5 8h-9.2L32 12Zm0 15.5L28.6 36h6.8L32 27.5Z" fill="#fff"/></svg>`;

const stripeSummary = (since: number) => ({
  page: { id: 'demo-stripe', name: 'Stripe', time_zone: 'Etc/UTC', updated_at: new Date(since).toISOString() },
  status: { indicator: 'minor', description: 'Partially Degraded Service' },
  components: [
    { id: 'api', name: 'API', status: 'partial_outage' },
    { id: 'dashboard', name: 'Dashboard', status: 'operational' },
    { id: 'checkout', name: 'Checkout', status: 'operational' },
    { id: 'webhooks', name: 'Webhooks', status: 'degraded_performance' },
    { id: 'connect', name: 'Connect', status: 'operational' },
  ],
  incidents: [
    {
      id: 'demo-incident',
      name: 'Elevated error rates on the API',
      status: 'identified',
      impact: 'minor',
      created_at: new Date(since).toISOString(),
      shortlink: 'https://status.stripe.com',
    },
  ],
  scheduled_maintenances: [],
});

const STAND_IN = `<!doctype html><meta charset="utf-8"><title>Stripe status (demo stand-in)</title>
<body style="font:15px system-ui;max-width:36rem;margin:4rem auto;color:#18181b">
<h1 style="font-size:20px">Stripe status (demo stand-in)</h1>
<p>The Opsvorn demo runs this page instead of polling the real <a href="https://status.stripe.com">status.stripe.com</a>.
It serves a Statuspage-compatible <a href="/api/v2/summary.json">/api/v2/summary.json</a> whose API component has a partial outage,
the same outage that breaks Acme's card payments.</p>`;

interface Sink {
  url: string;
  close(): Promise<void>;
}

/** Serves the Stripe stand-in and the logo, and accepts webhook (/hooks/…) and Slack (/services/…) posts. */
async function startSink(outageStart: number): Promise<Sink> {
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    const send = (status: number, type: string, body: string) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(body);
    };
    if (req.method === 'POST') {
      req.resume();
      req.on('end', () => (path.startsWith('/services/') ? send(200, 'text/plain', 'ok') : (res.writeHead(204), res.end())));
      return;
    }
    if (path === '/api/v2/summary.json') return send(200, 'application/json', JSON.stringify(stripeSummary(outageStart)));
    if (path === '/logo.svg') return send(200, 'image/svg+xml', LOGO);
    if (path === '/') return send(200, 'text/html; charset=utf-8', STAND_IN);
    send(404, 'text/plain', 'Not found');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  // It serves the logo for as long as the demo runs, also when that is frozen.
  server.unref();
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ------------------------------------------------------------------ subscribers

interface SubSpec {
  type: SubscriberType;
  target: string;
  /** Days before today it was created (0 is today, during the payments incident). */
  days: number;
  /** Hour of that day (UTC); random during working hours when omitted. */
  hour?: number;
  status?: 'active' | 'pending' | 'unsubscribed';
  components?: string[];
  locale?: string;
  source?: 'public' | 'admin' | 'import';
  internal?: boolean;
  /** Days before today it unsubscribed. */
  unsubscribed?: number;
  /** Deliveries fail from this many days ago on: a mailbox that bounces or a webhook that answers 503. */
  failingSince?: number;
}

function subscriberSpecs(sink: string, teammates: string[]): SubSpec[] {
  const email = (target: string, days: number, extra: Partial<SubSpec> = {}): SubSpec => ({ type: 'email', target, days, ...extra });
  return [
    ...teammates.map((target): SubSpec => ({ type: 'email', target, days: 88, source: 'admin', internal: true })),
    email('priya.nair@contoso.example', 84),
    email('tom.becker@fabrikam.example', 83, { locale: 'de' }),
    email('ops@northwind.example', 80),
    email('james.wright@contoso.example', 79, { status: 'unsubscribed', unsubscribed: 50 }),
    email('jun.watanabe@tailspin.example', 78, { components: ['Checkout', 'Card payments'] }),
    email('amara.okafor@woodgrove.example', 76, { components: ['Card payments'] }),
    email('lucas.martin@proseware.example', 71, { locale: 'fr' }),
    email('it-alerts@fourthcoffee.example', 70, { source: 'import' }),
    { type: 'sms', target: '+12025550143', days: 69 },
    email('sofia.rossi@litware.example', 66),
    email('dev@wingtip.example', 64, { components: ['Search'] }),
    email('mehmet.yilmaz@adventure-works.example', 61),
    email('hannah.schmidt@contoso.example', 61, { locale: 'de' }),
    email('eva.kowalski@fabrikam.example', 60, { status: 'unsubscribed', unsubscribed: 30 }),
    email('noah.kim@alpineski.example', 58),
    { type: 'webhook', target: 'https://hooks.northwind.example/statuspage/acme', days: 57, failingSince: 12 },
    email('chloe.dubois@cohowinery.example', 55, { locale: 'fr', components: ['Checkout'] }),
    email('ravi.patel@lamna.example', 52),
    email('emma.johansson@treyresearch.example', 47),
    email('ben.carter@northwind.example', 45, { status: 'unsubscribed', unsubscribed: 5 }),
    email('daniel.cohen@wideworld.example', 44, { components: ['Checkout', 'Card payments'] }),
    email('fatima.haddad@margiestravel.example', 40),
    email('oliver.brown@blueyonder.example', 37),
    { type: 'sms', target: '+14155550187', days: 35, components: ['Card payments'] },
    email('mia.novak@fabrikam.example', 33, { failingSince: 10 }),
    email('sam.taylor@northwind.example', 30, { components: ['Card payments'] }),
    email('platform@tailspin.example', 28, { source: 'import' }),
    email('lena.fischer@proseware.example', 24, { locale: 'de' }),
    { type: 'webhook', target: `${sink}/hooks/incident-bridge`, days: 21, hour: 15.3, source: 'admin' },
    { type: 'slack', target: `${sink}/services/T0DEMO/B0DEMO/acme-status`, days: 21, hour: 15.5, source: 'admin', internal: true },
    email('lucy.green@litware.example', 20, { status: 'unsubscribed', unsubscribed: 4 }),
    email('carlos.mendes@litware.example', 19, { locale: 'pt' }),
    email('aisha.bello@woodgrove.example', 15),
    email('finance-ops@contoso.example', 12, { components: ['Card payments'] }),
    email('marta.garcia@wingtip.example', 12, { locale: 'es' }),
    { type: 'sms', target: '+447700900461', days: 9 },
    email('kenji.sato@alpineski.example', 5, { components: ['Search'] }),
    email('nadia.rahman@treyresearch.example', 5),
    email('pedro.alves@cohowinery.example', 5, { locale: 'pt' }),
    email('billing@adventure-works.example', 2, { status: 'pending' }),
    email('support-leads@lamna.example', 0, { components: ['Card payments'] }),
    email('jonas.berg@wideworld.example', 0),
    email('alex.moreau@blueyonder.example', 0, { status: 'pending', locale: 'fr' }),
    email('tariq.aziz@margiestravel.example', 0, { status: 'pending' }),
  ];
}

// ------------------------------------------------------------------ seed

export const seed: DemoSeed = async (kit) => {
  const { ctx, api } = kit;
  const now = Date.now();
  const startOfToday = now - (now % DAY);
  const iso = (t: number) => new Date(t).toISOString();
  const pageId = kit.story.statusPage.id;
  const sink = await startSink(kit.start - 34 * MINUTE);
  try {
    // --- the page: groups, Stripe, internal infrastructure, theme, domain ----------------------
    const current = await api<Json>('GET', `/status-pages/${pageId}`);
    const existing = (current.components ?? []) as Json[];
    const monitorIds = new Map((await ctx.db.select({ id: monitors.id, name: monitors.name }).from(monitors)).map((m) => [m.name, m.id]));
    const ids = (...names: string[]) => names.map((n) => monitorIds.get(n)).filter((id): id is string => Boolean(id));
    const idOf = (name: string) => existing.find((c) => c.name === name)?.id as string | undefined;
    const GROUP: Record<string, string> = { Storefront: 'Shop', Checkout: 'Shop', Search: 'Shop', Payments: 'Payments', 'Card payments': 'Payments' };
    // "Payments / Payments" reads oddly once components sit in groups. Ids stay the same, so incidents keep their links.
    const RENAME: Record<string, { name: string; description: string }> = {
      Payments: { name: 'Card payments', description: 'Card and wallet payments at checkout' },
    };
    const DESCRIPTION: Record<string, string> = { Search: 'Product search and filters' };
    const added: Json[] = [
      {
        name: 'Stripe API',
        description: 'Card processing by Stripe',
        monitorIds: [],
        group: 'Payments',
        external: { url: sink.url, componentName: 'API' },
      },
      {
        name: 'Nightly backups',
        description: 'Database backups to object storage',
        monitorIds: ids('Nightly database backup'),
        group: 'Infrastructure',
        audience: 'internal',
      },
      {
        name: 'DNS and certificates',
        description: 'Public DNS and TLS certificates',
        monitorIds: ids('Storefront DNS', 'Storefront TLS certificate'),
        group: 'Infrastructure',
        audience: 'internal',
      },
    ].filter((c) => c.external || c.monitorIds.length);
    const addedNames = new Set(added.map((c) => c.name));
    const components = [
      ...existing
        .filter((c) => !addedNames.has(c.name))
        .map((c) => ({
          id: c.id,
          name: RENAME[c.name]?.name ?? c.name,
          description: RENAME[c.name]?.description ?? (c.description || DESCRIPTION[c.name] || ''),
          monitorIds: c.monitorIds ?? [],
          ...(GROUP[c.name] ? { group: GROUP[c.name] } : c.group ? { group: c.group } : {}),
          ...(c.audience ? { audience: c.audience } : {}),
          ...(c.external ? { external: c.external } : {}),
        })),
      ...added.map((c) => ({ ...(idOf(c.name) ? { id: idOf(c.name) } : {}), ...c })),
    ];
    await api('PUT', `/status-pages/${pageId}`, {
      slug: current.slug,
      title: current.title,
      description: current.description,
      published: true,
      footer: current.footer,
      components,
      theme: {
        brandColor: BRAND,
        mode: 'auto',
        logoUrl: `${sink.url}/logo.svg`,
        faviconUrl: `${sink.url}/logo.svg`,
        homepageUrl: kit.shopUrl,
        supportUrl: 'mailto:support@example.com',
      },
      subscriptions: { sms: true },
      customDomain: DOMAIN,
    });
    // The domain "passed" its DNS check weeks ago (status.acme.test never resolves, so it is set directly).
    await ctx.db
      .update(statusPages)
      .set({
        domainStatus: 'verified',
        domainError: null,
        domainVerifiedAt: new Date(now - 41 * DAY),
        domainCheckedAt: new Date(now - 3 * HOUR),
        createdAt: new Date(startOfToday - HISTORY_DAYS * DAY),
      })
      .where(eq(statusPages.id, pageId));
    await pollExternal(ctx, externalBase(sink.url)!);
    const [page] = await ctx.db.select().from(statusPages).where(eq(statusPages.id, pageId));
    if (!page) throw new Error('The Acme status page is gone');
    const comp = (name: string) => page.components.find((c) => c.name === name)?.id;
    const compIds = (...names: string[]) => names.map(comp).filter((id): id is string => Boolean(id));

    // --- maintenance: a drill that went fine, tomorrow's Redis upgrade --------------------------
    const windows = await ctx.db.select().from(maintenanceWindows);
    let drill = windows.find((w) => w.title === 'Database failover drill');
    if (!drill) {
      const drillStart = startOfToday - 9 * DAY + 3 * HOUR;
      const made = await api<Json>('POST', '/maintenance', {
        title: 'Database failover drill',
        description: 'Planned failover of the orders database to its standby, then back.',
        monitorIds: ids('Checkout API health', 'Search API'),
        strategy: 'once',
        startsAt: iso(drillStart),
        endsAt: iso(drillStart + 45 * MINUTE),
      });
      [drill] = await ctx.db
        .update(maintenanceWindows)
        .set({ createdAt: new Date(startOfToday - 12 * DAY + 10 * HOUR) })
        .where(eq(maintenanceWindows.id, String(made.id)))
        .returning();
    }
    const redis = windows.find((w) => w.title === 'Redis 7.2 upgrade');
    if (drill) {
      await api('PUT', `/status-pages/${pageId}/maintenance/${drill.id}`, {
        title: 'Database failover drill',
        description: 'We are testing our database failover. Checkout and search may pause for up to a minute while traffic moves to the standby database.',
        componentIds: compIds('Checkout', 'Search'),
      });
    }
    if (redis) {
      await api('PUT', `/status-pages/${pageId}/maintenance/${redis.id}`, {
        title: 'Session cache upgrade',
        description: 'We are upgrading the cache that keeps you signed in. Signing in may be slow for a few minutes; carts and orders are not affected.',
        componentIds: compIds('Storefront'),
      });
    }
    const links = new Map((await ctx.db.select().from(statusPageMaintenance).where(eq(statusPageMaintenance.statusPageId, pageId))).map((l) => [l.maintenanceId, l]));

    // --- subscribers ---------------------------------------------------------------------------
    const rand = prng(17);
    const { ada, grace } = kit.story.people;
    const teammates = [ada.email ?? 'ada@example.com', grace.email ?? 'grace@example.com'];
    const specs = subscriberSpecs(sink.url, teammates);
    const incidentStart = kit.start - 34 * MINUTE;
    const sameDay = new Map<number, number>();
    const createdAt = (s: SubSpec) => {
      const k = sameDay.get(s.days) ?? 0;
      sameDay.set(s.days, k + 1);
      // Incidents bring new subscribers: today's payments incident and last week's search one (14:05 UTC).
      if (s.days === 0) return incidentStart + (6 + k * 5) * MINUTE + Math.round(rand() * 90_000);
      if (s.days === 5) return startOfToday - 5 * DAY + 14 * HOUR + (20 + k * 9) * MINUTE;
      return startOfToday - s.days * DAY + (s.hour ?? (7 + rand() * 14)) * HOUR;
    };
    const rows = specs.map((s) => {
      const at = createdAt(s);
      const source = s.source ?? 'public';
      const confirms = source === 'public' && (s.type === 'email' || s.type === 'sms');
      const confirmedAt = s.status === 'pending' ? null : confirms ? at + (2 + rand() * 25) * MINUTE : at;
      const unsubscribedAt = s.unsubscribed !== undefined ? startOfToday - s.unsubscribed * DAY + (9 + rand() * 9) * HOUR : null;
      return {
        statusPageId: pageId,
        type: s.type,
        target: s.target,
        componentIds: compIds(...(s.components ?? [])),
        status: s.status ?? 'active',
        token: randomToken(24),
        secret: s.type === 'webhook' ? randomToken(24) : null,
        source,
        internal: Boolean(s.internal),
        locale: s.locale ?? null,
        confirmSentAt: confirms ? new Date(at + 2_000) : null,
        confirmedAt: confirmedAt === null ? null : new Date(Math.min(confirmedAt, now - MINUTE)),
        unsubscribedAt: unsubscribedAt === null ? null : new Date(unsubscribedAt),
        createdAt: new Date(at),
        updatedAt: new Date(Math.min(unsubscribedAt ?? confirmedAt ?? at, now - MINUTE)),
      };
    });
    const inserted = new Set(
      (await ctx.db.insert(statusPageSubscribers).values(rows).onConflictDoNothing().returning({ id: statusPageSubscribers.id })).map((r) => r.id),
    );
    const subs = await ctx.db.select().from(statusPageSubscribers).where(eq(statusPageSubscribers.statusPageId, pageId));
    const specOf = new Map(specs.map((s) => [`${s.type}:${s.target}`, s]));

    // --- notices, in the order they went out -----------------------------------------------------
    interface Notice {
      at: number;
      event: EventInput;
      /** Test messages go to these subscribers only. */
      only?: string[];
    }
    const notices: Notice[] = [];
    const tools = subs.filter((s) => s.source === 'admin' && (s.type === 'webhook' || s.type === 'slack'));
    if (tools.length) {
      notices.push({
        at: startOfToday - 21 * DAY + 15 * HOUR + 42 * MINUTE,
        only: tools.map((s) => s.id),
        event: {
          kind: 'test',
          dedupKey: 'test:demo',
          title: `Test notification from ${page.title}`,
          message: 'This is a test. Real notifications arrive here when incidents and maintenance are posted on the status page.',
        },
      });
    }
    const maintenance = (w: typeof drill, kind: StatusEventKind, at: number, startsAt: Date | null, endsAt: Date | null) => {
      if (!w) return;
      const link = links.get(w.id) ?? null;
      const suffix = kind.replace('maintenance.', '');
      notices.push({
        at,
        event: {
          kind,
          dedupKey: `mw:${w.id}:${startsAt ? startsAt.toISOString() : 'open'}:${suffix}`,
          maintenanceId: w.id,
          title: windowTitle(w, link),
          message: windowDescription(w, link),
          status: kind === 'maintenance.started' ? 'in_progress' : kind === 'maintenance.completed' ? 'completed' : 'scheduled',
          impact: 'maintenance',
          componentIds: windowComponents(page, w, link),
          startsAt,
          endsAt,
          createdAt: new Date(at),
        },
      });
    };
    if (drill?.startsAt && drill.endsAt) {
      const s = drill.startsAt.getTime();
      maintenance(drill, 'maintenance.scheduled', drill.createdAt.getTime() + 2 * MINUTE, drill.startsAt, drill.endsAt);
      maintenance(drill, 'maintenance.reminder', s - HOUR + 4_000, drill.startsAt, drill.endsAt);
      maintenance(drill, 'maintenance.started', s + 6_000, drill.startsAt, drill.endsAt);
      maintenance(drill, 'maintenance.completed', drill.endsAt.getTime() + 9_000, drill.startsAt, drill.endsAt);
    }
    if (redis) {
      const occ = occurrenceOf(redis, new Date(now), 30 * DAY);
      if (occ?.status === 'scheduled') maintenance(redis, 'maintenance.scheduled', now - 20 * HOUR, occ.startsAt, occ.endsAt);
    }
    // Incident updates, the way processStatusEvents turns them into events.
    const updates = await ctx.db
      .select({ u: incidentUpdates, i: incidents })
      .from(incidentUpdates)
      .innerJoin(incidents, eq(incidents.id, incidentUpdates.incidentId))
      .where(and(eq(incidents.statusPageId, pageId), eq(incidents.private, false)))
      .orderBy(asc(incidentUpdates.createdAt), asc(incidentUpdates.id));
    const seen = new Set<string>();
    for (const { u, i } of updates) {
      const first = !seen.has(i.id);
      seen.add(i.id);
      notices.push({
        at: u.createdAt.getTime(),
        event: {
          kind: u.status === 'resolved' ? 'incident.resolved' : first ? 'incident.created' : 'incident.updated',
          dedupKey: `update:${u.id}`,
          incidentId: i.id,
          title: i.publicTitle?.trim() || i.title,
          message: u.message,
          status: u.status,
          impact: i.impact,
          componentIds: i.componentIds,
          createdAt: u.createdAt,
        },
      });
    }
    notices.sort((a, b) => a.at - b.at);

    // --- deliveries: who got each notice, and how it went -----------------------------------------
    const CODE: Record<string, number | null> = { email: null, sms: 201, webhook: 204, slack: 200 };
    const state = new Map(subs.map((s) => [s.id, { failures: 0, lastError: null as string | null, lastNotified: null as number | null, disabled: false }]));
    const deliveries: DeliveryInsert[] = [];
    const listening = (s: SubscriberRow, at: number) =>
      s.status !== 'pending' &&
      s.createdAt.getTime() <= at &&
      (s.confirmedAt?.getTime() ?? Infinity) <= at &&
      (s.unsubscribedAt?.getTime() ?? Infinity) > at &&
      !state.get(s.id)!.disabled;
    for (const n of notices) {
      const event = await recordEvent(ctx, pageId, { createdAt: new Date(n.at), ...n.event });
      if (!event) continue;
      const to = subs.filter((s) => listening(s, n.at) && (n.only ? n.only.includes(s.id) : wants(page, s, event.componentIds)));
      for (const s of to) {
        const st = state.get(s.id)!;
        const failingSince = specOf.get(`${s.type}:${s.target}`)?.failingSince;
        const base = {
          statusPageId: pageId,
          subscriberId: s.id,
          eventId: event.id,
          kind: n.only ? 'test' : 'event',
          channel: s.type,
          target: s.target,
          subject: event.title,
          createdAt: new Date(n.at),
          nextAttemptAt: new Date(n.at),
        };
        if (failingSince !== undefined && n.at >= startOfToday - failingSince * DAY) {
          // Four attempts, 30 s, 2 min and 10 min apart, like the delivery worker.
          const error =
            s.type === 'webhook'
              ? 'HTTP 503 Service Unavailable'
              : `Can't send mail - all recipients were rejected: 550 5.1.1 <${s.target}>: Recipient address rejected: User unknown in virtual mailbox table`;
          deliveries.push({ ...base, status: 'failed', attempts: 4, error, responseCode: s.type === 'webhook' ? 503 : null, nextAttemptAt: new Date(n.at + 12.5 * MINUTE) });
          st.failures++;
          st.lastError = error;
          if (st.failures >= 10) st.disabled = true;
          continue;
        }
        const sentAt = n.at + Math.round(1_500 + rand() * 7_500);
        deliveries.push({ ...base, status: 'sent', attempts: 1, responseCode: CODE[s.type] ?? null, sentAt: new Date(sentAt) });
        st.failures = 0;
        st.lastError = null;
        st.lastNotified = sentAt;
      }
      if (to.length) await ctx.db.update(statusPageEvents).set({ recipients: to.length }).where(eq(statusPageEvents.id, event.id));
    }
    // Double opt-in messages of the people who subscribed on the page.
    for (const s of subs) {
      if (!s.confirmSentAt || !inserted.has(s.id)) continue;
      const t = statusTranslator(s.locale || pageLocale(page), page.strings);
      deliveries.push({
        statusPageId: pageId,
        subscriberId: s.id,
        kind: 'confirm',
        channel: s.type,
        target: s.target,
        subject: `${t('confirm.title')}: ${page.title}`,
        status: 'sent',
        attempts: 1,
        responseCode: CODE[s.type] ?? null,
        createdAt: s.createdAt,
        nextAttemptAt: s.createdAt,
        sentAt: s.confirmSentAt,
      });
    }
    deliveries.sort((a, b) => a.createdAt!.getTime() - b.createdAt!.getTime());
    for (let i = 0; i < deliveries.length; i += 200) await ctx.db.insert(statusPageDeliveries).values(deliveries.slice(i, i + 200));
    for (const s of subs) {
      const st = state.get(s.id)!;
      if (!st.lastNotified && !st.failures) continue;
      await ctx.db
        .update(statusPageSubscribers)
        .set({
          failureCount: st.failures,
          lastError: st.lastError,
          lastNotifiedAt: st.lastNotified ? new Date(st.lastNotified) : null,
          ...(st.disabled ? { status: 'disabled' } : {}),
        })
        .where(eq(statusPageSubscribers.id, s.id));
    }
    // Moves the event cursor past these updates (all recorded above), so nothing is sent twice.
    await processStatusEvents(ctx);

    // --- 90 days of analytics ------------------------------------------------------------------------
    const traffic = prng(29);
    const subscribes = new Map<string, number>();
    const unsubscribes = new Map<string, number>();
    for (const s of subs) {
      if (s.source === 'public') subscribes.set(dayKey(s.createdAt.getTime()), (subscribes.get(dayKey(s.createdAt.getTime())) ?? 0) + 1);
      if (s.unsubscribedAt) unsubscribes.set(dayKey(s.unsubscribedAt.getTime()), (unsubscribes.get(dayKey(s.unsubscribedAt.getTime())) ?? 0) + 1);
    }
    // Extra views on the days customers noticed something: outages, the drill, the incidents.
    const SPIKES: Record<number, { views: number; refs: Record<string, number> }> = {
      61: { views: 180, refs: { 'x.com': 0.1 } },
      44: { views: 90, refs: {} },
      12: { views: 320, refs: { 'x.com': 0.12, 'downdetector.com': 0.08 } },
      9: { views: 70, refs: {} },
      5: { views: 640, refs: { 'x.com': 0.1, 'news.ycombinator.com': 0.14, 'downdetector.com': 0.06 } },
      0: { views: 980, refs: { 'x.com': 0.16, 'downdetector.com': 0.1, 'reddit.com': 0.05 } },
    };
    const stats: Array<typeof statusPageDailyStats.$inferInsert> = [];
    for (let d = HISTORY_DAYS - 1; d >= 0; d--) {
      const t = startOfToday - d * DAY;
      const dow = new Date(t).getUTCDay();
      const share = d === 0 ? (now - startOfToday) / DAY : 1;
      const growth = 0.8 + (0.2 * (HISTORY_DAYS - 1 - d)) / (HISTORY_DAYS - 1);
      const base = (dow === 0 || dow === 6 ? 62 : 138) * growth * (0.85 + traffic() * 0.3) * share;
      const spike = SPIKES[d];
      const views = Math.max(1, Math.round(base + (spike?.views ?? 0) * (0.9 + traffic() * 0.2)));
      const r = (s: number) => Math.round(views * s * (0.8 + traffic() * 0.4));
      const referrers: Record<string, number> = {
        'shop.acme.example': r(0.24),
        'google.com': r(0.09),
        'support.acme.example': r(0.07),
        'slack.com': r(0.02),
      };
      for (const [host, s] of Object.entries(spike?.refs ?? {})) referrers[host] = (referrers[host] ?? 0) + r(s);
      stats.push({
        statusPageId: pageId,
        day: dayKey(t),
        views,
        visitors: Math.round(views * (0.52 + traffic() * 0.12)),
        apiCalls: Math.round((2_650 + traffic() * 500) * share + (spike?.views ?? 0) * 2.5),
        subscribes: subscribes.get(dayKey(t)) ?? 0,
        unsubscribes: unsubscribes.get(dayKey(t)) ?? 0,
        referrers: Object.fromEntries(Object.entries(referrers).filter(([, n]) => n > 0)),
      });
    }
    await ctx.db
      .insert(statusPageDailyStats)
      .values(stats)
      .onConflictDoNothing();

    invalidatePublic(ctx, pageId);
    forgetHosts(ctx);
    const active = subs.filter((s) => s.status === 'active' && !state.get(s.id)?.disabled).length;
    return {
      lines: [
        `Status pages: Acme Status has ${active} subscribers, a delivery history, a Stripe mirror and 90 days`,
        `              of analytics (${kit.baseUrl}/status-pages)`,
      ],
    };
  } catch (err) {
    await sink.close().catch(() => undefined);
    throw err;
  }
};
