// Shared fixtures for the mobile tests: an in-memory Opsvorn with an owner session and an ingest key,
// a way to post Datadog SDK payloads to the intake, and builders for Datadog mobile RUM events.
import { randomUUID } from 'node:crypto';
import { deflateSync, gzipSync } from 'node:zlib';
import type { LightMyRequestResponse } from 'fastify';
import { expect } from 'vitest';
import { createOpsvorn } from '../src/app';
import type { Config } from '../src/config';
import type { MobileApp, MobileCrash, MobileIssueDetail, MobileIssueListItem } from '../src/shared/mobile';
import { buildDebugLine } from '../src/telemetry/mobile/dwarf';
import { buildMachO } from '../src/telemetry/mobile/macho';
import { encodeVlq } from '../src/telemetry/mobile/sourcemap';

export type Json = Record<string, any>;
type Role = 'admin' | 'responder' | 'viewer';

export interface PostOptions {
  /** Body encoding: iOS deflates, Android and the browser gzip or send plain text. */
  encoding?: 'gzip' | 'deflate';
  /** Extra query string (without "?"). */
  query?: string;
  headers?: Record<string, string>;
  contentType?: string;
  /** Send the credential as `?dd-api-key=` (browser SDK) instead of DD-API-KEY. */
  inQuery?: boolean;
  /** Send events as a JSON array instead of newline-delimited JSON. */
  array?: boolean;
}

export interface MobileHarness {
  opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  /** Owner session cookie. */
  cookie: string;
  /** A valid ingest key. */
  key: string;
  api<T = Json>(method: string, path: string, body?: unknown, cookie?: string): Promise<T>;
  apiRaw(method: string, path: string, body?: unknown, cookie?: string): Promise<LightMyRequestResponse>;
  createApp(input: Json): Promise<MobileApp>;
  /** Posts events to a Datadog-compatible endpoint the way the mobile SDKs do. */
  post(path: string, credential: string | null, payload: Json[] | Buffer | string, opts?: PostOptions): Promise<LightMyRequestResponse>;
  rum(credential: string | null, events: Json[], opts?: PostOptions): Promise<LightMyRequestResponse>;
  addUser(name: string, role: Role): Promise<{ id: string; cookie: string }>;
  close(): Promise<void>;
}

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

export function encodeBody(payload: Json[] | Buffer | string, opts: PostOptions = {}): { body: Buffer; headers: Record<string, string> } {
  const text = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : opts.array ? JSON.stringify(payload) : payload.map((e) => JSON.stringify(e)).join('\n'));
  const headers: Record<string, string> = { 'content-type': opts.contentType ?? 'text/plain;charset=UTF-8' };
  if (opts.encoding === 'gzip') {
    headers['content-encoding'] = 'gzip';
    return { body: gzipSync(text), headers };
  }
  if (opts.encoding === 'deflate') {
    headers['content-encoding'] = 'deflate';
    return { body: deflateSync(text), headers };
  }
  return { body: text, headers };
}

export async function bootMobile(overrides: Partial<Config> = {}): Promise<MobileHarness> {
  const opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error', ...overrides });
  const setup = await opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.statusCode} ${setup.body}`);
  const ownerCookie = cookieOf(setup);

  const apiRaw = (method: string, path: string, body?: unknown, cookie = ownerCookie) =>
    opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${path}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });

  async function api<T = Json>(method: string, path: string, body?: unknown, cookie = ownerCookie): Promise<T> {
    const res = await apiRaw(method, path, body, cookie);
    if (res.statusCode >= 400) throw new Error(`${method} ${path} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    return res.json() as T;
  }

  const { token: key } = await api<{ token: string }>('POST', '/ingest-keys', { name: 'Mobile test key' });

  function post(path: string, credential: string | null, payload: Json[] | Buffer | string, opts: PostOptions = {}) {
    const { body, headers } = encodeBody(payload, opts);
    const params = [opts.query, credential && opts.inQuery ? `dd-api-key=${encodeURIComponent(credential)}` : ''].filter(Boolean).join('&');
    return opsvorn.app.inject({
      method: 'POST',
      url: `${path}${params ? `?${params}` : ''}`,
      payload: body,
      headers: { ...headers, ...(credential && !opts.inQuery ? { 'dd-api-key': credential } : {}), ...opts.headers },
    });
  }

  return {
    opsvorn,
    cookie: ownerCookie,
    key,
    api,
    apiRaw,
    createApp: (input) => api<MobileApp>('POST', '/mobile/apps', input),
    post,
    rum: (credential, events, opts) => post('/api/v2/rum', credential, events, opts),
    async addUser(name, role) {
      const email = `${name.toLowerCase()}@example.com`;
      const password = `${name.toLowerCase()}-password`;
      const { user } = await api<{ user: { id: string } }>('POST', '/users', { name, email, role, password });
      const res = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
      return { id: user.id, cookie: cookieOf(res) };
    },
    close: () => opsvorn.close(),
  };
}

export async function issuesOf(h: MobileHarness, appId: string, query = ''): Promise<MobileIssueListItem[]> {
  return (await h.api<{ issues: MobileIssueListItem[] }>('GET', `/mobile/apps/${appId}/issues${query ? `?${query}` : ''}`)).issues;
}

/** The newest crash of an issue (from its detail). */
export async function latestCrash(h: MobileHarness, appId: string, issueId: string): Promise<MobileCrash> {
  const detail = await h.api<MobileIssueDetail>('GET', `/mobile/apps/${appId}/issues/${issueId}`);
  expect(detail.latest).not.toBeNull();
  return detail.latest!;
}

// ------------------------------------------------------------------ Datadog mobile RUM events

export interface DeviceContext {
  /** Datadog application id (events sent with an ingest key resolve their app by it). */
  applicationId?: string;
  source?: 'ios' | 'android' | 'react-native' | 'flutter' | 'kotlin-multiplatform' | 'browser';
  service?: string;
  env?: string;
  version?: string;
  build?: string;
  buildId?: string;
  os?: { name: string; version: string };
  device?: { type: string; model: string; brand: string; architecture?: string };
  userId?: string;
  sessionId?: string;
  sessionType?: 'user' | 'synthetics';
}

export const IPHONE: DeviceContext = {
  source: 'ios',
  os: { name: 'iOS', version: '17.4' },
  device: { type: 'mobile', model: 'iPhone15,2', brand: 'Apple', architecture: 'arm64e' },
};
export const PIXEL: DeviceContext = {
  source: 'android',
  os: { name: 'Android', version: '14' },
  device: { type: 'mobile', model: 'Pixel 8', brand: 'Google', architecture: 'arm64-v8a' },
};

const MS = 1e6;

/** Builds the events one SDK session sends: views, actions, app starts, errors and crashes. */
export function ddSession(c: DeviceContext) {
  const sessionId = c.sessionId ?? randomUUID();
  let viewId = randomUUID();
  let viewName = 'HomeViewController';
  const base = (type: string, ts: number, extra: Json = {}): Json => ({
    type,
    date: ts,
    application: { id: c.applicationId ?? '00000000-0000-4000-8000-000000000001' },
    session: { id: sessionId, type: c.sessionType ?? 'user' },
    view: { id: viewId, name: viewName, url: viewName },
    source: c.source ?? 'ios',
    ...(c.service ? { service: c.service } : {}),
    ...(c.env ? { env: c.env } : {}),
    version: c.version ?? '1.0.0',
    build_version: c.build ?? '100',
    ...(c.buildId ? { build_id: c.buildId } : {}),
    os: c.os ?? IPHONE.os,
    device: c.device ?? IPHONE.device,
    ...(c.userId ? { usr: { id: c.userId, name: `User ${c.userId}` } } : {}),
    connectivity: { status: 'connected', interfaces: ['wifi'] },
    _dd: { format_version: 2 },
    ...extra,
  });
  return {
    sessionId,
    get viewId() {
      return viewId;
    },
    /** Starts a new view; later events belong to it. */
    open(name: string) {
      viewName = name;
      viewId = randomUUID();
      return this;
    },
    view: (ts: number, view: Json = {}) =>
      base('view', ts, {
        view: {
          id: viewId,
          name: viewName,
          url: viewName,
          time_spent: 20_000 * MS,
          loading_time: 300 * MS,
          action: { count: 1 },
          error: { count: 0 },
          crash: { count: 0 },
          resource: { count: 2 },
          frozen_frame: { count: 1 },
          refresh_rate_average: 59.5,
          refresh_rate_min: 40,
          cpu_ticks_per_second: 12.5,
          memory_average: 150 * 1024 * 1024,
          memory_max: 210 * 1024 * 1024,
          ...view,
        },
        _dd: { format_version: 2, document_version: view.document_version ?? 1 },
      }),
    appStart: (ts: number, ms: number) => base('action', ts, { action: { id: randomUUID(), type: 'application_start', loading_time: ms * MS } }),
    tap: (ts: number, name: string) => base('action', ts, { action: { id: randomUUID(), type: 'tap', target: { name } } }),
    resource: (ts: number, url: string, status = 200) =>
      base('resource', ts, { resource: { id: randomUUID(), type: 'native', method: 'GET', url, status_code: status, duration: 120 * MS } }),
    error: (ts: number, message: string, extra: Json = {}) =>
      base('error', ts, { error: { id: randomUUID(), source: 'network', message, type: 'NetworkError', is_crash: false, ...extra } }),
    crash: (ts: number, error: Json) =>
      base('error', ts, { error: { id: randomUUID(), source: 'source', is_crash: true, source_type: c.source === 'android' ? 'android' : 'ios', ...error } }),
    anr: (ts: number, stack: string) =>
      base('error', ts, { error: { id: randomUUID(), source: 'source', category: 'ANR', is_crash: false, type: 'ANR', message: 'Application Not Responding', stack, source_type: 'android' } }),
    hang: (ts: number, stack: string) =>
      base('error', ts, { error: { id: randomUUID(), source: 'source', category: 'App Hang', is_crash: false, type: 'App Hang', message: 'App Hang', stack, source_type: 'ios' }, freeze: { duration: 3000 * MS } }),
  };
}

// ------------------------------------------------------------------ crash reports

/** An iOS crash in AcmeShop at the given offsets from its load address (frame 0 first). */
export function appleCrash(opts: { uuid: string; offsets: number[]; type?: string; message?: string; image?: string }) {
  const image = opts.image ?? 'AcmeShop';
  const load = 0x104a30000;
  const lines = opts.offsets.map((off, i) => `${i}   ${image.padEnd(30)} 0x${(load + off).toString(16).padStart(16, '0')} 0x${load.toString(16)} + ${off}`);
  lines.push(`${opts.offsets.length}   UIKitCore                      0x00000001a2b3c4d5 -[UIApplication sendAction:to:from:forEvent:] + 100`);
  const stack = lines.join('\n');
  return {
    type: opts.type ?? 'EXC_BAD_ACCESS (SIGSEGV)',
    message: opts.message ?? 'KERN_INVALID_ADDRESS at 0x0000000000000010',
    stack,
    threads: [
      { name: 'Thread 0', crashed: true, stack, state: 'running' },
      { name: 'com.apple.main-thread.background', crashed: false, stack: '0   libsystem_kernel.dylib         0x00000001f3c2a1b4 mach_msg2_trap + 8' },
    ],
    binary_images: [
      { name: image, uuid: opts.uuid, arch: 'arm64', load_address: `0x${load.toString(16)}`, max_address: `0x${(load + 0x100000).toString(16)}`, is_system: false },
      { name: 'UIKitCore', uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', arch: 'arm64e', load_address: '0x1a2000000', max_address: '0x1a4000000', is_system: true },
    ],
    meta: { code_type: 'arm64', exception_type: 'EXC_BAD_ACCESS', exception_codes: 'KERN_INVALID_ADDRESS', process: 'AcmeShop [1234]' },
  };
}

/** An obfuscated Android crash (R8) whose top frames are `a.b.a(SourceFile:N)`. */
export function androidCrash(opts: { lines?: number[]; type?: string; message?: string } = {}) {
  const [l1, l2] = opts.lines ?? [12, 30];
  const stack = [
    `${opts.type ?? 'java.lang.IllegalStateException'}: ${opts.message ?? 'Cart is empty'}`,
    `\tat a.b.a(SourceFile:${l1})`,
    `\tat a.c.onClick(SourceFile:${l2})`,
    '\tat android.view.View.performClick(View.java:7659)',
    '\tat android.os.Handler.handleCallback(Handler.java:958)',
  ].join('\n');
  return { type: opts.type ?? 'java.lang.IllegalStateException', message: opts.message ?? 'Cart is empty', stack, source_type: 'android' };
}

// ------------------------------------------------------------------ symbol files

/** UUID of AcmeShop's arm64 slice (the binary image appleCrash() reports by default in tests). */
export const ACME_UUID = '6a8b3c2d-1e4f-4a5b-9c8d-7e6f5a4b3c2d';
/** __TEXT vmaddr of the AcmeShop dSYM. */
export const ACME_TEXT = 0x100000000;

/**
 * AcmeShop's dSYM: `-[CheckoutViewController submitOrder:]` at +0x4000 (lines 42 and 47),
 * `cart_total` at +0x5000 (line 120) and `main` at +0x6000.
 */
export function acmeDsym(uuid = ACME_UUID): Buffer {
  const debugLine = buildDebugLine(
    ['/src/AcmeShop/Checkout/CheckoutViewController.m', '/src/AcmeShop/Cart/Cart.m'],
    [
      { addr: ACME_TEXT + 0x4000, file: 0, line: 42 },
      { addr: ACME_TEXT + 0x4010, file: 0, line: 47 },
      { addr: ACME_TEXT + 0x5000, file: 1, line: 120 },
    ],
    ACME_TEXT + 0x6000,
  );
  return buildMachO({
    uuid,
    textVmaddr: ACME_TEXT,
    symbols: [
      { name: '-[CheckoutViewController submitOrder:]', addr: ACME_TEXT + 0x4000 },
      { name: 'cart_total', addr: ACME_TEXT + 0x5000 },
      { name: 'main', addr: ACME_TEXT + 0x6000 },
    ],
    debugLine,
  });
}

/**
 * `index.android.bundle`, line 1: column 100 is in Cart.ts:52 (where the error is thrown) and
 * column 205 is the `submitOrder(...)` call in Checkout.tsx:42.
 */
export function bundleMap(): string {
  return JSON.stringify({
    version: 3,
    file: 'index.android.bundle',
    sources: ['src/state/Cart.ts', 'src/screens/Checkout.tsx'],
    sourcesContent: [`${'// …\n'.repeat(51)}  if (!cart.items.length) throw new TypeError('x is undefined');\n`, null],
    names: ['cart', 'submitOrder'],
    mappings: `${encodeVlq([99, 0, 51, 9, 0])},${encodeVlq([105, 1, -10, 0, 1])}`,
  });
}

/** The R8 mapping matching androidCrash(): obfuscated line 6 of a.b.a is validate() inlined into checkout(). */
export const R8_MAPPING = [
  '# compiler: R8',
  '# pg_map_id: 5b3fa1c',
  'com.acme.shop.cart.CartRepository -> a.b:',
  '# {"id":"sourceFile","fileName":"CartRepository.kt"}',
  '    1:5:void checkout(java.util.List):40:44 -> a',
  '    6:6:void validate(java.util.List):88:88 -> a',
  '    6:6:void checkout(java.util.List):45:45 -> a',
  '    7:20:void checkout(java.util.List):46:59 -> a',
  'com.acme.shop.cart.CheckoutButton -> a.c:',
  '# {"id":"sourceFile","fileName":"CheckoutButton.kt"}',
  '    1:40:void onClick(android.view.View):10:49 -> onClick',
  'com.acme.shop.PaymentDeclinedException -> a.d:',
  '',
].join('\n');
