// Scheduled dashboard reports (schedules in a time zone, email and channel delivery, the scheduler's
// claim) and graph snapshots (rendering, channel posts and the public 30-day image).
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cronProblem, nextRunAt, runDueReports } from '../src/dashshare/reports';
import { IMAGE_CSP, purgeSnapshots } from '../src/dashshare/snapshots';
import { channels, dashboardReports, dashboardSnapshots } from '../src/db/schema';
import type { Dashboard } from '../src/shared/dashboards';
import type { DashboardReport, GraphSnapshot, ReportDelivery, ReportSchedule } from '../src/shared/dashshare';
import { bootDashshare, until, type DashshareHarness, type Json } from './dashshare-helpers';

let h: DashshareHarness;
let hookServer: http.Server;
/** Bodies the team webhook received. */
const hooks: Json[] = [];
let hook: string;
let deadHook: string;
let dash: Dashboard;

type Snapshot = GraphSnapshot & { fallback: string | null };

beforeAll(async () => {
  h = await bootDashshare();
  hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      hooks.push(JSON.parse(body) as Json);
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  const hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`;
  const rows = await h.opsvorn.ctx.db
    .insert(channels)
    .values([
      { name: 'Team webhook', type: 'webhook', config: { url: hookUrl } },
      { name: 'Dead webhook', type: 'webhook', config: { url: `http://127.0.0.1:${await h.closedPort()}/hook` } },
    ])
    .returning();
  [hook, deadHook] = [rows[0]!.id, rows[1]!.id];
  dash = await h.newDashboard();
}, 60_000);

afterAll(async () => {
  await h?.close();
  await new Promise((resolve) => hookServer?.close(resolve));
});

const schedule = (s: Partial<ReportSchedule>): ReportSchedule => ({ frequency: 'daily', hour: 9, minute: 0, weekday: 1, monthday: 1, cron: '', timezone: 'UTC', ...s });
const base = (extra: Json = {}) => ({
  dashboardId: dash.id,
  name: 'Weekly checkout',
  schedule: { frequency: 'weekly', hour: 8, minute: 30, weekday: 1, timezone: 'Europe/Berlin' },
  range: '7d',
  recipients: ['ops@example.com'],
  ...extra,
});
const createReport = (extra: Json = {}, cookie = h.owner) => h.ok<DashboardReport>('POST', '/dashboards/reports', base(extra), cookie);
const sendNow = (id: string, cookie = h.owner) => h.ok<ReportDelivery>('POST', `/dashboards/reports/${id}/send`, undefined, cookie);

describe('report schedules', () => {
  it('finds the next run in the report time zone, across daylight saving changes', () => {
    const at = (s: Partial<ReportSchedule>, after: string) => nextRunAt(schedule(s), Date.parse(after)).toISOString();
    // Berlin moves to summer time on 2026-03-29, New York on 2026-03-08.
    expect(at({ timezone: 'Europe/Berlin' }, '2026-03-28T08:00:00Z')).toBe('2026-03-29T07:00:00.000Z');
    expect(at({ frequency: 'weekly', weekday: 1, hour: 8, minute: 30, timezone: 'America/New_York' }, '2026-03-06T12:00:00Z')).toBe('2026-03-09T12:30:00.000Z');
    // Short months use their last day.
    expect(at({ frequency: 'monthly', monthday: 31 }, '2026-02-01T00:00:00Z')).toBe('2026-02-28T09:00:00.000Z');
    expect(at({ frequency: 'monthly', monthday: 31 }, '2026-02-28T10:00:00Z')).toBe('2026-03-31T09:00:00.000Z');
    expect(at({ frequency: 'cron', cron: '30 9 * * 1-5', timezone: 'Asia/Tokyo' }, '2026-03-06T12:00:00Z')).toBe('2026-03-09T00:30:00.000Z');
  });

  it('accepts cron schedules that run at most hourly', () => {
    expect(cronProblem('30 9 * * 1-5', 'Asia/Tokyo')).toBeNull();
    expect(cronProblem('*/5 * * * *', 'UTC')).toBe('Reports run at most once an hour: set the minute field to one number (0-59)');
    expect(cronProblem('0 9 * *', 'UTC')).toBe('Use five cron fields: minute hour day-of-month month day-of-week');
    expect(cronProblem('0 25 * * *', 'UTC')).toMatch(/^Invalid cron expression: /);
  });
});

describe('scheduled reports', () => {
  it('validates reports', async () => {
    const err = (extra: Json) => h.errorOf('POST', '/dashboards/reports', base(extra));
    expect(await err({ recipients: [] })).toBe('Add at least one email recipient or notification channel');
    expect(await err({ variables: { region: 'eu' } })).toBe('The dashboard has no variable $region');
    const ghost = randomUUID();
    expect(await err({ channelIds: [ghost] })).toBe(`Unknown notification channel ${ghost}`);
    expect(await err({ channelIds: ['not-a-channel'] })).toContain('Invalid channel id');
    expect(await err({ schedule: { frequency: 'cron', cron: '*/5 * * * *' } })).toContain('Reports run at most once an hour');
    expect(await err({ schedule: { frequency: 'daily', timezone: 'Mars/Olympus' } })).toContain('Unknown time zone');
    expect(await err({ range: '120d' })).toContain('Pick a range of at most 90 days, like 1d or 7d');
    expect(await err({ recipients: ['not-an-email'] })).toContain('Enter valid email addresses');
    expect((await h.call('POST', '/dashboards/reports', h.viewer, base())).statusCode).toBe(403);
    expect((await h.call('POST', '/dashboards/reports', h.owner, base({ dashboardId: randomUUID() }))).statusCode).toBe(404);

    const cron = await createReport({ name: 'Weekdays', schedule: { frequency: 'cron', cron: '30 9 * * 1-5', timezone: 'Asia/Tokyo' } });
    expect(cron.schedule).toEqual({ frequency: 'cron', hour: 9, minute: 0, weekday: 1, monthday: 1, cron: '30 9 * * 1-5', timezone: 'Asia/Tokyo' });
    expect(Date.parse(cron.nextRunAt!)).toBe(nextRunAt(cron.schedule, Date.parse(cron.createdAt)).getTime());
    await h.ok('DELETE', `/dashboards/reports/${cron.id}`);
  });

  it('emails the dashboard with its data and posts a link to the image on channels', async () => {
    const report = await createReport({ recipients: ['Ops@Example.com', 'ops@example.com', 'lead@example.com'], channelIds: [hook] }, h.rita);
    expect(report).toMatchObject({
      name: 'Weekly checkout',
      dashboard: { id: dash.id, title: 'Checkout overview' },
      recipients: ['ops@example.com', 'lead@example.com'],
      channelIds: [hook],
      format: 'auto',
      enabled: true,
      range: '7d',
      deliveries: 0,
      lastStatus: null,
      createdBy: { name: 'Rita' },
    });
    expect(report.schedule).toEqual({ frequency: 'weekly', hour: 8, minute: 30, weekday: 1, monthday: 1, cron: '', timezone: 'Europe/Berlin' });
    expect(Date.parse(report.nextRunAt!)).toBe(nextRunAt(report.schedule, Date.parse(report.createdAt)).getTime());

    h.mails.length = 0;
    hooks.length = 0;
    const d = await sendNow(report.id, h.rita);
    expect(d).toMatchObject({ trigger: 'manual', status: 'ok', renderer: 'svg', emailed: 2, error: null, channels: [{ channelId: hook, name: 'Team webhook', ok: true }] });
    expect(d.attachments).toEqual(['checkout-overview.svg', '01-latency-on-prod.csv', '02-peak-latency.csv', '03-checkout-monitors.csv']);
    expect(d.imageUrl).toMatch(/^http:\/\/opsvorn\.test\/share\/snap\/[0-9a-f-]{36}\.svg$/);

    await until(() => h.mails.length >= 2);
    const mail = h.mailTo('lead@example.com')!;
    expect(mail).toContain('Subject: Weekly checkout: Checkout overview');
    expect(mail).toContain('01-latency-on-prod.csv');
    expect(h.mailTo('ops@example.com')).toBeDefined();

    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toMatchObject({
      event: 'notice',
      title: 'Weekly checkout: Checkout overview',
      url: `http://opsvorn.test/dashboards/${dash.id}`,
      data: { reportId: report.id, dashboardId: dash.id, imageUrl: d.imageUrl, dashboardUrl: `http://opsvorn.test/dashboards/${dash.id}` },
    });

    const img = await h.call('GET', new URL(d.imageUrl!).pathname, null);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toContain('image/svg+xml');
    expect(img.headers['content-security-policy']).toBe(IMAGE_CSP);
    expect(img.body).toContain('<svg');
    expect(img.body).toContain('Checkout overview');

    const deliveries = await h.ok<ReportDelivery[]>('GET', `/dashboards/reports/${report.id}/deliveries`, undefined, h.viewer);
    expect(deliveries.map((x) => [x.id, x.imageUrl])).toEqual([[d.id, d.imageUrl]]);
    expect(await h.ok<DashboardReport>('GET', `/dashboards/reports/${report.id}`, undefined, h.viewer)).toMatchObject({ lastStatus: 'ok', lastError: null, deliveries: 1 });
    const images = await h.ok<GraphSnapshot[]>('GET', `/dashboards/snapshots?source=report&dashboardId=${dash.id}`);
    expect(images.map((s) => s.title)).toContain('Weekly checkout');
    expect((await h.call('POST', `/dashboards/reports/${report.id}/send`, h.viewer)).statusCode).toBe(403);
  });

  it('sends a due report once, even when two schedulers race for it', async () => {
    const r = await createReport({ name: 'Daily digest', schedule: { frequency: 'daily', hour: 6 }, range: '1d', recipients: ['digest@example.com'] });
    await h.opsvorn.ctx.db
      .update(dashboardReports)
      .set({ nextRunAt: new Date(Date.now() - 60_000) })
      .where(eq(dashboardReports.id, r.id));
    const now = Date.now();
    const sent = await Promise.all([runDueReports(h.opsvorn.ctx, now), runDueReports(h.opsvorn.ctx, now)]);
    expect(sent[0] + sent[1]).toBe(1);
    expect(await runDueReports(h.opsvorn.ctx, now)).toBe(0);

    const deliveries = await h.ok<ReportDelivery[]>('GET', `/dashboards/reports/${r.id}/deliveries`);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ trigger: 'schedule', status: 'ok', emailed: 1 });
    const after = await h.ok<DashboardReport>('GET', `/dashboards/reports/${r.id}`);
    expect(after.lastStatus).toBe('ok');
    expect(Date.parse(after.nextRunAt!)).toBe(nextRunAt(after.schedule, now).getTime());
  });

  it('records partial and failed deliveries', async () => {
    const half = await createReport({ name: 'Half', recipients: ['half@example.com'], channelIds: [deadHook] });
    const d = await sendNow(half.id);
    expect(d).toMatchObject({ status: 'partial', emailed: 1, channels: [{ channelId: deadHook, name: 'Dead webhook', ok: false }] });
    expect(d.error).toContain('1 of 1 channels failed: Dead webhook:');

    const nowhere = await createReport({ name: 'Nowhere', recipients: [], channelIds: [deadHook] });
    expect((await sendNow(nowhere.id)).status).toBe('failed');
    expect(await h.ok<DashboardReport>('GET', `/dashboards/reports/${nowhere.id}`)).toMatchObject({ lastStatus: 'failed' });

    // PDFs need the headless browser: without one the report still goes out, with SVG charts.
    const pdf = await createReport({ name: 'As PDF', format: 'pdf', recipients: ['pdf@example.com'] });
    const p = await sendNow(pdf.id);
    expect(p).toMatchObject({ status: 'partial', renderer: 'svg', emailed: 1 });
    expect(p.error).toContain('The browser could not render this report, so charts are drawn as SVG');
    expect(p.attachments[0]).toBe('checkout-overview.svg');
  });

  it('pauses, edits and deletes reports', async () => {
    const r = await createReport({ name: 'Pausable' });
    expect(r.nextRunAt).not.toBeNull();
    const paused = await h.ok<DashboardReport>('PATCH', `/dashboards/reports/${r.id}`, { enabled: false }, h.rita);
    expect(paused).toMatchObject({ enabled: false, nextRunAt: null, name: 'Pausable', range: '7d', recipients: ['ops@example.com'] });
    expect(paused.schedule).toEqual(r.schedule);

    const resumed = await h.ok<DashboardReport>('PATCH', `/dashboards/reports/${r.id}`, { enabled: true, schedule: { frequency: 'monthly', monthday: 31, hour: 7 } });
    expect(resumed.schedule).toEqual({ frequency: 'monthly', hour: 7, minute: 0, weekday: 1, monthday: 31, cron: '', timezone: 'UTC' });
    expect(Date.parse(resumed.nextRunAt!)).toBeGreaterThan(Date.now());
    expect(await h.errorOf('PATCH', `/dashboards/reports/${r.id}`, { recipients: [] })).toBe('Add at least one email recipient or notification channel');
    expect((await h.call('PATCH', `/dashboards/reports/${r.id}`, h.viewer, { enabled: false })).statusCode).toBe(403);

    expect((await h.ok<DashboardReport[]>('GET', `/dashboards/reports?dashboardId=${dash.id}`, undefined, h.viewer)).map((x) => x.id)).toContain(r.id);
    expect((await h.call('DELETE', `/dashboards/reports/${r.id}`, h.viewer)).statusCode).toBe(403);
    expect((await h.call('DELETE', `/dashboards/reports/${r.id}`, h.rita)).statusCode).toBe(204);
    expect((await h.call('GET', `/dashboards/reports/${r.id}`, h.owner)).statusCode).toBe(404);
  });
});

describe('graph snapshots', () => {
  it('posts a widget snapshot to channels with a public 30-day image', async () => {
    hooks.length = 0;
    const s = await h.ok<Snapshot>('POST', `/dashboards/${dash.id}/snapshots`, { widgetId: 'lat', range: '4h', channelIds: [hook], message: 'Latency after the deploy' }, h.rita);
    expect(s).toMatchObject({
      dashboardId: dash.id,
      dashboardTitle: 'Checkout overview',
      widgetId: 'lat',
      title: 'Latency on prod',
      format: 'svg',
      url: `http://opsvorn.test/share/snap/${s.id}.svg`,
      fallback: null,
      createdBy: { name: 'Rita' },
      channels: [{ channelId: hook, name: 'Team webhook', ok: true }],
    });
    expect(s.to - s.from).toBe(4 * 3_600_000);
    expect(Date.parse(s.expiresAt) - Date.parse(s.createdAt)).toBe(30 * 86_400_000);
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toMatchObject({
      title: 'Graph snapshot: Latency on prod',
      text: 'Latency after the deploy',
      url: s.url,
      data: { imageUrl: s.url, snapshotId: s.id, dashboardId: dash.id, widgetId: 'lat', dashboardUrl: `http://opsvorn.test/dashboards/${dash.id}` },
    });

    const img = await h.call('GET', `/share/snap/${s.id}.svg`, null);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toContain('image/svg+xml');
    expect(img.headers['content-security-policy']).toBe(IMAGE_CSP);
    expect(img.headers['x-robots-tag']).toBe('noindex');
    expect(img.body).toContain('Latency on prod');
    expect((await h.call('GET', `/share/snap/${s.id}`, null)).statusCode).toBe(200);
    expect((await h.call('GET', `/share/snap/${s.id}.png`, null)).statusCode).toBe(404);
    expect((await h.call('GET', '/share/snap/not-a-snapshot', null)).statusCode).toBe(404);

    const listed = await h.ok<GraphSnapshot[]>('GET', `/dashboards/snapshots?dashboardId=${dash.id}&source=snapshot`, undefined, h.viewer);
    expect(listed.map((x) => x.id)).toContain(s.id);
  });

  it('draws SVG when the browser cannot render a PNG', async () => {
    const s = await h.ok<Snapshot>('POST', `/dashboards/${dash.id}/snapshots`, { format: 'png' });
    expect(s).toMatchObject({ format: 'svg', widgetId: null, title: 'Checkout overview' });
    expect(s.fallback).toMatch(/^Browser rendering failed \(.+\): drew SVG instead$/);
  });

  it('validates snapshot ranges and access', async () => {
    const url = `/dashboards/${dash.id}/snapshots`;
    const now = Date.now();
    expect(await h.errorOf('POST', url, { from: now - 60_000 })).toBe('Give both from and to');
    expect(await h.errorOf('POST', url, { from: now, to: now - 60_000 })).toBe('The range must end after it starts');
    expect(await h.errorOf('POST', url, { from: now, to: now + 3_600_000 })).toBe('The range cannot end in the future');
    expect(await h.errorOf('POST', url, { from: now - 91 * 86_400_000, to: now })).toBe('A snapshot covers at most 90 days');
    expect((await h.call('POST', url, h.owner, { widgetId: 'nope' })).statusCode).toBe(404);
    expect((await h.call('POST', url, h.viewer, {})).statusCode).toBe(403);
    expect((await h.call('POST', `/dashboards/${randomUUID()}/snapshots`, h.owner, {})).statusCode).toBe(404);
  });

  it('expires snapshots, hides them while public sharing is off and deletes them', async () => {
    const s = await h.ok<Snapshot>('POST', `/dashboards/${dash.id}/snapshots`, { widgetId: 'peak' });
    expect(s.title).toBe('Peak latency');
    const path = `/share/snap/${s.id}.svg`;
    await h.ok('PUT', '/dashboards/sharing-policy', { publicLinks: false });
    try {
      const off = await h.call('GET', path, null);
      expect(off.statusCode).toBe(403);
      expect(off.headers['content-security-policy']).toBe(IMAGE_CSP);
    } finally {
      await h.ok('PUT', '/dashboards/sharing-policy', { publicLinks: true });
    }
    expect((await h.call('GET', path, null)).statusCode).toBe(200);

    await h.opsvorn.ctx.db
      .update(dashboardSnapshots)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(dashboardSnapshots.id, s.id));
    const expired = await h.call('GET', path, null);
    expect(expired.statusCode).toBe(410);
    expect(expired.body).toBe('This snapshot has expired');
    expect(await purgeSnapshots(h.opsvorn.ctx)).toBe(1);
    expect((await h.call('GET', path, null)).statusCode).toBe(404);

    const other = await h.ok<Snapshot>('POST', `/dashboards/${dash.id}/snapshots`, {});
    expect((await h.call('DELETE', `/dashboards/snapshots/${other.id}`, h.viewer)).statusCode).toBe(403);
    expect((await h.call('DELETE', `/dashboards/snapshots/${other.id}`, h.rita)).statusCode).toBe(204);
    expect((await h.call('GET', `/share/snap/${other.id}.svg`, null)).statusCode).toBe(404);
  });
});
