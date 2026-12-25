// Direct Kafka consumer lag polling against an in-process fake cluster of two brokers on 127.0.0.1:
// the wire client (version negotiation, partition leaders, the group coordinator, retries and
// failures), the poller writing backlog points, and the cluster API (validation, roles, poll now and
// the dsm.kafka loop).
import net from 'node:net';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auditLog, dsmBacklog, dsmKafkaClusters } from '../src/db/schema';
import { fetchKafkaLag, kafkaIntakeBody, kafkaLag, parseBrokers, type KafkaLagSnapshot } from '../src/telemetry/datastreams/kafka';
import { pollKafkaClusters } from '../src/telemetry/datastreams/kafka-poller';
import { API, FakeKafka, MODERN, OLD, type TP, type Versions } from './dsm-fake-kafka';
import { bootIntake, type Harness, type Json } from './intake-helpers';

// ---------------------------------------------------------------- helpers

const kafka = new FakeKafka();
let closedPort: number;
let silent: net.Server;
let silentPort: number;
const silentSockets = new Set<net.Socket>();

const broker = (id: number) => ({ host: '127.0.0.1', port: kafka.ports.get(id)! });
const used = (api: number) => [...new Set(kafka.seen.filter((s) => s.api === api).map((s) => s.version))];
const hws = (s: KafkaLagSnapshot) => s.highWatermarks.map((h) => `${h.topic}[${h.partition}]=${h.offset}`).sort();
const commits = (s: KafkaLagSnapshot) => s.committed.map((c) => `${c.group} ${c.topic}[${c.partition}]=${c.offset}`).sort();

function reset(versions: Versions = MODERN) {
  kafka.versions = versions;
  kafka.topics = new Map([
    [
      'orders',
      [
        { leader: 1, hw: 120 },
        { leader: 2, hw: 80 },
      ],
    ],
    ['payments', [{ leader: 2, hw: 50 }]],
  ]);
  kafka.commits = new Map([
    [
      'billing',
      new Map([
        ['orders|0', 100],
        ['orders|1', 80],
      ]),
    ],
    ['audit', new Map([['payments|0', 45]])],
  ]);
  kafka.coordinator = 2;
  kafka.forbidden = new Set(['locked']);
  kafka.loading = 0;
  kafka.seen = [];
  kafka.violations = [];
}

beforeAll(async () => {
  await kafka.start([1, 2]);
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  closedPort = (probe.address() as net.AddressInfo).port;
  await new Promise((r) => probe.close(r));
  // Accepts connections and never answers.
  silent = net.createServer((s) => {
    silentSockets.add(s);
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  silentPort = (silent.address() as net.AddressInfo).port;
});

afterAll(async () => {
  await kafka.stop();
  for (const s of silentSockets) s.destroy();
  await new Promise((r) => silent.close(r));
});

beforeEach(() => reset());

// ---------------------------------------------------------------- the wire client

describe('Kafka lag client', () => {
  it('parses broker lists', () => {
    expect(parseBrokers('kafka-1:9093, kafka-2\nPLAINTEXT://kafka-3:19092')).toEqual([
      { host: 'kafka-1', port: 9093 },
      { host: 'kafka-2', port: 9092 },
      { host: 'kafka-3', port: 19092 },
    ]);
    expect(parseBrokers(['[::1]:9092', ' 10.0.0.7 '])).toEqual([
      { host: '::1', port: 9092 },
      { host: '10.0.0.7', port: 9092 },
    ]);
    expect(() => parseBrokers('SASL_SSL://kafka:9093')).toThrow(/only PLAINTEXT/);
    expect(() => parseBrokers('kafka:70000')).toThrow(/invalid port/);
    expect(() => parseBrokers('kafka/1:9092')).toThrow(/not a host:port/);
    expect(() => parseBrokers(' , ')).toThrow(/at least one broker/);
  });

  it('reads high watermarks from the partition leaders and committed offsets from the coordinator', async () => {
    const snap = await fetchKafkaLag({ brokers: [broker(1)], groups: ['billing', 'audit'] });
    expect(snap.errors).toEqual([]);
    expect(hws(snap)).toEqual(['orders[0]=120', 'orders[1]=80', 'payments[0]=50']);
    expect(commits(snap)).toEqual(['audit payments[0]=45', 'billing orders[0]=100', 'billing orders[1]=80']);
    expect(kafkaLag(snap).map((l) => `${l.group} ${l.topic}[${l.partition}]=${l.lag}`).sort()).toEqual([
      'audit payments[0]=5',
      'billing orders[0]=20',
      'billing orders[1]=0',
    ]);

    // The highest versions both sides speak, no topic auto-creation and committed offsets of all topics.
    expect([used(API.Metadata), used(API.ListOffsets), used(API.OffsetFetch), used(API.FindCoordinator)]).toEqual([[8], [5], [5], [2]]);
    expect(kafka.seen.filter((s) => s.api === API.Metadata).every((s) => s.body.allowAuto === false)).toBe(true);
    const fetches = kafka.seen.filter((s) => s.api === API.OffsetFetch);
    expect(fetches.map((s) => [s.broker, s.body.group, s.body.topics])).toEqual([
      [2, 'billing', null],
      [2, 'audit', null],
    ]);
    // Each leader is asked for its own partitions: the latest offset, read uncommitted.
    const lists = kafka.seen.filter((s) => s.api === API.ListOffsets);
    expect(lists.map((s) => `${s.broker}: ${s.body.topics.map((t: Json) => `${t.name}${JSON.stringify(t.parts.map((p: Json) => p.partition))}`).join(' ')}`).sort()).toEqual([
      '1: orders[0]',
      '2: orders[1] payments[0]',
    ]);
    expect(lists.every((s) => s.body.isolation === 0 && s.body.topics.every((t: Json) => t.parts.every((p: Json) => p.timestamp === -1)))).toBe(true);
    expect(kafka.violations).toEqual([]);

    expect(kafkaIntakeBody(snap, 'prod').points).toEqual(
      expect.arrayContaining([
        { system: 'kafka', topic: 'orders', partition: 0, kind: 'produce', env: 'prod', value: 120, timestamp: expect.any(Number) },
        { system: 'kafka', topic: 'orders', group: 'billing', partition: 0, kind: 'commit', env: 'prod', value: 100, timestamp: expect.any(Number) },
      ]),
    );
  });

  it('negotiates down to old brokers, where OffsetFetch v1 lists every topic', async () => {
    reset(OLD);
    const snap = await fetchKafkaLag({ brokers: [broker(1)], groups: ['billing', 'audit'] });
    expect(snap.errors).toEqual([]);
    expect(hws(snap)).toEqual(['orders[0]=120', 'orders[1]=80', 'payments[0]=50']);
    expect(commits(snap)).toEqual(['audit payments[0]=45', 'billing orders[0]=100', 'billing orders[1]=80']);
    expect([used(API.Metadata), used(API.ListOffsets), used(API.OffsetFetch), used(API.FindCoordinator)]).toEqual([[2], [1], [1], [0]]);
    // One metadata request for every topic, shared by both groups, without the internal offsets topic.
    expect(kafka.seen.filter((s) => s.api === API.Metadata && s.body.topics === null)).toHaveLength(1);
    for (const s of kafka.seen.filter((s) => s.api === API.OffsetFetch)) {
      expect(s.body.topics.map((t: TP) => t.name).sort()).toEqual(['orders', 'payments']);
    }
    expect(kafka.violations).toEqual([]);

    // A broker that only speaks newer versions than Opsvorn: committed offsets still come through.
    reset({ ...MODERN, [API.ListOffsets]: [6, 9] });
    const newer = await fetchKafkaLag({ brokers: [broker(1)], groups: ['audit'] });
    expect(commits(newer)).toEqual(['audit payments[0]=45']);
    expect(newer.highWatermarks).toEqual([]);
    expect(newer.errors).toEqual([expect.stringMatching(/^broker 2: 127\.0\.0\.1:\d+ speaks ListOffsets v6-v9, Opsvorn speaks v1-v5$/)]);
  });

  it('reports unknown topics, refused groups and missing leaders without failing the rest', async () => {
    kafka.topics.set('stuck', [{ leader: -1, hw: 0 }]);
    const snap = await fetchKafkaLag({ brokers: [broker(1)], groups: ['billing', 'ghost', 'locked'], topics: ['orders', 'missing', 'stuck'] });
    expect([...snap.errors].sort()).toEqual([
      'group locked: OffsetFetch: GROUP_AUTHORIZATION_FAILED',
      'topic missing: UNKNOWN_TOPIC_OR_PARTITION',
      'topic stuck[0]: no leader',
    ]);
    expect(hws(snap)).toEqual(['orders[0]=120', 'orders[1]=80']);
    expect(commits(snap)).toEqual(['billing orders[0]=100', 'billing orders[1]=80']);
    // The listed topics are looked up once and their partitions asked for by every group.
    expect(kafka.seen.filter((s) => s.api === API.Metadata)).toHaveLength(1);
    expect(kafka.seen.find((s) => s.api === API.OffsetFetch && s.body.group === 'ghost')!.body.topics).toEqual([
      { name: 'orders', parts: [0, 1] },
      { name: 'stuck', parts: [0] },
    ]);
    expect(kafka.violations).toEqual([]);
  });

  it('asks a loading coordinator again and skips unreachable bootstrap brokers', async () => {
    kafka.loading = 2;
    const snap = await fetchKafkaLag({ brokers: [{ host: '127.0.0.1', port: closedPort }, broker(1)], groups: ['audit'] });
    expect(snap.errors).toEqual([]);
    expect(commits(snap)).toEqual(['audit payments[0]=45']);
    expect(kafka.seen.filter((s) => s.api === API.FindCoordinator)).toHaveLength(3);

    kafka.loading = 5;
    const gaveUp = await fetchKafkaLag({ brokers: [broker(1)], groups: ['audit'] });
    expect(gaveUp.errors).toEqual(['group audit: FindCoordinator (loading): COORDINATOR_LOAD_IN_PROGRESS']);
  });

  it('fails when no broker answers', async () => {
    await expect(fetchKafkaLag({ brokers: [{ host: '127.0.0.1', port: closedPort }], groups: ['audit'] })).rejects.toThrow(
      /^No broker reachable \(127\.0\.0\.1:\d+: connect ECONNREFUSED/,
    );
    await expect(fetchKafkaLag({ brokers: [{ host: '127.0.0.1', port: silentPort }], groups: ['audit'], timeoutMs: 200 })).rejects.toThrow(
      /^No broker reachable \(127\.0\.0\.1:\d+: ApiVersions timed out after 200 ms\)$/,
    );
  });
});

// ---------------------------------------------------------------- the poller and the API

describe('Kafka clusters API and the dsm.kafka loop', () => {
  let h: Harness;
  let viewer: string;
  let responder: string;
  const path = '/data-streams/kafka-clusters';

  beforeAll(async () => {
    h = await bootIntake();
    viewer = (await h.addUser('Vera', 'viewer')).cookie;
    responder = (await h.addUser('Remy', 'responder')).cookie;
  });
  afterAll(() => h?.close());

  it('validates clusters and needs the admin role to change them', async () => {
    const fail = async (body: Json, match: RegExp) => {
      const res = await h.apiRaw('POST', path, body);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error).toMatch(match);
    };
    await fail({ name: 'x', brokers: 'SASL_SSL://kafka:9093', groups: ['g'] }, /only PLAINTEXT/);
    await fail({ name: 'x', brokers: 'kafka:70000', groups: ['g'] }, /invalid port/);
    await fail({ name: 'x', brokers: 'kafka:9092' }, /at least one consumer group or topic/);
    await fail({ name: 'x', brokers: 'kafka:9092', groups: ['g'], intervalSeconds: 5 }, /./);
    await fail({ brokers: 'kafka:9092', groups: ['g'] }, /./);

    const body = { name: 'Main', brokers: 'kafka:9092', groups: ['g'] };
    expect((await h.apiRaw('POST', path, body, viewer)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', path, body, responder)).statusCode).toBe(403);
    expect((await h.apiRaw('GET', path, undefined, viewer)).statusCode).toBe(200);
  });

  it('polls a cluster into consumer lag, and keeps polling it on its interval', async () => {
    const created = await h.api('POST', path, {
      name: 'Local',
      brokers: ` 127.0.0.1:${closedPort} , PLAINTEXT://127.0.0.1:${kafka.ports.get(1)}`,
      env: 'prod',
      groups: ['billing', 'ghost', 'billing'],
      intervalSeconds: 10,
    });
    expect(created).toMatchObject({
      name: 'Local',
      brokers: `127.0.0.1:${closedPort},127.0.0.1:${kafka.ports.get(1)}`,
      env: 'prod',
      groups: ['billing', 'ghost'],
      topics: [],
      intervalSeconds: 10,
      enabled: true,
      lastPollAt: null,
      lastError: null,
    });
    const [entry] = await h.opsvorn.ctx.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityType, 'data_streams_kafka_cluster'), eq(auditLog.entityId, created.id)));
    expect(entry).toMatchObject({ action: 'create' });

    const polled = await h.api('POST', `${path}/${created.id}/poll`);
    expect(polled.result).toMatchObject({
      ok: false,
      topics: 1,
      partitions: 2,
      groups: 1,
      points: 4,
      lag: [{ group: 'billing', topic: 'orders', lag: 20 }],
      errors: ['group ghost: no committed offsets'],
    });
    expect(polled.cluster).toMatchObject({ lastPollAt: expect.any(Number), lastError: 'group ghost: no committed offsets' });
    const rows = await h.opsvorn.ctx.db.select().from(dsmBacklog).where(eq(dsmBacklog.source, 'poller'));
    expect(rows.map((r) => `${r.kind} ${r.topic}[${r.partition}] ${r.groupName || '-'} ${r.env} ${r.value}`).sort()).toEqual([
      'commit orders[0] billing prod 100',
      'commit orders[1] billing prod 80',
      'produce orders[0] - prod 120',
      'produce orders[1] - prod 80',
    ]);
    // The queue shows the group's lag from the polled offsets alone, without any spans.
    const detail = await h.api('GET', '/data-streams/queues/kafka/orders', undefined, viewer);
    expect(detail.groups.find((g: Json) => g.group === 'billing')?.lag).toMatchObject({ lag: 20, basis: 'offsets', env: 'prod' });

    // Renaming keeps the poll status; new groups or topics clear it for the next loop run.
    const renamed = await h.api('PATCH', `${path}/${created.id}`, { name: 'Local cluster' });
    expect(renamed).toMatchObject({ name: 'Local cluster', lastPollAt: polled.cluster.lastPollAt, lastError: polled.cluster.lastError });
    const regrouped = await h.api('PATCH', `${path}/${created.id}`, { groups: ['billing', 'audit'], topics: ['orders', 'payments'] });
    expect(regrouped).toMatchObject({ groups: ['billing', 'audit'], topics: ['orders', 'payments'], lastPollAt: null, lastError: null });
    expect((await h.apiRaw('PATCH', `${path}/${created.id}`, { groups: [], topics: [] })).statusCode).toBe(400);
    expect((await h.apiRaw('PATCH', `${path}/${created.id}`, { enabled: false }, responder)).statusCode).toBe(403);
    const updates = await h.opsvorn.ctx.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityType, 'data_streams_kafka_cluster'), eq(auditLog.action, 'update')));
    expect(updates).toHaveLength(2);

    const statusOf = async () => (await h.opsvorn.ctx.db.select().from(dsmKafkaClusters).where(eq(dsmKafkaClusters.id, created.id)))[0]!;
    const now = Date.now();
    expect(await pollKafkaClusters(h.opsvorn.ctx, now)).toBe(1);
    expect(await statusOf()).toMatchObject({ lastError: null, lastPollAt: new Date(now) });
    expect(await pollKafkaClusters(h.opsvorn.ctx, now + 5_000)).toBe(0);
    expect(await pollKafkaClusters(h.opsvorn.ctx, now + 10_000)).toBe(1);
    await h.api('PATCH', `${path}/${created.id}`, { enabled: false });
    expect(await pollKafkaClusters(h.opsvorn.ctx, now + 60_000)).toBe(0);
    const audit = (await h.opsvorn.ctx.db.select().from(dsmBacklog).where(and(eq(dsmBacklog.source, 'poller'), eq(dsmBacklog.groupName, 'audit'))))[0];
    expect(audit).toMatchObject({ topic: 'payments', kind: 'commit', value: 45 });
    expect(kafka.violations).toEqual([]);
  });

  it('records why a poll failed, and deletes clusters', async () => {
    const down = await h.api('POST', path, { name: 'Down', brokers: `127.0.0.1:${closedPort}`, topics: ['orders'] });
    const res = await h.api('POST', `${path}/${down.id}/poll`);
    expect(res.result).toMatchObject({ ok: false, points: 0 });
    expect(res.result.errors).toEqual([expect.stringMatching(/^No broker reachable \(127\.0\.0\.1:\d+: connect ECONNREFUSED/)]);
    expect(res.cluster.lastError).toMatch(/^No broker reachable/);

    const { clusters } = await h.api('GET', path, undefined, viewer);
    expect(clusters.map((c: Json) => c.name)).toEqual(['Down', 'Local cluster']);
    expect((await h.apiRaw('POST', `${path}/${down.id}/poll`, undefined, viewer)).statusCode).toBe(403);
    expect((await h.apiRaw('DELETE', `${path}/${down.id}`, undefined, responder)).statusCode).toBe(403);
    expect((await h.apiRaw('DELETE', `${path}/${down.id}`)).statusCode).toBe(204);
    expect((await h.apiRaw('DELETE', `${path}/${down.id}`)).statusCode).toBe(404);
    expect((await h.apiRaw('POST', `${path}/${down.id}/poll`)).statusCode).toBe(404);
  });

  it('accepts kafkaIntakeBody() from a poller that runs next to the brokers', async () => {
    const snap = await fetchKafkaLag({ brokers: [broker(1)], groups: ['audit'] });
    const res = await h.send('POST', '/api/v1/data-streams/backlog', kafkaIntakeBody(snap, 'staging'));
    expect(res.statusCode, res.body).toBe(200);
    const rows = await h.opsvorn.ctx.db
      .select()
      .from(dsmBacklog)
      .where(and(eq(dsmBacklog.source, 'api'), eq(dsmBacklog.env, 'staging')));
    expect(rows.map((r) => `${r.kind} ${r.topic}[${r.partition}] ${r.groupName || '-'} ${r.value}`).sort()).toEqual([
      'commit payments[0] audit 45',
      'produce payments[0] - 50',
    ]);
  });
});
