// Error tracking through the API: intake and grouping, the issue lifecycle (resolve in the next
// release, regressions, ignores), merge and unmerge, fingerprint and ownership rules, releases with
// suspect commits and crash-free rates, issue alerts that page on-call, webhooks, roles, saved
// searches, comments and incidents.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, serviceDefinitions, services } from '../src/db/schema';
import { evaluateAlertRules } from '../src/telemetry/errors/alerts';
import { deliverWebhooks, signPayload } from '../src/telemetry/errors/integrations';
import { expireIgnores } from '../src/telemetry/errors/maintenance';
import { recordSessions } from '../src/telemetry/errors/releases';
import { bootRum, type Json, type RumHarness } from './rum-helpers';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let h: RumHarness;
let seq = 0;

beforeAll(async () => {
  h = await bootRum();
});

afterAll(async () => {
  await h?.close();
});

const nodeStack = (type: string, message: string, frames: Array<[fn: string, file: string, line: number]>) =>
  `${type}: ${message}\n${frames.map(([fn, file, line]) => `    at ${fn} (${file}:${line}:17)`).join('\n')}`;

const priceStack = (line = 42) =>
  nodeStack('TypeError', "Cannot read properties of undefined (reading 'amount')", [
    ['applyDiscount', '/app/src/cart/price.ts', line],
    ['handleCheckout', '/app/src/routes/checkout.ts', 88],
  ]);

function ev(p: Json = {}): Json {
  seq++;
  return { eventId: `evt-${seq}`, service: 'checkout', env: 'prod', release: '2.14.1', platform: 'node', stack: priceStack(), ...p };
}

const send = (events: Json | Json[]) => h.api<Json>('POST', '/errors/events', events);
const detail = (ref: string) => h.api<Json>('GET', `/errors/issues/${ref}`);
const patch = (ref: string, body: Json) => h.api<Json>('PATCH', `/errors/issues/${ref}`, body);
const alertsOf = (issueId: string) => h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, `errors:${issueId}`));

let priceRef = '';
let priceId = '';

describe('intake and the inbox', () => {
  it('groups occurrences into one issue and drops retried events', async () => {
    const res = await send([
      ev({ eventId: 'grp-1', user: { id: 'u1', email: 'ada@example.com' } }),
      ev({ eventId: 'grp-2', user: { id: 'u2' }, stack: priceStack(47) }),
      ev({ eventId: 'grp-3', user: { id: 'u1', email: 'ada@example.com' } }),
    ]);
    expect(res).toMatchObject({ accepted: 3, rejected: 0, duplicates: 0 });
    expect(new Set(res.events.map((e: Json) => e.issueId)).size).toBe(1);
    expect(res.events[0]).toMatchObject({ isNew: true, regressed: false, duplicate: false });
    priceId = res.events[0].issueId;

    const retry = await send(ev({ eventId: 'grp-1', user: { id: 'u1' } }));
    expect(retry).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(retry.events[0]).toMatchObject({ duplicate: true, issueId: priceId });

    const inbox = await h.api<Json>('GET', '/errors/issues');
    expect(inbox.total).toBe(1);
    expect(inbox.counts).toMatchObject({ unresolved: 1, all: 1 });
    const [row] = inbox.issues;
    expect(row).toMatchObject({
      id: priceId,
      service: 'checkout',
      errorType: 'TypeError',
      title: "TypeError: Cannot read properties of undefined (reading 'amount')",
      culprit: 'applyDiscount in src/cart/price.ts',
      count: 3,
      userCount: 2,
      sources: ['sdk'],
      envs: ['prod'],
      status: 'unresolved',
      isNew: true,
      windowCount: 3,
    });
    expect(row.spark.reduce((a: number, b: number) => a + b, 0)).toBe(3);
    priceRef = `ERR-${row.shortId}`;
  });

  it('rejects invalid events and reports why', async () => {
    const res = await h.apiRaw('POST', '/errors/events', { message: 'no service' });
    expect(res.statusCode).toBe(400);
    const mixed = await send([ev({ eventId: 'ok-1' }), { message: 'no service' }]);
    expect(mixed).toMatchObject({ accepted: 1, rejected: 1 });
    expect(mixed.errors[0]).toMatch(/service/i);
  });

  it('searches the inbox', async () => {
    const q = async (query: string) => (await h.api<Json>('GET', `/errors/issues?status=all&q=${encodeURIComponent(query)}`)).issues.map((i: Json) => i.id);
    expect(await q('type:TypeError')).toEqual([priceId]);
    expect(await q('service:payments')).toEqual([]);
    expect(await q('reading amount')).toEqual([priceId]);
    expect(await q(`id:${priceRef}`)).toEqual([priceId]);
    expect(await q('user.email:ada@example.com')).toEqual([priceId]);
    expect(await q('release:2.14.1 env:prod is:unresolved')).toEqual([priceId]);
    expect(await q('events:>10')).toEqual([]);
    expect((await h.apiRaw('GET', `/errors/issues?q=${encodeURIComponent('service:(')}`)).statusCode).toBe(400);
  });

  it('sorts by trend: growth in the second half of the range', async () => {
    const now = Date.now();
    const stack = (type: string) => nodeStack(type, 'trend check', [['run', `/app/src/${type}.ts`, 3]]);
    await send([
      ...Array.from({ length: 5 }, () => ev({ service: 'trendsvc', stack: stack('FadingError'), ts: now - 10 * DAY })),
      ev({ service: 'trendsvc', stack: stack('FadingError'), ts: now - HOUR }),
      ...Array.from({ length: 3 }, () => ev({ service: 'trendsvc', stack: stack('GrowingError'), ts: now - HOUR })),
    ]);
    const types = async (sort: string) => (await h.api<Json>('GET', `/errors/issues?q=service:trendsvc&sort=${sort}`)).issues.map((i: Json) => i.errorType);
    expect(await types('events')).toEqual(['FadingError', 'GrowingError']);
    expect(await types('trend')).toEqual(['GrowingError', 'FadingError']);
  });

  it('shows an issue with its latest event, breakdowns, users and timeline', async () => {
    const d = await detail(priceRef);
    expect(d.issue).toMatchObject({ id: priceId, count: 4, userCount: 2 });
    expect(d.latestEvent.frames[0]).toMatchObject({ function: 'applyDiscount', inApp: true });
    expect(d.envs).toEqual([{ env: 'prod', count: 4 }]);
    expect(d.releases.map((r: Json) => r.release)).toEqual(['2.14.1']);
    expect(d.stats24h.reduce((a: number, b: Json) => a + b.count, 0)).toBe(4);
    expect(d.activity.map((a: Json) => a.kind)).toContain('first_seen');

    const events = await h.api<Json>('GET', `/errors/issues/${priceRef}/events?limit=2`);
    expect(events.events).toHaveLength(2);
    expect(events.next).toBeTruthy();
    const rest = await h.api<Json>('GET', `/errors/issues/${priceRef}/events?limit=10&cursor=${encodeURIComponent(events.next)}`);
    expect(rest.events).toHaveLength(2);
    expect(rest.next).toBeNull();

    const latest = await h.api<Json>('GET', `/errors/issues/${priceRef}/events/latest`);
    expect(latest.event ?? latest).toBeTruthy();

    const people = await h.api<Json>('GET', `/errors/issues/${priceRef}/users`);
    expect(people.users).toHaveLength(2);
    // Named by the e-mail their events carry, else by id.
    expect(people.users.map((u: Json) => [u.display, u.id]).sort()).toEqual([
      ['ada@example.com', 'u1'],
      ['u2', 'u2'],
    ]);
  });
});

describe('issue lifecycle', () => {
  it('resolves in the next release and regresses when a newer release still fails', async () => {
    let d = await patch(priceRef, { resolve: { mode: 'next_release' } });
    expect(d.issue).toMatchObject({ status: 'resolved', resolveMode: 'next_release' });

    // Pods still running 2.14.1 keep failing: not a regression.
    let r = await send(ev());
    expect(r.events[0]).toMatchObject({ issueId: priceId, regressed: false });
    expect((await detail(priceRef)).issue.status).toBe('resolved');

    // 2.14.2 still fails: the fix didn't work.
    r = await send(ev({ release: '2.14.2' }));
    expect(r.events[0]).toMatchObject({ issueId: priceId, regressed: true });
    d = await detail(priceRef);
    expect(d.issue).toMatchObject({ status: 'unresolved', regressedInRelease: '2.14.2', isRegressed: true });
    expect(d.activity.map((a: Json) => a.kind)).toEqual(expect.arrayContaining(['resolved', 'regression']));
  });

  it('comes back from an ignore after N more occurrences, or when the time is up', async () => {
    let d = await patch(priceRef, { ignore: { count: 2 } });
    expect(d.issue.status).toBe('ignored');
    // The inbox lists unresolved issues unless a tab is picked or the search names statuses; tab counts match the lists.
    const inbox = (query: string, status = '') => h.api<Json>('GET', `/errors/issues?q=${encodeURIComponent(query)}${status && `&status=${status}`}`);
    expect(await inbox(`id:${priceRef}`)).toMatchObject({ status: 'unresolved', total: 0, counts: { ignored: 1, all: 1 } });
    const either = await inbox(`id:${priceRef} (is:resolved OR is:ignored)`);
    expect(either).toMatchObject({ status: 'all', total: 1, counts: { unresolved: 0, ignored: 1, all: 1 } });
    expect(either.issues.map((i: Json) => i.id)).toEqual([priceId]);
    expect((await inbox(`id:${priceRef} -is:resolved`)).issues.map((i: Json) => i.id)).toEqual([priceId]);
    expect(await inbox(`id:${priceRef} is:ignored`, 'unresolved')).toMatchObject({ status: 'unresolved', total: 0, issues: [] });
    await send(ev());
    expect((await detail(priceRef)).issue.status).toBe('ignored');
    await send(ev());
    d = await detail(priceRef);
    expect(d.issue.status).toBe('unresolved');
    expect(d.activity.find((a: Json) => a.kind === 'unignored')?.text).toContain('2 more times');

    await patch(priceRef, { ignore: { minutes: 30 } });
    expect(await expireIgnores(h.opsvorn.ctx, Date.now() + 10 * MINUTE)).toBe(0);
    expect(await expireIgnores(h.opsvorn.ctx, Date.now() + 31 * MINUTE)).toBe(1);
    expect((await detail(priceRef)).issue.status).toBe('unresolved');
  });

  it('merges issues, then unmerges a fingerprint back out', async () => {
    const moneyStack = nodeStack('RangeError', 'Invalid currency code', [['formatMoney', '/app/src/cart/money.ts', 12]]);
    const totalsStack = nodeStack('RangeError', 'Invalid currency code', [['formatTotal', '/app/src/cart/totals.ts', 30]]);
    const a = await send(ev({ stack: moneyStack }));
    const b = await send([ev({ stack: totalsStack }), ev({ stack: totalsStack })]);
    const ia: string = a.events[0].issueId;
    const ib: string = b.events[0].issueId;
    expect(ia).not.toBe(ib);

    const similar = await h.api<Json>('GET', `/errors/issues/${ia}/similar`);
    expect(similar.issues.map((i: Json) => i.issue.id)).toContain(ib);
    expect(similar.issues.find((i: Json) => i.issue.id === ib)).toMatchObject({ message: 1, frames: 0 });

    const merged = await h.api<Json>('POST', '/errors/issues/merge', { target: ia, ids: [ib] });
    expect(merged).toMatchObject({ target: { id: ia }, merged: 1 });
    // The merged issue redirects to its target, and its fingerprint keeps landing there.
    expect((await detail(ib)).issue.id).toBe(ia);
    expect((await send(ev({ stack: totalsStack }))).events[0].issueId).toBe(ia);
    let d = await detail(ia);
    expect(d.issue.count).toBe(4);
    expect(d.merged.map((m: Json) => m.id)).toEqual([ib]);
    expect(d.fingerprints).toHaveLength(2);
    const moved = d.fingerprints.find((f: Json) => !f.own);
    expect(moved).toMatchObject({ count: 3, origin: { id: ib } });
    const inbox = await h.api<Json>('GET', '/errors/issues?status=all&q=RangeError');
    expect(inbox.issues.map((i: Json) => i.id)).toEqual([ia]);

    const un = await h.api<Json>('POST', `/errors/issues/${ia}/unmerge`, { fingerprints: [moved.fingerprint] });
    expect(un.issues).toEqual([expect.objectContaining({ id: ib, fingerprint: moved.fingerprint })]);
    d = await detail(ia);
    expect(d.issue.count).toBe(1);
    expect(d.fingerprints).toHaveLength(1);
    const back = await detail(ib);
    expect(back.issue).toMatchObject({ id: ib, count: 3, mergedIntoId: null });
    expect((await h.apiRaw('POST', `/errors/issues/${ib}/unmerge`, { fingerprints: [moved.fingerprint] })).statusCode).toBe(400);
  });
});

describe('rules', () => {
  it('groups events by fingerprint rules, with a templated title', async () => {
    const rule = await h.api<Json>('POST', '/errors/fingerprint-rules', {
      name: 'Gateway timeouts',
      matchers: [{ field: 'type', pattern: 'GatewayTimeout*' }],
      fingerprint: 'gateway-timeouts',
      title: 'Gateway timeouts in {{ service }}',
    });
    expect(rule.id).toBeTruthy();
    const r = await send([
      ev({ stack: nodeStack('GatewayTimeoutError', 'stripe timed out after 30000ms', [['charge', '/app/src/pay/stripe.ts', 10]]) }),
      ev({ stack: nodeStack('GatewayTimeoutError', 'adyen timed out', [['authorize', '/app/src/pay/adyen.ts', 77]]) }),
    ]);
    expect(r.events[0].issueId).toBe(r.events[1].issueId);
    expect((await detail(r.events[0].issueId)).issue.title).toBe('Gateway timeouts in checkout');
    expect((await h.apiRaw('POST', '/errors/fingerprint-rules', { name: 'Bad', matchers: [{ field: 'nope', pattern: 'x' }], fingerprint: 'x' })).statusCode).toBe(400);
  });

  it('auto-assigns new issues from CODEOWNERS, then from the service catalog', async () => {
    const imported = await h.api<Json>('POST', '/errors/ownership-rules/codeowners', {
      text: '# Owners\n*.md @acme/docs\n/src/cart/ @acme/checkout\n/src/pay/* @acme/payments\n',
    });
    expect(imported.rules).toBe(3);
    const r = await send(ev({ stack: nodeStack('SyntaxError', 'Unexpected token < in JSON', [['parseCart', '/app/src/cart/storage.ts', 5]]) }));
    const d = await detail(r.events[0].issueId);
    expect(d.issue.assignee).toBe('team:checkout');
    expect(d.activity.find((a: Json) => a.kind === 'assigned')?.data).toMatchObject({ auto: true, reason: 'codeowners' });
    expect(d.owners.owners).toContain('team:checkout');

    // Nested under src/pay/*: no CODEOWNERS match (a single star covers direct children only).
    await h.opsvorn.ctx.db.insert(serviceDefinitions).values({ service: 'checkout-workers', team: 'fulfilment' });
    const w = await send(ev({ service: 'checkout-workers', stack: nodeStack('Error', 'label printer offline', [['print', '/app/src/pay/labels/print.ts', 9]]) }));
    expect((await detail(w.events[0].issueId)).issue.assignee).toBe('team:fulfilment');
  });
});

describe('releases', () => {
  it('finds suspect commits and compares crash-free rates between releases', async () => {
    const now = Date.now();
    const older = await h.apiRaw('POST', '/errors/releases', { service: 'checkout', version: '2.14.0', deployedAt: now - 2 * DAY });
    expect(older.statusCode).toBe(201);
    const current = await h.apiRaw('POST', '/errors/releases', {
      service: 'checkout',
      version: 'checkout@2.14.1',
      repoUrl: 'https://git.example.com/acme/shop',
      commits: [
        { sha: 'aaaaaaa1', message: 'docs: update the README', author: 'Dee', files: ['README.md'] },
        { sha: 'ccccccc3', message: 'refactor price rounding', author: 'Pat <pat@example.com>', files: ['src/cart/price.ts'] },
      ],
    });
    expect(current.statusCode).toBe(200);

    const d = await detail(priceRef);
    expect(d.suspectCommits[0]).toMatchObject({ sha: 'ccccccc3', message: 'refactor price rounding', release: '2.14.1', url: 'https://git.example.com/acme/shop/commit/ccccccc3' });
    expect(d.suspectCommits).toHaveLength(1);

    await recordSessions(h.opsvorn.ctx, [
      { service: 'checkout', env: 'prod', release: '2.14.0', ts: now - HOUR, started: 200, errored: 6, crashed: 2, abnormal: 0 },
      { service: 'checkout', env: 'prod', release: '2.14.1', ts: now - HOUR, started: 100, errored: 15, crashed: 10, abnormal: 0 },
    ]);
    const { releases } = await h.api<Json>('GET', '/errors/releases?service=checkout');
    const byVersion = new Map(releases.map((r: Json) => [r.version, r]));
    expect(byVersion.get('2.14.0')).toMatchObject({ sessions: 200, crashedSessions: 2, crashFreeSessions: 99, events: 0 });
    expect(byVersion.get('2.14.1')).toMatchObject({ sessions: 100, crashFreeSessions: 90, commitCount: 2 });
    expect((byVersion.get('2.14.1') as Json).events).toBeGreaterThan(0);

    const cmp = await h.api<Json>('GET', '/errors/releases/compare?service=checkout&a=2.14.0&b=2.14.1');
    expect(cmp.delta.crashFreeSessions).toBe(-9);
    expect(cmp.onlyInA).toEqual([]);
    expect(cmp.onlyInB.map((i: Json) => i.id)).toContain(priceId);

    const rel = await h.api<Json>('GET', '/errors/releases/detail?service=checkout&version=2.14.1');
    expect(rel.previous?.version).toBe('2.14.0');
    expect(rel.newIssues.map((i: Json) => i.id)).toContain(priceId);
    expect(rel.release.commits).toHaveLength(2);
    const inB = cmp.onlyInB.find((i: Json) => i.id === priceId);
    expect(inB.releaseCount).toBeGreaterThan(0);
    expect(inB.releaseCount).toBe(rel.topIssues.find((i: Json) => i.id === priceId).releaseCount);
    expect(rel.newIssues.find((i: Json) => i.id === priceId).releaseCount).toBe(inB.releaseCount);
  });
});

describe('issue alerts', () => {
  let issueId = '';
  let ruleId = '';
  const ledgerStack = nodeStack('LedgerError', 'balance mismatch on account 4411', [['post', '/app/lib/ledger.js', 40]]);

  it('pages on-call once per issue and resolves the page with the issue', async () => {
    const [svc] = await h.opsvorn.ctx.db.insert(services).values([{ name: 'Payments' }]).returning();
    await h.opsvorn.ctx.db.insert(serviceDefinitions).values({ service: 'payments', team: 'payments', oncallServiceId: svc!.id });
    const rule = await h.api<Json>('POST', '/errors/alert-rules', {
      name: 'Payments error burst',
      trigger: 'frequency',
      threshold: 3,
      windowMinutes: 10,
      page: true,
      severity: 'critical',
      filters: { services: ['payments'] },
    });
    ruleId = rule.id;
    expect((await h.apiRaw('POST', '/errors/alert-rules', { name: 'Bad', trigger: 'spike', threshold: 1 })).statusCode).toBe(400);

    const r = await send(Array.from({ length: 5 }, () => ev({ service: 'payments', stack: ledgerStack })));
    issueId = r.events[0].issueId;
    const preview = await h.api<Json>('POST', '/errors/alert-rules/preview', { trigger: 'frequency', threshold: 3, windowMinutes: 10, filters: { services: ['payments'] } });
    expect(preview.issues).toEqual([expect.objectContaining({ issueId, value: 5 })]);
    // "At least N": reaching the threshold exactly is enough.
    expect((await h.api<Json>('POST', '/errors/alert-rules/preview', { trigger: 'frequency', threshold: 5, windowMinutes: 10, filters: { services: ['payments'] } })).issues).toHaveLength(1);

    expect(await evaluateAlertRules(h.opsvorn.ctx)).toMatchObject({ fired: 1 });
    let pages = await alertsOf(issueId);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ serviceId: svc!.id, status: 'triggered', source: 'errors' });
    expect(pages[0]!.summary).toContain('LedgerError');

    // Still above the threshold: no second page.
    await send(ev({ service: 'payments', stack: ledgerStack }));
    expect(await evaluateAlertRules(h.opsvorn.ctx)).toMatchObject({ fired: 0 });
    expect(await alertsOf(issueId)).toHaveLength(1);

    const d = await detail(issueId);
    expect(d.issue.assignee).toBe('team:payments');
    expect(d.alerts).toEqual([expect.objectContaining({ ruleId, open: true, alertId: pages[0]!.id })]);
    expect(d.activity.find((a: Json) => a.kind === 'alert')?.text).toContain('paged on-call');

    await patch(issueId, { status: 'resolved' });
    pages = await alertsOf(issueId);
    expect(pages[0]!.status).toBe('resolved');
    expect((await detail(issueId)).alerts[0].open).toBe(false);
  });

  it('resolves the page once the condition clears for a whole window', async () => {
    await patch(issueId, { status: 'unresolved' });
    await send(Array.from({ length: 4 }, () => ev({ service: 'payments', stack: ledgerStack })));
    expect(await evaluateAlertRules(h.opsvorn.ctx)).toMatchObject({ fired: 1 });
    const open = (await alertsOf(issueId)).filter((a) => a.status !== 'resolved');
    expect(open).toHaveLength(1);

    const later = await evaluateAlertRules(h.opsvorn.ctx, Date.now() + 25 * MINUTE);
    expect(later).toMatchObject({ fired: 0, resolved: 1 });
    expect((await alertsOf(issueId)).every((a) => a.status === 'resolved')).toBe(true);
  });

  it('closes the alerts of a rule when it is disabled', async () => {
    await send(Array.from({ length: 4 }, () => ev({ service: 'payments', stack: ledgerStack })));
    expect(await evaluateAlertRules(h.opsvorn.ctx)).toMatchObject({ fired: 1 });
    expect((await alertsOf(issueId)).filter((a) => a.status !== 'resolved')).toHaveLength(1);
    const rule = await h.api<Json>('PUT', `/errors/alert-rules/${ruleId}`, {
      name: 'Payments error burst',
      trigger: 'frequency',
      threshold: 3,
      windowMinutes: 10,
      page: true,
      enabled: false,
      filters: { services: ['payments'] },
    });
    expect(rule.enabled).toBe(false);
    expect((await alertsOf(issueId)).every((a) => a.status === 'resolved')).toBe(true);
  });
});

describe('webhooks', () => {
  let server: Server;
  const got: Array<{ headers: IncomingHttpHeaders; body: string }> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString('utf8')));
      req.on('end', () => {
        got.push({ headers: req.headers, body });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('delivers signed issue events', async () => {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    const hook = await h.api<Json>('POST', '/errors/webhooks', { name: 'Tracker', url, secret: 's3cret', events: ['issue.created', 'issue.resolved'] });
    expect(JSON.stringify(hook)).not.toContain('s3cret');
    expect(await deliverWebhooks(h.opsvorn.ctx, { lagMs: 0 })).toBe(0);

    const r = await send(ev({ service: 'search', stack: nodeStack('ElasticError', 'index missing', [['query', '/app/lib/search.js', 3]]) }));
    const id: string = r.events[0].issueId;
    await patch(id, { assignee: 'me' });
    await patch(id, { status: 'resolved' });
    expect(await deliverWebhooks(h.opsvorn.ctx, { lagMs: 0 })).toBe(2);
    expect(got.map((g) => g.headers['x-opsvorn-event'])).toEqual(['issue.created', 'issue.resolved']);
    for (const g of got) expect(g.headers['x-opsvorn-signature']).toBe(signPayload('s3cret', g.body));
    expect(JSON.parse(got[0]!.body)).toMatchObject({ event: 'issue.created', issue: { id, service: 'search', url: `http://opsvorn.test/errors/issues/${id}` } });
    expect(JSON.parse(got[1]!.body)).toMatchObject({ event: 'issue.resolved', issue: { status: 'resolved', assigneeName: 'Olive Owner' } });
    expect(await deliverWebhooks(h.opsvorn.ctx, { lagMs: 0 })).toBe(0);

    const ping = await h.api<Json>('POST', `/errors/webhooks/${hook.id}/test`);
    expect(ping).toMatchObject({ status: 204, error: null });
    expect(got[2]!.headers['x-opsvorn-event']).toBe('ping');
  });
});

describe('roles and collaboration', () => {
  it('lets viewers read, responders triage and admins change rules', async () => {
    const viewer = await h.addUser('Vera', 'viewer');
    const responder = await h.addUser('Rory', 'responder');
    const { issues } = await h.api<Json>('GET', '/errors/issues?status=all', undefined, viewer.cookie);
    expect(issues.length).toBeGreaterThan(1);
    const [one, two] = issues as Json[];
    const status = async (method: string, path: string, body: unknown, cookie: string) => (await h.apiRaw(method, path, body, cookie)).statusCode;

    expect(await status('PATCH', `/errors/issues/${one!.id}`, { status: 'resolved' }, viewer.cookie)).toBe(403);
    expect(await status('POST', '/errors/issues/merge', { ids: [one!.id, two!.id] }, viewer.cookie)).toBe(403);
    expect(await status('POST', '/errors/events', ev(), viewer.cookie)).toBe(403);
    expect(await status('POST', '/errors/alert-rules', { name: 'x', trigger: 'new_issue' }, responder.cookie)).toBe(403);
    expect(await status('POST', '/errors/fingerprint-rules', { name: 'x', matchers: [{ field: 'type', pattern: 'x' }], fingerprint: 'x' }, responder.cookie)).toBe(403);
    expect(await status('DELETE', `/errors/issues/${one!.id}`, undefined, responder.cookie)).toBe(403);
    expect(await status('GET', '/errors/webhooks', undefined, responder.cookie)).toBe(403);

    const res = await h.apiRaw('PATCH', `/errors/issues/${one!.id}`, { assignee: 'me', priority: 'high' }, responder.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().issue).toMatchObject({ assignee: `user:${responder.id}`, assigneeName: 'Rory', priority: 'high', priorityManual: true });
    const comment = await h.api<Json>('POST', `/errors/issues/${one!.id}/comments`, { text: 'Looking into it' }, responder.cookie);
    expect(comment.id).toBeTruthy();
    expect(await status('PATCH', `/errors/issues/${one!.id}/comments/${comment.id}`, { text: 'Not mine' }, (await h.addUser('Remy', 'responder')).cookie)).toBe(403);
    const d = await detail(one!.id);
    expect(d.activity.find((a: Json) => a.kind === 'comment')?.text).toBe('Looking into it');
  });

  it('keeps saved searches per user and reports facets and an overview', async () => {
    const saved = await h.api<Json>('POST', '/errors/saved-filters', { name: 'Checkout in prod', query: 'service:checkout env:prod', sort: 'events' });
    expect((await h.apiRaw('POST', '/errors/saved-filters', { name: 'Broken', query: 'service:(' })).statusCode).toBe(400);
    expect((await h.api<Json>('GET', '/errors/saved-filters')).filters.map((f: Json) => f.id)).toContain(saved.id);
    const other = await h.addUser('Otto', 'viewer');
    expect((await h.api<Json>('GET', '/errors/saved-filters', undefined, other.cookie)).filters).toEqual([]);
    expect((await h.apiRaw('DELETE', `/errors/saved-filters/${saved.id}`, undefined, other.cookie)).statusCode).toBe(403);

    const facets = await h.api<Json>('GET', '/errors/facets');
    expect(facets.services.map((s: Json) => s.value)).toEqual(expect.arrayContaining(['checkout', 'payments', 'search']));
    expect(facets.sources).toEqual(expect.arrayContaining([expect.objectContaining({ value: 'sdk' })]));
    expect(facets.teams).toEqual(expect.arrayContaining(['checkout', 'payments']));

    const overview = await h.api<Json>('GET', '/errors/overview');
    expect(overview.events).toBeGreaterThan(20);
    expect(overview.issues).toBeGreaterThan(4);
    expect(overview.series.length).toBeGreaterThan(10);
    const scoped = await h.api<Json>('GET', '/errors/overview?q=service:payments');
    expect(scoped.issues).toBe(1);
  });

  it('writes the issue up for a tracker and declares an incident from it', async () => {
    const w = await h.api<Json>('GET', `/errors/issues/${priceRef}/writeup?flavor=markdown`);
    expect(w.title).toBe(`[${priceRef}] TypeError: Cannot read properties of undefined (reading 'amount')`);
    expect(w.body).toContain('applyDiscount');
    expect(w.url).toBe(`http://opsvorn.test/errors/issues/${priceId}`);

    const res = await h.apiRaw('POST', `/errors/issues/${priceRef}/case`, { kind: 'incident' });
    expect(res.statusCode).toBe(201);
    const { link } = res.json();
    expect(link).toMatchObject({ kind: 'incident' });
    expect((await detail(priceRef)).issue.links).toEqual([expect.objectContaining({ kind: 'incident', id: link.id })]);

    const linked = await h.apiRaw('POST', `/errors/issues/${priceRef}/links`, { kind: 'github', id: 'acme/shop#42', url: 'https://github.com/acme/shop/issues/42' });
    expect(linked.statusCode).toBe(201);
    expect((await detail(priceRef)).issue.links).toHaveLength(2);
  });

  it('opens a case in case management once a case project exists', async () => {
    await h.api<Json>('POST', '/case-projects', { key: 'ERR', name: 'Error follow-ups' });
    const res = await h.apiRaw('POST', `/errors/issues/${priceRef}/case`, {});
    expect(res.statusCode).toBe(201);
    const { link } = res.json();
    expect(link).toMatchObject({ kind: 'case', url: expect.stringMatching(/^\/cases\/ERR-\d+$/) });
    const c = await h.api<Json>('GET', `/cases/${link.url.split('/').pop()}`);
    expect(c.case ?? c).toMatchObject({ priority: expect.stringMatching(/^P[2-4]$/), labels: expect.arrayContaining(['error-tracking']) });
    expect((await detail(priceRef)).issue.links).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'case', id: link.id })]));
  });
});
