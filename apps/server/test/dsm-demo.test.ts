// The Data Streams demo seed (scripts/demo-dsm.ts, used by `pnpm demo` and scripts/dev-dsm.ts) runs
// against a fresh Opsvorn and leaves the topology and monitors docs/data-streams.md describes.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDataStreams } from '../scripts/demo-dsm';
import { bootIntake, type Harness, type Json } from './intake-helpers';

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
});

describe('Data Streams demo seed', () => {
  it('seeds the traced pipeline, Datadog stats, lag sources and monitors', { timeout: 120_000 }, async () => {
    const seed = await seedDataStreams(h.opsvorn.ctx, h.api, { hours: 0.5 });
    const pathways = Number(/^Data streams: (\d+) pathways/.exec(seed.lines[0] ?? '')?.[1]);
    expect(pathways).toBeGreaterThan(5);

    const range = `from=${Date.now() - 3_600_000}&to=${Date.now()}`;
    const listed = await h.api<{ pathways: Json[] }>('GET', `/data-streams/pathways?${range}&all=1`);
    const consumers = new Set(listed.pathways.filter((p) => p.direction === 'in').map((p) => `${p.service} ${p.system} ${p.destination}`));
    for (const c of ['payments kafka orders', 'search-indexer kafka payments.completed', 'email-sender sqs email-jobs', 'catalog rabbitmq inventory.updates', 'reporting kafka ledger.entries']) {
      expect(consumers).toContain(c);
    }

    const { queues } = await h.api<{ queues: Json[] }>('GET', `/data-streams/queues?${range}`);
    const byName = new Map(queues.map((q) => [`${q.system} ${q.topic}`, q]));
    expect(byName.get('kafka orders')!.consumers.map((c: Json) => c.group)).toEqual(expect.arrayContaining(['fraud-detector', 'payments-svc']));
    expect(byName.get('sqs email-jobs')!.lag).toBeGreaterThan(0);

    const { monitors } = await h.api<{ monitors: Json[] }>('GET', '/data-streams/monitors');
    expect(monitors.map((m) => m.rule).sort()).toEqual(['consumer_stopped', 'e2e_latency', 'e2e_latency', 'lag_seconds']);
  });
});
