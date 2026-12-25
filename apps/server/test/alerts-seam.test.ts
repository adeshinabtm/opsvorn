import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { alerts, channels, services } from '../src/db/schema';
import { createAlert, resolveServiceAlerts } from '../src/engine/alerts';
import { noticeMessage, notifyChannels } from '../src/notify/send';

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let checkout: string;
let payments: string;
let hookServer: http.Server;
let hookUrl: string;
const hooks: Array<Record<string, unknown>> = [];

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
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  expect(res.statusCode).toBe(200);
  const rows = await opsvorn.ctx.db.insert(services).values([{ name: 'Checkout' }, { name: 'Payments' }]).returning();
  [checkout, payments] = rows.map((s) => s.id) as [string, string];
});

afterAll(async () => {
  await opsvorn?.close();
  hookServer?.closeAllConnections();
  await new Promise((resolve) => hookServer?.close(resolve));
});

const status = async (id: number) => (await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, id)))[0]?.status;

describe('resolveServiceAlerts', () => {
  it('resolves the open alert a non-monitor source raised on one service only', async () => {
    const raise = (serviceId: string) =>
      createAlert(opsvorn.ctx, { serviceId, summary: 'Certificate for shop.example.com expires in 3 days', source: 'certificates', dedupKey: 'cert:shop.example.com' });
    const first = await raise(checkout);
    const again = await raise(checkout);
    const other = await raise(payments);
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, alert: { id: first.alert.id } });

    expect(await resolveServiceAlerts(opsvorn.ctx, checkout, 'cert:shop.example.com', 'certificate renewed')).toBe(1);
    expect(await status(first.alert.id)).toBe('resolved');
    expect(await status(other.alert.id)).not.toBe('resolved');

    expect(await resolveServiceAlerts(opsvorn.ctx, checkout, 'cert:shop.example.com', 'certificate renewed')).toBe(0);
    expect((await raise(checkout)).created).toBe(true);
  });
});

describe('notifyChannels', () => {
  it('sends a notice to enabled channels and skips the rest', async () => {
    const [hook, off, pager] = await opsvorn.ctx.db
      .insert(channels)
      .values([
        { name: 'Ops webhook', type: 'webhook', config: { url: hookUrl } },
        { name: 'Muted', type: 'webhook', config: { url: hookUrl }, enabled: false },
        { name: 'PagerDuty', type: 'pagerduty', config: { routingKey: 'x' } },
      ])
      .returning();
    const msg = noticeMessage(opsvorn.ctx, { title: 'Certificate renewed', text: 'shop.example.com is valid until March', url: '/certificates' });
    const results = await notifyChannels(opsvorn.ctx, [hook!.id, off!.id, pager!.id, hook!.id], msg);

    expect(results.find((r) => r.channelId === hook!.id)).toMatchObject({ ok: true });
    expect(results.filter((r) => r.skipped).map((r) => r.name).sort()).toEqual(['Muted', 'PagerDuty']);
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toMatchObject({ event: 'notice', title: 'Certificate renewed', url: 'http://opsvorn.test/certificates' });
  });
});
