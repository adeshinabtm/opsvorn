// RPA demo data (the seed at the end) and the "Acme back office": a tiny web app that RPA bots drive
// in the tests and the demo, so they never touch a real third-party site. It serves a sign-in form
// (optionally with a one-time code), a paginated payouts table with a CSV export, an orders report
// (HTML and JSON), an inventory page with a restock form, a file upload form and an invoice API.
// Plain node:http on 127.0.0.1 (port 0 by default).
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sql, eq, and } from 'drizzle-orm';
import { rpaApprovals, rpaBots, rpaBotVersions, rpaDatasetRows, rpaDatasets, rpaFiles, rpaQueueItems, rpaQueues, rpaRunLogs, rpaRuns, rpaRunSteps, rpaTriggers, rpaVault } from '../src/db/schema';
import { ackAlert, createAlert, resolveServiceAlerts } from '../src/engine/alerts';
import { incidentWorkIdle } from '../src/engine/incident-core';
import { errorMessage } from '../src/lib/util';
import { backfillRunsTelemetry, type RecordedRun, type RunLogLine } from '../src/rpa/engine';
import type { RpaStepUpdate } from '../src/rpa/protocol';
import { base32Encode, totp } from '../src/rpa/secrets';
import { findStep, RPA_STEPS, stepTitle, type RpaDefinition, type RpaStep, type RpaTarget } from '../src/shared/rpa';
import { sel, step, target } from '../src/shared/rpa-templates';
import { sealValue } from '../src/telemetry/intake/secrets';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';

/** The vendor the back office refuses invoices for: its account is on hold. */
export const HOLD_VENDOR = 'Granite Fixtures';

export interface Payout {
  id: string;
  date: string;
  amount: number;
  status: 'paid' | 'pending' | 'failed';
}

export interface StockItem {
  sku: string;
  name: string;
  onHand: number;
  reorderPoint: number;
}

export interface PortalOptions {
  port?: number;
  username?: string;
  password?: string;
  /** Base32 secret: when set, signing in also needs the current one-time code. */
  totpSecret?: string;
  /** API key for the JSON admin report (`Authorization: Bearer <key>`). */
  apiKey?: string;
  pageSize?: number;
  payouts?: Payout[];
  stock?: StockItem[];
  /** Orders per channel in the admin report, and what the storefront API reports in total. */
  orders?: { web: number; ios: number; android: number; storefrontTotal?: number };
  /** Vendors whose invoices `POST /api/invoices` refuses with a 422 (default: HOLD_VENDOR). */
  onHoldVendors?: string[];
  /** Number of the first invoice the API creates (INV-<n>; default 10001). */
  firstInvoice?: number;
}

export interface PortalState {
  logins: number;
  failedLogins: number;
  downloads: number;
  uploads: Array<{ name: string; size: number }>;
  restocks: Array<{ sku: string; qty: number }>;
  invoices: Array<{ id: string; reference: string; vendor: string; amount: number }>;
  /** While set, every page answers 503 (a portal outage). */
  down: boolean;
}

export interface Portal {
  url: string;
  state: PortalState;
  stock: StockItem[];
  close(): Promise<void>;
}

/** Deterministic payouts, newest first. */
export function samplePayouts(count = 12, day = '2026-12-14'): Payout[] {
  const base = Date.parse(`${day}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) => {
    const amount = Math.round((4_200 + ((i * 7_919) % 9_000) + i * 13.37) * 100) / 100;
    const status: Payout['status'] = i === 3 ? 'pending' : i === 8 ? 'failed' : 'paid';
    return { id: `po_${String(4821 - i)}`, date: new Date(base - i * 86_400_000).toISOString().slice(0, 10), amount, status };
  });
}

export function sampleStock(): StockItem[] {
  return [
    { sku: 'MUG-001', name: 'Acme mug', onHand: 140, reorderPoint: 50 },
    { sku: 'TEE-042', name: 'Logo T-shirt (M)', onHand: 12, reorderPoint: 40 },
    { sku: 'CAP-007', name: 'Trucker cap', onHand: 64, reorderPoint: 30 },
    { sku: 'BTL-310', name: 'Steel bottle', onHand: 7, reorderPoint: 25 },
    { sku: 'STK-100', name: 'Sticker pack', onHand: 900, reorderPoint: 200 },
  ];
}

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const STYLE = `
  body { font: 15px/1.45 system-ui, sans-serif; margin: 0; background: #f5f6f8; color: #1d2433; }
  header { background: #1f3a5f; color: #fff; padding: 12px 24px; display: flex; gap: 20px; align-items: center; }
  header a { color: #cfe0ff; text-decoration: none; }
  header strong { margin-right: auto; }
  main { max-width: 860px; margin: 24px auto; background: #fff; border: 1px solid #dde1e8; border-radius: 8px; padding: 24px; }
  table { border-collapse: collapse; width: 100%; margin: 12px 0; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #e6e9ef; }
  th { background: #f0f3f7; }
  label { display: block; margin: 12px 0 4px; font-weight: 600; }
  input { padding: 7px 9px; border: 1px solid #b9c1cd; border-radius: 5px; width: 260px; }
  button, .button { background: #2d6cdf; color: #fff; border: 0; border-radius: 5px; padding: 8px 14px; cursor: pointer; text-decoration: none; display: inline-block; }
  .disabled { background: #b9c1cd; cursor: default; }
  .error { color: #b42318; font-weight: 600; }
  .ok { color: #067647; font-weight: 600; }
  nav.pager { display: flex; gap: 12px; align-items: center; }
`;

function page(title: string, body: string, signedIn: boolean): string {
  const nav = signedIn ? '<a href="/payouts">Payouts</a><a href="/admin/orders">Orders report</a><a href="/inventory">Inventory</a><a href="/upload">Upload</a><a href="/logout">Sign out</a>' : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} · Acme back office</title><style>${STYLE}</style></head>
<body><header><strong>Acme back office</strong>${nav}</header><main><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

function readBody(req: IncomingMessage, max = 2 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** The first file of a multipart/form-data body. */
function multipartFile(body: Buffer, contentType: string): { name: string; data: Buffer } | null {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!m) return null;
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
  let at = body.indexOf(boundary);
  while (at !== -1) {
    const next = body.indexOf(boundary, at + boundary.length);
    if (next === -1) break;
    const part = body.subarray(at + boundary.length, next);
    const split = part.indexOf('\r\n\r\n');
    if (split !== -1) {
      const head = part.subarray(0, split).toString('utf8');
      const name = /filename="([^"]*)"/i.exec(head)?.[1];
      if (name !== undefined) return { name, data: part.subarray(split + 4, part.length - 2) };
    }
    at = next;
  }
  return null;
}

export async function startPortal(opts: PortalOptions = {}): Promise<Portal> {
  const username = opts.username ?? 'ops@acme.test';
  const password = opts.password ?? 'correct horse battery';
  const pageSize = Math.max(1, opts.pageSize ?? 5);
  const payouts = opts.payouts ?? samplePayouts();
  const stock = (opts.stock ?? sampleStock()).map((s) => ({ ...s }));
  const orders = opts.orders ?? { web: 812, ios: 301, android: 174 };
  const onHold = opts.onHoldVendors ?? [HOLD_VENDOR];
  let nextInvoice = opts.firstInvoice ?? 10_001;
  const sessions = new Set<string>();
  const state: PortalState = { logins: 0, failedLogins: 0, downloads: 0, uploads: [], restocks: [], invoices: [], down: false };

  const signedIn = (req: IncomingMessage) => {
    const sid = /(?:^|;\s*)portal_session=([a-f0-9]+)/.exec(req.headers.cookie ?? '')?.[1];
    return !!sid && sessions.has(sid);
  };

  const send = (res: ServerResponse, status: number, body: string | Buffer, type = 'text/html; charset=utf-8', headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
    res.end(body);
  };

  const loginForm = (error: string | null, next: string) =>
    page(
      'Sign in',
      `${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
      <form method="post" action="/login">
        <input type="hidden" name="next" value="${esc(next)}">
        <label for="username">Email</label><input id="username" name="username" autocomplete="username" data-testid="login-email">
        <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" data-testid="login-password">
        ${opts.totpSecret ? '<label for="otp">One-time code</label><input id="otp" name="otp" inputmode="numeric" autocomplete="one-time-code" data-testid="login-otp">' : ''}
        <p><button type="submit" data-testid="login-submit">Sign in</button></p>
      </form>`,
      false,
    );

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://portal.local');
    const path = url.pathname;
    if (state.down && path !== '/health') return send(res, 503, page('Service unavailable', '<p class="error">The payments portal is down for maintenance.</p>', false));
    if (path === '/health') return send(res, 200, JSON.stringify({ ok: true }), 'application/json');

    if (path === '/api/storefront/orders') {
      const total = orders.storefrontTotal ?? orders.web + orders.ios + orders.android;
      return send(res, 200, JSON.stringify({ date: url.searchParams.get('date') ?? '2026-12-14', orders: total, currency: 'USD' }), 'application/json');
    }
    if (path === '/admin/api/orders-report') {
      if (opts.apiKey && req.headers.authorization !== `Bearer ${opts.apiKey}`) return send(res, 401, JSON.stringify({ error: 'invalid API key' }), 'application/json');
      const channels = [
        { channel: 'web', orders: orders.web },
        { channel: 'ios', orders: orders.ios },
        { channel: 'android', orders: orders.android },
      ];
      return send(res, 200, JSON.stringify({ date: url.searchParams.get('date') ?? '2026-12-14', channels, total: orders.web + orders.ios + orders.android }), 'application/json');
    }
    if (path === '/api/invoices' && req.method === 'POST') {
      const json = (status: number, body: unknown) => send(res, status, JSON.stringify(body), 'application/json');
      if (opts.apiKey && req.headers.authorization !== `Bearer ${opts.apiKey}`) return json(401, { error: 'invalid API key' });
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
      } catch {
        return json(400, { error: 'The body is not JSON' });
      }
      const reference = String(body.reference ?? '').trim();
      const vendor = String(body.vendor ?? '').trim();
      const amount = Number(body.amount);
      if (!reference || !vendor || !(amount > 0)) return json(400, { error: 'reference, vendor and a positive amount are required' });
      if (onHold.includes(vendor)) return json(422, { error: `Vendor ${vendor} is on hold` });
      const invoice = { id: `INV-${nextInvoice++}`, reference, vendor, amount };
      state.invoices.push(invoice);
      return json(201, { ...invoice, status: 'received' });
    }

    if (path === '/login' && req.method === 'POST') {
      const form = new URLSearchParams((await readBody(req)).toString('utf8'));
      const next = form.get('next') || '/payouts';
      const codeOk = !opts.totpSecret || [-30_000, 0, 30_000].some((skew) => totp(opts.totpSecret!, Date.now() + skew) === (form.get('otp') ?? '').trim());
      if (form.get('username') !== username || form.get('password') !== password || !codeOk) {
        state.failedLogins++;
        return send(res, 401, loginForm(codeOk ? 'Invalid email or password' : 'Invalid one-time code', next));
      }
      const sid = randomBytes(16).toString('hex');
      sessions.add(sid);
      state.logins++;
      res.writeHead(303, { location: next.startsWith('/') && !next.startsWith('//') ? next : '/payouts', 'set-cookie': `portal_session=${sid}; Path=/; HttpOnly; SameSite=Lax` });
      return res.end();
    }
    if (path === '/login' || path === '/') {
      if (signedIn(req)) {
        res.writeHead(303, { location: '/payouts' });
        return res.end();
      }
      return send(res, 200, loginForm(null, url.searchParams.get('next') ?? '/payouts'));
    }
    if (!signedIn(req)) {
      res.writeHead(303, { location: `/login?next=${encodeURIComponent(path + url.search)}` });
      return res.end();
    }
    if (path === '/logout') {
      const sid = /(?:^|;\s*)portal_session=([a-f0-9]+)/.exec(req.headers.cookie ?? '')?.[1];
      if (sid) sessions.delete(sid);
      res.writeHead(303, { location: '/login', 'set-cookie': 'portal_session=; Path=/; Max-Age=0' });
      return res.end();
    }

    if (path === '/payouts') {
      const pages = Math.max(1, Math.ceil(payouts.length / pageSize));
      const n = Math.min(pages, Math.max(1, Number(url.searchParams.get('page')) || 1));
      const rows = payouts.slice((n - 1) * pageSize, n * pageSize);
      const total = payouts.filter((p) => p.status === 'paid').reduce((s, p) => s + p.amount, 0);
      return send(
        res,
        200,
        page(
          'Payouts',
          `<p>Settled total: <strong data-testid="settled-total">${money(total)}</strong> · <a class="button" href="/payouts.csv" data-testid="export-csv">Export CSV</a></p>
          <table id="payouts" data-testid="payouts-table">
            <thead><tr><th>Payout</th><th>Date</th><th>Amount</th><th>Status</th></tr></thead>
            <tbody>${rows.map((p) => `<tr><td>${esc(p.id)}</td><td>${esc(p.date)}</td><td>${money(p.amount)}</td><td>${esc(p.status)}</td></tr>`).join('')}</tbody>
          </table>
          <nav class="pager" aria-label="Pages"><span>Page ${n} of ${pages}</span>
          ${n < pages ? `<a class="button next" href="/payouts?page=${n + 1}" rel="next">Next</a>` : '<button class="button next disabled" disabled>Next</button>'}</nav>`,
          true,
        ),
      );
    }
    if (path === '/payouts.csv') {
      state.downloads++;
      const lines = ['payout,date,amount,status', ...payouts.map((p) => `${p.id},${p.date},${p.amount.toFixed(2)},${p.status}`)];
      return send(res, 200, `${lines.join('\r\n')}\r\n`, 'text/csv; charset=utf-8', { 'content-disposition': `attachment; filename="payouts-${payouts[0]?.date ?? 'export'}.csv"` });
    }
    if (path === '/admin/orders') {
      const total = orders.web + orders.ios + orders.android;
      return send(
        res,
        200,
        page(
          'Orders report',
          `<table id="orders"><thead><tr><th>Channel</th><th>Orders</th></tr></thead>
          <tbody><tr><td>Web</td><td>${orders.web}</td></tr><tr><td>iOS</td><td>${orders.ios}</td></tr><tr><td>Android</td><td>${orders.android}</td></tr></tbody>
          <tfoot><tr><th>Total</th><th data-testid="orders-total">${total}</th></tr></tfoot></table>`,
          true,
        ),
      );
    }
    if (path === '/inventory' && req.method === 'POST') {
      const form = new URLSearchParams((await readBody(req)).toString('utf8'));
      const item = stock.find((s) => s.sku === form.get('sku'));
      const qty = Math.trunc(Number(form.get('qty')));
      if (!item || !(qty > 0 && qty <= 10_000)) return send(res, 400, page('Inventory', '<p class="error" role="alert">Choose a SKU and a quantity between 1 and 10000.</p>', true));
      item.onHand += qty;
      state.restocks.push({ sku: item.sku, qty });
      return send(res, 200, page('Inventory', `<p class="ok" role="status">Purchase order placed: ${qty} × ${esc(item.sku)}</p><p><a href="/inventory">Back to inventory</a></p>`, true));
    }
    if (path === '/inventory') {
      return send(
        res,
        200,
        page(
          'Inventory',
          `<table id="stock" aria-label="Stock levels"><thead><tr><th>SKU</th><th>Item</th><th>OnHand</th><th>ReorderPoint</th></tr></thead>
          <tbody>${stock.map((s) => `<tr><td>${esc(s.sku)}</td><td>${esc(s.name)}</td><td>${s.onHand}</td><td>${s.reorderPoint}</td></tr>`).join('')}</tbody></table>
          <h2>Restock</h2>
          <form method="post" action="/inventory">
            <label for="sku">SKU</label><input id="sku" name="sku">
            <label for="qty">Quantity</label><input id="qty" name="qty" inputmode="numeric">
            <p><button type="submit">Place purchase order</button></p>
          </form>`,
          true,
        ),
      );
    }
    if (path === '/upload' && req.method === 'POST') {
      const file = multipartFile(await readBody(req), String(req.headers['content-type'] ?? ''));
      if (!file || !file.name) return send(res, 400, page('Upload', '<p class="error" role="alert">Choose a file.</p>', true));
      state.uploads.push({ name: file.name, size: file.data.length });
      return send(res, 200, page('Upload', `<p class="ok" role="status">Received ${esc(file.name)} (${file.data.length} bytes)</p>`, true));
    }
    if (path === '/upload') {
      return send(
        res,
        200,
        page(
          'Upload',
          `<form method="post" action="/upload" enctype="multipart/form-data">
            <label for="file">Remittance file</label><input id="file" type="file" name="file">
            <p><button type="submit">Upload</button></p>
          </form>`,
          true,
        ),
      );
    }
    return send(res, 404, page('Not found', '<p>There is no such page.</p>', true));
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) send(res, 500, String(err instanceof Error ? err.message : err), 'text/plain');
      else res.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    stock,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------- demo seed
//
// Four bots with about three weeks of history, recorded the way the engine records real runs (step
// rows, log lines, spans, rpa.* metrics), driving a back office that keeps running for the live demo:
//
//   Daily payouts export   browser, weekdays 06:00 UTC, must succeed by 07:00. On the incident day the
//                          portal was down: the run and its retry failed, Grace acknowledged the alert,
//                          the SLA alert fired, and her rerun once the portal was back succeeded. For
//                          five days a fallback selector has found its renamed CSV link (self-healed).
//   Orders reconciliation  API, every 4 hours: the storefront API against the admin report.
//   Restock low inventory  browser, weekdays 07:30: a manager approves the purchase orders; one
//                          request waits now, one was rejected.
//   Vendor invoice entry   API, fed by the "Vendor invoices" queue: a vendor on hold failed three
//                          attempts; new items arrive every few minutes while the demo runs.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Invoices the seeded history entered (INV-10001 onwards); the live portal numbers after them. */
const SEEDED_INVOICES = 12;
const MASKED = '••••••';

/** Timestamp columns of the rows the alert calls below write; `at` moves them to the story's time. */
const SHIFT: Record<string, string[]> = {
  alerts: ['created_at', 'updated_at', 'last_event_at', 'acknowledged_at', 'resolved_at'],
  alert_logs: ['created_at'],
  audit_log: ['created_at'],
};

const VENDORS = [
  { vendor: 'Bluefin Logistics', terms: 'Net 30', currency: 'USD', country: 'US' },
  { vendor: 'Cobalt Print House', terms: 'Net 15', currency: 'USD', country: 'US' },
  { vendor: HOLD_VENDOR, terms: 'Net 45', currency: 'CAD', country: 'CA' },
  { vendor: 'Harbor & Pine Textiles', terms: 'Net 30', currency: 'EUR', country: 'PT' },
  { vendor: 'Lumen Packaging', terms: 'Net 30', currency: 'USD', country: 'US' },
  { vendor: 'Meridian Freight', terms: 'Net 60', currency: 'USD', country: 'MX' },
  { vendor: 'Quarry Lane Ceramics', terms: 'Net 30', currency: 'GBP', country: 'GB' },
  { vendor: 'Tidewater Office Supply', terms: 'Due on receipt', currency: 'USD', country: 'US' },
];

type Detail = Record<string, unknown>;
type BotKey = 'payouts' | 'reconcile' | 'restock' | 'invoices';
interface Person {
  id: string | null;
  name: string;
}
type StockRow = Record<'SKU' | 'Item' | 'OnHand' | 'ReorderPoint', string>;

const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const iso = (ms: number) => new Date(ms).toISOString();
const round2 = (n: number) => Math.round(n * 100) / 100;
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter((w) => /^[A-Za-z]/.test(w))
    .map((w) => w[0]!.toUpperCase())
    .join('');

/** What the interpreter keeps of a value in a step's detail. */
function preview(v: unknown, max = 500): unknown {
  const s = JSON.stringify(v);
  if (s === undefined) return null;
  if (s.length <= max) return JSON.parse(s) as unknown;
  return `${s.slice(0, max)}… (${Math.round(s.length / 1024)} KB)`;
}

/** mulberry32: every demo start tells the same story. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

async function chromiumInstalled(): Promise<boolean> {
  try {
    const { chromium } = await import('playwright-core');
    return existsSync(process.env.OPSVORN_BROWSER_PATH?.trim() || chromium.executablePath());
  } catch {
    return false;
  }
}

class StepFailed extends Error {
  constructor(
    readonly stepId: string,
    readonly label: string,
    message: string,
  ) {
    super(message);
  }
}
class Stopped extends Error {
  constructor(
    readonly status: 'succeeded' | 'failed',
    message: string,
  ) {
    super(message);
  }
}
class Paused extends Error {}

interface Outcome {
  status: string;
  message: string | null;
  error: string | null;
  errorStepId: string | null;
}

/**
 * Records a run's timeline the way the interpreter does: steps numbered in pre-order per segment,
 * children one level deeper under their parent's span with the enclosing iteration, a failure marking
 * every ancestor, and the same log lines (browser start, healed selectors, failures, approvals).
 */
class Recorder {
  readonly steps: Array<{ segment: number; u: RpaStepUpdate }> = [];
  readonly logs: RunLogLine[] = [];
  readonly outputs: Detail = {};
  readonly metrics: Array<{ name: string; value: number; at: number; tags: Record<string, string> }> = [];
  segment = 0;
  t: number;
  private segStart: number;
  private closed = 0;
  private open = true;
  private seq = 0;
  private browser = false;
  private depth = 0;
  private parent: string;
  private iteration: number | null = null;

  constructor(
    private readonly def: RpaDefinition,
    start: number,
    readonly rootSpanId: string,
    private readonly rand: () => number,
  ) {
    this.t = start;
    this.segStart = start;
    this.parent = rootSpanId;
  }

  /** Time spent executing, without the pauses between segments. */
  get activeMs(): number {
    return this.closed + (this.open ? this.t - this.segStart : 0);
  }

  closeSegment(): void {
    if (!this.open) return;
    this.closed += this.t - this.segStart;
    this.open = false;
  }

  /** After an approval the run continues as a new task: a fresh browser, steps numbered from 1. */
  nextSegment(at: number): void {
    this.closeSegment();
    this.segment++;
    this.seq = 0;
    this.browser = false;
    this.t = at;
    this.segStart = at;
    this.open = true;
  }

  wait(ms: number): void {
    this.t += ms;
  }

  log(level: RunLogLine['level'], message: string, seq: number | null = null, spanId: string | null = null, at = this.t): void {
    this.logs.push({ at, level, message, seq, spanId });
  }

  private begin(id: string): { u: RpaStepUpdate; step: RpaStep } {
    const found = findStep(this.def.steps, id)?.step;
    if (!found) throw new Error(`demo-rpa: the definition has no step "${id}"`);
    const u: RpaStepUpdate = {
      t: 'step',
      seq: ++this.seq,
      stepId: id,
      label: stepTitle(found),
      type: found.type,
      depth: this.depth,
      iteration: this.iteration,
      status: 'running',
      startedAt: this.t,
      durationMs: null,
      detail: {},
      error: null,
      screenshot: null,
      strategy: null,
      strategyBy: null,
      spanId: hex(8),
      parentSpanId: this.parent,
    };
    this.steps.push({ segment: this.segment, u });
    // The first browser step of a segment launches the browser, inside its own duration.
    if (!this.browser && RPA_STEPS.find((d) => d.type === found.type)?.browser) {
      this.browser = true;
      this.log('info', 'Starting the browser');
      this.t += 600 + Math.round(this.rand() * 700);
    }
    return { u, step: found };
  }

  private end(u: RpaStepUpdate, status: RpaStepUpdate['status'], detail: Detail, error: string | null = null): void {
    u.status = status;
    u.durationMs = Math.max(0, Math.round(this.t - u.startedAt));
    u.detail = detail;
    u.error = error;
  }

  /** A step that succeeded; `strategy` > 0 means a fallback selector found its element. */
  leaf(id: string, ms: number, detail: Detail = {}, strategy = 0): void {
    const { u, step: s } = this.begin(id);
    const selectors = (s.args.target as RpaTarget | undefined)?.selectors ?? [];
    if (selectors.length) {
      u.strategy = strategy;
      u.strategyBy = selectors[strategy]?.by ?? null;
    }
    this.t += ms;
    this.end(u, 'succeeded', detail);
    if (s.type === 'output') this.outputs[String(detail.name)] = detail.value;
    if (s.type === 'metric') this.metrics.push({ name: String(detail.name), value: Number(detail.value), at: this.t, tags: (detail.tags as Record<string, string>) ?? {} });
    const preferred = selectors[0];
    const used = selectors[strategy];
    if (strategy > 0 && preferred && used) {
      this.log('warn', `"${u.label}": the preferred selector (${preferred.by}) no longer matches; used fallback #${strategy + 1} (${used.by}). Update the step so it keeps working.`, u.seq, u.spanId);
    }
    this.t += 10 + Math.round(this.rand() * 50);
  }

  fail(id: string, ms: number, message: string): never {
    const { u } = this.begin(id);
    this.t += ms;
    this.end(u, 'failed', {}, message);
    this.log('error', `"${u.label}" failed: ${message}`, u.seq, u.spanId);
    throw new StepFailed(id, u.label, message);
  }

  stop(id: string, status: 'succeeded' | 'failed', message: string): never {
    const { u } = this.begin(id);
    this.t += 1;
    this.end(u, status, { message, status });
    throw new Stopped(status, message);
  }

  pause(id: string, title: string): never {
    const { u } = this.begin(id);
    this.t += 30 + Math.round(this.rand() * 40);
    this.end(u, 'succeeded', { paused: true, approval: title });
    this.log('info', `Waiting for approval: ${title} (expires in 8 hours)`, u.seq, u.spanId);
    throw new Paused(title);
  }

  block(id: string, body: () => Detail | void): void {
    const { u } = this.begin(id);
    const saved = { depth: this.depth, parent: this.parent };
    this.depth++;
    this.parent = u.spanId;
    try {
      const detail = body() ?? {};
      this.end(u, 'succeeded', detail);
    } catch (err) {
      if (err instanceof StepFailed) this.end(u, 'failed', {}, `Failed at "${err.label}"`);
      else if (err instanceof Stopped) this.end(u, err.status, { message: err.message, status: err.status });
      else if (err instanceof Paused) this.end(u, 'succeeded', { paused: true, approval: err.message });
      throw err;
    } finally {
      this.depth = saved.depth;
      this.parent = saved.parent;
    }
    this.t += 5 + Math.round(this.rand() * 20);
  }

  iter(i: number, body: () => void): void {
    const saved = this.iteration;
    this.iteration = i;
    try {
      body();
    } finally {
      this.iteration = saved;
    }
  }

  play(script: () => void): Outcome {
    try {
      script();
      return { status: 'succeeded', message: null, error: null, errorStepId: null };
    } catch (err) {
      if (err instanceof StepFailed) return { status: 'failed', message: `Failed at "${err.label}": ${err.message}`, error: err.message, errorStepId: err.stepId };
      if (err instanceof Stopped) return { status: err.status, message: err.message || null, error: err.status === 'failed' ? err.message : null, errorStepId: null };
      if (err instanceof Paused) return { status: 'waiting', message: `Waiting for approval: ${err.message}`, error: null, errorStepId: null };
      throw err;
    }
  }
}

// ------------------------------------------------ the bots

/** Signs in to the back office; approvals re-run it on resume, since the browser starts fresh. */
const loginGroup = (): RpaStep =>
  step(
    'login',
    'group',
    {},
    {
      label: 'Sign in to the back office',
      blocks: {
        body: [
          step('lg1', 'goto', { url: '{{ env.PORTAL_URL }}/login' }, { label: 'Open the sign-in page' }),
          step('lg2', 'fill', { target: target('Email field', sel.label('Email'), sel.testid('login-email')), value: '{{ vault.acme_portal.username }}' }, { label: 'Enter the email' }),
          step('lg3', 'fill', { target: target('Password field', sel.label('Password'), sel.testid('login-password')), value: '{{ vault.acme_portal.password }}' }, { label: 'Enter the password' }),
          step('lg4', 'fill', { target: target('One-time code field', sel.label('One-time code'), sel.testid('login-otp')), value: '{{ vault.acme_portal.code }}' }, { label: 'Enter the one-time code' }),
          step('lg5', 'click', { target: target('Sign in button', sel.role('button', 'Sign in'), sel.testid('login-submit')) }, { label: 'Sign in' }),
          step('lg6', 'waitFor', { mode: 'url', url: '/payouts' }, { label: 'Wait for the payouts page' }),
        ],
      },
    },
  );

function payoutsDefinition(version: 1 | 2, ledgerId: string): RpaDefinition {
  const ledger =
    version === 2
      ? [
          step('w1', 'datasetWrite', { dataset: ledgerId, mode: 'upsert', row: { date: '{{ today() }}', payouts: '{{ len(rows) }}', settled: '{{ paid }}', file: '{{ csv }}' } }, { label: 'Record the day in the ledger' }),
          step('m1', 'metric', { name: 'acme.payouts.settled_total', value: 'paid', kind: 'gauge', tags: { currency: 'USD' } }, { label: 'Report the settled total' }),
        ]
      : [];
  return {
    inputs: [],
    outputs: [{ name: 'payouts' }, { name: 'settled' }, { name: 'file' }],
    steps: [
      loginGroup(),
      step('s0', 'set', { var: 'rows', value: '[]' }, { label: 'Start an empty list' }),
      step(
        'pg',
        'paginate',
        { next: target('Next page', sel.role('link', 'Next'), sel.css('nav.pager .next')), maxPages: 10 },
        {
          label: 'Read every page of payouts',
          blocks: {
            body: [
              step('t1', 'extractTable', { target: target('Payouts table', sel.testid('payouts-table'), sel.css('#payouts')), var: 'pageRows' }, { label: 'Read the payouts table' }),
              step('s1', 'set', { var: 'rows', value: 'flatten([rows, pageRows])' }, { label: 'Collect the rows' }),
            ],
          },
        },
      ),
      step('x1', 'extract', { target: target('Settled total', sel.testid('settled-total')), var: 'settledText' }, { label: 'Read the settled total' }),
      step('s2', 'set', { var: 'paid', value: "round(sum(where(rows, 'Status', 'paid'), 'Amount'), 2)" }, { label: 'Add up the paid payouts' }),
      step('a1', 'assert', { condition: 'abs(number(settledText) - paid) < 0.01', message: 'The table adds up to {{ paid }}, the page says {{ settledText }}' }, { label: 'Check the totals match' }),
      // The portal renamed this link's test id; the role selector still finds it (the bot self-heals).
      step('d1', 'download', { target: target('Export CSV link', sel.testid('export-payouts-csv'), sel.role('link', 'Export CSV')), var: 'csv' }, { label: 'Download the CSV export' }),
      ...ledger,
      step('o1', 'output', { name: 'payouts', value: 'len(rows)' }, { label: 'Output the payout count' }),
      step('o2', 'output', { name: 'settled', value: 'paid' }, { label: 'Output the settled total' }),
      step('o3', 'output', { name: 'file', value: 'csv' }, { label: 'Output the CSV file' }),
    ],
  };
}

function reconcileDefinition(logId: string): RpaDefinition {
  return {
    inputs: [],
    outputs: [{ name: 'difference' }],
    steps: [
      step('s1', 'set', { var: 'day', value: 'today()' }, { label: 'Pick the day' }),
      step('h1', 'http', { method: 'GET', url: '{{ env.PORTAL_URL }}/api/storefront/orders?date={{ day }}', extract: { storefront: '$.orders' } }, { label: 'Ask the storefront API' }),
      step(
        'h2',
        'http',
        { method: 'GET', url: '{{ env.PORTAL_URL }}/admin/api/orders-report?date={{ day }}', headers: { authorization: 'Bearer {{ vault.acme_api.key }}' }, extract: { admin: '$.total' } },
        { label: 'Ask the admin report' },
      ),
      step('s2', 'set', { var: 'difference', value: 'number(storefront) - number(admin)' }, { label: 'Compare the counts' }),
      step(
        'w1',
        'datasetWrite',
        { dataset: logId, mode: 'append', row: { date: '{{ day }}', checkedAt: '{{ now() }}', storefront: '{{ storefront }}', admin: '{{ admin }}', difference: '{{ difference }}' } },
        { label: 'Log the check' },
      ),
      step('m1', 'metric', { name: 'acme.orders.reconciliation_diff', value: 'difference', kind: 'gauge' }, { label: 'Report the difference' }),
      step('a1', 'assert', { condition: 'difference == 0', message: 'The storefront counted {{ storefront }} orders, the admin report {{ admin }}' }, { label: 'Both systems agree' }),
      step('o1', 'output', { name: 'difference', value: 'difference' }, { label: 'Output the difference' }),
    ],
  };
}

function restockDefinition(): RpaDefinition {
  return {
    inputs: [],
    outputs: [{ name: 'restocked' }],
    steps: [
      loginGroup(),
      step('g1', 'goto', { url: '{{ env.PORTAL_URL }}/inventory' }, { label: 'Open the inventory' }),
      step('t1', 'extractTable', { target: target('Stock table', sel.role('table', 'Stock levels'), sel.css('#stock')), var: 'stock' }, { label: 'Read the stock levels' }),
      step('s1', 'set', { var: 'low', value: '[]' }, { label: 'Start an empty order list' }),
      step(
        'l1',
        'loop',
        { source: 'list', items: 'stock', as: 'item' },
        {
          label: 'Check each item',
          blocks: {
            body: [
              step(
                'i1',
                'if',
                { condition: 'number(item.OnHand) < number(item.ReorderPoint)' },
                {
                  label: 'Below its reorder point?',
                  blocks: { then: [step('s2', 'set', { var: 'low', value: 'append(low, {sku: item.SKU, qty: number(item.ReorderPoint) * 2 - number(item.OnHand)})' }, { label: 'Order up to twice the reorder point' })] },
                },
              ),
            ],
          },
        },
      ),
      step('n1', 'if', { condition: 'len(low) == 0' }, { label: 'Nothing low?', blocks: { then: [step('st', 'stop', { status: 'succeeded', message: 'Nothing to restock' }, { label: 'Stop: nothing to restock' })] } }),
      step('ap', 'approval', { title: 'Restock {{ len(low) }} items?', message: "Purchase orders for {{ join(pluck(low, 'sku'), ', ') }}", data: 'low', resumeFrom: 'login', timeoutMinutes: 480, onTimeout: 'reject' }, { label: 'Ask a manager' }),
      step(
        'l2',
        'loop',
        { source: 'list', items: 'low', as: 'order' },
        {
          label: 'Place each purchase order',
          blocks: {
            body: [
              step('g2', 'goto', { url: '{{ env.PORTAL_URL }}/inventory' }, { label: 'Open the inventory' }),
              step('f1', 'fill', { target: target('SKU field', sel.label('SKU')), value: '{{ order.sku }}' }, { label: 'Enter the SKU' }),
              step('f2', 'fill', { target: target('Quantity field', sel.label('Quantity')), value: '{{ order.qty }}' }, { label: 'Enter the quantity' }),
              step('c1', 'click', { target: target('Place purchase order button', sel.role('button', 'Place purchase order')) }, { label: 'Place the order' }),
              step('w1', 'waitFor', { mode: 'text', text: 'Purchase order placed: {{ order.qty }} × {{ order.sku }}' }, { label: 'Wait for the confirmation' }),
            ],
          },
        },
      ),
      step('o1', 'output', { name: 'restocked', value: "join(pluck(low, 'sku'), ', ')" }, { label: 'Output the restocked SKUs' }),
    ],
  };
}

function invoiceDefinition(vendorsId: string): RpaDefinition {
  return {
    inputs: [
      { name: 'reference', type: 'string', required: true },
      { name: 'vendor', type: 'string', required: true },
      { name: 'amount', type: 'number', required: true },
    ],
    outputs: [{ name: 'invoice' }, { name: 'terms' }],
    steps: [
      step('r1', 'datasetRead', { dataset: vendorsId, where: { vendor: '{{ inputs.vendor }}' }, var: 'match' }, { label: 'Look up the vendor' }),
      step('a1', 'assert', { condition: 'len(match) > 0', message: 'Unknown vendor {{ inputs.vendor }}' }, { label: 'Known vendor?' }),
      step(
        'h1',
        'http',
        {
          method: 'POST',
          url: '{{ env.PORTAL_URL }}/api/invoices',
          headers: { authorization: 'Bearer {{ vault.acme_api.key }}' },
          body: '{{ toJson({reference: inputs.reference, vendor: inputs.vendor, amount: number(inputs.amount), terms: match[0].terms}) }}',
          extract: { invoiceId: '$.id' },
        },
        { label: 'Enter the invoice' },
      ),
      step('o1', 'output', { name: 'invoice', value: 'invoiceId' }, { label: 'Output the invoice number' }),
      step('o2', 'output', { name: 'terms', value: 'match[0].terms' }, { label: 'Output the payment terms' }),
    ],
  };
}

// ------------------------------------------------ the seed

interface Sim {
  key: BotKey;
  id: string;
  traceId: string;
  rec: Recorder;
  version: number;
  trigger: string;
  triggerDetail: Detail;
  inputs: Detail;
  outcome: Outcome;
  queuedAt: number;
  notBefore: number | null;
  startedAt: number;
  finishedAt: number | null;
  attempt: number;
  retryOf: Sim | null;
  rerunOf: Sim | null;
  itemId: string | null;
  createdBy: string | null;
  resumeSealed: string | null;
  number: number;
  file: { name: string; data: Buffer } | null;
}

interface RunOptions {
  queuedAt: number;
  notBefore?: number;
  version?: number;
  trigger: string;
  triggerDetail?: Detail;
  inputs?: Detail;
  createdBy?: string | null;
  attempt?: number;
  retryOf?: Sim;
  rerunOf?: Sim;
  itemId?: string;
  file?: { name: string; data: Buffer };
}

interface FlowResult {
  outcome: Outcome;
  /** Defaults to the end of the last recorded step; null while the run waits. */
  finishedAt?: number | null;
  resumeSealed?: string;
}

interface Secrets {
  password: string;
  totpSecret: string;
  apiKey: string;
}

export const seed: DemoSeed = async (kit) => {
  const [existing] = await kit.ctx.db.select({ id: rpaBots.id }).from(rpaBots).limit(1);
  if (existing) return undefined;
  const now = Date.now();
  const secrets: Secrets = { password: `${hex(4)}-${hex(4)}-${hex(4)}`, totpSecret: base32Encode(randomBytes(20)), apiKey: `acme_live_${hex(16)}` };
  const portal = await startPortal({
    password: secrets.password,
    totpSecret: secrets.totpSecret,
    apiKey: secrets.apiKey,
    payouts: samplePayouts(12, iso(Math.floor(now / DAY) * DAY).slice(0, 10)),
    firstInvoice: 10_001 + SEEDED_INVOICES,
  });
  try {
    return await seedRpa(kit, portal, secrets, now);
  } catch (err) {
    await portal.close();
    throw err;
  }
};

async function seedRpa(kit: DemoKit, portal: Portal, secrets: Secrets, now: number): Promise<DemoPillar> {
  const { ctx, story } = kit;
  const rand = prng(1_214);
  const ms = (lo: number, hi: number) => Math.round(lo + rand() * (hi - lo));
  const base = ctx.config.baseUrl.replace(/\/$/, '');
  const today0 = Math.floor(now / DAY) * DAY;
  const dayIso = (t: number) => iso(t).slice(0, 10);
  const isWeekday = (t: number) => {
    const d = new Date(t).getUTCDay();
    return d >= 1 && d <= 5;
  };
  const person = (p: { id: string; name?: string } | undefined, fallback: string): Person => ({ id: p?.id ?? null, name: p?.name || fallback });
  const ada = person(story.people.ada, 'Ada Lovelace');
  const grace = person(story.people.grace, 'Grace Hopper');
  const alan = person(story.people.alan, 'Alan Turing');
  const katherine = person(story.people.katherine, 'Katherine Johnson');
  const browserOk = await chromiumInstalled();
  /** The weekday the portal went down (Grace is on call for payments on even days). */
  const incidentAgo = [2, 4, 6, 8].find((d) => isWeekday(today0 - d * DAY)) ?? 2;

  // ---- configuration, through the API like a team would set it up
  await kit.api('PUT', '/rpa/env', { vars: { PORTAL_URL: portal.url } });
  const vendorMaster = await kit.api<{ id: string }>('POST', '/rpa/datasets', {
    name: 'Vendor master',
    description: 'Vendors finance pays and their payment terms. The invoice bot looks vendors up here.',
    columns: [
      { name: 'vendor', type: 'string', required: true },
      { name: 'terms', type: 'string' },
      { name: 'currency', type: 'string' },
      { name: 'country', type: 'string' },
    ],
    uniqueKey: 'vendor',
    rows: VENDORS,
  });
  const ledger = await kit.api<{ id: string }>('POST', '/rpa/datasets', {
    name: 'Payout ledger',
    description: 'One row per business day, written by the payouts bot.',
    columns: [
      { name: 'date', type: 'date', required: true },
      { name: 'payouts', type: 'number' },
      { name: 'settled', type: 'number' },
      { name: 'file', type: 'string' },
    ],
    uniqueKey: 'date',
  });
  const reconLog = await kit.api<{ id: string }>('POST', '/rpa/datasets', {
    name: 'Order reconciliation log',
    description: 'Every check of the storefront API against the admin report.',
    columns: [
      { name: 'date', type: 'date', required: true },
      { name: 'checkedAt', type: 'string' },
      { name: 'storefront', type: 'number' },
      { name: 'admin', type: 'number' },
      { name: 'difference', type: 'number' },
    ],
  });

  const ops = [story.opsChannelId];
  const defs = {
    payouts1: payoutsDefinition(1, ledger.id),
    payouts2: payoutsDefinition(2, ledger.id),
    reconcile: reconcileDefinition(reconLog.id),
    restock: restockDefinition(),
    invoices: invoiceDefinition(vendorMaster.id),
  };
  type Created = { id: string; slug: string };
  const payouts = await kit.api<Created>('POST', '/rpa/bots', {
    name: 'Daily payouts export',
    description: 'Signs in to the Acme back office every weekday morning, checks that the payouts table adds up to the settled total, downloads the CSV for finance and records the day in the payout ledger.',
    ownerTeam: 'Finance ops',
    serviceId: story.services.payments,
    tags: ['finance', 'daily'],
    settings: {
      retry: { maxAttempts: 2, backoffSec: 300 },
      alert: { enabled: true, severity: 'high', afterFailures: 1 },
      notify: { channelIds: ops, onFailure: true, onSuccess: false, onApproval: true },
      sla: browserOk ? { type: 'deadline', time: '07:00', timezone: 'UTC', days: [1, 2, 3, 4, 5] } : null,
      manualMinutes: 25,
    },
    draft: defs.payouts1,
  });
  const reconcile = await kit.api<Created>('POST', '/rpa/bots', {
    name: 'Orders reconciliation',
    description: 'Compares the order count of the storefront API with the admin report every 4 hours, logs each check and fails when they disagree. Also runs when checkout pages.',
    ownerTeam: 'Commerce platform',
    serviceId: story.services.checkout,
    tags: ['orders', 'api'],
    settings: { alert: { enabled: true, severity: 'warning', afterFailures: 2 }, manualMinutes: 10 },
    draft: defs.reconcile,
  });
  const restock = await kit.api<Created>('POST', '/rpa/bots', {
    name: 'Restock low inventory',
    description: 'Finds items below their reorder point every weekday morning and, once a manager approves, places the purchase orders in the back office.',
    ownerTeam: 'Merchandising',
    serviceId: story.services.checkout,
    tags: ['inventory', 'approval'],
    settings: { notify: { channelIds: ops, onFailure: true, onSuccess: false, onApproval: true }, manualMinutes: 15 },
    draft: defs.restock,
  });
  const invoices = await kit.api<Created>('POST', '/rpa/bots', {
    name: 'Vendor invoice entry',
    description: 'Enters each invoice of the "Vendor invoices" queue in the back office after checking the vendor against the vendor master.',
    ownerTeam: 'Finance ops',
    serviceId: story.services.payments,
    tags: ['finance', 'queue'],
    settings: { alert: { enabled: true, severity: 'warning', afterFailures: 5 }, manualMinutes: 6 },
    draft: defs.invoices,
  });
  const portalVault = await kit.api<{ id: string }>('POST', '/rpa/vault', {
    name: 'acme_portal',
    type: 'login',
    description: 'Acme back office: the ops service account and its one-time code secret',
    fields: { username: 'ops@acme.test', password: secrets.password, totp: secrets.totpSecret },
    access: 'selected',
    botIds: [payouts.id, restock.id],
  });
  const apiVault = await kit.api<{ id: string }>('POST', '/rpa/vault', {
    name: 'acme_api',
    type: 'apiKey',
    description: 'Acme admin API key (reports and invoice entry)',
    fields: { key: secrets.apiKey },
    access: 'selected',
    botIds: [reconcile.id, invoices.id],
  });
  for (const b of [payouts, reconcile, restock, invoices]) await kit.api('POST', `/rpa/bots/${b.id}/publish`, { note: 'First version' });
  await kit.api('PATCH', `/rpa/bots/${payouts.id}`, { draft: defs.payouts2 });
  await kit.api('POST', `/rpa/bots/${payouts.id}/publish`, { note: 'Record each day in the payout ledger and report the settled total as a metric' });

  const trigger = (botId: string, body: Detail) => kit.api<{ id: string }>('POST', `/rpa/bots/${botId}/triggers`, body);
  const payoutsCron = { cron: '0 6 * * 1-5', timezone: 'UTC' };
  const reconcileCron = { cron: '15 */4 * * *', timezone: 'UTC' };
  const restockCron = { cron: '30 7 * * 1-5', timezone: 'UTC' };
  const payoutsSchedule = await trigger(payouts.id, { type: 'schedule', name: 'Weekday mornings', enabled: browserOk, config: { ...payoutsCron, inputs: {} } });
  const reconcileSchedule = await trigger(reconcile.id, { type: 'schedule', name: 'Every 4 hours', enabled: true, config: { ...reconcileCron, inputs: {} } });
  await trigger(reconcile.id, { type: 'alert', name: 'When checkout pages', enabled: true, config: { serviceIds: [story.services.checkout], minSeverity: 'high', cooldownMinutes: 60, inputs: {} } });
  const restockSchedule = await trigger(restock.id, { type: 'schedule', name: 'Weekdays 07:30', enabled: browserOk, config: { ...restockCron, inputs: {} } });
  const queue = await kit.api<{ id: string }>('POST', '/rpa/queues', {
    name: 'Vendor invoices',
    description: 'Invoices from the accounts payable inbox, one per item; the invoice bot enters them in the back office.',
    botId: invoices.id,
    maxAttempts: 3,
    slaMinutes: 240,
  });
  const [queueTrigger] = await ctx.db.select({ id: rpaTriggers.id }).from(rpaTriggers).where(and(eq(rpaTriggers.botId, invoices.id), eq(rpaTriggers.type, 'queue')));

  // ---- when it was all set up
  const created: Record<BotKey, number> = { payouts: today0 - 22 * DAY + 14 * HOUR, reconcile: today0 - 12 * DAY + 11 * HOUR, restock: today0 - 16 * DAY + 15 * HOUR, invoices: today0 - 8 * DAY + 9 * HOUR };
  const botIds: Record<BotKey, string> = { payouts: payouts.id, reconcile: reconcile.id, restock: restock.id, invoices: invoices.id };
  const firstVersionAt = (k: BotKey) => created[k] + 2 * HOUR;
  const payoutsV2At = today0 - 9 * DAY + 10.5 * HOUR;
  for (const k of Object.keys(botIds) as BotKey[]) {
    await ctx.db.update(rpaBots).set({ createdAt: new Date(created[k]), updatedAt: new Date(k === 'payouts' ? payoutsV2At : firstVersionAt(k)) }).where(eq(rpaBots.id, botIds[k]));
    await ctx.db
      .update(rpaBotVersions)
      .set({ createdAt: new Date(firstVersionAt(k)), publishedBy: ada.id })
      .where(and(eq(rpaBotVersions.botId, botIds[k]), eq(rpaBotVersions.version, 1)));
    await ctx.db.update(rpaTriggers).set({ createdAt: new Date(firstVersionAt(k)) }).where(eq(rpaTriggers.botId, botIds[k]));
  }
  await ctx.db
    .update(rpaBotVersions)
    .set({ createdAt: new Date(payoutsV2At), publishedBy: grace.id })
    .where(and(eq(rpaBotVersions.botId, payouts.id), eq(rpaBotVersions.version, 2)));
  const imported = new Date(created.invoices - DAY);
  await ctx.db.update(rpaDatasets).set({ createdAt: imported, updatedAt: imported }).where(eq(rpaDatasets.id, vendorMaster.id));
  await ctx.db.update(rpaDatasetRows).set({ createdAt: imported, updatedAt: imported }).where(eq(rpaDatasetRows.datasetId, vendorMaster.id));
  await ctx.db.update(rpaDatasets).set({ createdAt: new Date(payoutsV2At - HOUR) }).where(eq(rpaDatasets.id, ledger.id));
  await ctx.db.update(rpaDatasets).set({ createdAt: new Date(created.reconcile) }).where(eq(rpaDatasets.id, reconLog.id));
  await ctx.db.update(rpaVault).set({ createdAt: new Date(created.payouts), updatedAt: new Date(created.payouts) }).where(eq(rpaVault.id, portalVault.id));
  await ctx.db.update(rpaVault).set({ createdAt: new Date(created.reconcile), updatedAt: new Date(created.reconcile) }).where(eq(rpaVault.id, apiVault.id));
  await ctx.db.update(rpaQueues).set({ createdAt: new Date(created.invoices) }).where(eq(rpaQueues.id, queue.id));

  // ---- the runs
  const runs: Sim[] = [];
  const record = (key: BotKey, def: RpaDefinition, o: RunOptions, flow: (r: Recorder) => FlowResult): Sim => {
    const startedAt = (o.notBefore ?? o.queuedAt) + ms(700, 2_200);
    const rec = new Recorder(def, startedAt, hex(8), rand);
    const res = flow(rec);
    const sim: Sim = {
      key,
      id: randomUUID(),
      traceId: hex(16),
      rec,
      version: o.version ?? 1,
      trigger: o.trigger,
      triggerDetail: o.triggerDetail ?? {},
      inputs: o.inputs ?? {},
      outcome: res.outcome,
      queuedAt: o.queuedAt,
      notBefore: o.notBefore ?? null,
      startedAt,
      finishedAt: res.finishedAt === undefined ? rec.t : res.finishedAt,
      attempt: o.attempt ?? 1,
      retryOf: o.retryOf ?? null,
      rerunOf: o.rerunOf ?? null,
      itemId: o.itemId ?? null,
      createdBy: o.createdBy ?? null,
      resumeSealed: res.resumeSealed ?? null,
      number: 0,
      file: res.outcome.status === 'succeeded' ? (o.file ?? null) : null,
    };
    runs.push(sim);
    return sim;
  };
  const scheduled = (triggerId: string, cron: { cron: string; timezone: string }, at: number): Detail => ({ triggerId, scheduledFor: iso(at), ...cron });

  const signIn = (r: Recorder, down = false) =>
    r.block('login', () => {
      if (down) {
        r.leaf('lg1', ms(250, 450), { url: `${portal.url}/login`, title: 'Service unavailable · Acme back office', status: 503 });
        r.fail('lg2', 15_000, 'Could not find "Email field" within 15000 ms: none of its 2 selectors matched');
      }
      r.leaf('lg1', ms(650, 1_400), { url: `${portal.url}/login`, title: 'Sign in · Acme back office', status: 200 });
      r.leaf('lg2', ms(90, 200), { element: 'Email field', value: MASKED });
      r.leaf('lg3', ms(80, 160), { element: 'Password field', value: MASKED });
      r.leaf('lg4', ms(80, 160), { element: 'One-time code field', value: MASKED });
      r.leaf('lg5', ms(150, 320), { element: 'Sign in button' });
      r.leaf('lg6', ms(300, 800), { mode: 'url', url: `${portal.url}/payouts` });
    });

  // Daily payouts export: the table lists the 12 latest payouts, today's matching the live portal.
  const payoutsOn = (day0: number): Payout[] => {
    const ago = Math.round((today0 - day0) / DAY);
    return Array.from({ length: 12 }, (_, i) => {
      const j = ago + i;
      const status: Payout['status'] = i === 3 ? 'pending' : i === 8 ? 'failed' : 'paid';
      return { id: `po_${4821 - j}`, date: dayIso(day0 - i * DAY), amount: Math.round((4_200 + ((j * 7_919) % 9_000) + j * 13.37) * 100) / 100, status };
    });
  };
  const paidOf = (list: Payout[]) => round2(list.filter((p) => p.status === 'paid').reduce((s, p) => s + p.amount, 0));
  const csvOf = (list: Payout[]) => ({
    name: `payouts-${list[0]!.date}.csv`,
    data: Buffer.from(`${['payout,date,amount,status', ...list.map((p) => `${p.id},${p.date},${p.amount.toFixed(2)},${p.status}`)].join('\r\n')}\r\n`),
  });
  const payoutsSteps = (r: Recorder, version: number, list: Payout[], healed: boolean, file: { name: string; data: Buffer }) => {
    signIn(r);
    r.leaf('s0', 1, { var: 'rows', value: [] });
    const rows = list.map((p) => ({ Payout: p.id, Date: p.date, Amount: money(p.amount), Status: p.status }));
    const pages = Math.ceil(rows.length / 5);
    r.block('pg', () => {
      for (let p = 0; p < pages; p++) {
        r.iter(p, () => {
          const pageRows = rows.slice(p * 5, p * 5 + 5);
          r.leaf('t1', ms(140, 280), { rows: pageRows.length, columns: ['Payout', 'Date', 'Amount', 'Status'], sample: preview(pageRows.slice(0, 3), 800) });
          r.leaf('s1', 1, { var: 'rows', value: preview(rows.slice(0, p * 5 + pageRows.length)) });
        });
        if (p < pages - 1) r.wait(ms(350, 900));
      }
      return { pages, stopped: 'next disabled' };
    });
    const paid = paidOf(list);
    r.leaf('x1', ms(40, 120), { what: 'text', value: money(paid), matches: 1 });
    r.leaf('s2', 1, { var: 'paid', value: paid });
    r.leaf('a1', 1, { condition: 'abs(number(settledText) - paid) < 0.01' });
    r.leaf('d1', ms(450, 1_100), { file: file.name, size: file.data.length, mime: 'text/csv; charset=utf-8' }, healed ? 1 : 0);
    if (version === 2) {
      r.leaf('w1', ms(6, 22), { dataset: 'Payout ledger', mode: 'upsert', key: list[0]!.date });
      r.leaf('m1', 1, { name: 'acme.payouts.settled_total', value: paid, tags: { currency: 'USD' } });
    }
    r.leaf('o1', 1, { name: 'payouts', value: rows.length });
    r.leaf('o2', 1, { name: 'settled', value: paid });
    r.leaf('o3', 1, { name: 'file', value: file.name });
  };
  const ledgerRows: Array<{ key: string; data: Detail; at: number }> = [];
  let outage: { day0: number; first: Sim; retry: Sim; rerun: Sim } | null = null;
  for (let ago = 21; ago >= 0; ago--) {
    const day0 = today0 - ago * DAY;
    const at = day0 + 6 * HOUR;
    if (!isWeekday(day0) || at < firstVersionAt('payouts') || (ago === 0 && now < at + 3 * MIN)) continue;
    const version = at > payoutsV2At ? 2 : 1;
    const def = version === 2 ? defs.payouts2 : defs.payouts1;
    const list = payoutsOn(day0);
    const file = csvOf(list);
    const healed = day0 >= today0 - 5 * DAY;
    const sched = { queuedAt: at, version, trigger: 'schedule', triggerDetail: scheduled(payoutsSchedule.id, payoutsCron, at) };
    const succeed = (r: Recorder): FlowResult => ({ outcome: r.play(() => payoutsSteps(r, version, list, healed, file)) });
    let done: Sim;
    if (ago !== incidentAgo) {
      done = record('payouts', def, { ...sched, file }, succeed);
    } else {
      // The portal answered 503 from 05:52 to 06:51: the run and its retry could not sign in.
      const down = (r: Recorder): FlowResult => ({ outcome: r.play(() => signIn(r, true)) });
      const first = record('payouts', def, sched, (r) => {
        const res = down(r);
        r.log('warn', 'Retrying in 300s (attempt 2 of 2)');
        return res;
      });
      const retry = record('payouts', def, { queuedAt: first.finishedAt!, notBefore: first.finishedAt! + 300_000, version, trigger: 'retry', attempt: 2, retryOf: first }, down);
      done = record('payouts', def, { queuedAt: day0 + 7 * HOUR + 9 * MIN + 30_000, version, trigger: 'rerun', rerunOf: retry, createdBy: grace.id, file }, succeed);
      outage = { day0, first, retry, rerun: done };
    }
    if (version === 2) ledgerRows.push({ key: list[0]!.date, data: { date: list[0]!.date, payouts: list.length, settled: paidOf(list), file: file.name }, at: done.finishedAt! });
  }

  // Orders reconciliation: every 4 hours; one check found the storefront ahead of the admin report.
  const reconRows: Array<{ data: Detail; at: number }> = [];
  const slots: number[] = [];
  for (let t = today0 - 11 * DAY + 15 * MIN; t <= now - 2 * MIN; t += 4 * HOUR) slots.push(t);
  const target20h = now - 20 * HOUR;
  const mismatchAt = slots.reduce((best, t) => (Math.abs(t - target20h) < Math.abs(best - target20h) ? t : best), slots[0]!);
  const dayTotals = new Map<number, number>();
  for (const t of slots) {
    const day0 = Math.floor(t / DAY) * DAY;
    if (!dayTotals.has(day0)) dayTotals.set(day0, 1_150 + Math.round(rand() * 320));
    const admin = Math.max(1, Math.round(dayTotals.get(day0)! * ((t - day0) / DAY + 0.03)));
    const storefront = t === mismatchAt ? admin + 4 : admin;
    const difference = storefront - admin;
    const day = dayIso(t);
    const web = Math.round(admin * 0.63);
    const ios = Math.round(admin * 0.23);
    const sfBody = JSON.stringify({ date: day, orders: storefront, currency: 'USD' });
    const adminBody = JSON.stringify({ date: day, channels: [{ channel: 'web', orders: web }, { channel: 'ios', orders: ios }, { channel: 'android', orders: admin - web - ios }], total: admin });
    record('reconcile', defs.reconcile, { queuedAt: t, trigger: 'schedule', triggerDetail: scheduled(reconcileSchedule.id, reconcileCron, t) }, (r) => ({
      outcome: r.play(() => {
        r.leaf('s1', 1, { var: 'day', value: day });
        const d1 = ms(15, 70);
        r.leaf('h1', d1, { method: 'GET', url: `${portal.url}/api/storefront/orders?date=${day}`, status: 200, durationMs: d1, bytes: sfBody.length, extracted: { storefront } });
        const d2 = ms(20, 90);
        r.leaf('h2', d2, { method: 'GET', url: `${portal.url}/admin/api/orders-report?date=${day}`, status: 200, durationMs: d2, bytes: adminBody.length, extracted: { admin } });
        r.leaf('s2', 1, { var: 'difference', value: difference });
        r.leaf('w1', ms(5, 18), { dataset: 'Order reconciliation log', mode: 'append', key: null });
        reconRows.push({ data: { date: day, checkedAt: iso(r.t), storefront, admin, difference }, at: r.t });
        r.leaf('m1', 1, { name: 'acme.orders.reconciliation_diff', value: difference, tags: {} });
        if (difference) r.fail('a1', 1, `The storefront counted ${storefront} orders, the admin report ${admin}`);
        r.leaf('a1', 1, { condition: 'difference == 0' });
        r.leaf('o1', 1, { name: 'difference', value: difference });
      }),
    }));
  }

  // Restock low inventory: a manager approves each morning's purchase orders.
  const approvals: Array<{ run: Sim; title: string; message: string; data: unknown; requestedAt: number; decision: { by: Person; at: number; approved: boolean; comment: string } | null }> = [];
  const stockTable = (lowSkus: string[]): StockRow[] =>
    sampleStock().map((s) => {
      const low = lowSkus.includes(s.sku);
      const onHand = low ? Math.max(1, Math.round(s.reorderPoint * (0.15 + rand() * 0.7))) : s.reorderPoint + 5 + Math.round(rand() * s.reorderPoint * 2);
      return { SKU: s.sku, Item: s.name, OnHand: String(onHand), ReorderPoint: String(s.reorderPoint) };
    });
  const lowOf = (table: StockRow[]) => table.filter((row) => Number(row.OnHand) < Number(row.ReorderPoint)).map((row) => ({ sku: row.SKU, qty: Number(row.ReorderPoint) * 2 - Number(row.OnHand) }));
  const restockFlow =
    (table: StockRow[], decision: { by: Person; at: number; approved: boolean; comment: string } | null, onPause: (title: string, message: string, data: unknown, at: number) => void) =>
    (r: Recorder): FlowResult => {
      const low = lowOf(table);
      const title = `Restock ${low.length} items?`;
      const first = r.play(() => {
        signIn(r);
        r.leaf('g1', ms(400, 900), { url: `${portal.url}/inventory`, title: 'Inventory · Acme back office', status: 200 });
        r.leaf('t1', ms(120, 260), { rows: table.length, columns: ['SKU', 'Item', 'OnHand', 'ReorderPoint'], sample: preview(table.slice(0, 3), 800) });
        r.leaf('s1', 1, { var: 'low', value: [] });
        const found: typeof low = [];
        r.block('l1', () => {
          table.forEach((row, i) =>
            r.iter(i, () => {
              const isLow = Number(row.OnHand) < Number(row.ReorderPoint);
              r.block('i1', () => {
                if (isLow) {
                  found.push({ sku: row.SKU, qty: Number(row.ReorderPoint) * 2 - Number(row.OnHand) });
                  r.leaf('s2', 1, { var: 'low', value: preview(found) });
                }
                return { branch: isLow ? 'then' : 'else' };
              });
            }),
          );
          return { iterations: table.length, items: table.length };
        });
        r.block('n1', () => {
          if (!low.length) r.stop('st', 'succeeded', 'Nothing to restock');
          return { branch: 'else' };
        });
        r.pause('ap', title);
      });
      if (first.status !== 'waiting') return { outcome: first };
      const message = `Purchase orders for ${low.map((x) => x.sku).join(', ')}`;
      onPause(title, message, low, r.t);
      r.closeSegment();
      if (!decision) {
        return { outcome: first, finishedAt: null, resumeSealed: sealValue(ctx.secret, JSON.stringify({ stepId: 'ap', resumeFrom: 'login', varName: 'approval', vars: { stock: table, low }, outputs: {} })) };
      }
      const said = `${decision.by.name}${decision.comment ? `: ${decision.comment}` : ''}`;
      if (!decision.approved) return { outcome: { status: 'cancelled', message: `Rejected by ${said}`, error: `Rejected by ${said}`, errorStepId: 'ap' }, finishedAt: decision.at };
      r.log('info', `Approved by ${said}`, null, null, decision.at);
      r.nextSegment(decision.at + ms(1_200, 3_500));
      r.log('info', 'Resumed after the approval');
      return {
        outcome: r.play(() => {
          signIn(r);
          r.block('l2', () => {
            low.forEach((order, i) =>
              r.iter(i, () => {
                r.leaf('g2', ms(350, 800), { url: `${portal.url}/inventory`, title: 'Inventory · Acme back office', status: 200 });
                r.leaf('f1', ms(80, 160), { element: 'SKU field', value: order.sku });
                r.leaf('f2', ms(80, 160), { element: 'Quantity field', value: String(order.qty) });
                r.leaf('c1', ms(200, 450), { element: 'Place purchase order button' });
                r.leaf('w1', ms(80, 300), { mode: 'text', text: `Purchase order placed: ${order.qty} × ${order.sku}` });
              }),
            );
            return { iterations: low.length, items: low.length };
          });
          r.leaf('o1', 1, { name: 'restocked', value: low.map((x) => x.sku).join(', ') });
        }),
      };
    };
  const restockDays: number[] = [];
  for (let ago = 15; ago >= 1; ago--) if (isWeekday(today0 - ago * DAY) && today0 - ago * DAY + 7.5 * HOUR > firstVersionAt('restock')) restockDays.push(today0 - ago * DAY);
  if (isWeekday(today0) && now >= today0 + 8 * HOUR + 20 * MIN) restockDays.push(today0);
  const comments = ['Go ahead', '', 'OK, holiday orders are picking up', '', 'Approved'];
  restockDays.forEach((day0, idx) => {
    const k = restockDays.length - 1 - idx;
    const at = day0 + 7.5 * HOUR;
    const nothing = day0 === today0 || k === 5;
    const pool = ['TEE-042', 'BTL-310', 'CAP-007', 'MUG-001'].sort(() => rand() - 0.5);
    const table = stockTable(nothing ? [] : pool.slice(0, rand() < 0.3 ? 3 : 2));
    const by = k === 2 || k % 3 === 1 ? alan : grace;
    const decision = nothing ? null : { by, at: at + ms(6, 50) * MIN, approved: k !== 2, comment: k === 2 ? 'Hold off: a delivery of these arrives Thursday' : comments[k % comments.length]! };
    let pause: { title: string; message: string; data: unknown; at: number } | null = null;
    const run = record('restock', defs.restock, { queuedAt: at, trigger: 'schedule', triggerDetail: scheduled(restockSchedule.id, restockCron, at) }, restockFlow(table, decision, (title, message, data, t) => (pause = { title, message, data, at: t })));
    const p = pause as { title: string; message: string; data: unknown; at: number } | null;
    if (p) approvals.push({ run, title: p.title, message: p.message, data: p.data, requestedAt: p.at, decision });
  });
  // Katherine started one by hand 47 minutes ago: it waits for a manager now.
  const liveStock: StockRow[] = sampleStock().map((s) => ({ SKU: s.sku, Item: s.name, OnHand: String(s.onHand), ReorderPoint: String(s.reorderPoint) }));
  let waitingPause: { title: string; message: string; data: unknown; at: number } | null = null;
  const waiting = record('restock', defs.restock, { queuedAt: now - 47 * MIN, trigger: 'manual', triggerDetail: { by: katherine.name, via: 'session' }, createdBy: katherine.id }, restockFlow(liveStock, null, (title, message, data, t) => (waitingPause = { title, message, data, at: t })));
  const wp = waitingPause as { title: string; message: string; data: unknown; at: number } | null;
  if (wp) approvals.push({ run: waiting, title: wp.title, message: wp.message, data: wp.data, requestedAt: wp.at, decision: null });

  // Vendor invoice entry: queue items over the last week; Granite Fixtures is on hold in the back office.
  interface Item {
    id: string;
    reference: string;
    data: Detail;
    status: string;
    attempts: number;
    lastError: string | null;
    output: Detail | null;
    runId: string | null;
    createdAt: number;
    startedAt: number | null;
    finishedAt: number | null;
  }
  const items: Item[] = [];
  const goodVendors = VENDORS.filter((v) => v.vendor !== HOLD_VENDOR);
  let invoiceNo = 10_001;
  let refNo = 20_310;
  const newItem = (vendor: (typeof VENDORS)[number], createdAt: number): Item => {
    const reference = `${initials(vendor.vendor)}-${refNo++}`;
    const item: Item = { id: randomUUID(), reference, data: { reference, vendor: vendor.vendor, amount: round2(180 + rand() * 9_600) }, status: 'new', attempts: 0, lastError: null, output: null, runId: null, createdAt, startedAt: null, finishedAt: null };
    items.push(item);
    return item;
  };
  const invoiceRun = (item: Item, queuedAt: number, hold: boolean): Sim => {
    item.attempts++;
    const vendor = VENDORS.find((v) => v.vendor === item.data.vendor)!;
    const invoiceId = hold ? null : `INV-${invoiceNo++}`;
    const url = `${portal.url}/api/invoices`;
    const run = record(
      'invoices',
      defs.invoices,
      { queuedAt, trigger: 'queue', triggerDetail: { triggerId: queueTrigger?.id ?? null, queueId: queue.id, itemId: item.id, reference: item.reference, attempt: item.attempts }, inputs: item.data, itemId: item.id },
      (r) => ({
        outcome: r.play(() => {
          r.leaf('r1', ms(6, 20), { dataset: 'Vendor master', rows: 1, truncated: false });
          r.leaf('a1', 1, { condition: 'len(match) > 0' });
          if (hold) r.fail('h1', ms(25, 80), `POST ${url} answered 422 Unprocessable Entity: {"error":"Vendor ${HOLD_VENDOR} is on hold"}`);
          const d = ms(40, 160);
          const body = JSON.stringify({ id: invoiceId, reference: item.reference, vendor: vendor.vendor, amount: item.data.amount, status: 'received' });
          r.leaf('h1', d, { method: 'POST', url, status: 201, durationMs: d, bytes: body.length, extracted: { invoiceId } });
          r.leaf('o1', 1, { name: 'invoice', value: invoiceId });
          r.leaf('o2', 1, { name: 'terms', value: vendor.terms });
        }),
      }),
    );
    item.startedAt ??= run.startedAt;
    item.runId = run.id;
    item.finishedAt = run.finishedAt;
    if (run.outcome.status === 'succeeded') {
      item.status = 'done';
      item.output = run.rec.outputs;
    } else {
      item.lastError = run.outcome.error;
      item.status = item.attempts >= 3 ? 'failed' : 'new';
    }
    return run;
  };
  const itemAges = [6.8, 6.3, 5.7, 5.2, 4.6, 4.1, 3.4, 2.9, 2.05, 1.6, 0.9, 0.4];
  itemAges.forEach((agoDays, i) => {
    const createdAt = now - agoDays * DAY;
    if (agoDays === 2.05) {
      const held = newItem(VENDORS.find((v) => v.vendor === HOLD_VENDOR)!, createdAt - 40 * MIN);
      let at = held.createdAt + ms(800, 4_000);
      for (let attempt = 1; attempt <= 3; attempt++) at = invoiceRun(held, at, true).finishedAt! + ms(4_000, 9_000);
    }
    const item = newItem(goodVendors[i % goodVendors.length]!, createdAt);
    invoiceRun(item, createdAt + ms(800, 4_000), false);
  });
  for (const minutes of [3, 2, 1]) newItem(goodVendors[(minutes * 3) % goodVendors.length]!, now - minutes * MIN - ms(0, 40_000));

  // ---- write it all
  const byBot = new Map<BotKey, Sim[]>();
  for (const s of runs) byBot.set(s.key, [...(byBot.get(s.key) ?? []), s]);
  for (const list of byBot.values()) list.sort((a, b) => a.queuedAt - b.queuedAt).forEach((s, i) => (s.number = i + 1));
  for (const s of runs) {
    if (s.trigger === 'retry' && s.retryOf) s.triggerDetail = { retryOf: s.retryOf.id, previousRun: s.retryOf.id, previousNumber: s.retryOf.number };
    if (s.trigger === 'rerun' && s.rerunOf) s.triggerDetail = { by: grace.name, rerunOf: s.rerunOf.number };
  }
  const date = (t: number | null) => (t === null ? null : new Date(t));
  const runRows = runs.map((s) => ({
    id: s.id,
    botId: botIds[s.key],
    number: s.number,
    version: s.version,
    status: s.outcome.status,
    trigger: s.trigger,
    triggerDetail: s.triggerDetail,
    inputs: s.inputs,
    outputs: s.rec.outputs,
    message: s.outcome.message,
    error: s.outcome.error,
    errorStepId: s.outcome.errorStepId,
    attempt: s.attempt,
    retryOf: s.retryOf?.id ?? null,
    rerunOf: s.rerunOf?.id ?? null,
    queuedAt: new Date(s.queuedAt),
    notBefore: date(s.notBefore),
    startedAt: new Date(s.startedAt),
    finishedAt: date(s.finishedAt),
    durationMs: Math.round(s.rec.activeMs),
    traceId: s.traceId,
    rootSpanId: s.rec.rootSpanId,
    resumeSealed: s.resumeSealed,
    segment: s.rec.segment,
    stepsDone: s.rec.steps.filter((x) => x.u.status !== 'running').length,
    itemId: s.itemId,
    createdBy: s.createdBy,
  }));
  const inserted: Array<typeof rpaRuns.$inferSelect> = [];
  for (let i = 0; i < runRows.length; i += 200) inserted.push(...(await ctx.db.insert(rpaRuns).values(runRows.slice(i, i + 200)).returning()));
  const stepRows = runs.flatMap((s) =>
    s.rec.steps.map(({ segment, u }) => ({
      runId: s.id,
      segment,
      seq: u.seq,
      stepId: u.stepId,
      label: u.label,
      type: u.type,
      depth: u.depth,
      iteration: u.iteration,
      status: u.status,
      startedAt: new Date(u.startedAt),
      durationMs: u.durationMs,
      detail: u.detail,
      error: u.error,
      screenshot: null,
      strategy: u.strategy,
      strategyBy: u.strategyBy,
    })),
  );
  for (let i = 0; i < stepRows.length; i += 500) await ctx.db.insert(rpaRunSteps).values(stepRows.slice(i, i + 500));
  const logRows = runs.flatMap((s) => s.rec.logs.map((l) => ({ runId: s.id, at: new Date(l.at), level: l.level, message: l.message, seq: l.seq })));
  for (let i = 0; i < logRows.length; i += 500) await ctx.db.insert(rpaRunLogs).values(logRows.slice(i, i + 500));
  const files = runs.filter((s) => s.file && s.finishedAt);
  if (files.length) {
    await ctx.db.insert(rpaFiles).values(
      files.map((s) => ({ botId: botIds[s.key], runId: s.id, kind: 'download', name: s.file!.name, mime: 'text/csv; charset=utf-8', size: s.file!.data.length, data: s.file!.data, createdAt: new Date(s.finishedAt!) })),
    );
  }
  await ctx.db.insert(rpaApprovals).values(
    approvals.map((a) => ({
      runId: a.run.id,
      botId: restock.id,
      stepId: 'ap',
      title: a.title,
      message: a.message,
      data: a.data,
      screenshot: null,
      status: a.decision ? (a.decision.approved ? 'approved' : 'rejected') : 'pending',
      expiresAt: new Date(a.requestedAt + 480 * MIN),
      onTimeout: 'reject',
      channelIds: ops,
      decidedBy: a.decision?.by.id ?? null,
      decidedAt: a.decision ? new Date(a.decision.at) : null,
      comment: a.decision?.comment || null,
      history: [
        { at: iso(a.requestedAt), action: 'requested', by: null },
        ...(a.decision ? [{ at: iso(a.decision.at), action: a.decision.approved ? 'approved' : 'rejected', by: a.decision.by.name, comment: a.decision.comment || null }] : []),
      ],
      createdAt: new Date(a.requestedAt),
    })),
  );
  await ctx.db.insert(rpaQueueItems).values(
    items.map((it) => ({
      id: it.id,
      queueId: queue.id,
      reference: it.reference,
      data: it.data,
      status: it.status,
      attempts: it.attempts,
      lastError: it.lastError,
      output: it.output,
      runId: it.runId,
      deadline: new Date(it.createdAt + 240 * MIN),
      createdAt: new Date(it.createdAt),
      startedAt: date(it.startedAt),
      finishedAt: date(it.finishedAt),
    })),
  );
  await ctx.db.insert(rpaDatasetRows).values([
    ...ledgerRows.map((r) => ({ datasetId: ledger.id, key: r.key, data: r.data, createdAt: new Date(r.at), updatedAt: new Date(r.at) })),
    ...reconRows.map((r) => ({ datasetId: reconLog.id, key: null, data: r.data, createdAt: new Date(r.at), updatedAt: new Date(r.at) })),
  ]);
  const newest = (rows: Array<{ at: number }>, fallback: number) => new Date(rows.reduce((m, r) => Math.max(m, r.at), fallback));
  await ctx.db.update(rpaDatasets).set({ updatedAt: newest(ledgerRows, payoutsV2At - HOUR) }).where(eq(rpaDatasets.id, ledger.id));
  await ctx.db.update(rpaDatasets).set({ updatedAt: newest(reconRows, created.reconcile) }).where(eq(rpaDatasets.id, reconLog.id));

  // Bots, triggers and vault entries as the engine leaves them.
  const slaPeriods: string[] = [];
  for (let ago = 21; ago >= 0; ago--) {
    const day0 = today0 - ago * DAY;
    if (isWeekday(day0) && day0 + 7 * HOUR > created.payouts && day0 + 7 * HOUR <= now) slaPeriods.push(dayIso(day0));
  }
  const last = (key: BotKey, trig?: string) => runs.filter((s) => s.key === key && (!trig || s.trigger === trig)).reduce<Sim | null>((a, s) => (!a || s.queuedAt > a.queuedAt ? s : a), null);
  for (const k of Object.keys(botIds) as BotKey[]) {
    const count = byBot.get(k)?.length ?? 0;
    await ctx.db
      .update(rpaBots)
      .set({ runCounter: count, state: k === 'payouts' ? { consecutiveFailures: 0, slaPeriods: slaPeriods.slice(-30) } : { consecutiveFailures: 0 } })
      .where(eq(rpaBots.id, botIds[k]));
  }
  for (const [id, key, trig] of [
    [payoutsSchedule.id, 'payouts', 'schedule'],
    [reconcileSchedule.id, 'reconcile', 'schedule'],
    [restockSchedule.id, 'restock', 'schedule'],
    [queueTrigger?.id, 'invoices', 'queue'],
  ] as Array<[string | undefined, BotKey, string]>) {
    const lastRun = last(key, trig);
    if (id && lastRun) await ctx.db.update(rpaTriggers).set({ lastFiredAt: new Date(lastRun.queuedAt) }).where(eq(rpaTriggers.id, id));
  }
  const todaysPayouts = today0 + 6 * HOUR;
  if (browserOk && isWeekday(today0) && now >= todaysPayouts && now < todaysPayouts + 3 * MIN) {
    // Too close to call: let the engine run this morning's export as soon as the demo starts.
    await ctx.db.update(rpaTriggers).set({ nextRunAt: new Date(now + MIN) }).where(eq(rpaTriggers.id, payoutsSchedule.id));
  }
  const lastUse = (keys: BotKey[]) => Math.max(...runs.filter((s) => keys.includes(s.key)).map((s) => s.startedAt));
  await ctx.db.update(rpaVault).set({ lastUsedAt: new Date(lastUse(['payouts', 'restock'])) }).where(eq(rpaVault.id, portalVault.id));
  await ctx.db.update(rpaVault).set({ lastUsedAt: new Date(lastUse(['reconcile', 'invoices'])) }).where(eq(rpaVault.id, apiVault.id));

  // ---- the outage: Grace was paged, acknowledged, and resolved it with a rerun
  async function at<T>(t: number, fn: () => Promise<T>): Promise<T> {
    const since = `'${iso(Date.now() - 1)}'::timestamptz`;
    const out = await fn();
    await incidentWorkIdle(ctx);
    const to = `'${iso(Math.min(t, Date.now()))}'::timestamptz`;
    const moves = Object.entries(SHIFT).map(
      ([table, cols], i) =>
        `s${i} as (update ${table} set ${cols.map((c) => `${c} = case when ${c} >= ${since} then ${to} else ${c} end`).join(', ')} ` +
        `where ${cols.map((c) => `${c} >= ${since}`).join(' or ')})`,
    );
    moves.push(
      `n as (update notifications set status = case when status = 'pending' then 'sent' else status end, ` +
        `attempts = case when status = 'pending' then greatest(attempts, 1) else attempts end, ` +
        `sent_at = case when status = 'pending' or sent_at >= ${since} then ${to} else sent_at end, ` +
        `scheduled_at = case when scheduled_at >= ${since} then ${to} else scheduled_at end, ` +
        `created_at = ${to} where created_at >= ${since})`,
    );
    await ctx.db.execute(sql.raw(`with ${moves.join(', ')} select 1`));
    return out;
  }
  const o = outage as { day0: number; first: Sim; retry: Sim; rerun: Sim } | null;
  if (o) {
    const graceActor = { userId: grace.id ?? undefined, via: 'web' as const, name: grace.name };
    const runUrl = `${base}/rpa/runs/${o.retry.id}`;
    const { alert: failed } = await at(o.retry.finishedAt! + 400, () =>
      createAlert(ctx, {
        serviceId: story.services.payments,
        summary: 'RPA bot "Daily payouts export" failed',
        details: [`Run #${o.retry.number} (retry) failed.`, `Error: ${o.retry.outcome.error}`, 'Step: lg2', `Run: ${runUrl}`].join('\n'),
        severity: 'high',
        source: 'rpa',
        dedupKey: `rpa:${payouts.id}`,
        meta: { botId: payouts.id, botName: 'Daily payouts export', runId: o.retry.id, runNumber: o.retry.number, url: runUrl, traceId: o.retry.traceId },
      }),
    );
    await at(o.retry.finishedAt! + 3 * MIN + 41_000, () => ackAlert(ctx, failed.id, graceActor));
    const deadline = o.day0 + 7 * HOUR;
    const period = dayIso(o.day0);
    const healthUrl = `${base}/rpa/bots/${payouts.id}?tab=health`;
    const { alert: missed } = await at(deadline + 20_000, () =>
      createAlert(ctx, {
        serviceId: story.services.payments,
        summary: 'RPA bot "Daily payouts export" missed its SLA: no successful run by 07:00 UTC',
        details: `The bot must succeed by 07:00 (UTC) on ${period}.\nHealth: ${healthUrl}`,
        severity: 'high',
        source: 'rpa',
        dedupKey: `rpa:${payouts.id}:sla`,
        meta: { botId: payouts.id, period, url: healthUrl },
      }),
    );
    await at(deadline + 2 * MIN + 10_000, () => ackAlert(ctx, missed.id, graceActor));
    await at(o.rerun.finishedAt! + 300, async () => {
      await resolveServiceAlerts(ctx, story.services.payments, `rpa:${payouts.id}`, 'rpa');
      await resolveServiceAlerts(ctx, story.services.payments, `rpa:${payouts.id}:sla`, 'rpa');
    });
  }

  // ---- telemetry of the last week: run and step spans, run logs, rpa.* and custom metrics
  const botRows = await ctx.db.select().from(rpaBots);
  const botById = new Map(botRows.map((b) => [b.id, b]));
  const simById = new Map(runs.map((s) => [s.id, s]));
  const weekAgo = now - 7 * DAY;
  const recent: RecordedRun[] = [];
  const samples: MetricSampleInput[] = [];
  for (const row of inserted) {
    const s = simById.get(row.id);
    const bot = botById.get(row.botId);
    if (!s || !bot || !row.finishedAt || row.finishedAt.getTime() < weekAgo) continue;
    recent.push({ bot, run: row, steps: s.rec.steps.map((x) => x.u), logs: s.rec.logs });
    for (const m of s.rec.metrics) samples.push({ name: m.name, kind: 'gauge', timestamp: m.at, value: m.value, tags: { ...m.tags, bot: bot.slug } });
  }
  await backfillRunsTelemetry(ctx, recent);
  if (samples.length) await ingestMetrics(ctx, samples, { maxPastMs: 8 * DAY });

  // ---- live: invoices keep arriving
  let liveNo = 0;
  let timer: NodeJS.Timeout | null = null;
  const addInvoice = async () => {
    const vendor = goodVendors[liveNo++ % goodVendors.length]!;
    const reference = `${initials(vendor.vendor)}-${30_400 + liveNo}`;
    const amount = round2(250 + Math.random() * 7_500);
    await kit.api('POST', `/rpa/queues/${queue.id}/items`, { reference, data: { reference, vendor: vendor.vendor, amount } }).catch((err: unknown) => kit.log(`rpa: could not add an invoice to the queue: ${errorMessage(err)}`));
  };
  const pad = ' '.repeat(14);
  const waitingApproval = approvals.find((a) => !a.decision);
  const lines = [
    `${'RPA:'.padEnd(14)}4 bots on the Acme back office (${portal.url}): ${base}/rpa`,
    ...(waitingApproval ? [`${pad}${katherine.name}'s "${waitingApproval.title}" waits for approval: ${base}/rpa/approvals`] : []),
    `${pad}Payouts export: portal outage on ${dayIso(today0 - incidentAgo * DAY)} (retry, SLA alert, rerun); self-healed selector`,
    `${pad}Vendor invoices queue: a new item every 4 minutes; ${HOLD_VENDOR} is on hold`,
    ...(browserOk ? [] : [`${pad}Chromium is not installed, so browser bots stay paused (pnpm exec playwright install chromium)`]),
  ];
  return {
    lines,
    start: () => {
      timer = setInterval(() => void addInvoice(), 4 * MIN);
      timer.unref();
    },
    stop: async () => {
      if (timer) clearInterval(timer);
      timer = null;
      await portal.close();
    },
  };
}
