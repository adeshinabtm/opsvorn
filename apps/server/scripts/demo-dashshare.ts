// Demo data for dashboard sharing (dashshare): a month of version history on "Acme Shop overview"
// (including Alan's accidental switch to staging that Grace put back), the links people use to show it
// (a public office TV where viewers pick prod or staging, an embed in the engineering wiki, a
// password-protected board pack and an invite-only link for the support team at example.com, plus a
// revoked incident link) with their view logs, a weekly report to the ops channel with three past
// deliveries (one failed), a graph snapshot of the open alerts sent to the ops channel, and the
// "Black Friday war room", deleted two days ago and waiting to be restored. Each part is seeded on
// its own: a failure is logged and skipped.
//
// `seedSharing` is shared with scripts/dev-dashshare.ts.
import { and, eq } from 'drizzle-orm';
import { visitorId } from '../src/dashshare/links';
import { nextRunAt } from '../src/dashshare/reports';
import { contentHash, detectDeletions } from '../src/dashshare/versions';
import { auditLog, channels, dashboardDeletions, dashboardReportDeliveries, dashboardReports, dashboards, dashboardShareLinks, dashboardShareViews, dashboardVersions } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { ALL_VALUES, buildWidgets, DASHBOARD_PRESETS, flattenWidgets, type Dashboard, type DashboardInput, type DashboardSummary, type Widget } from '../src/shared/dashboards';
import { contentOf, diffDashboards, SHARE_LIMITS, type DashboardReport, type GraphSnapshot, type ReportSchedule, type ShareLinkSecret, type VersionKind } from '../src/shared/dashshare';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';
import type { DemoApi } from './demo-observability';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const OVERVIEW_TITLE = 'Acme Shop overview';
export const BOARD_PASSWORD = 'acme-board-2026';
/** The invite-only link lets in anyone at this domain (the demo's people are all at example.com). */
export const SUPPORT_DOMAIN = 'example.com';
const WAR_ROOM_TITLE = 'Black Friday war room';

export interface Person {
  id: string;
  name: string;
}

export interface SharingSeedInput {
  ctx: Ctx;
  /** Signed in as an admin (Ada in the demo). */
  api: DemoApi;
  people: { ada: Person; grace: Person; alan: Person };
  /** Where the weekly report and the snapshot are posted; null skips both. */
  channelId: string | null;
  log: (message: string) => void;
  now?: number;
}

export interface SharingSeedResult {
  /** Null when there was no dashboard to share (then only the deleted dashboard is seeded). */
  dashboard: { id: string; title: string } | null;
  versions: number;
  /** Live links and embeds. */
  links: Array<{ name: string; kind: string; mode: string; url: string }>;
  officeTvUrl: string | null;
  boardPackUrl: string | null;
  supportUrl: string | null;
  reportId: string | null;
  snapshotUrl: string | null;
  deleted: { id: string; title: string } | null;
}

/** Deterministic pseudo-random numbers (mulberry32), so every demo has the same view log. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// ------------------------------------------------------------------ version history

const clone = (d: DashboardInput): DashboardInput => structuredClone(contentOf(d));
const mapWidgets = (d: DashboardInput, fn: (w: Widget) => Widget | null): DashboardInput => ({
  ...d,
  widgets: d.widgets.map(fn).filter((w): w is Widget => w !== null),
});
const without = (d: DashboardInput, ...titles: string[]) => mapWidgets(d, (w) => (titles.includes(w.title) ? null : w));
const retitle = (d: DashboardInput, from: string, to: string) => mapWidgets(d, (w) => (w.title === from ? { ...w, title: to } : w));
const widen = (d: DashboardInput, title: string, w: number) => mapWidgets(d, (x) => (x.title === title ? ({ ...x, layout: { ...x.layout, w } } as Widget) : x));
const defaults = (d: DashboardInput, env: string, range: string): DashboardInput => ({
  ...d,
  defaultRange: range,
  variables: d.variables.map((v) => (v.name === 'env' ? { ...v, default: env } : v)),
});

interface State {
  content: DashboardInput;
  author: Person;
  at: number;
}

/** Replaces the history of a dashboard with `states` (oldest first), skipping states that change nothing. */
async function writeHistory(ctx: Ctx, dashboardId: string, states: State[]): Promise<number> {
  return ctx.mutex.run(`dashshare:versions:${dashboardId}`, async () => {
    await ctx.db.delete(dashboardVersions).where(eq(dashboardVersions.dashboardId, dashboardId));
    let prev: DashboardInput | null = null;
    let version = 0;
    for (const s of states) {
      const content = contentOf(s.content);
      const hash = contentHash(content);
      if (prev && contentHash(prev) === hash) continue;
      version++;
      const kind: VersionKind = prev ? 'edit' : 'created';
      await ctx.db.insert(dashboardVersions).values({
        dashboardId,
        version,
        kind,
        content,
        hash,
        authorId: s.author.id,
        authorName: s.author.name,
        summary: prev ? diffDashboards(prev, content).summary : 'Created',
        widgetCount: flattenWidgets(content.widgets).length,
        savedAt: new Date(s.at),
      });
      prev = content;
    }
    return version;
  });
}

/**
 * A month of edits that end in the dashboard as it is (built backwards from it): Ada creates "Shop
 * overview", adds the paging widgets and renames it; Grace adds the payments error rate; Alan adds
 * failed orders by reason but also saves the dashboard while looking at staging over the last hour;
 * Grace puts prod and 4 hours back; Ada adds the error log stream today.
 */
function overviewHistory(current: Dashboard, p: SharingSeedInput['people'], now: number): State[] {
  const v6 = clone(current);
  const v5 = retitle(without(v6, 'Errors'), 'order-worker heap', 'JVM heap');
  const v4 = defaults(v5, 'staging', '1h');
  const v3 = widen(without(v5, 'Failed orders by reason'), 'Error rate by service', 12);
  const v2 = widen(without(v3, 'Payments error rate'), 'Failed orders', 4);
  const v1 = { ...without(v2, 'Monitors', 'Payments availability', 'Open alerts'), title: 'Shop overview', tags: ['prod'] };
  return [
    { content: v1, author: p.ada, at: now - 30 * DAY - 3 * HOUR },
    { content: v2, author: p.ada, at: now - 29 * DAY - 5 * HOUR },
    { content: v3, author: p.grace, at: now - 20 * DAY + 2 * HOUR },
    { content: v4, author: p.alan, at: now - 12 * DAY - 7 * HOUR },
    { content: v5, author: p.grace, at: now - 5 * DAY + HOUR },
    // Exactly the dashboard's updatedAt: the history sync sees it as current.
    { content: v6, author: p.ada, at: new Date(current.updatedAt).getTime() },
  ];
}

// ------------------------------------------------------------------ links and views

interface ViewEntry {
  at: number;
  ip: string;
  agent: string;
  email?: string;
}

async function writeViews(ctx: Ctx, linkId: string, entries: ViewEntry[], now: number): Promise<void> {
  const rows = entries
    .filter((e) => e.at < now)
    .sort((a, b) => a.at - b.at)
    .map((e) => ({ linkId, at: new Date(e.at), visitor: visitorId(ctx, e.ip), agent: e.agent, email: e.email ?? null }));
  if (rows.length) await ctx.db.insert(dashboardShareViews).values(rows);
  await ctx.db
    .update(dashboardShareLinks)
    .set({ viewCount: rows.length, lastViewedAt: rows.at(-1)?.at ?? null })
    .where(eq(dashboardShareLinks.id, linkId));
}

/** `count` views spread over [from, to), during office hours (UTC), from `visitors`. */
function spread(rand: () => number, count: number, from: number, to: number, visitors: Array<Omit<ViewEntry, 'at'>>): ViewEntry[] {
  const out: ViewEntry[] = [];
  for (let i = 0; i < count; i++) {
    const day = Math.floor((from + rand() * (to - from)) / DAY) * DAY;
    const at = Math.min(Math.max(day + 8 * HOUR + Math.floor(rand() * 10 * HOUR), from), to - MINUTE);
    out.push({ at, ...visitors[Math.floor(rand() * visitors.length)]! });
  }
  return out;
}

async function backdateLink(ctx: Ctx, id: string, createdAt: number, by: Person, extra: Partial<typeof dashboardShareLinks.$inferInsert> = {}): Promise<void> {
  await ctx.db
    .update(dashboardShareLinks)
    .set({ createdAt: new Date(createdAt), updatedAt: new Date(createdAt), createdById: by.id, ...extra })
    .where(eq(dashboardShareLinks.id, id));
}

const variableRules = (d: Dashboard, rules: Array<{ name: string; mode: 'locked' | 'allowed'; values: string[] }>) =>
  rules.filter((r) => d.variables.some((v) => v.name === r.name));

// ------------------------------------------------------------------ the deleted dashboard

function warRoom(): DashboardInput {
  return {
    title: WAR_ROOM_TITLE,
    description: 'Orders, checkout latency and payment errors for the Black Friday weekend.',
    tags: ['event', 'prod'],
    defaultRange: '12h',
    variables: [],
    widgets: buildWidgets([
      {
        type: 'note',
        title: '',
        layout: [0, 0, 4, 4],
        options: {
          color: 'yellow',
          text: '### Black Friday\nCode freeze from Thursday 18:00 until Monday.\n\n- Bridge: **#bf-war-room**\n- Payment errors above 2%: page Payments primary',
        },
      },
      {
        type: 'query_value',
        title: 'Orders',
        layout: [4, 0, 4, 4],
        options: { queries: [{ name: 'a', source: 'metrics', query: 'sum:acme.orders.created{env:prod}.as_count()' }], reducer: 'sum', precision: 0, sparkline: true },
      },
      {
        type: 'query_value',
        title: 'Revenue',
        layout: [8, 0, 4, 4],
        options: { queries: [{ name: 'a', source: 'metrics', query: 'sum:acme.orders.revenue{env:prod}.as_count()' }], reducer: 'sum', unit: 'USD', precision: 0, sparkline: true },
      },
      {
        type: 'timeseries',
        title: 'Checkout p95',
        layout: [0, 4, 6, 6],
        options: { queries: [{ name: 'a', source: 'spans', query: 'service:checkout env:prod', measure: { agg: 'p95', field: '@duration' }, entryOnly: true }], unit: 'millisecond' },
      },
      {
        type: 'timeseries',
        title: 'Payment errors',
        layout: [6, 4, 6, 6],
        options: { queries: [{ name: 'a', source: 'spans', query: 'service:payments env:prod status:error', measure: { agg: 'count' }, entryOnly: true }], display: 'bars' },
      },
    ] as Parameters<typeof buildWidgets>[0]),
  };
}

// ------------------------------------------------------------------ seed

type Rand = () => number;

/** Runs one part of the seed: a failure is logged and skipped, so the demo always starts. */
async function attempt<T>(log: (message: string) => void, what: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    log(`Sharing demo: could not ${what}: ${errorMessage(err)}`);
    return null;
  }
}

/** The dashboard everyone shares; a preset stands in when the overview is missing. */
async function sharedDashboard(input: SharingSeedInput): Promise<Dashboard> {
  const { dashboards: list } = await input.api<{ dashboards: DashboardSummary[] }>('GET', '/dashboards?limit=1000');
  const found = list.find((x) => x.title === OVERVIEW_TITLE);
  if (found) return input.api<Dashboard>('GET', `/dashboards/${found.id}`);
  const preset = DASHBOARD_PRESETS.find((x) => x.id === 'apm') ?? DASHBOARD_PRESETS[0]!;
  input.log(`Sharing demo: "${OVERVIEW_TITLE}" is missing, so the ${preset.title} dashboard is shared instead`);
  return input.api<Dashboard>('POST', '/dashboards', preset.build());
}

async function seedLinks(input: SharingSeedInput, d: Dashboard, now: number, rand: Rand, result: SharingSeedResult): Promise<void> {
  const { ctx, api, people: p, log } = input;
  const create = (body: Record<string, unknown>) => api<ShareLinkSecret>('POST', `/dashboards/${d.id}/share-links`, body);
  const iso = (ms: number) => new Date(ms).toISOString();
  const live = (s: ShareLinkSecret) => result.links.push({ name: s.link.name, kind: s.link.kind, mode: s.link.mode, url: s.url });

  // The TV in the office: anyone with the link, prod by default with staging one click away.
  await attempt(log, 'create the office TV link', async () => {
    const tv = await create({
      kind: 'link',
      name: 'Office TV',
      mode: 'public',
      options: {
        range: { mode: 'selectable', value: '4h', maxSpan: '7d', maxLookback: '30d' },
        variables: variableRules(d, [
          { name: 'env', mode: 'allowed', values: ['prod', 'staging'] },
          { name: 'service', mode: 'allowed', values: [ALL_VALUES, 'web-frontend', 'checkout', 'payments', 'search', 'order-worker'] },
        ]),
        refreshSec: 60,
        theme: 'dark',
      },
    });
    const created = now - 26 * DAY - 4 * HOUR;
    await backdateLink(ctx, tv.link.id, created, p.grace);
    const views: ViewEntry[] = [];
    for (let day = Math.floor(created / DAY) + 1; day * DAY < now; day++) {
      // The TV loads the page every weekday morning.
      const weekday = new Date(day * DAY).getUTCDay();
      if (weekday !== 0 && weekday !== 6) views.push({ at: day * DAY + 7 * HOUR + 50 * MINUTE + Math.floor(rand() * 15 * MINUTE), ip: '10.20.4.17', agent: 'Chrome on Linux' });
    }
    views.push(
      ...spread(rand, 9, created + HOUR, now, [
        { ip: '10.20.1.31', agent: 'Chrome on macOS' },
        { ip: '10.20.1.48', agent: 'Safari on iOS' },
        { ip: '10.20.2.12', agent: 'Firefox on Windows' },
        { ip: '10.20.2.77', agent: 'Edge on Windows' },
      ]),
    );
    await writeViews(ctx, tv.link.id, views, now);
    live(tv);
    result.officeTvUrl = tv.url;
  });

  await attempt(log, 'create the wiki embed', async () => {
    const wiki = await create({
      kind: 'embed',
      name: 'Engineering wiki',
      mode: 'public',
      options: { theme: 'light', allowedOrigins: ['https://wiki.acme.test'], refreshSec: 300 },
    });
    const created = now - 18 * DAY - 6 * HOUR;
    await backdateLink(ctx, wiki.link.id, created, p.ada);
    const engineers = Array.from({ length: 8 }, (_, i) => ({
      ip: `10.30.${i}.${20 + i * 7}`,
      agent: ['Chrome on macOS', 'Chrome on Windows', 'Safari on macOS', 'Firefox on Linux', 'Edge on Windows'][i % 5]!,
    }));
    await writeViews(ctx, wiki.link.id, spread(rand, 25, created + HOUR, now, engineers), now);
    live(wiki);
  });

  await attempt(log, 'create the board pack link', async () => {
    const board = await create({
      kind: 'link',
      name: 'Board pack',
      mode: 'password',
      password: BOARD_PASSWORD,
      options: {
        range: { mode: 'locked', value: '7d', maxSpan: '7d', maxLookback: '30d' },
        variables: variableRules(d, [{ name: 'env', mode: 'locked', values: ['prod'] }]),
        theme: 'light',
        title: 'Acme Shop: the week in numbers',
      },
      expiresAt: iso(now + 30 * DAY),
    });
    const created = now - 3 * DAY - 2 * HOUR;
    await backdateLink(ctx, board.link.id, created, p.ada);
    const directors = [
      { ip: '192.0.2.44', agent: 'Safari on iOS' },
      { ip: '198.51.100.7', agent: 'Chrome on macOS' },
    ];
    await writeViews(ctx, board.link.id, spread(rand, 4, created + HOUR, now, directors), now);
    live(board);
    result.boardPackUrl = board.url;
  });

  // Support has no Opsvorn seats: anyone with an Acme address signs in with a code sent by email.
  await attempt(log, 'create the support team link', async () => {
    const support = await create({
      kind: 'link',
      name: 'Support team',
      mode: 'invite',
      invitees: [`@${SUPPORT_DOMAIN}`],
      options: {
        range: { mode: 'selectable', value: '1d', maxSpan: '7d', maxLookback: '14d' },
        variables: variableRules(d, [{ name: 'env', mode: 'locked', values: ['prod'] }]),
        hiddenKinds: ['log_stream', 'note'],
      },
      expiresAt: iso(now + 60 * DAY),
    });
    const created = now - 6 * DAY - 3 * HOUR;
    await backdateLink(ctx, support.link.id, created, p.alan);
    await writeViews(
      ctx,
      support.link.id,
      [
        { at: now - 5 * DAY - 2 * HOUR, ip: '10.40.0.21', agent: 'Chrome on Windows', email: `sam.okafor@${SUPPORT_DOMAIN}` },
        { at: now - 4 * DAY + 5 * HOUR, ip: '10.40.0.35', agent: 'Edge on Windows', email: `priya.nair@${SUPPORT_DOMAIN}` },
        { at: now - 26 * HOUR, ip: '10.40.0.21', agent: 'Chrome on Windows', email: `sam.okafor@${SUPPORT_DOMAIN}` },
      ],
      now,
    );
    live(support);
    result.supportUrl = support.url;
  });

  // Shared with Stripe's support team during the last incident review, revoked once it was done.
  await attempt(log, 'create the revoked incident link', async () => {
    const review = await create({
      kind: 'link',
      name: 'Stripe incident review',
      mode: 'public',
      options: { range: { mode: 'locked', value: '12h', maxSpan: '7d', maxLookback: '30d' } },
    });
    await api('POST', `/dashboards/share-links/${review.link.id}/revoke`);
    const created = now - 10 * DAY - 5 * HOUR;
    const revoked = now - 4 * DAY + 3 * HOUR;
    await backdateLink(ctx, review.link.id, created, p.grace, { revokedAt: new Date(revoked), updatedAt: new Date(revoked) });
    const visitors = [
      { ip: '198.51.100.120', agent: 'Chrome on macOS' },
      { ip: '198.51.100.121', agent: 'Chrome on macOS' },
      { ip: '198.51.100.140', agent: 'Firefox on macOS' },
      { ip: '10.20.1.31', agent: 'Chrome on macOS' },
      { ip: '10.20.2.12', agent: 'Firefox on Windows' },
    ];
    await writeViews(ctx, review.link.id, spread(rand, 7, created + HOUR, revoked, visitors), now);
  });
}

/** The weekly report to the ops channel and its last three deliveries (the middle one failed). */
async function seedReport(input: SharingSeedInput, d: Dashboard, channelId: string, now: number): Promise<string> {
  const { ctx, api, people: p } = input;
  const schedule: ReportSchedule = { frequency: 'weekly', hour: 9, minute: 0, weekday: 1, monthday: 1, cron: '', timezone: 'Europe/London' };
  // The demo has no SMTP server, so the report goes to the channel only.
  const report = await api<DashboardReport>('POST', '/dashboards/reports', {
    dashboardId: d.id,
    name: 'Weekly shop review',
    schedule,
    range: '7d',
    variables: Object.fromEntries(d.variables.map((v) => [v.name, v.name === 'env' ? 'prod' : v.default])),
    recipients: [],
    channelIds: [channelId],
    format: 'auto',
    enabled: true,
  });
  const [channel] = await ctx.db.select({ name: channels.name }).from(channels).where(eq(channels.id, channelId));
  const name = channel?.name ?? 'Ops channel';
  const runs = [21, 14, 7].map((k) => nextRunAt(schedule, now - k * DAY).getTime());
  const created = runs[0]! - 3 * DAY + 6 * HOUR;
  await ctx.db.update(dashboardReports).set({ createdAt: new Date(created), updatedAt: new Date(created), createdById: p.grace.id }).where(eq(dashboardReports.id, report.id));
  const failure = 'HTTP 502 Bad Gateway';
  const deliveries = [
    { at: runs[0]!, ok: true, durationMs: 1_840 },
    { at: runs[1]!, ok: false, durationMs: 10_420 },
    { at: runs[2]!, ok: true, durationMs: 1_615 },
  ];
  await ctx.db.insert(dashboardReportDeliveries).values(
    deliveries.map((x) => ({
      reportId: report.id,
      at: new Date(x.at + 4_000),
      trigger: 'schedule',
      status: x.ok ? 'ok' : 'failed',
      renderer: 'svg',
      emailed: 0,
      channels: [{ channelId, name, ok: x.ok, ...(x.ok ? {} : { error: failure }) }],
      attachments: [],
      error: x.ok ? null : `1 of 1 channels failed: ${name}: ${failure}`,
      durationMs: x.durationMs,
      snapshotId: null,
    })),
  );
  await ctx.db
    .update(dashboardReports)
    .set({ lastRunAt: new Date(runs[2]! + 4_000), lastStatus: 'ok', lastError: null })
    .where(eq(dashboardReports.id, report.id));
  return report.id;
}

/** A graph snapshot of the open alerts, posted to the ops channel while Stripe is failing. */
async function seedSnapshot(input: SharingSeedInput, d: Dashboard, channelId: string): Promise<string> {
  const widgets = flattenWidgets(d.widgets);
  const target = widgets.find((w) => w.title === 'Open alerts') ?? widgets.find((w) => w.title === 'Monitors') ?? null;
  const snap = await input.api<GraphSnapshot>('POST', `/dashboards/${d.id}/snapshots`, {
    widgetId: target?.id ?? null,
    range: '4h',
    format: 'svg',
    theme: 'dark',
    channelIds: [channelId],
    message: 'Stripe is timing out: checkout and payments are paging. This is what is open right now.',
  });
  return snap.url;
}

/** The "Black Friday war room": built by Grace six weeks ago, deleted by Alan two days ago, restorable for 28 more days. */
async function seedDeleted(input: SharingSeedInput, now: number): Promise<{ id: string; title: string }> {
  const { ctx, api, people: p } = input;
  const built = now - 45 * DAY - 2 * HOUR;
  const war = await api<Dashboard>('POST', '/dashboards', warRoom());
  await writeHistory(ctx, war.id, [
    { content: without(war, 'Payment errors'), author: p.grace, at: built },
    { content: war, author: p.grace, at: now - 44 * DAY + 3 * HOUR },
  ]);
  await api('DELETE', `/dashboards/${war.id}`);
  await detectDeletions(ctx);
  const deletedAt = now - 2 * DAY - 4 * HOUR;
  await ctx.db
    .update(dashboardDeletions)
    .set({ deletedAt: new Date(deletedAt), deletedById: p.alan.id, deletedByName: p.alan.name, purgeAt: new Date(deletedAt + SHARE_LIMITS.deletedDays * DAY) })
    .where(eq(dashboardDeletions.dashboardId, war.id));
  // The audit log tells the same story: Grace built it, Alan cleaned it up.
  const entry = (action: string) => and(eq(auditLog.entityType, 'dashboard'), eq(auditLog.entityId, war.id), eq(auditLog.action, action));
  await ctx.db.update(auditLog).set({ userId: p.grace.id, createdAt: new Date(built) }).where(entry('create'));
  await ctx.db.update(auditLog).set({ userId: p.alan.id, createdAt: new Date(deletedAt) }).where(entry('delete'));
  await ctx.db.update(dashboards).set({ createdAt: new Date(built) }).where(eq(dashboards.id, war.id));
  return { id: war.id, title: war.title };
}

export async function seedSharing(input: SharingSeedInput): Promise<SharingSeedResult> {
  const { ctx, people: p, channelId, log } = input;
  const now = input.now ?? Date.now();
  const rand = random(20_261_211);
  const result: SharingSeedResult = { dashboard: null, versions: 0, links: [], officeTvUrl: null, boardPackUrl: null, supportUrl: null, reportId: null, snapshotUrl: null, deleted: null };

  const d = await attempt(log, 'find the dashboard to share', () => sharedDashboard(input));
  if (d) {
    result.dashboard = { id: d.id, title: d.title };
    await attempt(log, 'write the version history', async () => {
      const states = overviewHistory(d, p, now);
      result.versions = await writeHistory(ctx, d.id, states);
      await ctx.db.update(dashboards).set({ createdAt: new Date(states[0]!.at) }).where(eq(dashboards.id, d.id));
    });
    await seedLinks(input, d, now, rand, result);
    if (channelId) {
      result.reportId = await attempt(log, 'schedule the weekly report', () => seedReport(input, d, channelId, now));
      result.snapshotUrl = await attempt(log, 'send the graph snapshot', () => seedSnapshot(input, d, channelId));
    }
  }
  result.deleted = await attempt(log, 'delete the war room dashboard', () => seedDeleted(input, now));
  return result;
}

/** Banner lines for the demo and the dev script (printed with two spaces of indent). */
export function sharingLines(result: SharingSeedResult, baseUrl: string): string[] {
  if (!result.dashboard) return [];
  const pad = ' '.repeat(14);
  const parts = [`${result.versions} versions`, `${result.links.length} live links and embeds`];
  if (result.reportId) parts.push('a weekly report');
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  const lines = [`Sharing:      ${baseUrl}/dashboard-sharing`, `${pad}"${result.dashboard.title}" has ${list}.`];
  if (result.deleted) lines.push(`${pad}"${result.deleted.title}" was deleted and is waiting to be restored.`);
  if (result.officeTvUrl) lines.push(`${pad}Office TV (public): ${result.officeTvUrl}`);
  if (result.boardPackUrl) lines.push(`${pad}Board pack (password ${BOARD_PASSWORD}): ${result.boardPackUrl}`);
  return lines;
}

export const seed: DemoSeed = async (kit: DemoKit): Promise<DemoPillar> => {
  const { ada, grace, alan } = kit.story.people;
  const person = (u: { id: string; name?: string }, fallback: string): Person => ({ id: u.id, name: u.name ?? fallback });
  const result = await seedSharing({
    ctx: kit.ctx,
    api: kit.api,
    people: { ada: person(ada, 'Ada Lovelace'), grace: person(grace, 'Grace Hopper'), alan: person(alan, 'Alan Turing') },
    channelId: kit.story.opsChannelId || null,
    log: kit.log,
  });
  return { lines: sharingLines(result, kit.baseUrl) };
};
