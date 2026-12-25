// The flag management API end to end: targeting changes with versions, approvals and schedules,
// segments, the simulator, progressive rollouts and their guards, experiments, hygiene,
// archiving, environments, SDK keys and roles.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, auditLog, channels, featureFlags, flagChanges, flagEnvConfigs, flagRollouts, flagUsage, monitors, services } from '../src/db/schema';
import { createAlert } from '../src/engine/alerts';
import { runDueChanges } from '../src/flags/changes';
import { checkGuards, runRollouts } from '../src/flags/rollouts';
import type { ExperimentResults, FlagChange, FlagDetail, FlagEnvironment, FlagExperiment, FlagListResponse, FlagRolloutInfo, FlagSegment, RolloutEvent } from '../src/shared/flags';
import { setTelemetryQueryOverride } from '../src/telemetry/query';
import { bootFlags, type FlagsHarness, type Json } from './flags-helpers';

let h: FlagsHarness;
let ada: { id: string; cookie: string };
let grace: { id: string; cookie: string };
let vic: { id: string; cookie: string };
let hookServer: http.Server;
let hookUrl: string;
const hooks: Json[] = [];

const DAY = 86_400_000;
const status = async (method: string, path: string, body?: unknown, cookie?: string) => (await h.apiRaw(method, path, body, cookie)).statusCode;
const flag = (key: string) => h.api<FlagDetail>('GET', `/flags/${key}`);

beforeAll(async () => {
  hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hooks.push(JSON.parse(body));
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`;
  h = await bootFlags();
  ada = await h.addUser('Ada', 'responder');
  grace = await h.addUser('Grace', 'responder');
  vic = await h.addUser('Vic', 'viewer');
});

afterAll(async () => {
  setTelemetryQueryOverride(null);
  await h?.close();
  hookServer?.closeAllConnections();
  await new Promise((resolve) => hookServer?.close(resolve));
});

describe('flags', () => {
  it('creates boolean flags with defaults, off in every environment', async () => {
    const created = await h.createFlag({ key: 'new-checkout', name: 'New checkout', tags: ['checkout', 'checkout', ' web '] });
    expect(created).toMatchObject({
      key: 'new-checkout',
      type: 'boolean',
      temporary: true,
      archived: false,
      tags: ['checkout', 'web'],
      owner: { id: h.ownerId },
      defaultOnVariation: 'on',
      defaultOffVariation: 'off',
    });
    expect(created.variations.map((v) => [v.key, v.value])).toEqual([
      ['on', true],
      ['off', false],
    ]);
    expect(Object.keys(created.envs).sort()).toEqual(['development', 'production', 'staging']);
    for (const env of Object.values(created.envs)) expect(env).toMatchObject({ enabled: false, serving: 'off', version: 1, pending: 0, rollout: null });

    const list = await h.api<FlagListResponse>('GET', '/flags');
    expect(list.environments.map((e) => [e.key, e.production])).toEqual([
      ['production', true],
      ['staging', false],
      ['development', false],
    ]);
    expect(list.flags.map((f) => f.key)).toContain('new-checkout');

    expect(await status('POST', '/flags', { key: 'segments' })).toBe(400);
    expect(await status('POST', '/flags', { key: 'bad key!' })).toBe(400);
    expect(await status('POST', '/flags', { key: 'new-checkout' })).toBe(409);
    expect(await status('POST', '/flags', { key: 'theme', type: 'string' })).toBe(400);
    const theme = await h.createFlag({
      key: 'theme',
      type: 'string',
      temporary: false,
      variations: [
        { key: 'light', value: 'light' },
        { key: 'dark', value: 'dark' },
      ],
    });
    expect(theme).toMatchObject({ type: 'string', defaultOnVariation: 'light', defaultOffVariation: 'dark' });
  });

  it('changes targeting with versions, change events and audit entries', async () => {
    const on = await h.configure('new-checkout', 'staging', { enabled: true }, { comment: 'QA is ready' });
    expect(on).toMatchObject({ status: 'applied', change: { kind: 'toggle', status: 'applied', comment: 'QA is ready' } });
    expect(on.flag.envs.staging).toMatchObject({ enabled: true, serving: 'on', version: 2 });
    expect(on.flag.envs.production.enabled).toBe(false);

    expect((await h.configure('new-checkout', 'staging', {})).status).toBe('unchanged');
    expect(await status('PUT', '/flags/new-checkout/envs/staging', { config: { ...on.flag.envs.staging.config, enabled: false }, baseVersion: 1 })).toBe(409);

    const split = await h.configure('new-checkout', 'staging', { fallthrough: { rollout: { weights: [{ variation: 'on', weight: 10_000 }, { variation: 'off', weight: 90_000 }] } } }, { baseVersion: 2 });
    expect(split).toMatchObject({ status: 'applied', change: { kind: 'config' } });
    expect(split.flag.envs.staging).toMatchObject({ serving: 'on 10% / off 90%', version: 3 });
    expect(await status('PUT', '/flags/new-checkout/envs/staging', { config: { ...split.flag.envs.staging.config, fallthrough: { rollout: { weights: [{ variation: 'on', weight: 10 }] } } } })).toBe(400);

    const { events } = await h.api<{ events: Array<{ title: string; kind: string; tags: Record<string, string> }> }>('GET', `/events?kind=feature_flag&limit=1000&to=${Date.now() + 60_000}`);
    const titles = events.map((e) => e.title);
    expect(titles).toContain('Flag new-checkout created');
    expect(titles.some((t) => t.startsWith('Flag new-checkout (staging): '))).toBe(true);
    expect(events.find((e) => e.title.startsWith('Flag new-checkout (staging)'))?.tags).toMatchObject({ flag: 'new-checkout', env: 'staging' });

    const audit = await h.opsvorn.ctx.db.select().from(auditLog).where(eq(auditLog.entityType, 'feature_flag'));
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['flag.create', 'flag.toggle', 'flag.config']));

    const history = await h.api<FlagChange[]>('GET', '/flags/new-checkout/changes');
    expect(history.map((c) => c.kind)).toEqual(['config', 'toggle', 'create']);
    expect(history[1]).toMatchObject({ envKey: 'staging', requestedBy: { id: h.ownerId }, before: { enabled: false }, after: { enabled: true } });
  });

  it('rejects unknown segments, unknown prerequisites and prerequisite cycles', async () => {
    const rule = (values: string[]) => ({ conditions: [{ attribute: '', op: 'in_segment', values }], serve: { variation: 'light' } });
    const unknown = await h.apiRaw('PUT', '/flags/theme/envs/staging', { config: { enabled: true, offVariation: 'dark', fallthrough: { variation: 'light' }, rules: [rule(['nobody'])] } });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error).toMatch(/Segment "nobody" does not exist/);
    const base = (await flag('theme')).envs.staging!.config;
    expect(await status('PUT', '/flags/theme/envs/staging', { config: { ...base, prerequisites: [{ flagKey: 'missing', variations: ['on'] }] } })).toBe(400);

    await h.configure('theme', 'staging', { prerequisites: [{ flagKey: 'new-checkout', variations: ['on'] }] });
    const res = await h.apiRaw('PUT', '/flags/new-checkout/envs/staging', {
      config: { ...(await flag('new-checkout')).envs.staging!.config, prerequisites: [{ flagKey: 'theme', variations: ['light'] }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/cycle/);
    expect((await flag('new-checkout')).dependents).toEqual(['theme']);
    await h.configure('theme', 'staging', { prerequisites: [] });
  });

  it('needs a second person where changes need approval, except to turn a flag off', async () => {
    await h.api('PATCH', '/flags/environments/production', { requireApproval: true });
    const asked = await h.configure('new-checkout', 'production', { enabled: true }, { comment: 'Launch' }, ada.cookie);
    expect(asked).toMatchObject({ status: 'pending', change: { status: 'pending', requestedBy: { id: ada.id } } });
    expect(asked.flag.envs.production).toMatchObject({ enabled: false, pending: 1 });
    const id = asked.change.id as string;

    expect(await status('POST', `/flags/changes/${id}/approve`, {}, ada.cookie)).toBe(403);
    expect(await status('POST', `/flags/changes/${id}/approve`, {}, vic.cookie)).toBe(403);
    expect((await h.api<FlagChange[]>('GET', '/flags/changes?status=pending')).map((c) => c.id)).toEqual([id]);
    expect(await status('GET', '/flags/changes?status=waiting')).toBe(400);

    const approved = await h.api<FlagChange>('POST', `/flags/changes/${id}/approve`, { comment: 'Looks good' });
    expect(approved).toMatchObject({ status: 'applied', reviewedBy: { id: h.ownerId }, reviewComment: 'Looks good' });
    expect((await flag('new-checkout')).envs.production).toMatchObject({ enabled: true, pending: 0 });
    expect(await status('POST', `/flags/changes/${id}/approve`, {}, grace.cookie)).toBe(409);

    // The kill switch never waits.
    const off = await h.api<Json>('POST', '/flags/new-checkout/envs/production/toggle', { enabled: false, comment: 'Errors' }, ada.cookie);
    expect(off).toMatchObject({ status: 'applied', change: { kind: 'toggle' } });
    expect(off.flag.envs.production.enabled).toBe(false);

    // Rejected and cancelled requests change nothing.
    const again = await h.api<Json>('POST', '/flags/new-checkout/envs/production/toggle', { enabled: true }, ada.cookie);
    expect(again.status).toBe('pending');
    expect(await h.api<FlagChange>('POST', `/flags/changes/${again.change.id}/reject`, { comment: 'Not yet' }, grace.cookie)).toMatchObject({ status: 'rejected', reviewComment: 'Not yet' });
    const third = await h.api<Json>('POST', '/flags/new-checkout/envs/production/toggle', { enabled: true }, ada.cookie);
    expect(await status('POST', `/flags/changes/${third.change.id}/cancel`, {}, grace.cookie)).toBe(403);
    expect(await h.api<FlagChange>('POST', `/flags/changes/${third.change.id}/cancel`, {}, ada.cookie)).toMatchObject({ status: 'cancelled' });
    expect((await flag('new-checkout')).envs.production.enabled).toBe(false);

    // Rollouts there are for admins, who approve them by starting them.
    expect(await status('POST', '/flags/new-checkout/rollouts', { envKey: 'production', variation: 'on' }, ada.cookie)).toBe(403);

    // An approved change with a time waits for it.
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const timed = await h.api<Json>('POST', '/flags/new-checkout/envs/production/toggle', { enabled: true, scheduleAt: later }, ada.cookie);
    expect(timed.change).toMatchObject({ status: 'pending', scheduledFor: later });
    expect(await h.api<FlagChange>('POST', `/flags/changes/${timed.change.id}/approve`, {}, grace.cookie)).toMatchObject({ status: 'scheduled' });
    await h.opsvorn.ctx.db.update(flagChanges).set({ scheduledFor: new Date(Date.now() - 1000) }).where(eq(flagChanges.id, timed.change.id));
    expect(await runDueChanges(h.opsvorn.ctx)).toBe(1);
    expect((await flag('new-checkout')).envs.production.enabled).toBe(true);
    const done = (await h.api<FlagChange[]>('GET', '/flags/new-checkout/changes')).find((c) => c.id === timed.change.id);
    expect(done).toMatchObject({ status: 'applied', actor: 'schedule' });

    await h.api('POST', '/flags/new-checkout/envs/production/toggle', { enabled: false });
    await h.api('PATCH', '/flags/environments/production', { requireApproval: false });
  });

  it('applies scheduled changes when due and fails them when the flag moved on', async () => {
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const scheduled = await h.api<Json>('POST', '/flags/new-checkout/envs/staging/toggle', { enabled: false, scheduleAt: at });
    expect(scheduled).toMatchObject({ status: 'scheduled', change: { scheduledFor: at } });
    expect(scheduled.flag.envs.staging).toMatchObject({ enabled: true, scheduled: 1 });
    const cfg = scheduled.flag.envs.staging.config;
    const stale = await h.api<Json>('PUT', '/flags/new-checkout/envs/staging', { config: { ...cfg, fallthrough: { variation: 'off' } }, scheduleAt: at });
    expect(stale.status).toBe('scheduled');
    await h.configure('new-checkout', 'staging', { fallthrough: { variation: 'on' } });

    await h.opsvorn.ctx.db.update(flagChanges).set({ scheduledFor: new Date(Date.now() - 1000) }).where(sql`${flagChanges.id} in (${scheduled.change.id}, ${stale.change.id})`);
    expect(await runDueChanges(h.opsvorn.ctx)).toBe(2);
    const list = await h.api<FlagChange[]>('GET', '/flags/new-checkout/changes');
    // A toggle applies over newer edits; a config change made against an older version fails.
    expect(list.find((c) => c.id === scheduled.change.id)).toMatchObject({ status: 'applied', actor: 'schedule' });
    expect(list.find((c) => c.id === stale.change.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/changed after/) });
    expect((await flag('new-checkout')).envs.staging).toMatchObject({ enabled: false, serving: 'off' });
  });

  it('keeps segments in use and evaluates them in the simulator', async () => {
    const seg = await h.api<FlagSegment>('POST', '/flags/segments', {
      key: 'beta-testers',
      name: 'Beta testers',
      included: ['user-1'],
      excluded: ['user-2'],
      rules: [{ conditions: [{ attribute: 'email', op: 'ends_with', values: ['@acme.com'] }] }],
    });
    expect(seg).toMatchObject({ key: 'beta-testers', version: 1, usedBy: [] });
    expect(await status('POST', '/flags/segments', { key: 'beta-testers' })).toBe(409);

    await h.configure('new-checkout', 'staging', {
      enabled: true,
      fallthrough: { variation: 'off' },
      targets: [{ variation: 'on', values: ['vip-1'] }],
      rules: [{ name: 'Beta', conditions: [{ attribute: '', op: 'in_segment', values: ['beta-testers'] }], serve: { variation: 'on' } } as never],
    });
    expect((await h.api<FlagSegment[]>('GET', '/flags/segments')).find((s) => s.key === 'beta-testers')?.usedBy).toEqual(['new-checkout']);

    const sim = (context: Json) => h.api<Json>('POST', '/flags/new-checkout/evaluate', { env: 'staging', context });
    expect(await sim({ targetingKey: 'vip-1' })).toMatchObject({ variant: 'on', value: true, reason: 'TARGETING_MATCH' });
    const member = await sim({ targetingKey: 'user-1' });
    expect(member).toMatchObject({ variant: 'on', reason: 'TARGETING_MATCH', ruleIndex: 0 });
    expect(member.trace.find((s: Json) => s.kind === 'rule')).toMatchObject({ matched: true, label: expect.stringContaining('Beta') });
    expect(await sim({ targetingKey: 'u-9', email: 'kim@acme.com' })).toMatchObject({ variant: 'on' });
    expect(await sim({ targetingKey: 'user-2', email: 'ex@acme.com' })).toMatchObject({ variant: 'off', reason: 'DEFAULT' });
    expect(await sim({ targetingKey: 'u-9', email: 'kim@example.com' })).toMatchObject({ variant: 'off', reason: 'DEFAULT' });

    const draft = { enabled: true, offVariation: 'off', fallthrough: { variation: 'off' }, rules: [{ conditions: [{ attribute: 'plan', op: 'in', values: ['pro'] }], serve: { variation: 'on' } }] };
    const tried = await h.api<Json>('POST', '/flags/new-checkout/evaluate', { env: 'staging', context: { targetingKey: 'u-9', plan: 'pro' }, config: draft });
    expect(tried).toMatchObject({ variant: 'on', reason: 'TARGETING_MATCH', ruleIndex: 0 });
    expect(await sim({ targetingKey: 'u-9', plan: 'pro' })).toMatchObject({ variant: 'off', reason: 'DEFAULT' });
    expect(await status('POST', '/flags/new-checkout/evaluate', { env: 'staging', context: {}, config: { ...draft, offVariation: 'nope' } })).toBe(400);

    const all = await h.api<Json>('POST', '/flags/evaluate', { env: 'staging', context: { targetingKey: 'user-1' } });
    expect(all).toMatchObject({ environment: 'staging', revision: expect.any(Number) });
    expect(all.results.find((r: Json) => r.key === 'new-checkout')).toMatchObject({ variant: 'on' });
    expect(all.results.find((r: Json) => r.key === 'theme')).toMatchObject({ variant: 'dark', reason: 'DISABLED' });

    expect(await status('PATCH', '/flags/segments/beta-testers', { included: ['user-1', 'user-3'], baseVersion: 2 })).toBe(409);
    expect(await h.api<FlagSegment>('PATCH', '/flags/segments/beta-testers', { included: ['user-1', 'user-3'], baseVersion: 1 })).toMatchObject({ version: 2 });
    expect(await sim({ targetingKey: 'user-3' })).toMatchObject({ variant: 'on' });

    expect(await status('DELETE', '/flags/segments/beta-testers')).toBe(409);
    await h.configure('new-checkout', 'staging', { rules: [] });
    expect(await status('DELETE', '/flags/segments/beta-testers')).toBe(204);
  });

  it('rolls out step by step, pauses, resumes, rolls back and yields to hand edits', async () => {
    await h.createFlag({ key: 'search-v2' });
    const steps = [
      { percent: 10, minutes: 30 },
      { percent: 50, minutes: 30 },
      { percent: 100, minutes: 0 },
    ];
    const r = await h.api<FlagRolloutInfo>('POST', '/flags/search-v2/rollouts', { envKey: 'staging', variation: 'on', steps });
    expect(r).toMatchObject({ status: 'running', percent: 10, baseline: 'off', currentStep: 0, nextStepAt: expect.any(String) });
    expect((await flag('search-v2')).envs.staging).toMatchObject({ enabled: true, serving: 'on 10% / off 90%', rollout: { id: r.id, percent: 10, status: 'running' } });
    expect(await status('POST', '/flags/search-v2/rollouts', { envKey: 'staging', variation: 'on' })).toBe(409);

    expect(await h.api<FlagRolloutInfo>('POST', `/flags/rollouts/${r.id}/advance`, {}, ada.cookie)).toMatchObject({ percent: 50, currentStep: 1 });
    expect(await h.api<FlagRolloutInfo>('POST', `/flags/rollouts/${r.id}/pause`, { reason: 'Watching latency' })).toMatchObject({ status: 'paused', nextStepAt: null, reason: 'Watching latency' });
    expect(await status('POST', `/flags/rollouts/${r.id}/pause`, {})).toBe(409);
    expect(await h.api<FlagRolloutInfo>('POST', `/flags/rollouts/${r.id}/resume`, {})).toMatchObject({ status: 'running' });

    expect(await runRollouts(h.opsvorn.ctx)).toBe(0);
    await h.opsvorn.ctx.db.update(flagRollouts).set({ nextStepAt: new Date(Date.now() - 1000) }).where(eq(flagRollouts.id, r.id));
    expect(await runRollouts(h.opsvorn.ctx)).toBe(1);
    const [done] = await h.api<FlagRolloutInfo[]>('GET', '/flags/search-v2/rollouts');
    expect(done).toMatchObject({ status: 'completed', percent: 100, finishedAt: expect.any(String) });
    expect(done!.events.map((e) => e.type)).toEqual(['started', 'step', 'paused', 'resumed', 'completed']);
    expect(done!.events.at(-1)!.actor).toBe('Opsvorn rollout');
    expect((await flag('search-v2')).envs.staging).toMatchObject({ serving: 'on', rollout: null });
    expect(await status('POST', `/flags/rollouts/${r.id}/advance`, {})).toBe(409);

    // Rolling back serves the baseline to everyone.
    await h.createFlag({ key: 'ranking-v2' });
    const back = await h.api<FlagRolloutInfo>('POST', '/flags/ranking-v2/rollouts', { envKey: 'staging', variation: 'on', steps: [{ percent: 25, minutes: 60 }, { percent: 100, minutes: 0 }] });
    expect(await h.api<FlagRolloutInfo>('POST', `/flags/rollouts/${back.id}/rollback`, { reason: 'Bad results' }, ada.cookie)).toMatchObject({ status: 'rolled_back', reason: 'Bad results' });
    expect((await flag('ranking-v2')).envs.staging).toMatchObject({ enabled: true, serving: 'off' });

    // Editing the served split by hand takes over from the rollout.
    const again = await h.api<FlagRolloutInfo>('POST', '/flags/ranking-v2/rollouts', { envKey: 'staging', variation: 'on', steps: [{ percent: 5, minutes: 60 }, { percent: 100, minutes: 0 }] });
    expect(again.baseline).toBe('off');
    await h.configure('ranking-v2', 'staging', { fallthrough: { variation: 'on' } });
    expect(await h.api<FlagRolloutInfo>('POST', `/flags/rollouts/${again.id}/advance`, {})).toMatchObject({ status: 'cancelled', reason: expect.stringMatching(/changed by hand/) });
    expect((await flag('ranking-v2')).envs.staging.serving).toBe('on');

    // One step is a straight switch.
    const instant = await h.api<FlagRolloutInfo>('POST', '/flags/ranking-v2/rollouts', { envKey: 'development', variation: 'on', steps: [{ percent: 100, minutes: 0 }] });
    expect(instant).toMatchObject({ status: 'completed', percent: 100 });
    expect(await status('POST', '/flags/ranking-v2/rollouts', { envKey: 'development', variation: 'on', steps: [{ percent: 10, minutes: 99_999 }] })).toBe(400);
    expect(await status('POST', '/flags/ranking-v2/rollouts', { envKey: 'development', variation: 'nope' })).toBe(400);
  });

  it('guards rollouts with monitors, alerts and error rates', async () => {
    const [svc] = await h.opsvorn.ctx.db.insert(services).values({ name: 'Checkout' }).returning();
    const [mon] = await h.opsvorn.ctx.db.insert(monitors).values({ name: 'Checkout API', type: 'http', status: 'up', serviceId: svc!.id }).returning();
    const [hook] = await h.opsvorn.ctx.db.insert(channels).values({ name: 'Ops webhook', type: 'webhook', config: { url: hookUrl } }).returning();
    await h.createFlag({ key: 'checkout-guarded', serviceId: svc!.id, guard: { monitorIds: [mon!.id], action: 'rollback', page: true, channelIds: [hook!.id] } });
    const steps = [
      { percent: 20, minutes: 60 },
      { percent: 100, minutes: 0 },
    ];
    const r = await h.api<FlagRolloutInfo>('POST', '/flags/checkout-guarded/rollouts', { envKey: 'staging', variation: 'on', steps });
    expect(r.guard).toMatchObject({ monitorIds: [mon!.id], action: 'rollback', page: true });
    expect(await checkGuards(h.opsvorn.ctx)).toBe(0);

    // A guard monitor going down rolls back, tells the channel and pages the service.
    await h.opsvorn.ctx.db.update(monitors).set({ status: 'down' }).where(eq(monitors.id, mon!.id));
    expect(await checkGuards(h.opsvorn.ctx)).toBe(1);
    const [tripped] = await h.api<FlagRolloutInfo[]>('GET', '/flags/checkout-guarded/rollouts');
    expect(tripped).toMatchObject({ status: 'rolled_back', reason: 'Monitor "Checkout API" is down' });
    expect(tripped!.events.at(-1)).toMatchObject({ type: 'guard', actor: 'Opsvorn guard' });
    expect((await flag('checkout-guarded')).envs.staging.serving).toBe('off');
    const [page] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.source, 'flags'));
    expect(page).toMatchObject({ serviceId: svc!.id, dedupKey: 'flags:checkout-guarded:guard', summary: 'Flag checkout-guarded: rollout rolled back in staging' });
    const [audit] = await h.opsvorn.ctx.db.select().from(auditLog).where(eq(auditLog.action, 'flag.guard_tripped'));
    expect(audit!.meta).toMatchObject({ key: 'checkout-guarded', env: 'staging', action: 'rollback' });
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toMatchObject({
      title: 'Rollout of checkout-guarded rolled back in staging',
      url: 'http://opsvorn.test/feature-flags/checkout-guarded?env=staging&tab=rollouts',
    });

    // A guard that is already failing blocks starting.
    expect(await status('POST', '/flags/checkout-guarded/rollouts', { envKey: 'staging', variation: 'on', steps })).toBe(409);
    await h.opsvorn.ctx.db.update(monitors).set({ status: 'up' }).where(eq(monitors.id, mon!.id));

    // An alert on a guard monitor after the rollout started pauses it; resuming re-arms the guard.
    await h.api('PATCH', '/flags/checkout-guarded', { guard: { action: 'pause', page: false } });
    const held = await h.api<FlagRolloutInfo>('POST', '/flags/checkout-guarded/rollouts', { envKey: 'staging', variation: 'on', steps });
    await createAlert(h.opsvorn.ctx, { serviceId: svc!.id, monitorId: mon!.id, summary: 'Checkout API is slow', source: 'monitor', dedupKey: `monitor:${mon!.id}` });
    expect(await checkGuards(h.opsvorn.ctx)).toBe(1);
    const paused = (await h.api<FlagRolloutInfo[]>('GET', '/flags/checkout-guarded/rollouts')).find((x) => x.id === held.id)!;
    expect(paused).toMatchObject({ status: 'paused', percent: 20, reason: expect.stringMatching(/Checkout API is slow/) });
    expect((await flag('checkout-guarded')).envs.staging.serving).toBe('on 20% / off 80%');
    expect(await checkGuards(h.opsvorn.ctx)).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.api('POST', `/flags/rollouts/${held.id}/resume`, {});
    expect(await checkGuards(h.opsvorn.ctx)).toBe(0);
    await h.api('POST', `/flags/rollouts/${held.id}/rollback`, {});

    // Spans tagged with the flag show the new variation failing more often than the baseline.
    await h.createFlag({ key: 'payments-retry', guard: { errorRateDelta: 2, minSamples: 50, action: 'rollback' } });
    const watched = await h.api<FlagRolloutInfo>('POST', '/flags/payments-retry/rollouts', { envKey: 'staging', variation: 'on', steps });
    const rates: Record<string, { n: number; errors: number }> = { on: { n: 100, errors: 9 }, off: { n: 400, errors: 4 } };
    setTelemetryQueryOverride(async (_ctx, q, range) => ({
      warnings: [],
      series: Object.entries(rates).map(([variant, v]) => ({
        group: { '@feature_flag.payments-retry': variant },
        label: variant,
        points: [[range.from, q.measure?.agg === 'error_rate' ? (100 * v.errors) / v.n : v.n] as [number, number]],
      })),
    }));
    try {
      // Too early: the guard waits a minute after arming.
      expect(await checkGuards(h.opsvorn.ctx)).toBe(0);
      const [row] = await h.opsvorn.ctx.db.select().from(flagRollouts).where(eq(flagRollouts.id, watched.id));
      const events: RolloutEvent[] = row!.events.map((e) => ({ ...e, at: new Date(Date.now() - 5 * 60_000).toISOString() }));
      await h.opsvorn.ctx.db.update(flagRollouts).set({ events }).where(eq(flagRollouts.id, watched.id));
      rates.on = { n: 40, errors: 9 };
      expect(await checkGuards(h.opsvorn.ctx)).toBe(0); // too few samples
      rates.on = { n: 100, errors: 9 };
      expect(await checkGuards(h.opsvorn.ctx)).toBe(1);
    } finally {
      setTelemetryQueryOverride(null);
    }
    const [rolled] = await h.api<FlagRolloutInfo[]>('GET', '/flags/payments-retry/rollouts');
    expect(rolled).toMatchObject({ status: 'rolled_back', reason: expect.stringMatching(/Error rate of "on" is 9.00% vs 1.00%/) });
  });

  it('runs experiments on exposures and tracked events', async () => {
    await h.createFlag({ key: 'checkout-cta', name: 'Checkout CTA' });
    await h.configure('checkout-cta', 'staging', { enabled: true, fallthrough: { rollout: { weights: [{ variation: 'on', weight: 50_000 }, { variation: 'off', weight: 50_000 }] } } });
    const exp = await h.api<FlagExperiment>('POST', '/flags/experiments', {
      flagKey: 'checkout-cta',
      name: 'Buy now copy',
      hypothesis: 'A clearer button sells more',
      envKey: 'staging',
      controlVariation: 'off',
      variations: ['off', 'on'],
      metrics: [
        { name: 'Purchases', kind: 'conversion', source: 'events', query: 'purchase' },
        { name: 'Revenue per user', kind: 'mean', source: 'events', query: 'revenue' },
      ],
    });
    expect(exp).toMatchObject({ status: 'draft', confidence: 0.95, units: 0 });
    expect(exp.metrics.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
    expect(await status('POST', '/flags/experiments', { flagKey: 'checkout-cta', name: 'x', envKey: 'staging', controlVariation: 'maybe', variations: ['off', 'on'], metrics: [{ name: 'm', kind: 'conversion', source: 'events', query: 'purchase' }] })).toBe(400);

    const { key } = await h.sdkKey('staging', 'server');
    const track = (events: Json[]) => h.sdk('POST', '/flags/v1/track', key, { events });
    expect((await track([{ name: 'purchase', unit: 'u-on-0' }])).json()).toEqual({ accepted: 1, stored: 0 });

    expect(await h.api<FlagExperiment>('POST', `/flags/experiments/${exp.id}/start`, {})).toMatchObject({ status: 'running', startedAt: expect.any(String) });
    expect(await status('POST', `/flags/experiments/${exp.id}/start`, {})).toBe(409);
    expect(await status('PATCH', `/flags/experiments/${exp.id}`, { controlVariation: 'on' })).toBe(409);
    expect(await h.api<FlagExperiment>('PATCH', `/flags/experiments/${exp.id}`, { name: 'Buy now button' })).toMatchObject({ name: 'Buy now button' });

    const units = (v: string, n: number) => Array.from({ length: n }, (_, i) => `u-${v}-${i}`);
    const exposed = await h.sdk('POST', '/flags/v1/exposures', key, {
      exposures: [
        { flagKey: 'checkout-cta', variant: 'off', units: [...units('off', 100), 'u-both'] },
        { flagKey: 'checkout-cta', variant: 'on', units: [...units('on', 100), 'u-both'] },
        { flagKey: 'not-a-flag', variant: 'on', units: ['u-x'] },
      ],
    });
    expect(exposed.statusCode).toBe(202);
    expect(exposed.json()).toEqual({ accepted: 2 });

    const purchases = [...units('off', 20), ...units('on', 40)].map((unit) => ({ name: 'purchase', unit }));
    const revenue = [...units('off', 20), ...units('on', 40)].map((unit) => ({ name: 'revenue', unit, value: 10 }));
    const res = await track([...purchases, ...revenue, { name: 'page_view', unit: 'u-on-1' }]);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: 121, stored: 120 });

    const results = await h.api<ExperimentResults>('GET', `/flags/experiments/${exp.id}/results`);
    expect(results).toMatchObject({ units: 200, mixedUnits: 1, srm: { mismatch: false, observed: { off: 100, on: 100 } } });
    const [conv, mean] = results.metrics;
    expect(conv!.variants).toEqual([
      expect.objectContaining({ variant: 'off', units: 100, conversions: 20, verdict: 'control' }),
      expect.objectContaining({ variant: 'on', units: 100, conversions: 40, significant: true, verdict: 'better' }),
    ]);
    expect(conv!.variants[1]!.pValue).toBeLessThan(0.01);
    expect(conv!.variants[1]!.lift).toBeCloseTo(1, 5);
    expect(mean!.variants.map((v) => [v.variant, v.mean])).toEqual([
      ['off', 2],
      ['on', 4],
    ]);
    expect(mean!.variants[1]).toMatchObject({ significant: true, verdict: 'better' });
    expect(results.daily).toHaveLength(1);
    expect((await h.api<FlagExperiment>('GET', `/flags/experiments/${exp.id}`)).units).toBe(200);

    expect(await status('DELETE', '/flags/environments/staging')).toBe(409);
    expect(await h.api<FlagExperiment>('POST', `/flags/experiments/${exp.id}/stop`, { decision: 'Ship "on"' })).toMatchObject({ status: 'stopped', decision: 'Ship "on"' });
    expect(await status('POST', `/flags/experiments/${exp.id}/start`, {})).toBe(409);
    expect((await flag('checkout-cta')).experiments).toEqual([{ id: exp.id, name: 'Buy now button', status: 'stopped', envKey: 'staging' }]);
  });

  it('reports exposures, stale flags and code references', async () => {
    const { key } = await h.sdkKey('staging', 'server');
    await h.sdk('POST', '/flags/v1/exposures', key, { exposures: [{ flagKey: 'search-v2', variant: 'on', count: 25 }, { flagKey: 'search-v2', variant: 'off', count: 5 }] });
    const exposures = await h.api<Json>('GET', '/flags/search-v2/exposures?env=staging');
    expect(exposures).toMatchObject({ environment: 'staging', total: 30 });
    expect(exposures.series.map((s: Json) => [s.variant, s.total])).toEqual([
      ['on', 25],
      ['off', 5],
    ]);
    expect((await flag('search-v2')).envs.staging.lastEvaluatedAt).toEqual(expect.any(String));

    const old = await h.createFlag({ key: 'old-banner', name: 'Old banner' });
    await h.configure('old-banner', 'production', { enabled: true });
    const quiet = await h.createFlag({ key: 'quiet-flag', temporary: false });
    const longAgo = new Date(Date.now() - 40 * DAY);
    await h.opsvorn.ctx.db.update(featureFlags).set({ createdAt: longAgo }).where(sql`${featureFlags.id} in (${old.id}, ${quiet.id})`);
    await h.opsvorn.ctx.db.update(flagEnvConfigs).set({ singleSince: longAgo }).where(and(eq(flagEnvConfigs.flagId, old.id), eq(flagEnvConfigs.envKey, 'production')));
    await h.opsvorn.ctx.db.insert(flagUsage).values({ flagKey: 'quiet-flag', envKey: 'production', lastEvaluatedAt: new Date(Date.now() - 10 * DAY), evaluations: 5 });

    const refs = await h.api<Json>('POST', '/flags/code-refs', {
      repository: 'acme/shop',
      commit: 'abc1234',
      refs: [
        { flagKey: 'old-banner', path: 'src/banner.tsx', line: 12, snippet: "flags.boolean('old-banner', false)" },
        { flagKey: 'ghost-flag', path: 'src/ghost.ts', line: 3 },
      ],
    });
    expect(refs).toEqual({ stored: 2, unknownKeys: ['ghost-flag'] });
    expect(await h.api<Json[]>('GET', '/flags/old-banner/code-refs')).toEqual([expect.objectContaining({ repository: 'acme/shop', branch: 'main', commit: 'abc1234', path: 'src/banner.tsx', line: 12 })]);

    const report = await h.api<Json[]>('GET', '/flags/hygiene');
    expect(report.map((i) => i.key)).toEqual(['old-banner', 'quiet-flag']);
    expect(report[0]).toMatchObject({ reasons: ['fully_rolled_out', 'never_evaluated'], servedVariation: 'on', codeRefs: 1 });
    expect(report[1]).toMatchObject({ reasons: ['unused'], temporary: false, codeRefs: 0 });
    expect((await h.api<FlagListResponse>('GET', '/flags')).flags.find((f) => f.key === 'old-banner')?.stale).toEqual(['fully_rolled_out', 'never_evaluated']);

    // A new upload for the branch replaces the old one.
    expect(await h.api<Json>('POST', '/flags/code-refs', { repository: 'acme/shop', refs: [] })).toEqual({ stored: 0, unknownKeys: [] });
    expect(await h.api<Json[]>('GET', '/flags/old-banner/code-refs')).toEqual([]);
  });

  it('archives, restores and deletes flags', async () => {
    await h.createFlag({ key: 'parent-flag' });
    await h.createFlag({ key: 'child-flag' });
    await h.configure('child-flag', 'staging', { prerequisites: [{ flagKey: 'parent-flag', variations: ['on'] }] });
    expect(await status('POST', '/flags/parent-flag/archive')).toBe(409);
    await h.configure('child-flag', 'staging', { prerequisites: [] });

    const rollout = await h.api<FlagRolloutInfo>('POST', '/flags/parent-flag/rollouts', { envKey: 'development', variation: 'on' });
    const pending = await h.api<Json>('POST', '/flags/parent-flag/envs/staging/toggle', { enabled: true, scheduleAt: new Date(Date.now() + DAY).toISOString() });
    expect(await status('DELETE', '/flags/parent-flag')).toBe(409);
    const archived = await h.api<FlagDetail>('POST', '/flags/parent-flag/archive');
    expect(archived.archived).toBe(true);
    expect((await h.api<FlagRolloutInfo[]>('GET', '/flags/parent-flag/rollouts')).find((x) => x.id === rollout.id)).toMatchObject({ status: 'cancelled' });
    expect((await h.api<FlagChange[]>('GET', '/flags/parent-flag/changes')).find((c) => c.id === pending.change.id)).toMatchObject({ status: 'cancelled' });
    expect(await status('POST', '/flags/parent-flag/evaluate', { env: 'staging', context: {} })).toBe(409);
    expect(await status('POST', '/flags/parent-flag/envs/staging/toggle', { enabled: true })).toBe(409);
    expect((await h.api<FlagListResponse>('GET', '/flags')).flags.map((f) => f.key)).not.toContain('parent-flag');
    expect((await h.api<FlagListResponse>('GET', '/flags?archived=1')).flags.find((f) => f.key === 'parent-flag')?.archived).toBe(true);

    expect((await h.api<FlagDetail>('POST', '/flags/parent-flag/restore')).archived).toBe(false);
    await h.api('POST', '/flags/parent-flag/archive');
    expect(await status('DELETE', '/flags/parent-flag', undefined, ada.cookie)).toBe(403);
    expect(await status('DELETE', '/flags/parent-flag')).toBe(204);
    expect(await status('GET', '/flags/parent-flag')).toBe(404);
  });

  it('manages environments', async () => {
    const qa = await h.api<FlagEnvironment>('POST', '/flags/environments', { key: 'qa', name: 'QA', copyFrom: 'staging', color: '#a855f7' });
    expect(qa).toMatchObject({ key: 'qa', name: 'QA', position: 3, requireApproval: false, production: false });
    const detail = await flag('search-v2');
    expect(detail.envs.qa!.config).toEqual(detail.envs.staging!.config);
    expect((await flag('quiet-flag')).envs.qa).toMatchObject({ enabled: false, serving: 'off' });

    expect(await status('POST', '/flags/environments', { key: 'qa', name: 'QA' })).toBe(409);
    expect(await status('POST', '/flags/environments', { key: 'Q A', name: 'QA' })).toBe(400);
    expect(await status('POST', '/flags/environments', { key: 'perf', name: 'Perf', copyFrom: 'nowhere' })).toBe(400);
    expect(await status('POST', '/flags/environments', { key: 'perf', name: 'Perf' }, ada.cookie)).toBe(403);

    const order = await h.api<FlagEnvironment[]>('PUT', '/flags/environments/order', { keys: ['qa', 'production'] });
    expect(order.map((e) => e.key)).toEqual(['qa', 'production', 'staging', 'development']);

    await h.api('POST', '/flags/search-v2/rollouts', { envKey: 'qa', variation: 'off', baseline: 'on' });
    expect(await status('DELETE', '/flags/environments/qa')).toBe(409);
    const [active] = await h.api<FlagRolloutInfo[]>('GET', '/flags/rollouts?active=1');
    await h.api('POST', `/flags/rollouts/${active!.id}/rollback`, {});
    expect(await status('DELETE', '/flags/environments/qa')).toBe(204);
    expect(Object.keys((await flag('search-v2')).envs).sort()).toEqual(['development', 'production', 'staging']);
  });

  it('issues SDK keys to admins only', async () => {
    const created = await h.api<Json>('POST', '/flags/sdk-keys', { name: 'Web app', envKey: 'production', kind: 'client', allowedOrigins: ['https://shop.example.com', 'https://*.example.com'] });
    expect(created.key).toEqual(expect.any(String));
    expect(created.sdkKey).toMatchObject({ name: 'Web app', envKey: 'production', kind: 'client', revokedAt: null });
    expect(created.key.startsWith(created.sdkKey.prefix)).toBe(true);
    expect(JSON.stringify(await h.api('GET', '/flags/sdk-keys'))).not.toContain(created.key);

    expect(await status('POST', '/flags/sdk-keys', { envKey: 'production', kind: 'client', allowedOrigins: ['not an origin'] })).toBe(400);
    expect(await status('POST', '/flags/sdk-keys', { envKey: 'nowhere', kind: 'server' })).toBe(404);
    expect(await status('GET', '/flags/sdk-keys', undefined, ada.cookie)).toBe(403);
    expect(await status('POST', '/flags/sdk-keys', { envKey: 'production', kind: 'server' }, ada.cookie)).toBe(403);

    const id = created.sdkKey.id as string;
    expect(await h.api<Json>('PATCH', `/flags/sdk-keys/${id}`, { name: 'Storefront' })).toMatchObject({ name: 'Storefront' });
    expect(await status('DELETE', `/flags/sdk-keys/${id}`)).toBe(400);
    expect(await h.api<Json>('POST', `/flags/sdk-keys/${id}/revoke`, {})).toMatchObject({ revokedAt: expect.any(String) });
    expect(await status('DELETE', `/flags/sdk-keys/${id}`)).toBe(204);
  });

  it('lets viewers read but not change anything', async () => {
    expect(await status('GET', '/flags', undefined, vic.cookie)).toBe(200);
    expect(await status('GET', '/flags/new-checkout', undefined, vic.cookie)).toBe(200);
    expect(await status('POST', '/flags/new-checkout/evaluate', { env: 'staging', context: { targetingKey: 'a' } }, vic.cookie)).toBe(200);
    expect(await status('POST', '/flags', { key: 'viewer-flag' }, vic.cookie)).toBe(403);
    expect(await status('POST', '/flags/new-checkout/envs/staging/toggle', { enabled: true }, vic.cookie)).toBe(403);
    expect(await status('POST', '/flags/segments', { key: 'viewer-segment' }, vic.cookie)).toBe(403);
    expect(await status('POST', '/flags/search-v2/rollouts', { envKey: 'staging', variation: 'on' }, vic.cookie)).toBe(403);
    expect(await status('PATCH', '/flags/environments/staging', { name: 'Stage' }, vic.cookie)).toBe(403);
    expect(await status('GET', '/flags', undefined, '')).toBe(401);
  });
});
