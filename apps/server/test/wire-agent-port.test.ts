// The APM agent port: Datadog tracing libraries sending to a local "agent" on 8126 without
// credentials, the key traffic is attributed to, the client allow-list, and the listener lifecycle.
import os from 'node:os';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { intakeListeners } from '../src/telemetry/intake/listeners';
import { ApmAgentPort, type ApmAgentConfig, apmAgentService, apmAgentSettings, buildAgentPortApp } from '../src/telemetry/wire/agent-port';
import { registerAgentPortRoute } from '../src/telemetry/wire/dd-routes';
import { isLoopback, listenerStatus, parseAllowList, setListenerStatus } from '../src/telemetry/wire/listener-util';
import { bootIntake, type Harness } from './intake-helpers';
import { stores } from './intake-stores';

vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));
vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

// Like the profiling and Data Streams intakes: mounted on the agent port and under /datadog/:apiKey on the main port.
registerAgentPortRoute(
  (app) => {
    app.post('/v0.1/echo_input', async (req, reply) => reply.code(202).send({ bytes: (req.body as Buffer).length }));
  },
  ['/v0.1/echo_input'],
);

let h: Harness;
const ports: ApmAgentPort[] = [];

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
});

beforeEach(() => stores.reset());

afterEach(async () => {
  await Promise.all(ports.splice(0).map((p) => p.stop()));
  setListenerStatus('apmAgent', null);
  vi.unstubAllEnvs();
});

const config = (over: Partial<ApmAgentConfig> = {}): ApmAgentConfig => ({
  host: '127.0.0.1',
  port: 0,
  key: null,
  allowUnauthenticated: false,
  allowList: null,
  maxConnections: 100,
  ...over,
});

async function started(over: Partial<ApmAgentConfig> = {}): Promise<ApmAgentPort & { url: string }> {
  const port = new ApmAgentPort(h.opsvorn.ctx, config(over));
  ports.push(port);
  await port.start();
  return Object.assign(port, { url: `http://127.0.0.1:${port.port}` });
}

/** One v0.4 trace (JSON, as some tracers send it) whose span names no host. */
const trace = (service = 'storefront') =>
  JSON.stringify([
    [
      {
        trace_id: 42,
        span_id: 1,
        parent_id: 0,
        name: 'express.request',
        resource: 'GET /cart',
        service,
        type: 'web',
        start: Date.now() * 1e6,
        duration: 3_000_000,
        error: 0,
        meta: { env: 'prod' },
        metrics: { _sampling_priority_v1: 1 },
      },
    ],
  ]);

const JSON_HEADERS = { 'content-type': 'application/json', 'datadog-meta-lang': 'nodejs' };

describe('APM agent port settings', () => {
  it('is off unless OPSVORN_APM_AGENT_PORT is set, and loopback-only by default', () => {
    expect(apmAgentSettings({})).toEqual({ config: null, error: null, host: '127.0.0.1', port: null });
    expect(apmAgentSettings({ OPSVORN_APM_AGENT_PORT: '8126' }).config).toMatchObject({ host: '127.0.0.1', port: 8126, key: null, allowList: null });
    expect(apmAgentSettings({ OPSVORN_APM_AGENT_PORT: 'http' }).error).toBe('OPSVORN_APM_AGENT_PORT must be a port number between 1 and 65535 (got "http")');
    expect(apmAgentSettings({ OPSVORN_APM_AGENT_PORT: '70000' }).config).toBeNull();
  });

  it('binds beyond loopback only with a key or an explicit opt-out', () => {
    const open = { OPSVORN_APM_AGENT_PORT: '8126', OPSVORN_APM_AGENT_HOST: '0.0.0.0' };
    const refused = apmAgentSettings(open);
    expect(refused.config).toBeNull();
    expect(refused.error).toMatch(/binds to 0\.0\.0\.0.*set OPSVORN_APM_AGENT_KEY.*OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED=true/);
    expect(apmAgentSettings({ ...open, OPSVORN_APM_AGENT_KEY: 'vgi_x' }).config).toMatchObject({ host: '0.0.0.0', key: 'vgi_x' });
    expect(apmAgentSettings({ ...open, OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED: 'true' }).config).toMatchObject({ allowUnauthenticated: true, key: null });
    expect(apmAgentSettings({ ...open, OPSVORN_APM_AGENT_HOST: '::1' }).error).toBeNull();
  });

  it('parses the client allow-list and names invalid entries', () => {
    const { list } = parseAllowList('X', '10.0.0.0/8, 192.168.1.20 ,fd00::/8,');
    expect(list?.ranges).toEqual(['10.0.0.0/8', '192.168.1.20/32', 'fd00::/8']);
    expect(['10.2.3.4', '::ffff:10.2.3.4', '192.168.1.20', 'fd00::1'].map((a) => list!.allows(a))).toEqual([true, true, true, true]);
    expect(['11.0.0.1', '192.168.1.21', '::1', '', undefined].map((a) => list!.allows(a))).toEqual([false, false, false, false, false]);
    expect(parseAllowList('X', ' , ')).toEqual({ list: null, error: null });
    expect(apmAgentSettings({ OPSVORN_APM_AGENT_PORT: '8126', OPSVORN_APM_AGENT_ALLOW_CIDRS: '10.0.0.0/33, office, 10.1.0.0/16' }).error).toBe(
      'OPSVORN_APM_AGENT_ALLOW_CIDRS: "10.0.0.0/33", "office" are not IP addresses or CIDR ranges',
    );
    expect(['127.0.0.1', '127.9.9.9', '::1', '::ffff:127.0.0.1', 'localhost', '[::1]'].every(isLoopback)).toBe(true);
    expect(['0.0.0.0', '::', '10.0.0.1', 'opsvorn.example.com', undefined].some(isLoopback)).toBe(false);
  });
});

describe('APM agent port', () => {
  it('serves tracers without credentials, attributing the traffic to OPSVORN_APM_AGENT_KEY', async () => {
    const agent = await started({ key: h.key });
    expect(agent.principal).toMatchObject({ kind: 'ingest_key', name: 'Test key' });

    const res = await fetch(`${agent.url}/v0.4/traces`, { method: 'PUT', headers: JSON_HEADERS, body: trace() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rate_by_service: { 'service:,env:': 1 } });
    // A local tracer runs on this machine.
    expect(stores.spans).toHaveLength(1);
    expect(stores.spans[0]).toMatchObject({ service: 'storefront', env: 'prod', host: os.hostname(), keep: true });

    const usage = await h.api<{ bySource: Array<{ key: string; count: number; signals: string[] }> }>('GET', '/telemetry/usage');
    expect(usage.bySource.find((u) => u.key === 'datadog')).toMatchObject({ count: 1, signals: ['spans'] });
    await vi.waitFor(async () => {
      const keys = await h.api<Array<{ name: string; lastUsedAt: string | null }>>('GET', '/ingest-keys');
      expect(keys.find((k) => k.name === 'Test key')?.lastUsedAt).toBeTruthy();
    });
  });

  it('answers /info, /sampling and the routes added with registerAgentPortRoute, and 404s the rest', async () => {
    const agent = await started();
    const info = await (await fetch(`${agent.url}/info`)).json();
    expect(info.endpoints).toEqual(expect.arrayContaining(['/v0.4/traces', '/v0.7/traces', '/v0.1/echo_input', '/profiling/v1/input']));

    const sampling = await fetch(`${agent.url}/sampling?service=storefront`);
    expect(sampling.status).toBe(404);
    expect(await sampling.json()).toEqual({ error: 'No sampling rule or adaptive target applies to service "storefront": keep the local sampling settings' });

    const echo = await fetch(`${agent.url}/v0.1/echo_input`, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=x' }, body: 'abc' });
    expect([echo.status, await echo.json()]).toEqual([202, { bytes: 3 }]);
    // The same route behind the main port's key check.
    const keyed = await h.send('POST', `/datadog/${h.key}/v0.1/echo_input`, 'abcd', { key: null, headers: { 'content-type': 'application/octet-stream' } });
    expect([keyed.statusCode, keyed.json()]).toEqual([202, { bytes: 4 }]);
    expect((await h.send('POST', '/datadog/vgi_nope/v0.1/echo_input', 'abcd', { key: null, headers: { 'content-type': 'application/octet-stream' } })).statusCode).toBe(401);
    // The profiling intake's agent endpoint is mounted for real (profiling-api.test.ts uploads through it).
    const profile = await fetch(`${agent.url}/profiling/v1/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(profile.status).toBe(415);

    const missing = await fetch(`${agent.url}/v0.9/traces?x=1`, { method: 'PUT', body: '[]' });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'PUT /v0.9/traces is not an endpoint of the Opsvorn APM agent port' });
  });

  it('refuses a key that is not valid at startup, and stops serving when the key is revoked', async () => {
    await expect(new ApmAgentPort(h.opsvorn.ctx, config({ key: 'vgi_not-a-key' })).start()).rejects.toThrow(/^OPSVORN_APM_AGENT_KEY was rejected: /);

    const created = await h.api<{ key: { id: string }; token: string }>('POST', '/ingest-keys', { name: 'Agent port key' });
    const agent = await started({ key: created.token });
    expect((await fetch(`${agent.url}/v0.4/traces`, { method: 'PUT', headers: JSON_HEADERS, body: trace() })).status).toBe(200);

    await h.api('DELETE', `/ingest-keys/${created.key.id}`);
    const res = await fetch(`${agent.url}/v0.4/traces`, { method: 'PUT', headers: JSON_HEADERS, body: trace() });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/^The APM agent port's key \(OPSVORN_APM_AGENT_KEY\) is not valid: /);
    expect(stores.spans).toHaveLength(1);
  });

  it('accepts only clients in OPSVORN_APM_AGENT_ALLOW_CIDRS, and names no host for remote tracers', async () => {
    const { list } = parseAllowList('OPSVORN_APM_AGENT_ALLOW_CIDRS', '10.0.0.0/8');
    const app = await buildAgentPortApp(h.opsvorn.ctx, config({ host: '0.0.0.0', key: h.key, allowList: list }));
    try {
      const send = (remoteAddress: string) => app.inject({ method: 'PUT', url: '/v0.4/traces', remoteAddress, headers: JSON_HEADERS, payload: trace('checkout') });
      const denied = await send('192.168.4.2');
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toEqual({ error: 'This client address is not allowed to use the APM agent port' });
      expect((await send('127.0.0.1')).statusCode).toBe(403);
      expect(stores.spans).toHaveLength(0);

      expect((await send('10.20.30.40')).statusCode).toBe(200);
      expect((await send('::ffff:10.20.30.41')).statusCode).toBe(200);
      expect(stores.spans).toHaveLength(2);
      // The tracer's machine is not this one.
      expect(stores.spans[0]).toMatchObject({ service: 'checkout' });
      expect(stores.spans[0]!.host ?? null).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('reports a port in use without crashing, and stops cleanly', async () => {
    const agent = await started();
    const port = agent.port!;
    vi.stubEnv('OPSVORN_APM_AGENT_PORT', String(port));

    const service = apmAgentService(h.opsvorn.ctx);
    await expect(service.start()).rejects.toThrow(`cannot listen on 127.0.0.1:${port}: port ${port} is already in use`);
    await service.stop();
    expect(listenerStatus('apmAgent')?.error).toBe(`cannot listen on 127.0.0.1:${port}: port ${port} is already in use`);
    const setup = await h.api<{ listeners: Record<string, unknown> }>('GET', '/telemetry/setup');
    expect(setup.listeners.apmAgent).toEqual({ enabled: true, host: '127.0.0.1', port, error: `cannot listen on 127.0.0.1:${port}: port ${port} is already in use` });

    // The first listener is unaffected; stopping it frees the port, twice is harmless.
    expect((await fetch(`${agent.url}/info`)).status).toBe(200);
    await agent.stop();
    await agent.stop();
    expect(agent.port).toBeNull();
    await expect(fetch(`${agent.url}/info`)).rejects.toThrow();

    // Now the service can bind it, reports it, and releases it on stop.
    setListenerStatus('apmAgent', null);
    await service.start();
    expect(intakeListeners().apmAgent).toEqual({ enabled: true, host: '127.0.0.1', port });
    expect((await fetch(`${agent.url}/info`)).status).toBe(200);
    await service.stop();
    await service.stop();
    expect(listenerStatus('apmAgent')).toBeUndefined();
    await expect(fetch(`${agent.url}/info`)).rejects.toThrow();
  });

  it('does not start with invalid settings, and reports why', async () => {
    vi.stubEnv('OPSVORN_APM_AGENT_PORT', '8126');
    vi.stubEnv('OPSVORN_APM_AGENT_HOST', '0.0.0.0');
    const service = apmAgentService(h.opsvorn.ctx);
    await expect(service.start()).rejects.toThrow(/^The APM agent port binds to 0\.0\.0\.0/);
    expect(intakeListeners().apmAgent).toEqual({ enabled: true, host: '0.0.0.0', port: 8126, error: expect.stringMatching(/OPSVORN_APM_AGENT_KEY/) });
    vi.stubEnv('OPSVORN_APM_AGENT_PORT', '');
    setListenerStatus('apmAgent', null);
    expect(intakeListeners().apmAgent).toEqual({ enabled: false, host: '0.0.0.0', port: null });
  });
});
