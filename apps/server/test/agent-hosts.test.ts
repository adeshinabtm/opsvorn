import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hosts } from '../src/db/schema';
import { bootIntake } from './intake-helpers';

describe('Opsvorn Agent hosts', () => {
  let h: Awaited<ReturnType<typeof bootIntake>>;
  const now = Date.now();
  const report = (name: string, host: Record<string, unknown> = {}) => h.send('POST', '/api/v1/agent/metrics', {
    host: { name, ...host },
    samples: [{ name: 'system.cpu.user', kind: 'gauge', timestamp: now, value: 12, tags: {}, host: name }],
  });

  beforeAll(async () => { h = await bootIntake(); }, 120_000);
  afterAll(async () => { await h?.close(); });

  it('only lists agents and uses their last heartbeat, not the age of other telemetry', async () => {
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/agent/hosts' })).statusCode).toBe(401);
    expect((await report('agent-api-fresh', { meta: { agentVersion: '1.2.3', cloud: { provider: 'gcp', region: 'europe-west1' } } })).statusCode).toBe(202);
    expect((await report('agent-api-stale')).statusCode).toBe(202);
    expect((await report('agent-api-down', { tags: { cloud_provider: 'aws', cloud_region: 'us-east-1', service: 'web', env: 'staging' } })).statusCode).toBe(202);
    await h.opsvorn.ctx.db.update(hosts).set({ lastReportAt: new Date(now - 4 * 60_000), lastSeenAt: new Date(now) }).where(eq(hosts.name, 'agent-api-stale'));
    await h.opsvorn.ctx.db.update(hosts).set({ lastReportAt: new Date(now - 31 * 60_000), lastSeenAt: new Date(now) }).where(eq(hosts.name, 'agent-api-down'));
    await h.opsvorn.ctx.db.insert(hosts).values({ name: 'not-an-agent', tags: {}, sources: ['metrics'], lastReportAt: new Date(now) });
    const list = await h.api<Array<Record<string, unknown>>>('GET', '/agent/hosts');
    expect(list.map((row) => [row.name, row.status])).toEqual([
      ['agent-api-fresh', 'up'], ['agent-api-stale', 'stale'], ['agent-api-down', 'down'],
    ]);
    expect(list[0]).toMatchObject({ version: '1.2.3', provider: 'gcp', region: 'europe-west1' });
    expect(list[2]).toMatchObject({ provider: 'aws', region: 'us-east-1', service: 'web', env: 'staging' });
  });

  it('requires a write-only key and does not invent a report for other data sources', async () => {
    expect((await h.send('POST', '/api/v1/agent/metrics', { host: { name: 'agent-no-key' }, samples: [] }, { key: null })).statusCode).toBe(401);
    const denied = await h.opsvorn.app.inject({
      method: 'POST', url: '/api/v1/agent/metrics', headers: { cookie: h.cookie }, payload: { host: { name: 'agent-session' }, samples: [] },
    });
    expect(denied.statusCode).toBe(403);
    await h.opsvorn.ctx.db.insert(hosts).values({ name: 'agent-without-heartbeat', tags: { opsvorn_agent: 'true' }, sources: ['metrics'], lastReportAt: null });
    const list = await h.api<Array<Record<string, unknown>>>('GET', '/agent/hosts');
    expect(list.find((row) => row.name === 'agent-without-heartbeat')).toMatchObject({ status: 'down', lastReportAt: null });
    expect(list.at(-1)?.name).toBe('agent-without-heartbeat');
  });
});
