// The mobile query and management API end to end: applications and their client tokens, release
// health (overview, issues, vitals, releases), monitors that page through escalation policies, the
// unified error inbox export, crash-free gauges, retention, and symbol uploads with re-symbolication.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  MobileApp,
  MobileAppsResponse,
  MobileCrash,
  MobileIssue,
  MobileIssueDetail,
  MobileMonitor,
  MobileMonitorEvaluation,
  MobileOverview,
  MobileReleaseCompare,
  MobileReleases,
  MobileVitals,
  SymbolFile,
  SymbolUploadResult,
} from '../src/shared/mobile';
import { listMobileCrashEvents, listMobileCrashGroups, mobileCrashFree } from '../src/telemetry/mobile/export';
import { evaluateMobileMonitorById, runMobileMonitors } from '../src/telemetry/mobile/monitors';
import { buildMultipart } from '../src/telemetry/mobile/multipart';
import { emitCrashFreeGauges, pruneMobile } from '../src/telemetry/mobile/runtime';
import { rows } from '../src/telemetry/rum/sqlutil';
import { ACME_UUID, acmeDsym, androidCrash, appleCrash, bootMobile, ddSession, IPHONE, issuesOf, type Json, latestCrash, type MobileHarness, PIXEL, R8_MAPPING } from './mobile-helpers';

const MIN = 60_000;
const DAY = 86_400_000;
const UNKNOWN_ID = '00000000-0000-4000-8000-0000000000ff';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const acmeCrash = () => appleCrash({ uuid: ACME_UUID, offsets: [0x4004, 0x5009] });

describe('applications and access control', () => {
  let h: MobileHarness;
  beforeAll(async () => {
    h = await bootMobile();
  });
  afterAll(() => h.close());

  it('creates an app with a client token and lists it with the SDK endpoints', async () => {
    const res = await h.apiRaw('POST', '/mobile/apps', { name: 'Acme Shop iOS', service: 'acme-ios', platform: 'ios', env: 'prod', bundleId: 'com.acme.shop' });
    expect(res.statusCode).toBe(201);
    const app = res.json<MobileApp>();
    expect(app).toMatchObject({ name: 'Acme Shop iOS', service: 'acme-ios', platform: 'ios', env: 'prod', bundleId: 'com.acme.shop', ddApplicationIds: [], requireToken: false, serviceId: null });
    expect(app.clientToken).toMatch(/^vrc_/);

    const list = await h.api<MobileAppsResponse>('GET', '/mobile/apps');
    expect(list.apps.map((a) => a.id)).toEqual([app.id]);
    expect(list.baseUrl).toBe('http://opsvorn.test');
    expect(list.symbolMaxBytes).toBeGreaterThan(0);
    expect(list.endpoints).toEqual({
      rum: 'http://opsvorn.test/api/v2/rum',
      logs: 'http://opsvorn.test/api/v2/rum/logs',
      traces: 'http://opsvorn.test/api/v2/rum/spans',
      symbolIntake: 'http://opsvorn.test',
      symbols: 'http://opsvorn.test/api/v1/mobile/symbols',
    });
    expect((await h.api<MobileApp>('GET', `/mobile/apps/${app.id}`)).name).toBe('Acme Shop iOS');
    expect((await h.apiRaw('GET', `/mobile/apps/${UNKNOWN_ID}`)).statusCode).toBe(404);
  });

  it('updates only the fields a patch names', async () => {
    const app = await h.createApp({ name: 'Acme Shop Android', service: 'acme-android', platform: 'android' });
    const updated = await h.api<MobileApp>('PATCH', `/mobile/apps/${app.id}`, { env: 'staging' });
    expect(updated).toMatchObject({ id: app.id, name: 'Acme Shop Android', service: 'acme-android', platform: 'android', env: 'staging', clientToken: app.clientToken });
  });

  it('rotates the client token: the old one stops working at once', async () => {
    const app = await h.createApp({ name: 'Rotating', service: 'rotating', platform: 'ios' });
    const s = ddSession({ ...IPHONE, service: 'rotating' });
    const now = Date.now();
    expect((await h.rum(app.clientToken, [s.view(now - 3000)])).statusCode).toBe(202);
    const rotated = await h.api<MobileApp>('POST', `/mobile/apps/${app.id}/rotate-token`);
    expect(rotated.clientToken).toMatch(/^vrc_/);
    expect(rotated.clientToken).not.toBe(app.clientToken);
    const old = await h.rum(app.clientToken, [s.tap(now - 2000, 'Buy')]);
    expect(old.statusCode).toBe(401);
    expect(old.json().error).toMatch(/Invalid or revoked client token/);
    expect((await h.rum(rotated.clientToken, [s.tap(now - 1000, 'Buy')])).statusCode).toBe(202);
  });

  it('refuses a Datadog application id that belongs to another app', async () => {
    await h.createApp({ name: 'First', service: 'first', platform: 'ios', ddApplicationIds: ['dd-app-1'] });
    const dup = await h.apiRaw('POST', '/mobile/apps', { name: 'Second', service: 'second', platform: 'ios', ddApplicationIds: ['DD-APP-1'] });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toMatch(/already belongs to another app/);
  });

  it('lets viewers read, responders manage and only admins delete', async () => {
    const viewer = await h.addUser('Vera', 'viewer');
    const responder = await h.addUser('Rory', 'responder');
    expect((await h.apiRaw('GET', '/mobile/apps', undefined, '')).statusCode).toBe(401);
    expect((await h.apiRaw('GET', '/mobile/apps', undefined, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('POST', '/mobile/apps', { name: 'Nope', service: 'nope', platform: 'ios' }, viewer.cookie)).statusCode).toBe(403);
    const created = await h.apiRaw('POST', '/mobile/apps', { name: 'Responder app', service: 'responder-app', platform: 'flutter' }, responder.cookie);
    expect(created.statusCode).toBe(201);
    const id = created.json<MobileApp>().id;
    expect((await h.apiRaw('DELETE', `/mobile/apps/${id}`, undefined, responder.cookie)).statusCode).toBe(403);
    expect(await h.api('DELETE', `/mobile/apps/${id}`)).toEqual({ ok: true });
    expect((await h.apiRaw('GET', `/mobile/apps/${id}`)).statusCode).toBe(404);
  });
});

describe('release health, monitors, export and retention', () => {
  let h: MobileHarness;
  let app: MobileApp;
  let issueId: string;
  let serviceId: string;
  let pagingMonitorId: string;
  let issueMonitorId: string;
  const now = Date.now();
  const sessions: Array<ReturnType<typeof ddSession>> = [];

  // Eight sessions in the last 40 minutes: four on 4.11.0 (cold starts 600-900 ms), four on 4.12.0
  // (1000-1300 ms), two of which crash in AcmeShop (no dSYM uploaded).
  beforeAll(async () => {
    h = await bootMobile();
    app = await h.createApp({ name: 'Acme Shop iOS', service: 'acme-ios', platform: 'ios', env: 'prod' });
    for (let i = 0; i < 8; i++) {
      const version = i < 4 ? '4.11.0' : '4.12.0';
      const s = ddSession({ ...IPHONE, service: 'acme-ios', env: 'prod', version, build: version.replace(/\./g, ''), userId: `u${i}` });
      sessions.push(s);
      const start = now - (40 - i) * MIN;
      const events = [s.appStart(start, 600 + 100 * i), s.view(start + 1000)];
      if (i >= 6) events.push(s.crash(start + 2000, acmeCrash()));
      const res = await h.rum(app.clientToken, events);
      if (res.statusCode !== 202) throw new Error(`seed failed: ${res.statusCode} ${res.body}`);
    }
  });
  afterAll(() => h.close());

  it('summarizes crash-free sessions, versions, top issues and symbolication', async () => {
    const o = await h.api<MobileOverview>('GET', `/mobile/apps/${app.id}/overview`);
    expect(o.app.id).toBe(app.id);
    expect(o.stats).toMatchObject({ sessions: 8, crashedSessions: 2, crashFreeSessions: 75, users: 8, crashedUsers: 2, crashFreeUsers: 75 });
    // Equal shares: look the versions up rather than relying on their order.
    expect(o.versions.find((v) => v.version === '4.12.0')).toMatchObject({ sessions: 4, share: 50, crashFreeSessions: 50, health: 'insufficient' });
    expect(o.versions.find((v) => v.version === '4.11.0')).toMatchObject({ sessions: 4, share: 50, crashFreeSessions: 100, health: 'insufficient' });
    expect(o.symbolication.missing).toBe(2);
    expect(o.topIssues).toHaveLength(1);
    expect(o.topIssues[0]).toMatchObject({ kind: 'crash', status: 'open', rangeCount: 2 });
  });

  it('groups both crashes into one issue', async () => {
    const issues = await issuesOf(h, app.id);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ kind: 'crash', status: 'open', count: 2, users: 2, sessions: 2, firstVersion: '4.12.0', lastVersion: '4.12.0', symbolication: 'missing', rangeCount: 2 });
    issueId = issues[0]!.id;
  });

  it('breaks vitals down by version and by device', async () => {
    const v = await h.api<MobileVitals>('GET', `/mobile/apps/${app.id}/vitals?by=version`);
    expect(v.by).toBe('version');
    expect(v.rows.map((r) => r.key)).toEqual(['4.12.0', '4.11.0']);
    expect(v.rows[0]).toMatchObject({ sessions: 4, views: 4, coldStartP50: 1150, coldStartP90: 1270, crashFreeSessions: 50 });
    expect(v.rows[1]).toMatchObject({ sessions: 4, views: 4, coldStartP50: 750, coldStartP90: 870, crashFreeSessions: 100 });
    expect(v.summary).toMatchObject({ coldStartP50: 950, coldStartP90: 1230, crashFreeSessions: 75 });
    // Every view: 1 frozen frame in 20 s, 150 MB, 59.5 fps, 12.5 CPU ticks/s.
    for (const row of [v.summary, ...v.rows]) expect(row).toMatchObject({ frozenFramesPerHour: 180, memoryAvgMb: 150, refreshRateAvg: 59.5, cpuTicksPerSec: 12.5 });

    const byDevice = await h.api<MobileVitals>('GET', `/mobile/apps/${app.id}/vitals?by=device`);
    expect(byDevice.rows).toEqual([expect.objectContaining({ key: 'iPhone15,2', sessions: 8 })]);
  });

  it('tracks releases and compares two of them', async () => {
    const { releases } = await h.api<MobileReleases>('GET', `/mobile/apps/${app.id}/releases`);
    expect(releases.map((r) => r.version)).toEqual(['4.12.0', '4.11.0']);
    const [v12, v11] = releases;
    expect(v12).toMatchObject({ adoption: 50, crashes: 2, newIssues: 1, coldStartP50: 1150, builds: ['4120'] });
    expect(v12!.stats).toMatchObject({ sessions: 4, crashedSessions: 2, crashFreeSessions: 50 });
    expect(v11).toMatchObject({ adoption: 50, crashes: 0, newIssues: 0, coldStartP50: 750 });

    const cmp = await h.api<MobileReleaseCompare>('GET', `/mobile/apps/${app.id}/releases/compare?base=4.11.0&target=4.12.0`);
    expect([cmp.base.version, cmp.target.version]).toEqual(['4.11.0', '4.12.0']);
    expect(cmp.issues).toEqual([expect.objectContaining({ change: 'new', baseCount: 0, targetCount: 2, issue: expect.objectContaining({ id: issueId }) })]);
    expect((await h.apiRaw('GET', `/mobile/apps/${app.id}/releases/compare?base=4.11.0&target=9.9.9`)).statusCode).toBe(404);
  });

  it('creates monitors with defaults, patches them and validates thresholds and references', async () => {
    const res = await h.apiRaw('POST', `/mobile/apps/${app.id}/monitors`, { name: 'Crash-free sessions', kind: 'crash_free_sessions', threshold: 99.5 });
    expect(res.statusCode).toBe(201);
    const m = res.json<MobileMonitor>();
    expect(m).toMatchObject({ appId: app.id, kind: 'crash_free_sessions', threshold: 99.5, minSessions: 50, windowMinutes: 60, versionScope: 'each', severity: 'high', action: 'page', channelIds: [], enabled: true, serviceId: null, state: 'ok' });
    const patched = await h.api<MobileMonitor>('PATCH', `/mobile/apps/${app.id}/monitors/${m.id}`, { name: 'Crash-free sessions per version' });
    expect(patched).toMatchObject({ name: 'Crash-free sessions per version', kind: 'crash_free_sessions', threshold: 99.5, minSessions: 50, windowMinutes: 60, versionScope: 'each' });
    expect((await h.api<{ monitors: MobileMonitor[] }>('GET', `/mobile/apps/${app.id}/monitors`)).monitors.map((x) => x.id)).toEqual([m.id]);
    expect((await h.api<{ monitors: MobileMonitor[] }>('GET', '/mobile/monitors')).monitors.map((x) => x.id)).toEqual([m.id]);

    const rejected = async (body: Json) => {
      const r = await h.apiRaw('POST', `/mobile/apps/${app.id}/monitors`, { name: 'Bad', ...body });
      expect(r.statusCode).toBe(400);
      return String(r.json().error);
    };
    expect(await rejected({ kind: 'crash_free_users', threshold: 101 })).toMatch(/percentages between 0 and 100/);
    expect(await rejected({ kind: 'new_issue', threshold: 0.5 })).toMatch(/minimum crash count/);
    expect(await rejected({ kind: 'app_start_p90', threshold: 0 })).toMatch(/milliseconds/);
    expect(await rejected({ kind: 'crash_free_sessions', threshold: 99, serviceId: UNKNOWN_ID })).toBe('Service not found');
    expect(await rejected({ kind: 'crash_free_sessions', threshold: 99, channelIds: [UNKNOWN_ID] })).toBe('One or more notification channels do not exist');
    await rejected({ kind: 'crash_free_sessions', threshold: 99, query: 'unknown field' });

    const viewer = await h.addUser('Vic', 'viewer');
    expect((await h.apiRaw('POST', `/mobile/apps/${app.id}/monitors`, { name: 'X', kind: 'new_issue', threshold: 1 }, viewer.cookie)).statusCode).toBe(403);

    const doomed = await h.api<MobileMonitor>('POST', `/mobile/apps/${app.id}/monitors`, { name: 'Doomed', kind: 'app_start_p90', threshold: 2000 });
    expect(await h.api('DELETE', `/mobile/apps/${app.id}/monitors/${doomed.id}`)).toEqual({ ok: true });
    expect((await h.apiRaw('DELETE', `/mobile/apps/${app.id}/monitors/${doomed.id}`)).statusCode).toBe(404);
  });

  it('alerts per version, and reports when there is no service to page', async () => {
    const m = await h.api<MobileMonitor>('POST', `/mobile/apps/${app.id}/monitors`, { name: 'Unrouted', kind: 'crash_free_sessions', threshold: 99, minSessions: 1 });
    const ev = await h.api<MobileMonitorEvaluation>('POST', `/mobile/apps/${app.id}/monitors/${m.id}/evaluate`);
    expect(ev).toMatchObject({ triggered: ['4.12.0'], recovered: [] });
    expect(ev.monitor.state).toBe('alert');
    expect(ev.monitor.lastTriggeredAt).not.toBeNull();
    expect(String(ev.monitor.lastResult?.error)).toMatch(/No service to page/);
  });

  it('pages the service once per breaching version', async () => {
    const pat = await h.addUser('Pat', 'responder');
    const policy = await h.api<{ id: string }>('POST', '/escalation-policies', { name: 'Mobile on-call', repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: pat.id }] }] });
    serviceId = (await h.api<{ id: string }>('POST', '/services', { name: 'Acme Mobile', escalationPolicyId: policy.id })).id;
    const m = await h.api<MobileMonitor>('POST', `/mobile/apps/${app.id}/monitors`, { name: 'Crash-free sessions 99%', kind: 'crash_free_sessions', threshold: 99, minSessions: 1, serviceId, severity: 'critical' });
    pagingMonitorId = m.id;

    const ev = await h.api<MobileMonitorEvaluation>('POST', `/mobile/apps/${app.id}/monitors/${m.id}/evaluate`);
    expect(ev.triggered).toEqual(['4.12.0']);
    expect(ev.monitor.state).toBe('alert');
    expect(ev.monitor.lastResult?.error).toBeUndefined();
    const open = await h.api<{ items: Json[]; total: number }>('GET', `/alerts?status=open&serviceId=${serviceId}`);
    expect(open.total).toBe(1);
    expect(open.items[0]).toMatchObject({ source: 'mobile', severity: 'critical', status: 'triggered', dedupKey: `mobile:${app.id}:${m.id}:4.12.0` });
    expect(open.items[0]!.summary).toContain('Acme Shop iOS 4.12.0');

    expect((await h.api<MobileMonitorEvaluation>('POST', `/mobile/apps/${app.id}/monitors/${m.id}/evaluate`)).triggered).toEqual([]);
    expect((await h.api<{ total: number }>('GET', `/alerts?status=open&serviceId=${serviceId}`)).total).toBe(1);
  });

  it('pages once per new issue', async () => {
    const m = await h.api<MobileMonitor>('POST', `/mobile/apps/${app.id}/monitors`, { name: 'New crash issues', kind: 'new_issue', threshold: 1, serviceId });
    issueMonitorId = m.id;
    const ev = await h.api<MobileMonitorEvaluation>('POST', `/mobile/apps/${app.id}/monitors/${m.id}/evaluate`);
    expect(ev.triggered).toEqual([`issue:${issueId}`]);
    expect(ev.monitor.state).toBe('alert');
    const open = await h.api<{ items: Json[] }>('GET', `/alerts?status=open&serviceId=${serviceId}`);
    const alert = open.items.find((a) => a.dedupKey === `mobile:${app.id}:${m.id}:issue:${issueId}`);
    expect(alert?.summary).toMatch(/^Acme Shop iOS: New in 4\.12\.0: /);
    expect((await h.api<MobileMonitorEvaluation>('POST', `/mobile/apps/${app.id}/monitors/${m.id}/evaluate`)).triggered).toEqual([]);
  });

  it('evaluates every enabled monitor in the background loop without paging twice', async () => {
    expect(await runMobileMonitors(h.opsvorn.ctx)).toEqual({ evaluated: 4, triggered: 0, failed: 0 });
  });

  it('resolves the page once the version recovers or is no longer used', async () => {
    const ev = await evaluateMobileMonitorById(h.opsvorn.ctx, app.id, pagingMonitorId, Date.now() + 2 * 3600_000);
    expect(ev).toMatchObject({ triggered: [], recovered: ['4.12.0'] });
    expect(ev.monitor.state).toBe('no_data');
    const dedupKey = `mobile:${app.id}:${pagingMonitorId}:4.12.0`;
    const resolved = await h.api<{ items: Json[] }>('GET', `/alerts?status=resolved&serviceId=${serviceId}`);
    expect(resolved.items.map((a) => a.dedupKey)).toContain(dedupKey);
    const open = await h.api<{ items: Json[] }>('GET', `/alerts?status=open&serviceId=${serviceId}`);
    expect(open.items.map((a) => a.dedupKey)).not.toContain(dedupKey);
  });

  it('exports crashes, hangs and crash groups for the unified error inbox', async () => {
    const s = sessions[1]!;
    const hang = await h.rum(app.clientToken, [s.hang(now - 20 * MIN, '0   libsystem_kernel.dylib         0x00000001f3c2a1b4 mach_msg2_trap + 8')]);
    expect(hang.statusCode).toBe(202);

    const ctx = h.opsvorn.ctx;
    const range = { from: now - 3600_000, to: Date.now() + 1000 };
    const events = await listMobileCrashEvents(ctx, range);
    expect(events).toHaveLength(3);
    for (const e of events) expect(e).toMatchObject({ source: 'mobile', service: 'acme-ios', app: { id: app.id, name: 'Acme Shop iOS' }, env: 'prod', platform: 'ios', handled: false });
    // Newest first: the hang came 13 minutes after the crashes.
    expect(events[0]).toMatchObject({ kind: 'app_hang', fatal: false, version: '4.11.0', userId: 'u1', sessionId: s.sessionId });
    for (const c of events.slice(1)) {
      expect(c).toMatchObject({ kind: 'crash', fatal: true, version: '4.12.0', issueId });
      expect(c.crashId).toMatch(/^\d+$/);
      expect(c.url).toBe(`/mobile/${app.id}/crashes/${issueId}?crash=${c.crashId}`);
      expect(c.frames.length).toBeGreaterThan(0);
      expect(c.frames.every((f) => typeof f.inApp === 'boolean')).toBe(true);
    }
    expect(events.slice(1).map((c) => c.userId).sort()).toEqual(['u6', 'u7']);

    expect(await listMobileCrashEvents(ctx, { ...range, includeNonFatal: false })).toHaveLength(2);
    expect(await listMobileCrashEvents(ctx, { ...range, env: 'staging' })).toHaveLength(0);
    expect(await listMobileCrashEvents(ctx, { ...range, services: ['nope'] })).toHaveLength(0);
    expect(await listMobileCrashEvents(ctx, { ...range, services: ['acme-ios'], appId: app.id, limit: 1 })).toHaveLength(1);

    const groups = await listMobileCrashGroups(ctx, range);
    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.issue.id === issueId)).toMatchObject({ source: 'mobile', service: 'acme-ios', platform: 'ios', rangeCount: 2, url: `/mobile/${app.id}/crashes/${issueId}` });
    expect(groups.find((g) => g.issue.kind === 'app_hang')).toMatchObject({ rangeCount: 1 });

    // A hang is not a crash: the crash-free rates do not move.
    expect(await mobileCrashFree(ctx, app.id, now - 3600_000, Date.now())).toMatchObject({ sessions: 8, crashFreeSessions: 75, hangSessions: 1 });
    expect((await mobileCrashFree(ctx, app.id, now - 3600_000, Date.now(), '4.12.0')).crashFreeSessions).toBe(50);
  });

  it('emits crash-free gauges per app and environment', async () => {
    expect(await emitCrashFreeGauges(h.opsvorn.ctx)).toBe(2);
    const series = rows<{ name: string; tags: Record<string, string> }>(await h.opsvorn.ctx.db.execute(sql`select name, tags from metric_series where name like 'mobile.crash_free%' order by name`));
    const tags = { app: 'Acme Shop iOS', service: 'acme-ios', platform: 'ios', env: 'prod' };
    expect(series).toEqual([
      { name: 'mobile.crash_free_sessions', tags },
      { name: 'mobile.crash_free_users', tags },
    ]);
  });

  it('reopens a resolved issue only when it comes back in the fixed version or later', async () => {
    const resolved = await h.api<MobileIssue>('PATCH', `/mobile/apps/${app.id}/issues/${issueId}`, { status: 'resolved', resolvedInVersion: '4.12.1' });
    expect(resolved).toMatchObject({ id: issueId, status: 'resolved', resolvedInVersion: '4.12.1' });
    expect(resolved.resolvedAt).not.toBeNull();
    expect((await h.apiRaw('PATCH', `/mobile/apps/${app.id}/issues/${issueId}`, { status: 'resolved', note: 'x' })).statusCode).toBe(400);
    await sleep(5);

    const crashIn = async (version: string, userId: string) => {
      const s = ddSession({ ...IPHONE, service: 'acme-ios', env: 'prod', version, userId });
      const t = Date.now();
      const res = await h.rum(app.clientToken, [s.view(t - 1), s.crash(t, acmeCrash())]);
      expect(res.statusCode).toBe(202);
      return (await h.api<MobileIssueDetail>('GET', `/mobile/apps/${app.id}/issues/${issueId}`)).issue;
    };
    // Still crashing in the old version is expected: the fix ships in 4.12.1.
    expect(await crashIn('4.12.0', 'u8')).toMatchObject({ status: 'resolved', count: 3 });
    const reopened = await crashIn('4.12.1', 'u9');
    expect(reopened).toMatchObject({ status: 'open', count: 4, regressedVersion: '4.12.1' });
    expect(reopened.regressedAt).not.toBeNull();

    const ev = await h.api<MobileMonitorEvaluation>('POST', `/mobile/apps/${app.id}/monitors/${issueMonitorId}/evaluate`);
    expect(ev.triggered).toContain(`issue:${issueId}`);
  });

  it('prunes data past retention and keeps the app', async () => {
    const ctx = h.opsvorn.ctx;
    const pruned = await pruneMobile({ db: ctx.db, config: ctx.config }, Date.now() + (ctx.config.rumRetentionDays + 1) * DAY);
    expect(pruned).toEqual({ crashes: 5, views: 10, appStarts: 8, sessions: 10, issues: 2, releases: 3 });
    expect(await issuesOf(h, app.id, 'status=all')).toEqual([]);
    expect((await h.api<MobileApp>('GET', `/mobile/apps/${app.id}`)).id).toBe(app.id);
  });
});

describe('symbol uploads and re-symbolication', () => {
  let h: MobileHarness;
  let android: MobileApp;
  let crashId: string;
  let r8Id: string;
  let dsymId: string;

  beforeAll(async () => {
    h = await bootMobile();
    android = await h.createApp({ name: 'Acme Shop Android', service: 'acme-android', platform: 'android', env: 'prod' });
  });
  afterAll(() => h.close());

  const upload = (url: string, payload: Buffer | string, contentType: string, cookie = h.cookie) =>
    h.opsvorn.app.inject({ method: 'POST', url: `/api/v1${url}`, payload, headers: { cookie, 'content-type': contentType } });

  it('reports the R8 mapping an obfuscated crash needs', async () => {
    const s = ddSession({ ...PIXEL, service: 'acme-android', env: 'prod', version: '5.0.0', build: '500', userId: 'a1' });
    const now = Date.now();
    expect((await h.rum(android.clientToken, [s.view(now - 2000), s.crash(now - 1000, androidCrash())])).statusCode).toBe(202);
    const [issue] = await issuesOf(h, android.id);
    const crash = await latestCrash(h, android.id, issue!.id);
    expect(crash).toMatchObject({ platform: 'android', version: '5.0.0', symbolication: 'missing' });
    expect(crash.missingSymbols[0]).toMatchObject({ kind: 'r8' });
    crashId = crash.id;
  });

  it('stores an uploaded mapping.txt and re-symbolicates the waiting crash', async () => {
    const url = '/mobile/symbols?kind=r8&service=acme-android&version=5.0.0';
    const res = await upload(url, R8_MAPPING, 'text/plain');
    expect(res.statusCode).toBe(201);
    const out = res.json<SymbolUploadResult>();
    expect(out.replaced).toBe(0);
    expect(out.resymbolication).toMatchObject({ matched: 1, updated: 1, pending: false });
    expect(out.files).toEqual([
      expect.objectContaining({ kind: 'r8', platform: 'android', service: 'acme-android', version: '5.0.0', debugId: '5b3fa1c', source: 'ui', summary: expect.objectContaining({ mapId: '5b3fa1c' }) }),
    ]);

    const crash = await h.api<MobileCrash>('GET', `/mobile/apps/${android.id}/crashes/${crashId}`);
    expect(crash.symbolication).toBe('full');
    expect(crash.frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ function: 'com.acme.shop.cart.CartRepository.checkout', file: 'CartRepository.kt', line: 51 }),
        expect.objectContaining({ function: 'com.acme.shop.cart.CheckoutButton.onClick', file: 'CheckoutButton.kt', line: 39 }),
      ]),
    );
    // Regrouped by its deobfuscated frames; the crash keeps its id.
    const issues = await issuesOf(h, android.id);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.symbolication).toBe('full');
    expect(issues[0]!.culprit).toContain('CartRepository');
    expect((await latestCrash(h, android.id, issues[0]!.id)).id).toBe(crashId);

    const again = await upload(url, R8_MAPPING, 'text/plain');
    expect(again.statusCode).toBe(201);
    expect(again.json<SymbolUploadResult>().replaced).toBe(1);
    r8Id = again.json<SymbolUploadResult>().files[0]!.id;
  });

  it('accepts a multipart dSYM upload with its release (responders and up)', async () => {
    const { body, contentType } = buildMultipart([
      { name: 'file', filename: 'AcmeShop', data: acmeDsym() },
      { name: 'service', data: 'acme-ios' },
      { name: 'version', data: '4.12.0' },
    ]);
    const viewer = await h.addUser('Val', 'viewer');
    expect((await upload('/mobile/symbols', body, contentType, viewer.cookie)).statusCode).toBe(403);
    const res = await upload('/mobile/symbols', body, contentType);
    expect(res.statusCode).toBe(201);
    const [file] = res.json<SymbolUploadResult>().files;
    expect(file).toMatchObject({ kind: 'macho', name: 'AcmeShop', debugId: ACME_UUID.replace(/-/g, ''), arch: 'arm64', platform: 'ios', service: 'acme-ios', version: '4.12.0', source: 'ui' });
    dsymId = file!.id;
  });

  it('re-symbolicates one crash on demand', async () => {
    const res = await h.api<{ updated: boolean; regrouped: boolean; crash: MobileCrash }>('POST', `/mobile/apps/${android.id}/crashes/${crashId}/symbolicate`);
    expect(res).toMatchObject({ updated: false, regrouped: false, crash: expect.objectContaining({ id: crashId, symbolication: 'full' }) });
    expect((await h.apiRaw('POST', `/mobile/apps/${android.id}/crashes/999999999/symbolicate`)).statusCode).toBe(404);
    expect((await h.apiRaw('POST', `/mobile/apps/${android.id}/crashes/latest/symbolicate`)).statusCode).toBe(400);
  });

  it('lists and filters symbol files, lets only admins delete them, and keeps them past retention', async () => {
    const list = async (q = '') => (await h.api<{ files: SymbolFile[]; maxBytes: number }>('GET', `/mobile/symbols${q}`)).files.map((f) => f.id);
    expect(await list('?kind=r8')).toEqual([r8Id]);
    expect(await list('?q=AcmeShop')).toEqual([dsymId]);
    expect(await list('?service=acme-ios&version=4.12.0')).toEqual([dsymId]);
    expect((await list()).sort()).toEqual([r8Id, dsymId].sort());

    const responder = await h.addUser('Rex', 'responder');
    expect((await h.apiRaw('DELETE', `/mobile/symbols/${dsymId}`, undefined, responder.cookie)).statusCode).toBe(403);
    expect(await h.api('DELETE', `/mobile/symbols/${dsymId}`)).toEqual({ ok: true });
    expect((await h.apiRaw('DELETE', `/mobile/symbols/${dsymId}`)).statusCode).toBe(404);

    const ctx = h.opsvorn.ctx;
    await pruneMobile({ db: ctx.db, config: ctx.config }, Date.now() + (ctx.config.rumRetentionDays + 1) * DAY);
    expect(await list()).toEqual([r8Id]);
  });
});
