// The Python SDK (sdks/python) against a real Opsvorn: the wheel download routes, a replay of recorded
// SDK exports, the SDK's own unittest suite, and an end-to-end run of the two example services
// (stdlib wsgiref) under the SDK launcher. The parts that run Python skip when no python3 >= 3.9 is
// installed (override with OPSVORN_TEST_PYTHON).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pythonRuntime from '../../web/src/pages/apm/runtime/langs/python';
import type { TraceResponse, TraceSpan } from '../src/shared/apm';
import type { LogEntry } from '../src/shared/logs';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const SDK_DIR = fileURLToPath(new URL('../../../sdks/python', import.meta.url));
const SDK_VERSION = /__version__\s*=\s*"([^"]+)"/.exec(fs.readFileSync(path.join(SDK_DIR, 'opsvorn_sdk/version.py'), 'utf8'))![1]!;
const WHEEL = `opsvorn_sdk-${SDK_VERSION}-py3-none-any.whl`;
const PYTHON = process.env.OPSVORN_TEST_PYTHON || 'python3';
const MIN = 60_000;

function pythonVersion(): string | null {
  const res = spawnSync(PYTHON, ['-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8' });
  const v = res.status === 0 ? res.stdout.trim() : '';
  const [major, minor] = v.split('.').map(Number);
  return major === 3 && minor! >= 9 ? v : null;
}
const python = pythonVersion();

/** The parent environment without settings that would leak into the Python processes. */
function pythonEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(OPSVORN_|OTEL_|DD_|PYTHON)/.test(k)) env[k] = v;
  return { ...env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1', ...extra };
}

/** Runs python3 to completion; resolves with its exit code and output. */
function runPython(args: string[], opts: { input?: Buffer; env?: Record<string, string> } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, args, { cwd: SDK_DIR, env: pythonEnv(opts.env ?? {}), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(opts.input);
  });
}

async function eventually<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${lastError ? ` (${String(lastError)})` : ''}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const hex = (bytes: number) => randomBytes(bytes).toString('hex');

describe('python sdk download', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootIntake();
  });

  afterAll(async () => {
    await h.close();
  });

  it('describes the wheel with an install URL for the address the client used', async () => {
    const res = await h.send('GET', '/sdk/python', undefined, { key: null, headers: { host: 'opsvorn.example.com', 'x-forwarded-proto': 'https' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    const body = res.json() as Json;
    const url = `https://opsvorn.example.com/sdk/python/${WHEEL}`;
    expect(body).toMatchObject({ version: SDK_VERSION, wheel: url, install: `pip install ${url}`, filename: WHEEL, requiresPython: '>=3.9' });
    expect(body.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(body.size).toBeGreaterThan(10_000);
  });

  it('serves the wheel without a session or ingest key, with a strong ETag', async () => {
    const res = await h.send('GET', `/sdk/python/${WHEEL}`, undefined, { key: null });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="${WHEEL}"`);
    const etag = String(res.headers.etag);
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(res.rawPayload.subarray(0, 4).toString('latin1')).toBe('PK\u0003\u0004');
    const info = (await h.send('GET', '/sdk/python', undefined, { key: null })).json() as Json;
    expect(createHash('sha256').update(res.rawPayload).digest('hex')).toBe(info.sha256);

    const again = await h.send('GET', `/sdk/python/${WHEEL}`, undefined, { key: null, headers: { 'if-none-match': `W/"nope", ${etag}` } });
    expect(again.statusCode).toBe(304);
    expect(again.rawPayload.length).toBe(0);
    const head = await h.send('HEAD', `/sdk/python/${WHEEL}`, undefined, { key: null });
    expect(head.statusCode).toBe(200);
    expect(head.headers.etag).toBe(etag);
  });

  it('lists the wheel in a PEP 503 index, so pip --index-url needs no version', async () => {
    const opts = { key: null, headers: { host: 'opsvorn.example.com', 'x-forwarded-proto': 'https' } };
    const root = await h.send('GET', '/sdk/python/simple/', undefined, opts);
    expect(root.statusCode).toBe(200);
    expect(root.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(root.body).toContain('<a href="/sdk/python/simple/opsvorn-sdk/">opsvorn-sdk</a>');

    const { sha256 } = (await h.send('GET', '/sdk/python', undefined, { key: null })).json() as Json;
    for (const name of ['opsvorn-sdk/', 'Opsvorn_SDK']) {
      const page = await h.send('GET', `/sdk/python/simple/${name}`, undefined, opts);
      expect(page.statusCode, name).toBe(200);
      expect(page.body).toContain(`<a href="https://opsvorn.example.com/sdk/python/${WHEEL}#sha256=${String(sha256)}" data-requires-python="&gt;=3.9">${WHEEL}</a>`);
    }
    expect((await h.send('GET', '/sdk/python/simple/requests/', undefined, opts)).statusCode).toBe(404);
  });

  it('answers unknown files and a missing SDK with JSON 404s', async () => {
    const old = await h.send('GET', '/sdk/python/opsvorn_sdk-0.0.1-py3-none-any.whl', undefined, { key: null });
    expect(old.statusCode).toBe(404);
    expect(old.json()).toMatchObject({ wheel: `/sdk/python/${WHEEL}` });

    const saved = process.env.OPSVORN_SDK_PYTHON_DIR;
    process.env.OPSVORN_SDK_PYTHON_DIR = path.join(SDK_DIR, 'no-such-dir');
    try {
      const res = await h.send('GET', '/sdk/python', undefined, { key: null });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: 'The Python SDK is not available on this server' });
    } finally {
      if (saved === undefined) delete process.env.OPSVORN_SDK_PYTHON_DIR;
      else process.env.OPSVORN_SDK_PYTHON_DIR = saved;
    }
  });
});

interface RecordedExport {
  path: string;
  headers: Record<string, string>;
  body: Json;
}

/** Moves every OTLP timestamp by the same amount, so the newest one lands just before now. */
function shiftToNow<T>(value: T): T {
  const walk = (v: unknown, fn: (ns: bigint) => bigint): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, fn));
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, k.endsWith('UnixNano') && (typeof x === 'string' || typeof x === 'number') && BigInt(x) > 0n ? String(fn(BigInt(x))) : walk(x, fn)]),
    );
  };
  let newest = 0n;
  walk(value, (ns) => (ns > newest ? (newest = ns) : ns));
  const delta = BigInt(Date.now() - 2000) * 1_000_000n - newest;
  return walk(value, (ns) => ns + delta) as T;
}

// fixtures/sdk-python/exports.json holds every request the SDK sent while the two example services
// handled one good and one failing checkout (recorded by record.py next to it). Replaying it checks
// the server side of the contract without a Python interpreter.
describe('python sdk recording replayed into Opsvorn', () => {
  const recording = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./fixtures/sdk-python/exports.json', import.meta.url)), 'utf8')) as RecordedExport[];
  const recordedSpans = recording.flatMap((e) => ((e.body.resourceSpans ?? []) as Json[]).flatMap((rs) => (rs.scopeSpans as Json[]).flatMap((ss) => ss.spans as Json[])));
  const entryTrace = (path: string) =>
    recordedSpans.find((s) => s.kind === 2 && (s.attributes as Json[]).some((a) => a.key === 'url.path' && a.value.stringValue === path))!.traceId as string;
  const okTraceId = entryTrace('/checkout/c-100');
  const failedTraceId = entryTrace('/checkout/c-empty');
  let h: Harness;

  beforeAll(async () => {
    h = await bootIntake();
    for (const e of shiftToNow(recording)) {
      const res = await h.send('POST', e.path, zlib.gzipSync(JSON.stringify(e.body)), { headers: { ...e.headers, 'content-encoding': 'gzip' } });
      expect(`${e.path} ${res.statusCode} ${res.body}`).toBe(`${e.path} 200 {}`);
    }
  });

  afterAll(() => h?.close());

  const trace = (traceId: string) => h.api<TraceResponse>('GET', `/apm/traces/${traceId}`);
  const logsOf = async (traceId: string) =>
    (await h.api<{ logs: LogEntry[] }>('POST', '/logs/search', { query: `trace_id:${traceId}`, from: Date.now() - 10 * MIN, to: Date.now() + MIN, limit: 100 })).logs;

  it('stores the distributed trace with route names, code origin and the deployed commit', async () => {
    const t = await trace(okTraceId);
    expect(t.services.map((s) => s.service).sort()).toEqual(['checkout', 'pricing']);
    const of = (service: string, kind: string) => t.spans.filter((s) => s.service === service && s.kind === kind);
    const [entry] = of('checkout', 'server');
    expect(entry).toMatchObject({ resource: 'GET /checkout/{cart}', httpStatus: 200, env: 'prod', version: '2.4.1', status: 'unset' });
    expect(entry!.attributes).toMatchObject({ 'code.function': 'checkout', 'code.file.path': '/srv/app/checkout.py', 'code.line.number': expect.any(Number) });
    expect(entry!.resourceAttributes).toMatchObject({
      'telemetry.sdk.language': 'python',
      'process.runtime.name': 'cpython',
      'vcs.repository.url.full': 'https://github.com/acme/shop',
      'vcs.ref.head.revision': '4f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39',
    });

    const calls = new Set(of('checkout', 'client').map((s) => s.spanId));
    const prices = of('pricing', 'server');
    expect(prices.map((s) => s.resource)).toEqual(['GET /price/{sku}', 'GET /price/{sku}']);
    for (const p of prices) expect(calls.has(p.parentSpanId!)).toBe(true);
    const queries = t.spans.filter((s) => s.attributes['db.system'] === 'sqlite');
    expect(queries).toHaveLength(4);
    for (const q of queries) expect(prices.map((p) => p.spanId)).toContain(q.parentSpanId);
  });

  it('turns the failure into an issue whose sample span keeps the structured frames', async () => {
    const t = await trace(failedTraceId);
    const failed = t.spans.find((s) => s.service === 'pricing' && s.kind === 'server')!;
    expect(failed).toMatchObject({ status: 'error', httpStatus: 500, resource: 'GET /price/{sku}' });
    const event = failed.events.find((e) => e.name === 'exception')!;
    expect(event.attributes).toMatchObject({ 'exception.type': 'ZeroDivisionError', 'exception.message': 'division by zero' });
    const frames = JSON.parse(String(event.attributes['opsvorn.exception.frames'])) as Frame[];
    expect(frames.at(-1)).toMatchObject({ function: 'apply_coupon', file: '/srv/app/pricing.py', path: 'pricing.py', in_app: true });
    expect(frames.at(-1)!.context_line).toContain('per_unit = amount / quote.qty');
    expect(frames.find((f) => f.function === 'price_view')!.locals!.session_token).toBe('[redacted]');
    expect(frames.filter((f) => !f.in_app).every((f) => f.file.startsWith('/usr/local/lib/python3.'))).toBe(true);

    const issue = await eventually('the error issue', async () => {
      const list = await h.api<Json>('GET', '/apm/errors?service=pricing');
      return (list.issues as Json[]).find((i) => i.errorType === 'ZeroDivisionError');
    });
    expect(issue.lastTraceId).toBe(failedTraceId);
    const detail = await h.api<Json>('GET', `/apm/errors/${issue.id}`);
    expect(detail.sample).toMatchObject({ traceId: failedTraceId, spanId: failed.spanId });
    expect(String(detail.sample.stack)).toContain('ZeroDivisionError: division by zero');
  });

  it('links every log record to the span that wrote it', async () => {
    const spanIds = new Set(recordedSpans.filter((s) => s.traceId === okTraceId).map((s) => s.spanId as string));
    const logs = await logsOf(okTraceId);
    expect(logs).toHaveLength(6);
    for (const l of logs) expect(spanIds.has(l.spanId!), l.message).toBe(true);
    expect(logs.find((l) => l.message.startsWith('quoted MS-02 x2'))).toMatchObject({ service: 'pricing', status: 'info', env: 'prod' });
    expect(logs.find((l) => l.message.startsWith('quoted MS-02 x2'))!.attributes).toMatchObject({ 'logger.name': 'pricing', 'code.function': 'price_view' });

    const failed = (await logsOf(failedTraceId)).find((l) => l.status === 'error');
    expect(failed).toMatchObject({ service: 'checkout' });
    expect(failed!.message).toMatch(/^checkout c-empty failed: pricing answered 500/);
  });

  it('has data for every chart on the Python runtime tab', async () => {
    const to = Date.now() + MIN;
    const query = async (q: string) =>
      (await h.api<Json>('POST', '/telemetry/query', { queries: [{ name: 'a', source: 'metrics', query: q }], from: to - 16 * MIN, to, step: 60 })).series as Array<{
        group: Record<string, string>;
        points: Array<[number, number | null]>;
      }>;
    for (const chart of pythonRuntime.charts) {
      for (const s of chart.series) {
        for (const service of ['checkout', 'pricing']) {
          const series = await query(`${s.agg}:${s.metric}{service:${service}}`);
          expect(series.flatMap((x) => x.points).filter(([, v]) => v !== null).length, `${s.agg}:${s.metric} for ${service}`).toBeGreaterThan(0);
        }
      }
    }
    const [threads] = await query('max:runtime.python.thread_count{service:pricing} by {env,version}');
    expect(threads!.group).toEqual({ env: 'prod', version: '2.4.1' });
    const [exported] = await query('sum:opsvorn.sdk.spans.exported{service:pricing}');
    expect(Math.max(...exported!.points.map(([, v]) => v ?? 0))).toBeGreaterThan(0);
  });
});

// Reads a wheel from stdin and checks it the way pip would: zip CRCs, RECORD digests and sizes.
const WHEEL_CHECK = `
import base64, csv, hashlib, io, json, sys, zipfile
z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
names = z.namelist()
dist = next(n for n in names if n.endswith(".dist-info/RECORD")).rsplit("/", 1)[0]
rows = list(csv.reader(io.StringIO(z.read(dist + "/RECORD").decode())))
mismatched = []
for name, digest, size in rows:
    if name == dist + "/RECORD":
        continue
    blob = z.read(name)
    want = "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(blob).digest()).rstrip(b"=").decode()
    if digest != want or int(size) != len(blob):
        mismatched.append(name)
print(json.dumps({
    "corrupt": z.testzip(),
    "dist": dist,
    "complete": sorted(r[0] for r in rows) == sorted(names),
    "mismatched": mismatched,
    "modules": [n for n in names if n.startswith("opsvorn_sdk/") and n.endswith(".py")],
    "entry_points": z.read(dist + "/entry_points.txt").decode(),
    "wheel": z.read(dist + "/WHEEL").decode(),
}))
`;

interface Service {
  name: string;
  child: ChildProcess;
  port: number;
  output: string[];
}

function startService(script: string, env: Record<string, string>): Promise<Service> {
  const output: string[] = [];
  const child = spawn(PYTHON, ['-m', 'opsvorn_sdk', PYTHON, `examples/${script}`], {
    cwd: SDK_DIR,
    env: pythonEnv({ PYTHONPATH: SDK_DIR, HOST: '127.0.0.1', PORT: '0', ...env }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr!.on('data', (c: Buffer) => output.push(c.toString()));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${script} did not start:\n${output.join('')}`)), 30_000);
    child.stdout!.on('data', (c: Buffer) => {
      output.push(c.toString());
      const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(output.join(''));
      if (m) {
        clearTimeout(timer);
        resolve({ name: script, child, port: Number(m[1]), output });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${script} exited with ${code}:\n${output.join('')}`));
    });
  });
}

function stopService(s: Service): Promise<void> {
  if (s.child.exitCode !== null || s.child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const force = setTimeout(() => s.child.kill('SIGKILL'), 5000);
    s.child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    s.child.kill('SIGTERM');
  });
}

interface Frame {
  function: string;
  file: string;
  line: number;
  column?: number;
  module: string | null;
  in_app: boolean;
  path?: string;
  context_line?: string;
  pre_context?: string[];
  post_context?: string[];
  locals?: Record<string, string>;
}

describe.skipIf(!python)(`python sdk (python ${python ?? 'missing'})`, () => {
  it('passes its own unittest suite', async () => {
    const res = await runPython(['-B', '-m', 'unittest', 'discover', '-s', 'tests', '-t', '.']);
    expect(res.code, res.stderr.slice(-4000)).toBe(0);
    expect(res.stderr).toMatch(/Ran \d+ tests/);
  }, 300_000);

  describe('end to end with two wsgiref services', () => {
    const SHA = '4f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39';
    const REPO = 'https://github.com/acme/shop';
    let h: Harness;
    let opsvornUrl: string;
    let checkoutUrl: string;
    const services: Service[] = [];
    let okTrace: TraceResponse;

    beforeAll(async () => {
      h = await bootIntake();
      await h.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
      opsvornUrl = `http://127.0.0.1:${(h.opsvorn.app.server.address() as AddressInfo).port}`;
      const common = {
        OPSVORN_ENDPOINT: opsvornUrl,
        OPSVORN_INGEST_KEY: h.key,
        OPSVORN_ENV: 'e2e',
        OPSVORN_VERSION: '2.4.1',
        OPSVORN_FLUSH_INTERVAL: '0.3',
        OPSVORN_METRICS_INTERVAL: '1',
        OPSVORN_STARTUP_LOGS: 'false',
        OPSVORN_GIT_REPOSITORY_URL: REPO,
        OPSVORN_GIT_COMMIT_SHA: SHA,
      };
      const pricing = await startService('pricing.py', { ...common, OPSVORN_SERVICE: 'pricing' });
      services.push(pricing);
      const checkout = await startService('checkout.py', {
        ...common,
        OPSVORN_SERVICE: 'checkout',
        CHECKOUT_FRAMEWORK: 'wsgi',
        PRICING_URL: `http://127.0.0.1:${pricing.port}`,
      });
      services.push(checkout);
      checkoutUrl = `http://127.0.0.1:${checkout.port}`;
    }, 90_000);

    afterAll(async () => {
      await Promise.all(services.map(stopService));
      await h?.close();
    });

    const traceOf = (traceId: string, ready: (t: TraceResponse) => boolean) =>
      eventually(`trace ${traceId}`, async () => {
        const res = await h.apiRaw('GET', `/apm/traces/${traceId}`);
        if (res.statusCode !== 200) return null;
        const trace = res.json() as TraceResponse;
        return ready(trace) ? trace : null;
      });
    const of = (t: TraceResponse, service: string, kind: string, extra: (s: TraceSpan) => boolean = () => true) =>
      t.spans.filter((s) => s.service === service && s.kind === kind && extra(s));
    const isDb = (s: TraceSpan) => s.attributes['db.system'] === 'sqlite';

    it('stores one trace across both services', async () => {
      const traceId = hex(16);
      const caller = hex(8);
      const res = await fetch(`${checkoutUrl}/checkout/c-100?coupon=WELCOME5`, { headers: { traceparent: `00-${traceId}-${caller}-01` } });
      expect(res.status).toBe(200);
      expect(((await res.json()) as Json).total_cents).toBeGreaterThan(0);

      okTrace = await traceOf(
        traceId,
        (t) => of(t, 'checkout', 'server').length === 1 && of(t, 'checkout', 'client').length === 2 && of(t, 'pricing', 'server').length === 2 && of(t, 'pricing', 'client', isDb).length >= 4,
      );
      const [entry] = of(okTrace, 'checkout', 'server');
      expect(entry).toMatchObject({ parentSpanId: caller, resource: 'GET /checkout/{cart}', httpStatus: 200, env: 'e2e', version: '2.4.1', status: 'unset' });
      expect(entry!.attributes).toMatchObject({ 'code.function': 'checkout', 'code.line.number': expect.any(Number) });
      expect(String(entry!.attributes['code.file.path'])).toMatch(/examples\/checkout\.py$/);
      expect(entry!.resourceAttributes).toMatchObject({
        'telemetry.sdk.language': 'python',
        'vcs.repository.url.full': REPO,
        'vcs.ref.head.revision': SHA,
      });

      // Each pricing request is a child of the urllib call that made it, and runs its queries.
      const calls = new Set(of(okTrace, 'checkout', 'client').map((s) => s.spanId));
      for (const span of of(okTrace, 'pricing', 'server')) {
        expect(span.resource).toBe('GET /price/{sku}');
        expect(calls.has(span.parentSpanId!)).toBe(true);
        expect(of(okTrace, 'pricing', 'client', (s) => isDb(s) && s.parentSpanId === span.spanId).length).toBe(2);
      }
      expect(okTrace.services.map((s) => s.service).sort()).toEqual(['checkout', 'pricing']);
    }, 60_000);

    it('records the exception with stack frames, source context and redacted locals', async () => {
      const traceId = hex(16);
      const res = await fetch(`${checkoutUrl}/checkout/c-empty?coupon=BULK2000`, { headers: { traceparent: `00-${traceId}-${hex(8)}-01` } });
      expect(res.status).toBe(502);

      const trace = await traceOf(traceId, (t) => of(t, 'pricing', 'server').length === 1 && of(t, 'checkout', 'server').length === 1);
      const [failed] = of(trace, 'pricing', 'server');
      expect(failed).toMatchObject({ status: 'error', httpStatus: 500 });
      const event = failed!.events.find((e) => e.name === 'exception')!;
      expect(event.attributes).toMatchObject({ 'exception.type': 'ZeroDivisionError', 'exception.message': 'division by zero' });
      expect(String(event.attributes['exception.stacktrace'])).toContain('ZeroDivisionError: division by zero');

      const frames = JSON.parse(String(event.attributes['opsvorn.exception.frames'])) as Frame[];
      const order = ['app', 'price_view', 'price', 'apply_coupon'].map((fn) => frames.findIndex((f) => f.function === fn && f.in_app));
      expect(order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1]!))).toBe(true);
      const raised = frames.at(-1)!;
      expect(raised).toMatchObject({ function: 'apply_coupon', in_app: true, module: '__main__' });
      expect(raised.file).toMatch(/examples\/pricing\.py$/);
      expect(raised.context_line).toContain('per_unit = amount / quote.qty');
      expect(raised.pre_context).toHaveLength(2);
      expect(raised.locals).toMatchObject({ kind: "'bulk'", amount: '2000' });
      expect(raised.locals!.quote).toContain('qty=0');
      expect(raised.locals!.coupon).toContain("'BULK2000'");
      const view = frames.find((f) => f.function === 'price_view')!;
      expect(view.locals!.session_token).toBe('[redacted]');
      expect(view.locals!.customer).toContain("'card_last4': [redacted]");

      const issues = await eventually('the error issue', async () => {
        const list = await h.api<Json>('GET', '/apm/errors?service=pricing');
        return (list.issues as Json[]).find((i) => i.errorType === 'ZeroDivisionError');
      });
      expect(issues.lastTraceId).toBe(traceId);
    }, 60_000);

    it('links both services’ logs to the trace and span that wrote them', async () => {
      const traceId = okTrace.traceId;
      const logs = await eventually('logs of the trace', async () => {
        const res = await h.api<{ logs: LogEntry[] }>('POST', '/logs/search', { query: `trace_id:${traceId}`, from: Date.now() - 10 * MIN, to: Date.now() + MIN, limit: 200 });
        const has = (service: string, text: string) => res.logs.some((l) => l.service === service && l.message.includes(text));
        return has('checkout', 'total') && has('pricing', 'quoted MS-02') ? res.logs : null;
      });
      const [entry] = of(okTrace, 'checkout', 'server');
      expect(logs.find((l) => l.message.startsWith('checkout c-100 for c_1042'))).toMatchObject({ service: 'checkout', status: 'info', env: 'e2e', spanId: entry!.spanId });
      const quoted = logs.find((l) => l.message.startsWith('quoted MS-02 x2'))!;
      const server = of(okTrace, 'pricing', 'server').find((s) => s.spanId === quoted.spanId);
      expect(server?.attributes['url.path']).toBe('/price/MS-02');
      expect(quoted.attributes).toMatchObject({ 'logger.name': 'pricing' });
    }, 60_000);

    it('reports runtime metrics tagged with service, env and version', async () => {
      const query = async (q: string) => {
        const to = Date.now() + MIN;
        const res = await h.api<Json>('POST', '/telemetry/query', { queries: [{ name: 'a', source: 'metrics', query: q }], from: to - 16 * MIN, to, step: 60 });
        return res.series as Array<{ group: Record<string, string>; points: Array<[number, number | null]> }>;
      };
      const max = (series: Awaited<ReturnType<typeof query>>) => Math.max(...series.flatMap((s) => s.points.map(([, v]) => v ?? -Infinity)));
      // checkout starts after pricing, so its first export lands a little later: wait for every series.
      const series = await eventually('runtime metrics', async () => {
        const [threads, rss, gen0] = await Promise.all([
          query('max:runtime.python.thread_count{service:pricing} by {env,version}'),
          query('max:runtime.python.mem.rss{service:checkout}'),
          query('sum:runtime.python.gc.count.gen0{service:pricing}'),
        ]);
        return threads.length && max(threads) >= 2 && rss.length && gen0.length ? { threads, rss, gen0 } : null;
      });
      expect(series.threads[0]!.group).toEqual({ env: 'e2e', version: '2.4.1' });
      expect(max(series.rss)).toBeGreaterThan(5_000_000);
      expect(max(series.gen0)).toBeGreaterThanOrEqual(0);
    }, 60_000);

    it('serves a wheel that pip accepts', async () => {
      const info = (await (await fetch(`${opsvornUrl}/sdk/python`)).json()) as Json;
      expect(info.wheel).toBe(`${opsvornUrl}/sdk/python/${WHEEL}`);
      const res = await fetch(info.wheel as string);
      expect(res.status).toBe(200);
      const wheel = Buffer.from(await res.arrayBuffer());
      const check = await runPython(['-c', WHEEL_CHECK], { input: wheel });
      expect(check.code, check.stderr).toBe(0);
      const report = JSON.parse(check.stdout) as Json;
      expect(report).toMatchObject({ corrupt: null, dist: `opsvorn_sdk-${SDK_VERSION}.dist-info`, complete: true, mismatched: [] });
      expect(report.modules).toEqual(expect.arrayContaining(['opsvorn_sdk/__init__.py', 'opsvorn_sdk/auto.py', 'opsvorn_sdk/bootstrap/sitecustomize.py']));
      expect(report.entry_points).toContain('opsvorn-run = opsvorn_sdk.commands.run:main');
      expect(report.wheel).toContain('Tag: py3-none-any');
    }, 60_000);

    it('installs from the package index with pip', async (t) => {
      const pip = /^pip (\d+)\.(\d+)/.exec((await runPython(['-m', 'pip', '--version'])).stdout);
      // `--dry-run --report` (nothing is written) needs pip 22.2.
      if (!pip || Number(pip[1]) * 100 + Number(pip[2]) < 2202) return t.skip();
      const info = (await (await fetch(`${opsvornUrl}/sdk/python`)).json()) as Json;
      const res = await runPython(
        ['-m', 'pip', 'install', '--dry-run', '--quiet', '--report', '-', '--ignore-installed', '--no-deps', '--no-cache-dir', '--disable-pip-version-check', '--index-url', `${opsvornUrl}/sdk/python/simple/`, 'opsvorn-sdk'],
        { env: { PIP_CONFIG_FILE: os.devNull, PIP_NO_INPUT: '1', PIP_REQUIRE_VIRTUALENV: '0' } },
      );
      expect(res.code, res.stderr).toBe(0);
      const report = JSON.parse(res.stdout) as {
        install: Array<{ metadata: { name: string; version: string }; download_info: { url: string; archive_info?: { hash?: string; hashes?: Record<string, string> } } }>;
      };
      expect(report.install).toHaveLength(1);
      const [item] = report.install;
      expect(item!.metadata).toMatchObject({ name: 'opsvorn-sdk', version: SDK_VERSION });
      expect(item!.download_info.url).toBe(info.wheel);
      const archive = item!.download_info.archive_info;
      expect(archive?.hashes?.sha256 ?? archive?.hash?.replace(/^sha256=/, '')).toBe(info.sha256);
    }, 60_000);
  });
});
