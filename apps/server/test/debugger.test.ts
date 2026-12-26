// The live debugger: what people may ask, what processes get and send, and a real process with the Node SDK.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { debuggerInstances, debuggerProbes, debuggerSnapshots } from '../src/db/schema';
import {
  type AgentProbe,
  type DebuggerService,
  MAX_PROBES_PER_SERVICE,
  parseProbeExpression,
  parseProbeMessage,
  type Probe,
  type ProbeDetail,
  probeProblem,
  type ProbeSnapshot,
  type ProbeSnapshotDetail,
} from '../src/shared/debugger';
import type { MetricQueryResult } from '../src/shared/metrics';
import { debuggerHousekeeping } from '../src/telemetry/debugger/probes';
import { bootIntake, type Harness } from './intake-helpers';

const SDK = join(import.meta.dirname, '../../../packages/sdk-node');
const PYTHON_SDK = join(import.meta.dirname, '../../../sdks/python');
// Probes need Python 3.12.
const python = ['python3', 'python3.13', 'python3.12'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(not hasattr(sys, "monitoring"))']).status === 0);

describe('expressions of probes', () => {
  it('reads conditions of either language', () => {
    expect(parseProbeExpression('order.total > 100 && order["coupon"] === null')).toEqual(
      ['&&', ['>', ['get', ['var', 'order'], 'total'], ['lit', 100]], ['==', ['get', ['var', 'order'], 'coupon'], ['lit', null]]],
    );
    expect(parseProbeExpression('not user.is_admin or "a" in user.roles')).toEqual(
      ['||', ['!', ['get', ['var', 'user'], 'is_admin']], ['contains', ['get', ['var', 'user'], 'roles'], ['lit', 'a']]],
    );
    expect(parseProbeExpression('items.length')).toEqual(['len', ['var', 'items']]);
    expect(parseProbeExpression('-a + b * 2')).toEqual(['+', ['neg', ['var', 'a']], ['*', ['var', 'b'], ['lit', 2]]]);
  });

  it('reads messages with values in braces', () => {
    expect(parseProbeMessage('order {order.id} of {{x}}: {len(items)}')).toEqual(['order ', ['get', ['var', 'order'], 'id'], ' of {x}: ', ['len', ['var', 'items']]]);
    expect(parseProbeMessage('plain')).toEqual(['plain']);
  });

  it.each([
    ['order.total >', /end|expect/i],
    ['order.cancel()', /call|function/i],
    ['total = 5', /==/],
    ['a..b', /name|expect/i],
    ['"open', /quote|string|close/i],
    ['', /missing/i],
  ])('explains what is wrong with %s', (text, reason) => {
    expect(probeProblem(() => parseProbeExpression(text))).toMatch(reason);
  });

  it('says where a message is wrong', () => {
    expect(probeProblem(() => parseProbeMessage('total {order.total'))).toBeTruthy();
    expect(probeProblem(() => parseProbeMessage('total }'))).toBeTruthy();
    expect(probeProblem(() => parseProbeMessage('total {}'))).toBeTruthy();
  });
});

describe('live debugger', () => {
  let h: Harness;
  let base: string;
  const probe = { service: 'checkout', file: 'src/orders.js', line: 12, message: 'order {order.id}' };
  const me = { service: 'checkout', env: 'prod', version: '2.1.0', host: 'web-1', language: 'nodejs', instance: 'web-1-a' };

  const create = (body: object) => h.api<ProbeDetail>('POST', '/debugger/probes', body);
  const load = (id: string) => h.api<ProbeDetail>('GET', `/debugger/probes/${id}`);
  const poll = (query: Record<string, string> = {}, headers: Record<string, string> = {}) =>
    h.send('GET', `/v1/debugger/probes?${new URLSearchParams({ ...me, ...query })}`, undefined, { headers });
  const polled = async (query: Record<string, string> = {}) => (await poll(query)).json<{ probes: AgentProbe[] }>().probes;
  const status = (probes: object[], who: object = me) => h.send('POST', '/v1/debugger/status', { ...who, probes });
  const snapshots = (list: object[], who: object = me) => h.send('POST', '/v1/debugger/snapshots', { ...who, snapshots: list });
  const metricSeries = async (name: string, service: string) => (await h.api<MetricQueryResult>('POST', '/metrics/query', {
    query: `p50:${name}{service:${service},env:test}`, from: Date.now() - 120_000, to: Date.now(), step: 10_000,
  })).series;

  beforeAll(async () => {
    h = await bootIntake();
    await h.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(h.opsvorn.app.server.address() as AddressInfo).port}`;
  });
  afterAll(() => h.close());

  it('hands a probe to the processes of its service and environment until it is stopped', async () => {
    const p = await create({ ...probe, env: 'prod', condition: 'order.total > 100', capture: true, minutes: 15 });
    expect(p).toMatchObject({ name: 'orders.js:12', kind: 'log', enabled: true, expired: false, states: {}, createdBy: { name: 'Olive Owner' } });

    const [sent] = await polled();
    expect(sent).toEqual({
      id: p.id,
      revision: 1,
      kind: 'log',
      file: 'src/orders.js',
      line: 12,
      condition: ['>', ['get', ['var', 'order'], 'total'], ['lit', 100]],
      message: ['order ', ['get', ['var', 'order'], 'id']],
      capture: true,
      expiresAt: Date.parse(p.expiresAt),
    });
    expect(await polled({ env: 'staging', instance: 's' })).toEqual([]);
    expect(await polled({ service: 'billing', instance: 'b' })).toEqual([]);

    const etag = String((await poll()).headers.etag);
    expect((await poll({}, { 'if-none-match': etag })).statusCode).toBe(304);

    const renamed = await h.api<ProbeDetail>('PATCH', `/debugger/probes/${p.id}`, { name: 'Big orders' });
    expect(renamed.name).toBe('Big orders');
    expect((await poll({}, { 'if-none-match': etag })).statusCode).toBe(304);

    await h.api('PATCH', `/debugger/probes/${p.id}`, { condition: '' });
    const changed = await poll({}, { 'if-none-match': etag });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().probes[0]).toMatchObject({ revision: 2, capture: true });
    expect(changed.json().probes[0]).not.toHaveProperty('condition');

    await h.api('PATCH', `/debugger/probes/${p.id}`, { enabled: false });
    expect(await polled()).toEqual([]);
    expect((await h.api<Probe[]>('GET', '/debugger/probes?state=active')).map((x) => x.id)).not.toContain(p.id);
    expect((await h.api<Probe[]>('GET', '/debugger/probes?state=ended')).map((x) => x.id)).toContain(p.id);

    await h.api('PATCH', `/debugger/probes/${p.id}`, { minutes: 60 });
    expect(await polled()).toHaveLength(1);
    await h.apiRaw('DELETE', `/debugger/probes/${p.id}`);
    expect(await polled()).toEqual([]);
  });

  it('runs a probe only for as long as was asked', async () => {
    const p = await create({ ...probe, service: 'timed' });
    await h.opsvorn.ctx.db.update(debuggerProbes).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(debuggerProbes.id, p.id));
    expect(await polled({ service: 'timed', instance: 't' })).toEqual([]);
    expect(await load(p.id)).toMatchObject({ expired: true, enabled: true });
    const res = await h.apiRaw('PATCH', `/debugger/probes/${p.id}`, { enabled: true });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/how many minutes/);
  });

  it.each([
    [{ message: '' }, /Enter a message/],
    [{ message: 'order {order.id' }, /Message: /],
    [{ condition: 'order.pay()' }, /Condition: /],
    [{ file: 'src/' }, /path of a file/],
    [{ line: 0 }, /line/i],
    [{ kind: 'metric' }, /name of the metric/],
    [{ kind: 'metric', metric: { name: '9 lives' } }, /metric name/],
    [{ kind: 'metric', metric: { name: 'order.total', type: 'gauge' } }, /needs a value/],
    [{ minutes: 60 * 24 * 30 }, /minutes/],
  ])('refuses %j', async (change, reason) => {
    const res = await h.apiRaw('POST', '/debugger/probes', { ...probe, ...change });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(reason);
  });

  it('lets a service have a limited number of active probes', async () => {
    const list = [];
    for (let i = 0; i < MAX_PROBES_PER_SERVICE; i++) list.push(await create({ ...probe, service: 'busy', line: i + 1 }));
    expect((await h.apiRaw('POST', '/debugger/probes', { ...probe, service: 'busy' })).json().error).toMatch(/Stop one of them/);
    await h.api('PATCH', `/debugger/probes/${list[0]!.id}`, { enabled: false });
    await create({ ...probe, service: 'busy' });
    expect((await h.apiRaw('PATCH', `/debugger/probes/${list[0]!.id}`, { enabled: true })).statusCode).toBe(400);
    // Changing one that runs already needs no room.
    await h.api('PATCH', `/debugger/probes/${list[1]!.id}`, { line: 99 });
  });

  it('adds up what each process counted since its last report', async () => {
    const p = await create({ ...probe, service: 'counted' });
    const a = { ...me, service: 'counted', instance: 'a' };
    const b = { ...a, instance: 'b', host: 'web-2' };
    for (const who of [a, b]) await poll(who);
    const report = { id: p.id, revision: 1, state: 'installed', file: '/app/src/orders.js', line: 13, source: [{ line: 13, text: 'pay(order);' }] };
    await status([{ ...report, hits: 5, dropped: 0 }], a);
    await status([{ ...report, hits: 9, dropped: 2 }], a);
    await status([{ ...report, hits: 9, dropped: 2 }], a);
    await status([{ ...report, hits: 1, dropped: 0, state: 'error', message: 'No code on this line' }], b);
    // Not this service's probe, an older revision, and one that is gone.
    await status([{ ...report, hits: 100 }], { ...a, service: 'other' });
    await status([{ ...report, revision: 0, hits: 100 }], a);
    expect((await status([{ ...report, id: '00000000-0000-4000-8000-000000000000', hits: 100 }], a)).statusCode).toBe(202);

    const d = await load(p.id);
    expect(d).toMatchObject({ hits: 10, states: { installed: 1, error: 1 }, problem: 'No code on this line', source: [{ line: 13, text: 'pay(order);' }] });
    expect(d.instances.map((i) => [i.instance, i.host, i.hits, i.dropped, i.alive])).toEqual([['a', 'web-1', 9, 2, true], ['b', 'web-2', 1, 0, true]]);

    const [service] = (await h.api<DebuggerService[]>('GET', '/debugger/services')).filter((s) => s.service === 'counted');
    expect(service).toMatchObject({ instances: 2, envs: ['prod'], versions: ['2.1.0'], languages: ['nodejs'] });

    // A process that went away keeps its counts, but no longer its state.
    await h.opsvorn.ctx.db.update(debuggerInstances).set({ lastSeenAt: new Date(Date.now() - 60_000) }).where(eq(debuggerInstances.id, 'b'));
    expect(await load(p.id)).toMatchObject({ hits: 10, states: { installed: 1 }, problem: null });
  });

  it('keeps what a log point recorded, as a snapshot and as a log', async () => {
    await h.api('POST', '/sensitive-data/rules', { name: 'Cards', libraryId: 'credit_card' });
    const p = await create({ ...probe, service: 'shop', capture: true });
    const who = { ...me, service: 'shop' };
    const trace = 'a'.repeat(32);
    const at = Date.now() - 2000;
    const order = { type: 'Order', fields: { id: { type: 'number', value: '7' }, total: { type: 'number', value: '107' }, card: { type: 'string', skipped: 'redacted' }, note: { type: 'string', value: 'a\u0000b\ud800' }, paidWith: { type: 'string', value: '4111 1111 1111 1111' } } };
    const res = await snapshots(
      [
        { probe: p.id, revision: 1, at, message: 'order 7', trace, span: 'b'.repeat(16), variables: { order, paid: { type: 'boolean', value: 'true' } }, stack: [{ function: 'pay', file: 'src/orders.js', line: 12 }] },
        { probe: '00000000-0000-4000-8000-000000000000', at, message: 'gone' },
      ],
      who,
    );
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: 1 });

    const [s] = await h.api<ProbeSnapshot[]>('GET', `/debugger/probes/${p.id}/snapshots`);
    expect(s).toMatchObject({ message: 'order 7', traceId: trace, host: 'web-1', version: '2.1.0', variables: 2, preview: [['order', expect.stringContaining('id: 7')], ['paid', 'true']] });
    const full = await h.api<ProbeSnapshotDetail>('GET', `/debugger/probes/${p.id}/snapshots/${s!.id}`);
    expect(full.stack).toEqual([{ function: 'pay', file: 'src/orders.js', line: 12 }]);
    expect(full.variables!.order!.fields).toMatchObject({ card: { skipped: 'redacted' }, note: { value: 'a\ufffdb\ufffd' }, paidWith: { value: expect.not.stringContaining('4111 1111') } });
    expect(await load(p.id)).toMatchObject({ snapshots: 1, lastSnapshotAt: new Date(at).toISOString() });
    expect(await h.api('GET', `/debugger/probes/${p.id}/snapshots?q=107`)).toHaveLength(1);
    expect(await h.api('GET', `/debugger/probes/${p.id}/snapshots?q=108`)).toHaveLength(0);

    const logs = await h.api('POST', '/logs/search', { query: `service:shop @vars.order.total:>100 @probe.id:${p.id}`, from: at - 60_000, to: Date.now() + 60_000 });
    expect(JSON.stringify(logs)).toContain('order 7');
  });

  it('forgets old snapshots, ended probes and lost processes', async () => {
    const p = await create({ ...probe, service: 'old' });
    const db = h.opsvorn.ctx.db;
    const row = (i: number, days = 0) => ({ probeId: p.id, revision: 1, at: new Date(Date.now() - days * 86_400_000 - i), message: `m${i}`, instance: 'x' });
    await db.insert(debuggerSnapshots).values([...Array.from({ length: 510 }, (_, i) => row(i))]);
    await debuggerHousekeeping(h.opsvorn.ctx);
    const left = await db.select({ m: debuggerSnapshots.message }).from(debuggerSnapshots).where(eq(debuggerSnapshots.probeId, p.id));
    expect(left).toHaveLength(500);
    expect(left.map((x) => x.m)).toContain('m0');
    expect(left.map((x) => x.m)).not.toContain('m509');
    await db.update(debuggerProbes).set({ expiresAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(debuggerProbes.id, p.id));
    await debuggerHousekeeping(h.opsvorn.ctx);
    expect((await h.apiRaw('GET', `/debugger/probes/${p.id}`)).statusCode).toBe(404);
  });

  it('needs an ingest key from processes and the responder role from people', async () => {
    expect((await h.send('GET', `/v1/debugger/probes?${new URLSearchParams(me)}`, undefined, { key: '' })).statusCode).toBe(401);
    const { cookie } = await h.addUser('Vic', 'viewer');
    expect((await h.apiRaw('GET', '/debugger/probes', undefined, cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('POST', '/debugger/probes', probe, cookie)).statusCode).toBe(403);
  });

  it('records from a running Node process', async () => {
    const source = readFileSync(join(SDK, 'test/fixtures/debugged.cjs'), 'utf8').split('\n');
    const line = source.findIndex((l) => l.includes('// here')) + 1;
    const log = await create({ service: 'live-shop', file: 'fixtures/debugged.cjs', line, message: 'order {order.id} pays {order.amount}', condition: 'order.coupon == null', capture: true });
    const metric = await create({ kind: 'metric', service: 'live-shop', file: 'debugged.cjs', line, metric: { name: 'orders.amount', type: 'distribution', value: 'order.amount' } });
    const wrong = await create({ service: 'live-shop', file: 'debugged.cjs', line: 4000, message: 'never' });

    const child = spawn(process.execPath, ['--require', join(SDK, 'register.cjs'), join(SDK, 'test/fixtures/debugged.cjs')], {
      env: { PATH: process.env.PATH, OPSVORN_ENDPOINT: base, OPSVORN_INGEST_KEY: h.key, OPSVORN_SERVICE: 'live-shop', OPSVORN_ENV: 'test', OPSVORN_DEBUGGER: 'true', OPSVORN_REMOTE_SAMPLING: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    try {
      const deadline = Date.now() + 40_000;
      let done = false;
      while (!done && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
        const [l, m, w] = [await load(log.id), await load(metric.id), await load(wrong.id)];
        done = l.snapshots > 1 && l.hits > 5 && m.hits > 5 && w.problem !== null;
      }
      expect(await load(log.id), output).toMatchObject({ states: { installed: 1 }, problem: null });
      expect((await load(wrong.id)).problem).toMatch(/line/i);
      expect((await load(log.id)).source!.map((s) => s.text).join('\n')).toContain('// here');

      // One snapshot a second has the variables; the others only their message.
      const s = (await h.api<ProbeSnapshot[]>('GET', `/debugger/probes/${log.id}/snapshots?limit=200`)).find((x) => x.variables);
      expect(s!.message).toMatch(/^order \d+ pays \d+$/);
      const full = await h.api<ProbeSnapshotDetail>('GET', `/debugger/probes/${log.id}/snapshots/${s!.id}`);
      expect(full.variables!.order).toMatchObject({ type: 'Order', fields: { coupon: { type: 'null' }, apiToken: { skipped: 'redacted' } } });
      expect(full.stack![0]).toMatchObject({ function: 'discount', line });
      expect(full.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(output).not.toContain('getter ran');
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('close', r));
    }
    expect(output).not.toMatch(/cost/);
    // The points of the metric arrive with the metrics of the SDK.
    const found = await h.api<unknown>('GET', '/metrics/names?q=orders.amount');
    expect(JSON.stringify(found)).toContain('orders.amount');
    expect((await metricSeries('orders.amount', 'live-shop'))[0]?.points.some(([, v]) => v !== null)).toBe(true);
    expect(await metricSeries('orders.amount', 'other')).toEqual([]);
  }, 70_000);

  it.skipIf(!python)('records from a running Python process', async () => {
    const source = readFileSync(join(PYTHON_SDK, 'tests/fixtures/debugged.py'), 'utf8').split('\n');
    const line = source.findIndex((l) => l.endsWith('# mark: return')) + 1;
    const log = await create({
      service: 'live-py', file: 'fixtures/debugged.py', line, capture: true,
      message: 'order {order.id} of {user}: {total}, {len(order.items)} items', condition: 'order.id > 3 and "tea" in order.items[0] and not order.coupon',
    });
    const metric = await create({ kind: 'metric', service: 'live-py', file: 'debugged.py', line, metric: { name: 'orders.total', type: 'distribution', value: 'total / 2' } });
    const wrong = await create({ service: 'live-py', file: 'debugged.py', line: 4000, message: 'never' });

    const child = spawn(python!, ['-m', 'opsvorn_sdk', python!, join(PYTHON_SDK, 'tests/fixtures/debugged_main.py'), '60'], {
      env: {
        PATH: process.env.PATH, PYTHONPATH: PYTHON_SDK, PYTHONDONTWRITEBYTECODE: '1', OPSVORN_ENDPOINT: base, OPSVORN_INGEST_KEY: h.key, OPSVORN_SERVICE: 'live-py',
        OPSVORN_ENV: 'test', OPSVORN_DEBUGGER: 'true', OPSVORN_REMOTE_SAMPLING: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    try {
      const deadline = Date.now() + 40_000;
      let done = false;
      while (!done && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
        const [l, m, w] = [await load(log.id), await load(metric.id), await load(wrong.id)];
        done = l.snapshots > 1 && l.hits > 5 && m.hits > 5 && w.problem !== null;
      }
      expect(await load(log.id), output).toMatchObject({ states: { installed: 1 }, problem: null });
      expect((await load(wrong.id)).problem).toMatch(/line 4000/);
      const s = (await h.api<ProbeSnapshot[]>('GET', `/debugger/probes/${log.id}/snapshots?limit=200`)).find((x) => x.variables);
      expect(s!.message).toMatch(/^order \d+ of rita: 30, 2 items$/);
      const full = await h.api<ProbeSnapshotDetail>('GET', `/debugger/probes/${log.id}/snapshots/${s!.id}`);
      expect(full.variables!.order).toMatchObject({ type: 'Order', fields: { coupon: { value: 'None' }, card_number: { skipped: 'redacted' } } });
      expect(full.variables!.password).toMatchObject({ skipped: 'redacted' });
      expect(full.stack![0]).toMatchObject({ function: 'checkout', line });
    } finally {
      // Ctrl-C ends it the regular way, with a last delivery.
      child.kill('SIGINT');
      await new Promise((r) => child.once('close', r));
    }
    expect(JSON.stringify(await h.api<unknown>('GET', '/metrics/names?q=orders.total'))).toContain('orders.total');
    expect((await metricSeries('orders.total', 'live-py'))[0]?.points.some(([, v]) => v !== null)).toBe(true);
    expect(await metricSeries('orders.total', 'other')).toEqual([]);
  }, 70_000);
});
