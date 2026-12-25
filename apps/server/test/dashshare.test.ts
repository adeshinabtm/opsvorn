// Dashboard sharing: version history (diff, restore, retention), deleted dashboards, share links in
// every access mode, embeds, the sharing policy and the public share API that serves them.
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PUBLIC_RATE_LIMITS, visibleWidgets } from '../src/dashshare/public';
import { contentHash } from '../src/dashshare/versions';
import { auditLog, dashboardShareLinks, dashboardVersions } from '../src/db/schema';
import { compactLayout, type Dashboard, type Widget } from '../src/shared/dashboards';
import {
  contentOf,
  diffDashboards,
  type DashboardVersion,
  type DashboardVersionSummary,
  type DeletedDashboard,
  type PublicAccessGranted,
  type PublicShare,
  type ShareLink,
  type ShareLinkSecret,
  type ShareViewStats,
  type SharingPolicy,
  type VersionDiffResponse,
} from '../src/shared/dashshare';
import type { QueryResponse } from '../src/shared/query';
import { bootDashshare, until, type DashshareHarness, type Json, type Method } from './dashshare-helpers';

let h: DashshareHarness;
let owner: string;
let ownerId: string;
let rita: string;
let viewer: string;
const savedLimits = structuredClone(PUBLIC_RATE_LIMITS);

const call: DashshareHarness['call'] = (...args) => h.call(...args);
const ok = <T = Json>(method: Method, url: string, body?: unknown, cookie = owner) => h.ok<T>(method, url, body, cookie);
const errorOf = (method: Method, url: string, body: unknown, status = 400, cookie = owner) => h.errorOf(method, url, body, status, cookie);
const share: DashshareHarness['share'] = (...args) => h.share(...args);
const newDashboard = (extra: Json = {}) => h.newDashboard(extra);
const save = (id: string, patch: Json, cookie = owner) => h.save(id, patch, cookie);
const versionsOf = (id: string) => ok<DashboardVersionSummary[]>('GET', `/dashboards/${id}/versions`);

beforeAll(async () => {
  h = await bootDashshare();
  ({ owner, ownerId, rita, viewer } = h);
}, 60_000);

afterAll(async () => {
  await h?.close();
});

describe('version history', () => {
  it('records the created state and every edit with a summary, author and widget count', async () => {
    const d = await newDashboard();
    const runbook = { id: 'runbook', type: 'note', title: 'Runbook', layout: { x: 0, y: 13, w: 12, h: 2 }, options: { text: 'Page payments.', align: 'left', color: 'none' } };
    await save(d.id, { title: 'Checkout overview (v2)', widgets: [...d.widgets, runbook] });

    const list = await versionsOf(d.id);
    expect(list.map((v) => [v.version, v.kind, v.summary, v.widgetCount, v.current])).toEqual([
      [2, 'edit', 'Title changed, 1 widget added', 6, true],
      [1, 'created', 'Created', 5, false],
    ]);
    expect(list[0]!.author).toEqual({ id: ownerId, name: 'Olive Owner' });
    expect(list[1]!.author).toEqual({ id: ownerId, name: 'Olive Owner' });

    const v1 = await ok<DashboardVersion>('GET', `/dashboards/${d.id}/versions/1`, undefined, viewer);
    expect(v1).toMatchObject({ version: 1, dashboardId: d.id, current: false });
    expect(v1.content.title).toBe('Checkout overview');
    expect(v1.content.widgets).toHaveLength(5);
    expect((await call('GET', `/dashboards/${d.id}/versions/9`, owner)).statusCode).toBe(404);
    expect((await call('GET', `/dashboards/${randomUUID()}/versions`, owner)).statusCode).toBe(404);

    // A save that changes nothing adds no version.
    await save(d.id, {});
    expect(await versionsOf(d.id)).toHaveLength(2);
  });

  it('diffs a version against the one before it, the current dashboard or another version', async () => {
    const d = await newDashboard({ title: 'Diffs' });
    await save(d.id, { title: 'Diffs v2' });
    const cur = await ok<Dashboard>('GET', `/dashboards/${d.id}`);
    const widgets = cur.widgets.filter((w) => w.id !== 'readme').map((w) => (w.id === 'lat' ? { ...w, title: 'p50 latency on $env' } : w));
    await save(d.id, { widgets });

    const prev = await ok<VersionDiffResponse>('GET', `/dashboards/${d.id}/versions/3/diff`, undefined, viewer);
    expect([prev.from?.version, prev.to?.version]).toEqual([2, 3]);
    expect(prev.diff.summary).toBe('1 widget removed, 1 widget changed');
    expect(prev.diff.meta).toEqual([]);
    expect(prev.diff.widgets.find((w) => w.id === 'lat')).toMatchObject({ change: 'changed', fields: [{ path: 'title', before: 'Latency on $env', after: 'p50 latency on $env' }] });
    expect(prev.diff.widgets.find((w) => w.id === 'readme')).toMatchObject({ change: 'removed', title: 'About' });

    const first = await ok<VersionDiffResponse>('GET', `/dashboards/${d.id}/versions/1/diff?against=previous`);
    expect(first.from).toBeNull();
    expect(first.to?.version).toBe(1);
    expect(first.diff.widgets.map((w) => w.change)).toEqual(['added', 'added', 'added', 'added', 'added']);

    const vsCurrent = await ok<VersionDiffResponse>('GET', `/dashboards/${d.id}/versions/1/diff?against=current`);
    expect(vsCurrent.from?.version).toBe(1);
    expect(vsCurrent.to).toBeNull();
    expect(vsCurrent.diff.meta).toEqual([{ path: 'title', before: 'Diffs', after: 'Diffs v2' }]);
    expect(vsCurrent.diff.summary).toBe('Title changed, 1 widget removed, 1 widget changed');

    // The earlier version is always the "from" side.
    const numbered = await ok<VersionDiffResponse>('GET', `/dashboards/${d.id}/versions/3/diff?against=1`);
    expect([numbered.from?.version, numbered.to?.version]).toEqual([1, 3]);
    expect(numbered.diff.summary).toBe('Title changed, 1 widget removed, 1 widget changed');

    const same = await ok<VersionDiffResponse>('GET', `/dashboards/${d.id}/versions/3/diff?against=current`);
    expect(same.diff).toMatchObject({ unchanged: true, summary: 'No changes' });
    expect((await call('GET', `/dashboards/${d.id}/versions/3/diff?against=bogus`, owner)).statusCode).toBe(400);
    expect((await call('GET', `/dashboards/${d.id}/versions/3/diff?against=7`, owner)).statusCode).toBe(404);

    const relaid = contentOf({ ...cur, widgets: cur.widgets.map((w) => (w.id === 'lat' ? { ...w, layout: { ...w.layout, h: 6 } } : w.id === 'peak' ? { ...w, layout: { ...w.layout, x: 9 } } : w)) });
    const layoutDiff = diffDashboards(contentOf(cur), relaid);
    expect(layoutDiff.widgets.map((w) => [w.id, w.change])).toEqual([['lat', 'resized'], ['peak', 'moved']]);
    expect(layoutDiff.summary).toBe('1 widget moved, 1 widget resized');
  });

  it('restores an earlier version as a new version and audits it', async () => {
    const d = await newDashboard({ title: 'Restore me' });
    await save(d.id, { title: 'Restore me (edited)', tags: ['checkout', 'edited'] });
    expect((await call('POST', `/dashboards/${d.id}/versions/1/restore`, viewer)).statusCode).toBe(403);

    const restored = await ok<Dashboard>('POST', `/dashboards/${d.id}/versions/1/restore`, undefined, rita);
    expect(restored).toMatchObject({ id: d.id, title: 'Restore me', tags: ['checkout'] });
    expect((await ok<Dashboard>('GET', `/dashboards/${d.id}`)).title).toBe('Restore me');

    const list = await versionsOf(d.id);
    expect(list[0]).toMatchObject({ version: 3, kind: 'restore', current: true, summary: 'Restored version 1 (title and tags changed)', author: { name: 'Rita' } });
    expect(list.find((v) => v.version === 1)?.current).toBe(false);
    const [entry] = await h.opsvorn.ctx.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, 'restore_version'), eq(auditLog.entityId, d.id)));
    expect(entry).toMatchObject({ entityType: 'dashboard', meta: { title: 'Restore me', version: 1 } });

    // Restoring the state the dashboard is already in changes nothing.
    await ok('POST', `/dashboards/${d.id}/versions/1/restore`);
    expect(await versionsOf(d.id)).toHaveLength(3);
  });

  it('keeps the newest 100 versions and older ones only while they are recent', async () => {
    const d = await newDashboard({ title: 'Busy dashboard' });
    const old = new Date(Date.now() - 100 * 86_400_000);
    const rows = Array.from({ length: 104 }, (_, i) => ({
      dashboardId: d.id,
      version: i + 1,
      kind: 'edit',
      content: contentOf(d),
      hash: contentHash(d),
      summary: 'old',
      widgetCount: 5,
      savedAt: old,
    }));
    await h.opsvorn.ctx.db.insert(dashboardVersions).values(rows);
    await save(d.id, { title: 'Busy dashboard (again)' });

    const list = await versionsOf(d.id);
    expect(list).toHaveLength(100);
    expect([list[0]!.version, list.at(-1)!.version]).toEqual([105, 6]);
    expect(list[0]).toMatchObject({ kind: 'edit', summary: 'Title changed', current: true });
  });

  it('lists deleted dashboards and brings them back with their history', async () => {
    const d = await newDashboard({ title: 'Doomed' });
    // History starts when someone looks at it (or the background loop runs).
    await versionsOf(d.id);
    await ok('DELETE', `/dashboards/${d.id}`, undefined, rita);

    const deleted = await ok<DeletedDashboard[]>('GET', '/dashboards/deleted', undefined, viewer);
    const entry = deleted.find((x) => x.id === d.id);
    expect(entry).toMatchObject({ title: 'Doomed', versions: 1, widgetCount: 5, deletedBy: { name: 'Rita' } });
    expect(Date.parse(entry!.purgeAt) - Date.parse(entry!.deletedAt)).toBe(30 * 86_400_000);
    expect((await call('POST', `/dashboards/deleted/${d.id}/restore`, viewer)).statusCode).toBe(403);

    const back = await ok<Dashboard>('POST', `/dashboards/deleted/${d.id}/restore`);
    expect(back).toMatchObject({ id: d.id, title: 'Doomed' });
    expect((await ok<Dashboard>('GET', `/dashboards/${d.id}`)).widgets).toHaveLength(5);
    expect((await versionsOf(d.id))[0]).toMatchObject({ version: 2, kind: 'restore', summary: 'Restored after it was deleted (version 1)', current: true });
    expect((await ok<DeletedDashboard[]>('GET', '/dashboards/deleted')).some((x) => x.id === d.id)).toBe(false);

    expect(await errorOf('POST', `/dashboards/deleted/${d.id}/restore`, undefined)).toBe('This dashboard was already restored');
    expect((await call('POST', `/dashboards/deleted/${randomUUID()}/restore`, owner)).statusCode).toBe(404);
  });
});

describe('share links', () => {
  let dash: Dashboard;
  beforeAll(async () => {
    dash = await newDashboard();
  });

  const createLink = (body: Json, cookie = owner, dashboardId = dash.id) => ok<ShareLinkSecret>('POST', `/dashboards/${dashboardId}/share-links`, body, cookie);
  const selectable = {
    range: { mode: 'selectable', value: '1h', maxSpan: '1d', maxLookback: '7d' },
    variables: [{ name: 'env', mode: 'allowed', values: ['prod', 'staging'] }],
  };

  it('serves a public link with only what it allows and counts its visitors', async () => {
    const { link, token, url } = await createLink({ name: 'Status wall', mode: 'public', options: selectable }, rita);
    expect(url).toBe(`http://opsvorn.test/share/d/${token}`);
    expect(link).toMatchObject({ kind: 'link', mode: 'public', status: 'active', tokenPrefix: token.slice(0, 6), views: 0, dashboard: { id: dash.id, title: 'Checkout overview' } });
    expect(link.options).toMatchObject({ hiddenKinds: ['log_stream'], refreshSec: 60, theme: 'dark', allowedOrigins: [] });

    const res = await share(token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json() as PublicShare & { ok: boolean };
    expect(body).toMatchObject({ ok: true, linkId: link.id, kind: 'link', mode: 'public', viewer: null, fixedRange: null, refreshSec: 60, theme: 'dark' });
    expect(body.dashboard.title).toBe('Checkout overview');
    // Log streams are off by default, and the gap they leave is closed.
    expect(body.dashboard.widgets.map((w) => w.id)).toEqual(['lat', 'peak', 'mon', 'readme']);
    const mon = body.dashboard.widgets.find((w) => w.id === 'mon')!;
    expect(mon.options).toEqual({ display: 'both' });
    expect(mon.layout.y).toBe(4);
    expect(body.dashboard.variables).toEqual([{ name: 'env', values: ['prod', 'staging'], default: 'prod' }]);
    expect(body.ranges).toEqual(['15m', '1h', '4h', '12h', '1d']);
    expect(JSON.stringify(body)).not.toContain('service:checkout');

    const notPassword = await share(token, '/auth/password', { body: { password: 'whatever-pass' } });
    expect(notPassword.statusCode).toBe(400);
    expect(notPassword.json()).toMatchObject({ ok: false, error: 'This link does not use a password' });

    // One view per visitor: a second address counts, a reload does not.
    const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
    expect((await share(token, '', { ip: '10.1.1.1', headers: { 'user-agent': chrome } })).statusCode).toBe(200);
    expect((await share(token)).statusCode).toBe(200);
    const views = await ok<ShareViewStats>('GET', `/dashboards/share-links/${link.id}/views`, undefined, rita);
    expect(views).toMatchObject({ total: 2, last7d: 2, visitors: 2 });
    expect(views.views.map((v) => v.agent)).toContain('Chrome on macOS');
    expect((await call('GET', `/dashboards/share-links/${link.id}/views`, viewer)).statusCode).toBe(403);

    const loaded = await ok<ShareLink>('GET', `/dashboards/share-links/${link.id}`, undefined, viewer);
    expect(loaded.views).toBe(2);
    expect(loaded.lastViewedAt).not.toBeNull();
    expect(await ok<string[]>('GET', '/dashboards/shared-ids', undefined, viewer)).toContain(dash.id);
    const listed = await ok<ShareLink[]>('GET', `/dashboards/${dash.id}/share-links`, undefined, viewer);
    expect(listed.some((l) => l.id === link.id)).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(token);
    expect((await ok<ShareLink[]>('GET', '/dashboards/share-links?q=status%20wall')).map((l) => l.id)).toEqual([link.id]);
  });

  it('keeps workspace queries and plugin panels out of public links even with no hidden kinds selected', async () => {
    const layout = { x: 0, y: 0, w: 6, h: 6 };
    const d = await newDashboard({
      widgets: [
        { id: 'welcome', type: 'note', layout, options: { text: 'Welcome' } },
        { id: 'report', type: 'sql', layout, options: { sql: 'SELECT 42 AS workspace_only' } },
        { id: 'source', type: 'plugin_datasource', layout, options: { pluginId: 'acme.example', datasourceId: 'cost', query: {} } },
        { id: 'panel', type: 'plugin_panel', layout, options: { pluginId: 'acme.example', panelId: 'timeline' } },
      ],
    });
    expect(d.widgets).toHaveLength(4);
    const { token } = await createLink({ name: 'External', mode: 'public', options: { hiddenKinds: [] } }, owner, d.id);
    const publicView = await share(token);
    expect(publicView.json().dashboard.widgets.map((w: Widget) => w.id)).toEqual(['welcome']);
    expect(publicView.body).not.toMatch(/workspace_only|acme\.example/);
    const range = { from: Date.now() - 60_000, to: Date.now() };
    expect((await share(token, '/widgets/report/data', { body: range })).statusCode).toBe(404);
    expect(await errorOf('POST', `/dashboards/${d.id}/snapshots`, { widgetId: 'panel', ...range })).toContain('Workspace-only');
  });

  it('slides widgets into the start of a row a hidden widget leaves empty', () => {
    const at = (id: string, type: string, x: number, y: number, w: number, h: number) => ({ id, type, title: id, layout: { x, y, w, h }, options: {} }) as unknown as Widget;
    const stats = ['a', 'b', 'c', 'd'].map((id, i) => at(id, 'query_value', 4 + i * 2, 0, 2, 3));
    const widgets = [at('intro', 'note', 0, 0, 4, 3), ...stats, at('wide', 'timeseries', 0, 3, 8, 4), at('side', 'toplist', 8, 3, 4, 6)];
    const placed = compactLayout(visibleWidgets(widgets, new Set(['note']))).map((w) => [w.id, w.layout.x, w.layout.y]);
    expect(placed).toEqual([['a', 0, 0], ['b', 2, 0], ['c', 4, 0], ['d', 6, 0], ['wide', 0, 3], ['side', 8, 0]]);
  });

  it('validates new links', async () => {
    const err = (body: Json, status = 400) => errorOf('POST', `/dashboards/${dash.id}/share-links`, body, status);
    expect(await err({ name: 'x', mode: 'invite', invitees: [] })).toBe('Invite at least one email address or @domain');
    expect(await err({ name: 'x', mode: 'password' })).toBe('Set a password for the link');
    expect(await err({ name: 'x', mode: 'invite', invitees: ['nobody'] })).toBe('"nobody" is not an email address or an @domain');
    expect(await err({ name: 'x', kind: 'embed', options: { allowedOrigins: ['wiki'] } })).toBe('"wiki" is not an origin such as https://wiki.example.com');
    expect(await err({ name: 'x', options: { range: { mode: 'selectable', value: '7d', maxSpan: '1d', maxLookback: '30d' } } })).toBe(
      'The default range is longer than the longest range viewers may pick',
    );
    expect(await err({ name: 'x', expiresAt: new Date(Date.now() - 60_000).toISOString() })).toBe('The expiry must be in the future');
    expect((await call('POST', `/dashboards/${dash.id}/share-links`, viewer, { name: 'x' })).statusCode).toBe(403);
    expect((await call('POST', `/dashboards/${randomUUID()}/share-links`, owner, { name: 'x' })).statusCode).toBe(404);
  });

  it('asks for the password of a password link and keeps viewers in until it changes', async () => {
    const { link, token } = await createLink({ name: 'Partners', mode: 'password', password: 'correct horse' });
    // The sign-in screen is a normal page state (200), so a first visit logs no failed request.
    const locked = await share(token);
    expect(locked.statusCode).toBe(200);
    expect(locked.json()).toMatchObject({ ok: false, state: 'password', error: 'Enter the password to open this dashboard' });
    expect(locked.json()).not.toHaveProperty('dashboard');
    expect((await share(token, '/widgets/lat/query', { body: { request: { queries: [], from: 0, to: 1 } } })).statusCode).toBe(401);

    const wrong = await share(token, '/auth/password', { body: { password: 'wrong password' } });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toMatchObject({ error: 'That password is not right', state: 'password' });

    const granted = await share(token, '/auth/password', { body: { password: 'correct horse' } });
    expect(granted.statusCode).toBe(200);
    const { access } = granted.json() as PublicAccessGranted;
    const cookie = String(granted.headers['set-cookie']);
    expect(cookie).toContain(`Path=/share/api/d/${token}`);
    expect(cookie).toContain('HttpOnly');
    expect((await share(token, '', { access })).json()).toMatchObject({ ok: true });
    expect((await share(token, '', { cookie: `opsvorn_share=${access}` })).json()).toMatchObject({ ok: true });
    expect((await share(token, '', { access: `${access}x` })).json()).toMatchObject({ ok: false, state: 'password' });

    // Renaming keeps everyone signed in; a new password signs them out.
    expect(await ok<ShareLink>('PATCH', `/dashboards/share-links/${link.id}`, { name: 'Partners (Q3)' }, rita)).toMatchObject({ name: 'Partners (Q3)', mode: 'password' });
    expect((await share(token, '', { access })).json()).toMatchObject({ ok: true });
    await ok('PATCH', `/dashboards/share-links/${link.id}`, { password: 'battery staple' });
    expect((await share(token, '', { access })).json()).toMatchObject({ ok: false, state: 'password' });
    expect((await share(token, '/auth/password', { body: { password: 'correct horse' } })).statusCode).toBe(401);
    expect((await share(token, '/auth/password', { body: { password: 'battery staple' } })).statusCode).toBe(200);
  });

  it('signs invited people in with an emailed code or a magic link', async () => {
    const { link, token, url } = await createLink({ name: 'Invited', mode: 'invite', invitees: ['@example.com', 'Guest@Partner.io', 'guest@partner.io'] });
    expect(link.invitees).toEqual(['@example.com', 'guest@partner.io']);
    const locked = await share(token);
    expect(locked.statusCode).toBe(200);
    expect(locked.json()).toMatchObject({ ok: false, state: 'invite', error: 'This dashboard is shared with invited people: sign in with your email' });

    // The same answer for everyone; only invited people get an email.
    expect((await share(token, '/auth/email', { body: { email: 'stranger@elsewhere.org' } })).json()).toEqual({ ok: true, sent: true });
    expect((await share(token, '/auth/email', { body: { email: 'not-an-email' } })).statusCode).toBe(400);
    expect((await share(token, '/auth/email', { body: { email: 'Ana@Example.com' } })).json()).toEqual({ ok: true, sent: true });
    await until(() => Boolean(h.mailTo('ana@example.com')));
    expect(h.mails.some((m) => m.includes('stranger@elsewhere.org'))).toBe(false);
    const code = /Your code for Checkout overview: (\d{6})/.exec(h.mailTo('ana@example.com')!)?.[1];
    expect(code).toMatch(/^\d{6}$/);

    const wrong = await share(token, '/auth/code', { body: { email: 'ana@example.com', code: code === '000000' ? '111111' : '000000' } });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toBe('That code is not right or has expired');
    expect((await share(token, '/auth/code', { body: { email: 'ana@example.com', code: '12' } })).json().error).toBe('Enter the 6-digit code from the email');
    const granted = await share(token, '/auth/code', { body: { email: 'ANA@example.com', code } });
    expect(granted.statusCode, granted.body).toBe(200);
    const ana = granted.json() as PublicAccessGranted;
    expect(ana.email).toBe('ana@example.com');
    expect((await share(token, '', { access: ana.access })).json()).toMatchObject({ ok: true, viewer: 'ana@example.com' });
    // Codes work once.
    expect((await share(token, '/auth/code', { body: { email: 'ana@example.com', code } })).statusCode).toBe(401);

    expect((await share(token, '/auth/email', { body: { email: 'bob@example.com' } })).statusCode).toBe(200);
    await until(() => Boolean(h.mailTo('bob@example.com')));
    const magic = /\?magic=([A-Za-z0-9_-]+)/.exec(h.mailTo('bob@example.com')!)?.[1];
    expect(h.mailTo('bob@example.com')).toContain(`${url}?magic=${magic}`);
    const viaLink = await share(token, '/auth/magic', { body: { magic } });
    expect(viaLink.statusCode, viaLink.body).toBe(200);
    const bob = viaLink.json() as PublicAccessGranted;
    expect(bob.email).toBe('bob@example.com');
    const again = await share(token, '/auth/magic', { body: { magic } });
    expect(again.statusCode).toBe(401);
    expect(again.json().error).toBe('This sign-in link expired or was already used: ask for a new code');

    // Removing invitees signs viewers out.
    await ok('PATCH', `/dashboards/share-links/${link.id}`, { invitees: ['guest@partner.io'] });
    expect((await share(token, '', { access: bob.access })).json()).toMatchObject({ ok: false, state: 'invite' });
    expect((await share(token, '', { access: ana.access })).json()).toMatchObject({ ok: false, state: 'invite' });
    expect((await ok<ShareLink>('GET', `/dashboards/share-links/${link.id}`)).mode).toBe('invite');
  });

  it('stops expired, revoked, rotated and deleted links', async () => {
    const a = await createLink({ name: 'Expiring', expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect((await share(a.token)).statusCode).toBe(200);
    await h.opsvorn.ctx.db
      .update(dashboardShareLinks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(dashboardShareLinks.id, a.link.id));
    const expired = await share(a.token);
    expect(expired.statusCode).toBe(410);
    expect(expired.json()).toMatchObject({ state: 'expired', error: 'This link has expired' });
    expect((await ok<ShareLink>('GET', `/dashboards/share-links/${a.link.id}`)).status).toBe('expired');

    const b = await createLink({ name: 'Revoked' });
    expect((await ok<ShareLink>('POST', `/dashboards/share-links/${b.link.id}/revoke`, undefined, rita)).status).toBe('revoked');
    const revoked = await share(b.token);
    expect(revoked.statusCode).toBe(410);
    expect(revoked.json()).toMatchObject({ state: 'revoked', error: 'This link was revoked by its owner' });
    expect(await errorOf('PATCH', `/dashboards/share-links/${b.link.id}`, { name: 'Back' })).toBe('This link was revoked: create a new one');
    expect(await errorOf('POST', `/dashboards/share-links/${b.link.id}/rotate`, undefined)).toBe('This link was revoked: create a new one');

    const c = await createLink({ name: 'Rotated' });
    const rotated = await ok<ShareLinkSecret>('POST', `/dashboards/share-links/${c.link.id}/rotate`);
    expect(rotated.token).not.toBe(c.token);
    expect(rotated.link.tokenPrefix).toBe(rotated.token.slice(0, 6));
    const old = await share(c.token);
    expect(old.statusCode).toBe(404);
    expect(old.json()).toMatchObject({ state: 'not_found', error: 'This link does not exist' });
    expect((await share(rotated.token)).statusCode).toBe(200);
    expect((await share('not-a-token')).statusCode).toBe(404);

    expect((await call('DELETE', `/dashboards/share-links/${c.link.id}`, viewer)).statusCode).toBe(403);
    expect((await call('DELETE', `/dashboards/share-links/${c.link.id}`, owner)).statusCode).toBe(204);
    expect((await share(rotated.token)).statusCode).toBe(404);
    expect((await call('GET', `/dashboards/share-links/${c.link.id}`, owner)).statusCode).toBe(404);
  });

  it('revokes links in bulk', async () => {
    const other = await newDashboard({ title: 'Bulk' });
    const a = await createLink({ name: 'A' }, owner, other.id);
    await createLink({ name: 'B', mode: 'password', password: 'bulk-password' }, owner, other.id);
    const kept = await createLink({ name: 'Kept' });
    expect(await ok<string[]>('GET', '/dashboards/shared-ids')).toContain(other.id);

    expect((await call('POST', '/dashboards/share-links/bulk-revoke', viewer, { dashboardId: other.id })).statusCode).toBe(403);
    expect(await ok('POST', '/dashboards/share-links/bulk-revoke', { dashboardId: other.id }, rita)).toEqual({ revoked: 2 });
    expect((await share(a.token)).statusCode).toBe(410);
    expect((await share(kept.token)).statusCode).toBe(200);
    expect(await ok<string[]>('GET', '/dashboards/shared-ids')).not.toContain(other.id);
    const listed = await ok<ShareLink[]>('GET', `/dashboards/share-links?dashboardId=${other.id}&status=revoked`);
    expect(listed.map((l) => l.name).sort()).toEqual(['A', 'B']);
    expect(await ok('POST', '/dashboards/share-links/bulk-revoke', { ids: [kept.link.id] })).toEqual({ revoked: 1 });
    expect(await ok('POST', '/dashboards/share-links/bulk-revoke', { ids: [kept.link.id] })).toEqual({ revoked: 0 });
  });

  it('follows the sharing policy', async () => {
    expect(await ok<SharingPolicy>('GET', '/dashboards/sharing-policy', undefined, viewer)).toEqual({ publicLinks: true, embeds: true, maxExpiryDays: 0 });
    expect((await call('PUT', '/dashboards/sharing-policy', rita, { publicLinks: false })).statusCode).toBe(403);
    const pub = await createLink({ name: 'Public' });
    const protectedLink = await createLink({ name: 'Protected', mode: 'password', password: 'protected-pass' });
    try {
      expect(await ok<SharingPolicy>('PUT', '/dashboards/sharing-policy', { publicLinks: false })).toEqual({ publicLinks: false, embeds: true, maxExpiryDays: 0 });
      const off = await share(pub.token);
      expect(off.statusCode).toBe(403);
      expect(off.json()).toMatchObject({ state: 'disabled', error: 'Public links are turned off on this Opsvorn server' });
      expect((await ok<ShareLink>('GET', `/dashboards/share-links/${pub.link.id}`)).status).toBe('disabled');
      expect(await errorOf('POST', `/dashboards/${dash.id}/share-links`, { name: 'x', mode: 'public' }, 403)).toBe(
        'An admin turned off public links: protect the link with a password or invite people instead',
      );
      // Protected links keep working.
      expect((await share(protectedLink.token)).json()).toMatchObject({ state: 'password' });

      await ok('PUT', '/dashboards/sharing-policy', { publicLinks: true, maxExpiryDays: 30 });
      expect((await share(pub.token)).statusCode).toBe(200);
      const err = (body: Json) => errorOf('POST', `/dashboards/${dash.id}/share-links`, body);
      expect(await err({ name: 'x', expiresAt: null })).toBe('Links must expire within 30 days');
      expect(await err({ name: 'x', expiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString() })).toBe('Links must expire within 30 days');
      const capped = await createLink({ name: 'Capped' });
      const left = Date.parse(capped.link.expiresAt!) - Date.now();
      expect(left).toBeGreaterThan(29 * 86_400_000);
      expect(left).toBeLessThanOrEqual(30 * 86_400_000);
    } finally {
      await ok('PUT', '/dashboards/sharing-policy', { publicLinks: true, embeds: true, maxExpiryDays: 0 });
    }
  });

  it('lets embeds be framed only by the sites they allow', async () => {
    const { token, link } = await createLink({ kind: 'embed', name: 'Wiki', options: { allowedOrigins: ['https://Wiki.example.com/', 'https://*.corp.example'] } });
    expect(link.options.allowedOrigins).toEqual(['https://wiki.example.com', 'https://*.corp.example']);

    const page = await call('GET', `/share/d/${token}`, null);
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['content-security-policy']).toBe("frame-ancestors 'self' https://wiki.example.com https://*.corp.example");
    expect(page.headers['x-frame-options']).toBeUndefined();
    expect(page.headers['x-robots-tag']).toBe('noindex, nofollow');

    const framed = (referer: string) => call('GET', `/share/d/${token}`, null, undefined, { headers: { 'sec-fetch-dest': 'iframe', referer } });
    const evil = await framed('https://evil.example/wiki/page');
    expect(evil.statusCode).toBe(403);
    expect(evil.body).toContain('This dashboard cannot be embedded on this site');
    expect((await framed('https://docs.corp.example/runbook')).statusCode).toBe(200);
    expect((await framed('https://wiki.example.com/Checkout')).statusCode).toBe(200);
    expect((await share(token)).statusCode).toBe(200);

    // Other links may only be framed by Opsvorn itself.
    const plain = await createLink({ name: 'Plain' });
    const normal = await call('GET', `/share/d/${plain.token}`, null);
    expect(normal.headers['content-security-policy']).toBe("frame-ancestors 'self'");
    expect(normal.headers['x-frame-options']).toBe('SAMEORIGIN');

    await ok('PUT', '/dashboards/sharing-policy', { embeds: false });
    try {
      const off = await share(token);
      expect(off.statusCode).toBe(403);
      expect(off.json()).toMatchObject({ state: 'disabled', error: 'Embedding dashboards is turned off on this Opsvorn server' });
      expect((await call('GET', `/share/d/${token}`, null)).headers['content-security-policy']).toBe("frame-ancestors 'self'");
      expect(await errorOf('POST', `/dashboards/${dash.id}/share-links`, { kind: 'embed', name: 'x' }, 403)).toBe('An admin turned off embedding dashboards in other sites');
      expect((await share(plain.token)).statusCode).toBe(200);
    } finally {
      await ok('PUT', '/dashboards/sharing-policy', { embeds: true });
    }
  });

  it('runs only the saved queries of shared widgets, within the range of the link', async () => {
    const { token } = await createLink({ name: 'Queries', options: selectable });
    const now = Date.now();
    const ask = (query: string, values: Record<string, string>, from = now - 3_600_000, to = now) =>
      share(token, '/widgets/lat/query', { body: { request: { queries: [{ name: 'a', source: 'metrics', query }], from, to, maxPoints: 60 }, values } });

    h.seen.length = 0;
    const staging = await ask('avg:checkout.latency{env:staging}', { env: 'staging' });
    expect(staging.statusCode, staging.body).toBe(200);
    expect((staging.json() as QueryResponse).series).toHaveLength(1);
    // A query the widget does not have runs the saved one; a value the link does not allow falls back.
    expect((await ask('avg:secret.metric{*}', {})).statusCode).toBe(200);
    expect((await ask('avg:checkout.latency{env:dev}', { env: 'dev' })).statusCode).toBe(200);
    expect(h.seen).toEqual(['avg:checkout.latency{env:staging}', 'avg:checkout.latency{env:prod}', 'avg:checkout.latency{env:prod}']);

    const wide = await ask('avg:checkout.latency{env:prod}', { env: 'prod' }, now - 30 * 86_400_000, now + 3_600_000);
    expect(wide.statusCode, wide.body).toBe(200);
    const r = wide.json() as QueryResponse;
    expect(r.to).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(r.to - r.from).toBeGreaterThanOrEqual(86_400_000);
    expect(r.to - r.from).toBeLessThanOrEqual(86_400_000 + 924_000 + r.step);
    const outside = await ask('avg:checkout.latency{env:prod}', { env: 'prod' }, now - 30 * 86_400_000, now - 20 * 86_400_000);
    expect(outside.statusCode).toBe(400);
    expect(outside.json().error).toBe('This time range is outside what the link shows');

    for (const id of ['logs', 'nope']) {
      const res = await share(token, `/widgets/${id}/query`, { body: { request: { queries: [], from: now - 60_000, to: now } } });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('This widget is not on the shared dashboard');
    }
    expect((await share(token, '/widgets/logs/logs', { body: { request: { query: 'service:checkout status:error', from: now - 60_000, to: now } } })).statusCode).toBe(404);

    const snap = await share(token, '/widgets/mon/snapshot');
    expect(snap.statusCode, snap.body).toBe(200);
    expect(snap.json()).toEqual({
      type: 'monitor_summary',
      counts: { down: 1, up: 1 },
      total: 2,
      display: 'both',
      monitors: [
        { name: 'Checkout DB', type: 'tcp', status: 'down', latencyMs: null },
        { name: 'Checkout API', type: 'http', status: 'up', latencyMs: 120 },
      ],
    });
  });

  it('rate limits widget data and password guesses', async () => {
    const { token } = await createLink({ name: 'Busy' });
    const guarded = await createLink({ name: 'Guarded', mode: 'password', password: 'guarded-pass' });
    PUBLIC_RATE_LIMITS.widgetPerLink = { max: 2, windowMs: 60_000 };
    PUBLIC_RATE_LIMITS.password = { max: 2, windowMs: 60_000 };
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) statuses.push((await share(token, '/widgets/mon/snapshot', { ip: '10.7.7.7' })).statusCode);
      expect(statuses).toEqual([200, 200, 429]);
      const limited = await share(token, '/widgets/mon/snapshot', { ip: '10.7.7.8' });
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error).toMatch(/^Too many requests: try again in \d+s$/);

      const guesses: number[] = [];
      for (let i = 0; i < 3; i++) guesses.push((await share(guarded.token, '/auth/password', { body: { password: 'wrong password' }, ip: '10.9.9.9' })).statusCode);
      expect(guesses).toEqual([401, 401, 429]);
      // Someone else can still sign in.
      expect((await share(guarded.token, '/auth/password', { body: { password: 'guarded-pass' }, ip: '10.9.9.10' })).statusCode).toBe(200);
    } finally {
      PUBLIC_RATE_LIMITS.widgetPerLink = { ...savedLimits.widgetPerLink };
      PUBLIC_RATE_LIMITS.password = { ...savedLimits.password };
    }
  });

  // Last in this block: it revokes every embed.
  it('lets only admins revoke every link of a kind at once', async () => {
    const embed = await createLink({ name: 'Wiki', kind: 'embed' });
    const wall = await createLink({ name: 'Wall' });
    expect(await errorOf('POST', '/dashboards/share-links/bulk-revoke', { all: true, kind: 'embed' }, 403, rita)).toBe('Only admins can revoke every link at once');
    expect((await share(embed.token)).statusCode).toBe(200);
    expect((await ok<{ revoked: number }>('POST', '/dashboards/share-links/bulk-revoke', { all: true, kind: 'embed' })).revoked).toBeGreaterThanOrEqual(1);
    expect((await share(embed.token)).statusCode).toBe(410);
    expect((await share(wall.token)).statusCode).toBe(200);
  });
});
