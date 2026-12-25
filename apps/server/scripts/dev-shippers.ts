/**
 * Dev server for the shippers: Opsvorn in memory with almost an hour of realistic traffic sent through
 * every shipper intake over the real network paths, then a light live stream:
 *
 *   syslog     rsyslog from db-1 (PostgreSQL) and bastion (sshd, fail2ban, sudo) over TCP, nginx on
 *              edge-1 and the core-sw-1 Cisco switch over UDP, the billing app over TLS (RFC 5424
 *              with an [opsvorn …] structured-data element)
 *   Graphite   collectd on web-1/web-2 (template servers.* .host.measurement.field*) and tagged
 *              statsd-style lines, over TCP and UDP
 *   Splunk HEC payments events (splunk-logging), egress-proxy lines on /raw and HEC metrics
 *   Elastic    Filebeat shipping checkout-worker ECS logs to /elasticsearch/_bulk
 *   InfluxDB   Telegraf (cpu, mem, disk, net, postgresql) on /api/v2/write, gzip
 *   Drains     Heroku shop-api (router, app, dyno and Postgres samples, releases and a webhook),
 *              Vercel storefront, Netlify acme-marketing, Cloudflare acme.example (all four datasets)
 *
 * The story, in minutes before start: shop-api v141 (51), a failed Netlify deploy (47), SSH brute
 * force against bastion (44, 28, 9), a flapping uplink on core-sw-1 (42), a failed Vercel deployment
 * (40), db-1 under pressure (36) until the OOM killer takes a backend and PostgreSQL recovers (30),
 * Grace investigating on bastion (30–27), shop-api v143 (21) breaking checkout (H12 timeouts),
 * web scaled up (15), a good storefront deployment promoted (14), v143 rolled back (13), recovery
 * (12) and a scraper flood that Cloudflare blocks (8).
 *
 *   PORT                    port for the UI/API (default 4005)
 *   SHIPPERS_SYSLOG_PORT    syslog TCP and UDP (default 14005)
 *   SHIPPERS_GRAPHITE_PORT  Graphite plaintext TCP and UDP (default 14105)
 *   SHIPPERS_TLS_PORT       syslog over TLS, with a throwaway self-signed certificate (default 14205)
 *   SHIPPERS_LIVE           0 disables the live traffic
 *   SHIPPERS_SEED           seed of the traffic generator (default 7)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { type DrainCreateInput, type DrainPlatform, type DrainWithToken, drainPath } from '../src/shared/drains';
import { listenerError } from '../src/telemetry/shippers/status';
import { selfSignedCert, tcpSend, tlsSend, udpSend } from '../test/shippers-helpers';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const SECOND = 1000;
const MINUTE = 60 * SECOND;

function portSetting(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = Number(raw?.trim() || fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    console.error(`${name} must be a number between 1 and 65535 (got "${raw}")`);
    process.exit(1);
  }
  return value;
}
const port = portSetting('PORT', 4005);
const syslogPort = portSetting('SHIPPERS_SYSLOG_PORT', 14_005);
const graphitePort = portSetting('SHIPPERS_GRAPHITE_PORT', 14_105);
const tlsPort = portSetting('SHIPPERS_TLS_PORT', 14_205);
if (new Set([port, syslogPort, graphitePort, tlsPort]).size < 4) {
  console.error(`PORT, SHIPPERS_SYSLOG_PORT, SHIPPERS_GRAPHITE_PORT and SHIPPERS_TLS_PORT must all differ (got ${port}, ${syslogPort}, ${graphitePort}, ${tlsPort})`);
  process.exit(1);
}
const LIVE = process.env.SHIPPERS_LIVE?.trim() !== '0';
const baseUrl = `http://localhost:${port}`;
const localUrl = `http://127.0.0.1:${port}`;
/** Metric samples are written every 10 s, like Telegraf's and collectd's default interval. */
const BIN = 10 * SECOND;
/** Metric intakes refuse points older than an hour, so the history stays just under it. */
const HISTORY = 57 * MINUTE;
/** The history is sent in windows of this length, oldest first. */
const WINDOW = 5 * MINUTE;

// ------------------------------------------------------------------ randomness (seeded, so runs are comparable)

let seedState = Number(process.env.SHIPPERS_SEED?.trim() || 7) >>> 0 || 7;
function rand(): number {
  seedState = (seedState + 0x6d2b79f5) >>> 0;
  let t = seedState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
}
const between = (min: number, max: number) => min + rand() * (max - min);
const int = (min: number, max: number) => Math.floor(between(min, max + 1));
const chance = (p: number) => rand() < p;
const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
function weighted<T>(entries: ReadonlyArray<readonly [T, number]>): T {
  let r = rand() * entries.reduce((sum, [, w]) => sum + w, 0);
  for (const [value, w] of entries) if ((r -= w) <= 0) return value;
  return entries[entries.length - 1]![0];
}
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const token62 = (n: number) => Array.from({ length: n }, () => B62[int(0, 61)]).join('');
const hex = (bytes: number) => Array.from({ length: bytes }, () => int(0, 255).toString(16).padStart(2, '0')).join('');
const lowerId = (n: number) => Array.from({ length: n }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[int(0, 35)]).join('');
function uuid(): string {
  const h = hex(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${(8 + int(0, 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20)}`;
}
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulid(ms: number): string {
  let time = '';
  for (let t = Math.floor(ms), i = 0; i < 10; i++, t = Math.floor(t / 32)) time = CROCKFORD[t % 32]! + time;
  return time + Array.from({ length: 16 }, () => CROCKFORD[int(0, 31)]).join('');
}
/** Log-normal around a typical value. */
function skew(typical: number, spread = 0.35): number {
  const u = Math.max(rand(), 1e-9);
  const gauss = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  return typical * Math.exp(gauss * spread);
}
const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const fixed = (v: number, digits = 2) => Number(v.toFixed(digits));
function chunk<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ------------------------------------------------------------------ wire formats

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Local UTC offset at a time, "+01:00". */
function tzOffset(ms: number): string {
  const off = -new Date(ms).getTimezoneOffset();
  const abs = Math.abs(off);
  return `${off < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
/** RFC 3164 time, local and without a year: "Dec  3 09:04:05". */
function bsdTime(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
/** Cisco IOS "service timestamps log datetime msec show-timezone" with NTP: "Dec 13 01:44:00.123 UTC". */
function ciscoTime(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)} UTC`;
}
const iso = (ms: number) => new Date(Math.round(ms)).toISOString();
/** RFC 5424 time in local time with microseconds, as rsyslog's RSYSLOG_SyslogProtocol23Format writes it. */
function isoLocal(ms: number): string {
  const d = new Date(Math.round(ms));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${pad(int(0, 999), 3)}${tzOffset(ms)}`;
}
/** UTC with microseconds and "+00:00", as Heroku's Logplex writes it. */
const isoMicros = (ms: number) => `${iso(ms).slice(0, 23)}${pad(int(0, 999), 3)}+00:00`;
/** nginx $time_local: "13/Dec/2026:01:44:00 +0100". */
function nginxTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getDate())}/${MONTHS[d.getMonth()]}/${d.getFullYear()}:${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${tzOffset(ms).replace(':', '')}`;
}
/** nginx error log time: "2026/12/13 01:44:00". */
function nginxErrTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
/** Syslog priority from facility and severity. */
const PRI = { kern: 0, user: 1, daemon: 3, auth: 4, syslog: 5, cron: 9, authpriv: 10, local0: 16, local3: 19, local7: 23 } as const;
const SEV = { crit: 2, err: 3, warning: 4, notice: 5, info: 6, debug: 7 } as const;
const pri = (facility: keyof typeof PRI, severity: keyof typeof SEV) => PRI[facility] * 8 + SEV[severity];
const rfc3164 = (p: number, ms: number, host: string, tag: string, msg: string) => `<${p}>${bsdTime(ms)} ${host} ${tag}: ${msg}`;
const rfc5424 = (p: number, time: string, host: string, app: string, procid: string, msgid: string, sd: string, msg: string) =>
  `<${p}>1 ${time} ${host} ${app} ${procid || '-'} ${msgid || '-'} ${sd || '-'} ${msg}`;
/** RFC 6587 octet counting, as rsyslog and syslog-ng frame RFC 5424 over TLS. */
const octets = (line: string) => `${Buffer.byteLength(line)} ${line}`;
/** One Logplex frame; Heroku's length counts the trailing newline. */
const logplexFrame = (line: string) => `${Buffer.byteLength(line) + 1} ${line}\n`;
/** Nanoseconds since the epoch, without losing precision. */
const ns = (ms: number) => `${Math.round(ms)}000000`;

// ------------------------------------------------------------------ scheduling (a min-heap of jobs in simulated time)

interface Job {
  at: number;
  run: (at: number) => void;
}
const queue: Job[] = [];
function schedule(at: number, run: (at: number) => void): void {
  queue.push({ at, run });
  for (let i = queue.length - 1; i > 0; ) {
    const parent = (i - 1) >> 1;
    if (queue[parent]!.at <= queue[i]!.at) break;
    [queue[parent], queue[i]] = [queue[i]!, queue[parent]!];
    i = parent;
  }
}
function takeNext(until: number): Job | undefined {
  const top = queue[0];
  if (!top || top.at > until) return undefined;
  const last = queue.pop()!;
  if (queue.length) {
    queue[0] = last;
    for (let i = 0; ; ) {
      const l = 2 * i + 1;
      let m = i;
      if (l < queue.length && queue[l]!.at < queue[m]!.at) m = l;
      if (l + 1 < queue.length && queue[l + 1]!.at < queue[m]!.at) m = l + 1;
      if (m === i) break;
      [queue[m], queue[i]] = [queue[i]!, queue[m]!];
      i = m;
    }
  }
  return top;
}
function runUntil(until: number): void {
  for (let job = takeNext(until); job; job = takeNext(until)) job.run(job.at);
}
/** A periodic job aligned to its period (as collectd and Telegraf align to their interval), plus an offset. */
function every(start: number, period: number, run: (at: number) => void, offset = 0): void {
  const tick = (at: number) => {
    run(at);
    schedule(at + period, tick);
  };
  schedule(Math.ceil(start / period) * period + offset, tick);
}
/** Random arrivals at a rate per minute that may change over time (checked again every 10 s while it is 0). */
function poisson(start: number, perMinute: (at: number) => number, run: (at: number) => void): void {
  const gap = (at: number) => {
    const rate = perMinute(at);
    return rate > 0 ? -Math.log(1 - rand()) * (MINUTE / rate) : 10 * SECOND;
  };
  const tick = (at: number) => {
    if (perMinute(at) > 0) run(at);
    schedule(at + gap(at), tick);
  };
  schedule(start + gap(start), tick);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ outbox: what each shipper has buffered

type Target =
  | 'syslog-udp'
  | 'syslog-tcp'
  | 'syslog-tls'
  | 'graphite-tcp'
  | 'graphite-udp'
  | 'hec'
  | 'hec-raw'
  | 'es'
  | 'influx'
  | 'heroku'
  | 'heroku-webhook'
  | 'vercel'
  | 'vercel-webhook'
  | 'netlify'
  | 'netlify-webhook'
  | 'cf-http'
  | 'cf-firewall'
  | 'cf-workers'
  | 'cf-dns';
interface Item {
  at: number;
  data: string;
  /** Items with different keys never share a request (HEC raw: the query string). */
  key: string;
  /** Records the item carries (lines, points, events). */
  n: number;
}
const outbox = new Map<Target, Item[]>();
function emit(target: Target, at: number, data: string, key = '', n = 1): void {
  let list = outbox.get(target);
  if (!list) outbox.set(target, (list = []));
  list.push({ at, data, key, n });
}
function takeDue(target: Target, until: number): Item[] {
  const list = outbox.get(target);
  if (!list?.length) return [];
  const due: Item[] = [];
  const rest: Item[] = [];
  for (const item of list) (item.at <= until ? due : rest).push(item);
  outbox.set(target, rest);
  return due.sort((a, b) => a.at - b.at);
}
/** Senders that run one after the other; lanes run in parallel, like independent agents. */
const LANES: Target[][] = [
  ['syslog-udp', 'syslog-tcp', 'syslog-tls'],
  ['graphite-tcp', 'graphite-udp'],
  ['hec', 'hec-raw'],
  ['es'],
  ['influx'],
  ['heroku', 'heroku-webhook'],
  ['vercel', 'vercel-webhook'],
  ['netlify', 'netlify-webhook'],
  ['cf-http', 'cf-firewall', 'cf-workers', 'cf-dns'],
];
const senders = {} as Record<Target, (items: Item[]) => Promise<void>>;
async function flushAll(until: number): Promise<void> {
  await Promise.all(
    LANES.map(async (lane) => {
      for (const target of lane) {
        const items = takeDue(target, until);
        if (items.length) await senders[target](items);
      }
    }),
  );
}

// ------------------------------------------------------------------ sending

interface TargetStats {
  requests: number;
  records: number;
  failed: number;
}
const sent = new Map<Target, TargetStats>();
function record(target: Target, records: number, ok: boolean, requests = 1): void {
  let s = sent.get(target);
  if (!s) sent.set(target, (s = { requests: 0, records: 0, failed: 0 }));
  s.requests += requests;
  if (ok) s.records += records;
  else s.failed += records;
}
const warned = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`  ${message}`);
}
const items$ = (items: Item[]) => items.reduce((n, i) => n + i.n, 0);

/** POSTs like a shipper does: retries 429/503 after Retry-After (a few times), then gives up on the batch. */
async function post(target: Target, url: string, body: string | Buffer, headers: Record<string, string>, expect: number, records: number): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${localUrl}${url}`, { method: 'POST', headers, body: typeof body === 'string' ? body : new Uint8Array(body) });
    } catch (err) {
      record(target, records, false);
      warnOnce(`${target}:network`, `${target}: ${errorMessage(err)}`);
      return null;
    }
    const text = await res.text();
    if ((res.status === 429 || res.status === 503) && attempt < 3) {
      await sleep(Math.min(5, Number(res.headers.get('retry-after')) || 1) * SECOND);
      continue;
    }
    const ok = res.status === expect;
    record(target, records, ok);
    if (!ok) {
      warnOnce(`${target}:${res.status}`, `${target}: HTTP ${res.status} ${text.slice(0, 300)}`);
      return null;
    }
    try {
      return text ? (JSON.parse(text) as unknown) : {};
    } catch {
      return {};
    }
  }
}

/** Drains answer with what they made of a delivery; partial rejects are worth a warning. */
function checkDrain(target: Target, result: unknown): void {
  const r = result as { rejected?: number; errors?: string[] } | null;
  if (!r?.rejected) return;
  const s = sent.get(target)!;
  s.records -= r.rejected;
  s.failed += r.rejected;
  warnOnce(`${target}:rejected`, `${target}: ${r.rejected} records rejected (${r.errors?.[0] ?? 'no reason given'})`);
}

async function sendDatagrams(target: Target, toPort: number, items: Item[], perDatagram = 1): Promise<void> {
  const datagrams: string[] = [];
  if (perDatagram === 1) datagrams.push(...items.map((i) => i.data));
  // collectd packs lines into datagrams of at most ~1.4 kB
  else
    for (let current = '', i = 0; i < items.length; i++) {
      const line = items[i]!.data;
      if (current && current.length + line.length > 1_400) {
        datagrams.push(current);
        current = '';
      }
      current += line;
      if (i === items.length - 1) datagrams.push(current);
    }
  try {
    // small bursts, so the loopback socket buffer never overflows during the backfill
    for (const burst of chunk(datagrams, 100)) {
      await udpSend(toPort, burst);
      await sleep(2);
    }
    record(target, items$(items), true, datagrams.length);
  } catch (err) {
    record(target, items$(items), false, datagrams.length);
    warnOnce(`${target}:send`, `${target}: ${errorMessage(err)}`);
  }
}

async function sendStream(target: Target, items: Item[], send: (chunks: string[]) => Promise<void>): Promise<void> {
  try {
    await send(chunk(items, 200).map((group) => group.map((i) => i.data).join('')));
    record(target, items$(items), true);
  } catch (err) {
    record(target, items$(items), false);
    warnOnce(`${target}:send`, `${target}: ${errorMessage(err)}`);
  }
}

const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');
/** HS256 JWT, as Netlify signs deploy notifications (X-Webhook-Signature). */
function jws(secret: string, payload: object): string {
  const signed = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(JSON.stringify(payload))}`;
  return `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`;
}

// ------------------------------------------------------------------ the story (times relative to the start)

function makeStory(now: number) {
  const ago = (min: number, sec = 0) => now - (min * 60 + sec) * SECOND;
  return {
    deploy141: ago(50, 47),
    netlifyBad: [ago(47, 20), ago(45, 41)] as const,
    brute: [ago(44, 10), ago(27, 35), ago(9, 20)],
    linkDown: ago(42, 10),
    linkUp: ago(41, 2),
    vercelBad: [ago(40, 3), ago(38, 40)] as const,
    dbPressure: ago(36),
    config142: ago(35, 12),
    netlifyOk: [ago(32, 8), ago(30, 15)] as const,
    oom: ago(30, 2),
    grace: { login: ago(29, 40), journal: ago(29, 20), psql: ago(29), logout: ago(27, 30) },
    switchLogin: ago(23, 10),
    switchConfig: ago(22, 33),
    deploy143: ago(21, 4),
    incident: ago(20, 30),
    vercelGood: [ago(16, 10), ago(14, 2)] as const,
    scale: ago(14, 40),
    rollback: ago(12, 40),
    recovered: ago(12),
    flood: [ago(8), ago(7)] as const,
  };
}
let S = makeStory(Date.now());

/** 0..1: how broken checkout is after shop-api v143 (payment calls pile up on the egress proxy). */
function incidentSev(at: number): number {
  if (at < S.deploy143 + 20 * SECOND) return 0;
  if (at < S.incident) return (at - S.deploy143 - 20 * SECOND) / (S.incident - S.deploy143 - 20 * SECOND);
  if (at < S.scale) return 1;
  if (at < S.rollback) return 0.7;
  if (at < S.recovered) return 0.7 * (1 - (at - S.rollback) / (S.recovered - S.rollback));
  return 0;
}
/** 0..1: load on db-1, building up until the OOM killer ends it. */
const dbSev = (at: number) => (at < S.dbPressure || at >= S.oom ? 0 : 0.3 + 0.7 * ((at - S.dbPressure) / (S.oom - S.dbPressure)));
/** PostgreSQL on db-1 is in crash recovery. */
const dbRecovering = (at: number) => at >= S.oom && at < S.oom + 6 * SECOND;
const flooding = (at: number) => at >= S.flood[0] && at < S.flood[1];
const linkDown = (at: number) => at >= S.linkDown && at < S.linkUp;

// ------------------------------------------------------------------ the world

const UAS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
];
const COUNTRIES = ['US', 'US', 'US', 'GB', 'DE', 'FR', 'NL', 'CA', 'AU', 'IN', 'BR', 'JP', 'SE', 'ES'];
/** Visitors (documentation address ranges only). */
const VISITORS = Array.from({ length: 240 }, (_, i) => ({
  ip: i < 120 ? `203.0.113.${i + 2}` : i < 200 ? `198.51.100.${i - 118}` : `192.0.2.${i - 198}`,
  country: pick(COUNTRIES),
  ua: pick(UAS),
}));
const OFFICE = ['10.0.0.12', '10.0.0.31', '10.0.0.44', '10.0.0.57'];
const PRODUCTS = ['trail-runner-2', 'merino-crew', 'rain-shell', 'canvas-tote', 'down-vest', 'wool-beanie', 'hiking-socks', 'daypack-22l'];

const sysTcp = (at: number, line: string) => emit('syslog-tcp', at, `${line}\n`);
const sysUdp = (at: number, line: string) => emit('syslog-udp', at, line);
const sysTls = (at: number, line: string) => emit('syslog-tls', at, octets(line));
const influx = (at: number, line: string) => emit('influx', at, `${line}\n`);
const graphite = (at: number, line: string, udp: boolean) => emit(udp ? 'graphite-udp' : 'graphite-tcp', at, `${line}\n`);
const hecEvent = (at: number, event: object) => emit('hec', at, JSON.stringify(event));

// ------------------------------------------------------------------ db-1: PostgreSQL over rsyslog (TCP, RFC 5424)

let pgSeq = 0;
const pgPid = () => int(20_000, 39_999);
const PG_CLIENTS = {
  checkout: 'user=checkout,db=shop,app=checkout-worker,client=10.0.2.11 ',
  billing: 'user=billing,db=billing,app=billing,client=10.0.2.21 ',
  grace: 'user=grace,db=shop,app=psql,client=10.0.1.5 ',
  none: 'user=,db=,app=,client= ',
};
const PG_PRI = { LOG: 134, WARNING: 133, ERROR: 132, FATAL: 131 } as const;
/** One log entry as PostgreSQL writes it to syslog: "[seq-line] prefix LEVEL:  message", DETAIL and STATEMENT as more lines. */
function pg(at: number, level: keyof typeof PG_PRI, msg: string, opts: { pid?: number; who?: keyof typeof PG_CLIENTS; detail?: string; statement?: string } = {}): void {
  const seq = ++pgSeq;
  const prefix = PG_CLIENTS[opts.who ?? 'none'];
  const lines = [`${level}:  ${msg}`];
  if (opts.detail) lines.push(`DETAIL:  ${opts.detail}`);
  if (opts.statement) lines.push(`STATEMENT:  ${opts.statement}`);
  lines.forEach((line, i) => sysTcp(at, rfc5424(PG_PRI[level], isoLocal(at), 'db-1', 'postgres', String(opts.pid ?? 2207), '-', '-', `[${seq}-${i + 1}] ${prefix}${line}`)));
}
const SLOW_SQL = [
  ['checkout', 'SELECT o.id, o.total_cents, i.sku, i.qty FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.customer_id = $1 ORDER BY o.created_at DESC LIMIT 50'],
  ['checkout', 'UPDATE inventory SET reserved = reserved + $1 WHERE sku = $2 AND available - reserved >= $1'],
  ['billing', "SELECT * FROM invoices WHERE status = 'open' AND due_at < now() ORDER BY due_at"],
  ['billing', 'INSERT INTO invoice_lines (invoice_id, sku, qty, amount_cents) SELECT $1, sku, qty, amount_cents FROM order_items WHERE order_id = $2'],
] as const;
const pgTime = (ms: number) => `${iso(ms).replace('T', ' ').slice(0, 19)} UTC`;

function postgres(start: number): void {
  poisson(start, (at) => 0.5 + 9 * dbSev(at), (at) => {
    const [who, sql] = pick(SLOW_SQL);
    pg(at, 'LOG', `duration: ${(500 + skew(300 + 4_000 * dbSev(at), 0.5)).toFixed(3)} ms  execute <unnamed>: ${sql}`, { pid: pgPid(), who });
  });
  poisson(start, (at) => 5 * Math.max(0, dbSev(at) - 0.4), (at) => {
    const pid = pgPid();
    pg(at, 'LOG', `process ${pid} still waiting for ShareLock on transaction ${int(8_100_000, 8_199_999)} after ${(1_000 + rand()).toFixed(3)} ms`, {
      pid,
      who: 'checkout',
      detail: `Process holding the lock: ${pgPid()}. Wait queue: ${pid}.`,
      statement: SLOW_SQL[1][1],
    });
  });
  poisson(start, (at) => 4 * Math.max(0, dbSev(at) - 0.6), (at) =>
    pg(at, 'ERROR', 'canceling statement due to statement timeout', { pid: pgPid(), who: 'billing', statement: SLOW_SQL[2][1] }),
  );
  every(
    start,
    5 * MINUTE,
    (at) => {
      if (Math.abs(at - S.oom) < 5 * MINUTE) return;
      const write = between(268.5, 269.9);
      const buffers = int(900, 4_000) + Math.round(dbSev(at) * 9_000);
      pg(at, 'LOG', 'checkpoint starting: time', { pid: 2209 });
      pg(at + write * SECOND, 'LOG',
        `checkpoint complete: wrote ${buffers} buffers (${((buffers / 16_384) * 100).toFixed(1)}%); 0 WAL file(s) added, 0 removed, ${int(1, 4)} recycled; write=${write.toFixed(3)} s, sync=0.0${int(10, 99)} s, total=${(write + 0.06).toFixed(3)} s; sync files=${int(40, 90)}, longest=0.00${int(2, 9)} s, average=0.001 s; distance=${int(12_000, 60_000)} kB, estimate=${int(20_000, 60_000)} kB`,
        { pid: 2209 },
      );
    },
    17 * SECOND,
  );
  schedule(S.oom, (at) => {
    const victim = 23_817;
    const kernel = (dt: number, msg: string) => sysTcp(at + dt, rfc5424(pri('kern', 'err'), isoLocal(at + dt), 'db-1', 'kernel', '-', '-', '-', msg));
    kernel(-180, 'postgres invoked oom-killer: gfp_mask=0x140cca(GFP_HIGHUSER_MOVABLE|__GFP_COMP), order=0, oom_score_adj=0');
    kernel(-20, 'oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=/,mems_allowed=0,global_oom,task_memcg=/system.slice/system-postgresql.slice/postgresql@16-main.service,task=postgres,pid=23817,uid=113');
    kernel(0, `Out of memory: Killed process ${victim} (postgres) total-vm:8650148kB, anon-rss:6234112kB, file-rss:2048kB, shmem-rss:1048576kB, UID:113 pgtables:13104kB oom_score_adj:0`);
    pg(at + 40, 'LOG', `server process (PID ${victim}) was terminated by signal 9: Killed`, { detail: `Failed process was running: ${SLOW_SQL[0][1]}` });
    pg(at + 60, 'LOG', 'terminating any other active server processes');
    pg(at + 900, 'LOG', 'all server processes terminated; reinitializing');
    pg(at + 1_000, 'LOG', `database system was interrupted; last known up at ${pgTime(at - 4 * MINUTE)}`, { pid: 31_002 });
    pg(at + 1_100, 'LOG', 'database system was not properly shut down; automatic recovery in progress', { pid: 31_002 });
    pg(at + 1_150, 'LOG', 'redo starts at 3/9A0012F8', { pid: 31_002 });
    for (let i = 0; i < 6; i++) pg(at + 1_300 + i * 700, 'FATAL', 'the database system is in recovery mode', { pid: pgPid(), who: i % 2 ? 'billing' : 'checkout' });
    pg(at + 2_450, 'LOG', 'redo done at 3/9B7D2A10 system usage: CPU: user: 0.41 s, system: 0.19 s, elapsed: 1.30 s', { pid: 31_002 });
    pg(at + 2_500, 'LOG', 'checkpoint starting: end-of-recovery immediate wait', { pid: 31_003 });
    pg(at + 5_600, 'LOG', 'checkpoint complete: wrote 18734 buffers (11.4%); 0 WAL file(s) added, 0 removed, 0 recycled; write=2.871 s, sync=0.112 s, total=3.093 s; sync files=212, longest=0.009 s, average=0.001 s; distance=24713 kB, estimate=24713 kB', { pid: 31_003 });
    pg(at + 5_700, 'LOG', 'database system is ready to accept connections');
  });
  schedule(S.grace.psql, (at) => {
    pg(at, 'LOG', 'connection received: host=10.0.1.5 port=51722', { pid: 31_377 });
    pg(at + 20, 'LOG', 'connection authorized: user=grace database=shop application_name=psql SSL enabled (protocol=TLSv1.3, cipher=TLS_AES_256_GCM_SHA384, bits=256)', { pid: 31_377, who: 'grace' });
    pg(at + 41 * SECOND, 'LOG', 'duration: 2210.402 ms  statement: SELECT pid, state, wait_event_type, now() - query_start AS runtime, left(query, 80) FROM pg_stat_activity ORDER BY runtime DESC NULLS LAST;', { pid: 31_377, who: 'grace' });
    pg(at + 75 * SECOND, 'LOG', 'disconnection: session time: 0:01:15.204 user=grace database=shop host=10.0.1.5 port=51722', { pid: 31_377, who: 'grace' });
  });
}

// ------------------------------------------------------------------ bastion and app-1: sshd, fail2ban, sudo, cron (rsyslog, TCP)

function bastion(start: number): void {
  const sshd = (at: number, pid: number, msg: string, host = 'bastion') => sysTcp(at, rfc5424(pri('auth', 'info'), isoLocal(at), host, 'sshd', String(pid), '-', '-', msg));
  const authpriv = (at: number, app: string, pid: number | null, msg: string, host = 'bastion') =>
    sysTcp(at, rfc5424(pri('authpriv', app === 'sudo' ? 'notice' : 'info'), isoLocal(at), host, app, pid === null ? '-' : String(pid), '-', '-', msg));
  const fail2ban = (at: number, msg: string) => sysTcp(at, rfc5424(pri('daemon', 'notice'), isoLocal(at), 'bastion', 'fail2ban.actions', '1093', '-', '-', `NOTICE  ${msg}`));

  const USERS = ['admin', 'root', 'ubuntu', 'test', 'oracle', 'postgres', 'git', 'user', 'ftpuser', 'deploy', 'support'];
  S.brute.forEach((waveStart, wave) => {
    const attackers = Array.from({ length: 6 }, (_, i) => `198.51.100.${200 + wave * 10 + i}`);
    attackers.forEach((ip, k) => {
      // fail2ban bans after 5 failures (maxretry = 5) and lifts the ban after 10 minutes
      let at = waveStart + k * skew(9 * SECOND, 0.4);
      for (let i = 0; i < 5; i++) {
        at += skew(2_400, 0.4);
        const user = pick(USERS);
        const pid = int(40_000, 60_000);
        const sport = int(32_768, 60_999);
        const known = user === 'root' || user === 'deploy' || user === 'postgres';
        schedule(at, (t) => {
          if (!known) sshd(t, pid, `Invalid user ${user} from ${ip} port ${sport}`);
          sshd(t + 1_800, pid, `Failed password for ${known ? '' : 'invalid user '}${user} from ${ip} port ${sport} ssh2`);
          sshd(t + 2_000, pid, `Connection closed by ${known ? 'authenticating user' : 'invalid user'} ${user} ${ip} port ${sport} [preauth]`);
        });
      }
      schedule(at + 2_600, (t) => fail2ban(t, `[sshd] Ban ${ip}`));
      schedule(at + 10 * MINUTE, (t) => fail2ban(t, `[sshd] Unban ${ip}`));
    });
  });
  // CI deploys through the bastion now and then
  poisson(start, () => 0.12, (at) => {
    const pid = int(40_000, 60_000);
    sshd(at, pid, `Accepted publickey for deploy from 10.0.3.7 port ${int(32_768, 60_999)} ssh2: ED25519 SHA256:7Q0xT1vKc4mM2bq9pN8yWfZ3aGd6LrH5sJeUiOk1Vw0`);
    authpriv(at + 30, 'sshd', pid, 'pam_unix(sshd:session): session opened for user deploy(uid=1002) by (uid=0)');
    authpriv(at + skew(20 * SECOND), 'sshd', pid, 'pam_unix(sshd:session): session closed for user deploy');
  });
  // Grace investigates the database: bastion → db-1 (kernel log) → psql from bastion
  const g = S.grace;
  schedule(g.login, (at) => {
    sshd(at, 51_330, 'Accepted publickey for grace from 10.0.0.12 port 52144 ssh2: ED25519 SHA256:Hp1c5Jm1Q2CAf0g1hKx3tV7mZr2vXyq0sLwG7eN8bUo');
    authpriv(at + 25, 'sshd', 51_330, 'pam_unix(sshd:session): session opened for user grace(uid=1001) by (uid=0)');
  });
  schedule(g.journal, (at) => {
    sshd(at, 8_841, 'Accepted publickey for grace from 10.0.1.5 port 40118 ssh2: ED25519 SHA256:Hp1c5Jm1Q2CAf0g1hKx3tV7mZr2vXyq0sLwG7eN8bUo', 'db-1');
    authpriv(at + 9 * SECOND, 'sudo', null, 'grace : TTY=pts/1 ; PWD=/home/grace ; USER=root ; COMMAND=/usr/bin/journalctl -k --since -10min', 'db-1');
    authpriv(at + 9 * SECOND + 5, 'sudo', null, 'pam_unix(sudo:session): session opened for user root(uid=0) by grace(uid=1001)', 'db-1');
    authpriv(at + 14 * SECOND, 'sshd', 8_841, 'pam_unix(sshd:session): session closed for user grace', 'db-1');
  });
  schedule(g.logout, (at) => {
    authpriv(at, 'sshd', 51_330, 'pam_unix(sshd:session): session closed for user grace');
    sshd(at + 3, 51_330, 'Disconnected from user grace 10.0.0.12 port 52144');
  });
  // cron on app-1, through rsyslog's RSYSLOG_ForwardFormat (BSD layout with an RFC 3339 time)
  every(start, 10 * MINUTE, (at) => {
    sysTcp(at, `<${pri('cron', 'info')}>${isoLocal(at)} app-1 CRON[${int(10_000, 30_000)}]: (root) CMD (/usr/local/bin/export-orders --since 10m)`);
  }, 1 * SECOND);
}

// ------------------------------------------------------------------ edge-1 nginx and core-sw-1 (UDP), billing on web-1/web-2 (TLS)

const billingCounts = { issued: 0, failed: 0, paid: 0 };

function edgeAndBilling(start: number): void {
  const BILLING_PATHS = ['/invoices', '/invoices/INV-2026-{n}', '/customers/cus_{id}', '/reports/mrr', '/api/invoices?status=open'];
  poisson(start, () => 8, (at) => {
    const sev = dbSev(at);
    const timedOut = chance(sev * 0.45);
    const p = pick(BILLING_PATHS).replace('{n}', String(int(1_000, 9_999))).replace('{id}', lowerId(14));
    const dur = timedOut ? 60 : skew(0.05 + sev * 2.5, 0.5);
    const end = at + dur * SECOND;
    const status = timedOut ? 504 : weighted([[200, 95], [304, 4], [404, 1]] as const);
    const ip = pick(OFFICE);
    sysUdp(end, rfc3164(pri('local7', 'info'), end, 'edge-1', 'nginx', `${ip} - - [${nginxTime(end)}] "GET ${p} HTTP/2.0" ${status} ${status === 200 ? int(800, 24_000) : 0} "https://billing.acme.example/" "${pick(UAS)}" ${dur.toFixed(3)}`));
    if (timedOut)
      sysUdp(end, rfc3164(pri('local7', 'err'), end, 'edge-1', 'nginx',
        `${nginxErrTime(end)} [error] 1313#1313: *${int(100_000, 999_999)} upstream timed out (110: Connection timed out) while reading response header from upstream, client: ${ip}, server: billing.acme.example, request: "GET ${p} HTTP/2.0", upstream: "http://10.0.2.2${int(1, 2)}:3000${p}", host: "billing.acme.example"`));
  });

  let ciscoSeq = 48_211;
  const cisco = (at: number, sev: number, msg: string) => sysUdp(at, `<${PRI.local7 * 8 + sev}>${++ciscoSeq}: core-sw-1: ${ciscoTime(at)}: ${msg}`);
  const UPLINK = 'TenGigabitEthernet1/1/1';
  schedule(S.linkDown, (at) => {
    cisco(at, 3, `%LINK-3-UPDOWN: Interface ${UPLINK}, changed state to down`);
    cisco(at + 1_000, 5, `%LINEPROTO-5-UPDOWN: Line protocol on Interface ${UPLINK}, changed state to down`);
    cisco(at + 1_050, 5, `%OSPF-5-ADJCHG: Process 1, Nbr 10.255.0.2 on ${UPLINK} from FULL to DOWN, Neighbor Down: Interface down or detached`);
    cisco(at + 21_000, 3, `%LINK-3-UPDOWN: Interface ${UPLINK}, changed state to up`);
    cisco(at + 24_500, 3, `%LINK-3-UPDOWN: Interface ${UPLINK}, changed state to down`);
  });
  schedule(S.linkUp, (at) => {
    cisco(at, 3, `%LINK-3-UPDOWN: Interface ${UPLINK}, changed state to up`);
    cisco(at + 1_000, 5, `%LINEPROTO-5-UPDOWN: Line protocol on Interface ${UPLINK}, changed state to up`);
    cisco(at + 9_400, 5, `%OSPF-5-ADJCHG: Process 1, Nbr 10.255.0.2 on ${UPLINK} from LOADING to FULL, Loading Done`);
  });
  schedule(S.switchLogin, (at) => {
    const d = new Date(at);
    cisco(at, 5, `%SEC_LOGIN-5-LOGIN_SUCCESS: Login Success [user: netops] [Source: 10.0.0.12] [localport: 22] at ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC ${d.toUTCString().slice(0, 3)} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${d.getUTCFullYear()}`);
  });
  schedule(S.switchConfig, (at) => {
    cisco(at, 5, '%SYS-5-CONFIG_I: Configured from console by netops on vty0 (10.0.0.12)');
    cisco(at + 12_000, 6, '%SYS-6-LOGOUT: User netops has exited tty session 2(10.0.0.12)');
  });
  poisson(start, () => 0.05, (at) => cisco(at, 4, `%SW_MATM-4-MACFLAP_NOTIF: Host 0050.56a3.${hex(1)}${hex(1)}.${hex(2)} in vlan 20 is flapping between port Gi1/0/12 and port Gi1/0/14`));

  const sd = '[opsvorn env="production" service="billing" tags="team:billing"]';
  const billing = (at: number, level: 'info' | 'warning' | 'err', msgid: string, body: Record<string, unknown>) => {
    const host = chance(0.5) ? 'web-1' : 'web-2';
    sysTls(at, rfc5424(pri('local0', level), iso(at), host, 'billing', host === 'web-1' ? '4121' : '4388', msgid, sd, JSON.stringify({ level: level === 'err' ? 'error' : level, ...body })));
  };
  poisson(start, (at) => 2 - 1.5 * dbSev(at), (at) => {
    billingCounts.issued++;
    billing(at, 'info', 'invoice', { msg: 'invoice issued', invoice: `INV-2026-${int(1_000, 9_999)}`, customer: `cus_${lowerId(14)}`, amount_cents: int(1_900, 49_900), currency: 'USD', duration_ms: Math.round(skew(80)) });
  });
  poisson(start, () => 1, (at) => {
    billingCounts.paid++;
    billing(at, 'info', 'payment', { msg: 'invoice paid', invoice: `INV-2026-${int(1_000, 9_999)}`, method: pick(['card', 'card', 'sepa_debit', 'ach']) });
  });
  poisson(start, (at) => 3 * dbSev(at), (at) => {
    billingCounts.failed++;
    billing(at, dbSev(at) > 0.6 ? 'err' : 'warning', 'invoice', {
      msg: dbSev(at) > 0.6 ? 'could not issue invoice' : 'invoice run is slow',
      error: dbSev(at) > 0.6 ? 'canceling statement due to statement timeout' : undefined,
      duration_ms: Math.round(skew(4_000 + 20_000 * dbSev(at))),
    });
  });
}

// ------------------------------------------------------------------ metrics: Telegraf (InfluxDB), collectd and statsd (Graphite), HEC metrics

function metrics(start: number): void {
  const pgCounters = { xact_commit: 81_234_567, xact_rollback: 41_230, blks_hit: 9_812_345_678, blks_read: 12_345_678, deadlocks: 3, temp_bytes: 4_123_456_789 };
  let inOctets = 912_345_678_901;
  let outOctets = 512_345_678_901;
  let pgReset = false;
  every(start, BIN, (at) => {
    const t = ns(at);
    const sev = dbSev(at);
    for (const host of ['db-1', 'app-1', 'bastion'] as const) {
      const busy = host === 'db-1' ? 22 + 70 * sev : host === 'app-1' ? 18 + 35 * incidentSev(at) : 3;
      const user = clamp(skew(busy, 0.12), 0.3, 97);
      const system = clamp(user * between(0.15, 0.3), 0.1, 25);
      const iowait = host === 'db-1' ? clamp(skew(1 + 20 * sev, 0.3), 0, 50) : between(0, 0.4);
      const idle = clamp(100 - user - system - iowait, 0, 100);
      influx(at, `cpu,cpu=cpu-total,host=${host} usage_user=${fixed(user)},usage_system=${fixed(system)},usage_iowait=${fixed(iowait)},usage_idle=${fixed(idle)} ${t}`);
      const total = host === 'db-1' ? 16 * 2 ** 30 : 8 * 2 ** 30;
      const usedPct = host === 'db-1' ? (dbRecovering(at) ? 31 : clamp(skew(58 + 41 * sev, 0.02), 0, 99.6)) : clamp(skew(host === 'app-1' ? 46 + 20 * incidentSev(at) : 22, 0.03), 0, 99);
      influx(at, `mem,host=${host} used_percent=${fixed(usedPct)},available=${Math.round(total * (1 - usedPct / 100))}i,total=${total}i ${t}`);
      const load = (busy / 100) * 8 * between(0.9, 1.1);
      influx(at, `system,host=${host} load1=${fixed(load)},load5=${fixed(load * 0.9)},load15=${fixed(load * 0.8)},n_cpus=8i ${t}`);
      if (host !== 'bastion')
        influx(at, `disk,device=nvme0n1p1,fstype=ext4,host=${host},mode=rw,path=${host === 'db-1' ? '/var/lib/postgresql' : '/'} used_percent=${fixed(host === 'db-1' ? 71.2 + (at - start) / HISTORY : 38.5)},free=${Math.round(between(1.2, 1.3) * 2 ** 37)}i ${t}`);
    }
    // pg_stat_database: counters are discarded by crash recovery
    if (at >= S.oom && !pgReset) {
      pgReset = true;
      for (const k of Object.keys(pgCounters) as Array<keyof typeof pgCounters>) pgCounters[k] = 0;
    }
    if (!dbRecovering(at)) {
      pgCounters.xact_commit += Math.round(skew(1_900 - 900 * sev, 0.1));
      pgCounters.xact_rollback += Math.round(skew(3 + 60 * sev, 0.3));
      pgCounters.blks_hit += Math.round(skew(400_000, 0.1));
      pgCounters.blks_read += Math.round(skew(900 + 40_000 * sev, 0.2));
      pgCounters.temp_bytes += Math.round(skew(1 + 400 * sev, 0.5)) * 8_192;
      if (sev > 0.8 && chance(0.05)) pgCounters.deadlocks++;
      const backends = Math.round(clamp(skew(18 + 160 * sev, 0.1), 3, 200));
      influx(at, `postgresql,db=shop,host=db-1,server=dbname\\=shop\\ host\\=localhost numbackends=${backends}i,${Object.entries(pgCounters).map(([k, v]) => `${k}=${v}i`).join(',')} ${t}`);
    }
    // the core switch's uplink, polled over SNMP
    const up = !linkDown(at);
    if (up) {
      inOctets += Math.round(skew(260_000_000, 0.1));
      outOctets += Math.round(skew(190_000_000, 0.1));
    }
    influx(at, `interface,agent_host=10.0.0.1,hostname=core-sw-1,ifDescr=TenGigabitEthernet1/1/1 ifOperStatus=${up ? 1 : 2}i,ifHCInOctets=${inOctets}i,ifHCOutOctets=${outOctets}i ${t}`);
  });

  // collectd on web-1 (TCP) and web-2 (UDP), matched by the template servers.* .host.measurement.field*
  every(start, BIN, (at) => {
    const ts = Math.floor(at / SECOND);
    const sev = dbSev(at);
    for (const host of ['web-1', 'web-2'] as const) {
      const udp = host === 'web-2';
      const busy = Math.round(clamp(skew(3 + 13 * sev, 0.3), 0, 16));
      for (const [name, value] of [
        ['cpu.user', fixed(skew(14 + 25 * sev, 0.15))],
        ['cpu.system', fixed(skew(3, 0.2))],
        ['memory.used_percent', fixed(clamp(skew(52, 0.04), 0, 100))],
        ['load.shortterm', fixed(skew(0.8 + 3 * sev, 0.2))],
        ['puma.busy_threads', busy],
        ['puma.backlog', busy < 16 ? 0 : Math.round(skew(5 + 60 * sev, 0.4))],
      ] as const)
        graphite(at, `servers.${host}.${name} ${value} ${ts}`, udp);
    }
  }, 2 * SECOND);
  // statsd flushes the billing counters as Graphite tagged series every 10 s
  every(start, BIN, (at) => {
    const ts = Math.floor(at / SECOND);
    for (const [name, value] of Object.entries(billingCounts)) graphite(at, `billing.invoices.${name};env=production;region=eu-west-1 ${value} ${ts}`, false);
    billingCounts.issued = billingCounts.failed = billingCounts.paid = 0;
    graphite(at, `billing.queue.depth;queue=emails;env=production ${Math.round(skew(4 + 120 * dbSev(at), 0.3))} ${ts}`, false);
  }, 5 * SECOND);

  // the egress proxy's exporter posts HEC metric events
  every(start, BIN, (at) => {
    const inc = incidentSev(at);
    hecEvent(at, {
      time: fixed(at / SECOND, 3),
      host: 'gw-1',
      source: 'egress-exporter',
      sourcetype: 'egress:metrics',
      event: 'metric',
      fields: {
        region: 'eu-west-1',
        'metric_name:egress.connections.active': Math.round(skew(12 + 180 * inc, 0.12)),
        'metric_name:egress.upstream.latency_ms': fixed(skew(180 + 6_500 * inc, 0.15), 1),
        'metric_name:egress.pool.saturation': fixed(clamp(skew(0.08 + 0.9 * inc, 0.1), 0, 1), 3),
      },
    });
  }, 3 * SECOND);
}

// ------------------------------------------------------------------ Heroku: shop-api (Logplex drain, platform metrics, releases, app webhooks)

const HEROKU_APP_ID = uuid();
const HEROKU_HOOK_ID = uuid();
const dynoIds = new Map<string, string>();
const dynoId = (dyno: string) => dynoIds.get(dyno) ?? (dynoIds.set(dyno, `heroku.${int(100_000_000, 299_999_999)}.${uuid()}`), dynoIds.get(dyno)!);
const webDynos = (at: number) => (at >= S.scale + 40 * SECOND ? ['web.1', 'web.2', 'web.3', 'web.4'] : ['web.1', 'web.2']);
const herokuLine = (at: number, p: number, app: 'heroku' | 'app', proc: string, msg: string) =>
  emit('heroku', at, logplexFrame(`<${p}>1 ${isoMicros(at)} host ${app} ${proc} - ${msg}`));
const herokuApp = (at: number, dyno: string, body: Record<string, unknown>) => herokuLine(at, 190, 'app', dyno, JSON.stringify(body));
/** A router line, written when the request ends. */
function router(end: number, o: { method: string; path: string; fwd: string; dyno: string; service: number; status: number; bytes: number; error?: readonly [string, string] }): void {
  const head = o.error ? `at=error code=${o.error[0]} desc="${o.error[1]}"` : 'at=info';
  herokuLine(end, 158, 'heroku', 'router',
    `${head} method=${o.method} path="${o.path}" host=shop-api.herokuapp.com request_id=${uuid()} fwd="${o.fwd}" dyno=${o.dyno} connect=${int(0, 1)}ms service=${Math.round(o.service)}ms status=${o.status} bytes=${o.bytes} protocol=https`);
}
function herokuWebhook(at: number, resource: 'release' | 'build', user: string, data: Record<string, unknown>): void {
  emit('heroku-webhook', at, JSON.stringify({
    id: uuid(),
    action: 'update',
    actor: { email: user, id: uuid() },
    created_at: iso(at - 2 * SECOND),
    data: { id: uuid(), app: { id: HEROKU_APP_ID, name: 'shop-api' }, user: { email: user, id: uuid() }, created_at: iso(at - 30 * SECOND), updated_at: iso(at), ...data },
    previous_data: {},
    published_at: iso(at + 300),
    resource,
    sequence: null,
    updated_at: iso(at),
    version: 'application/vnd.heroku+json; version=3',
    webhook_metadata: { attempt: { id: uuid() }, delivery: { id: uuid() }, event: { id: uuid(), include: `api:${resource}` }, webhook: { id: HEROKU_HOOK_ID } },
  }));
}
function herokuRelease(at: number, version: number, user: string, change: { deploy?: readonly [string, string]; config?: string; rollback?: number }): void {
  let t = at;
  let description = '';
  if (change.deploy) {
    const [sha, message] = change.deploy;
    herokuLine(t, 45, 'app', 'api', `Build started by user ${user}`);
    t += skew(48 * SECOND, 0.1);
    herokuLine(t, 45, 'app', 'api', `Build succeeded`);
    herokuWebhook(t + 400, 'build', user, { status: 'succeeded', source_blob: { version: `${sha}${hex(17)}`, version_description: message }, stack: 'heroku-24' });
    herokuLine(t + 900, 45, 'app', 'api', `Deploy ${sha} by user ${user}`);
    description = `Deploy ${sha}`;
  } else if (change.config) {
    herokuLine(t, 45, 'app', 'api', `Set ${change.config} config vars by user ${user}`);
    description = `Set ${change.config} config vars`;
  } else if (change.rollback) {
    herokuLine(t, 45, 'app', 'api', `Rollback to v${change.rollback} by user ${user}`);
    description = `Rollback to v${change.rollback}`;
  }
  herokuLine(t + 1_000, 45, 'app', 'api', `Release v${version} created by user ${user}`);
  herokuWebhook(t + 1_600, 'release', user, { version, status: 'succeeded', description, current: true });
  for (const dyno of [...webDynos(t), 'worker.1']) {
    const r = t + 2_000 + int(0, 900);
    herokuLine(r, 45, 'heroku', dyno, 'Restarting');
    herokuLine(r + 10, 45, 'heroku', dyno, 'State changed from up to starting');
    herokuLine(r + 900, 45, 'heroku', dyno, 'Stopping all processes with SIGTERM');
    herokuLine(r + 1_400, 45, 'heroku', dyno, 'Process exited with status 143');
    herokuLine(r + 4_100, 45, 'heroku', dyno, `Starting process with command \`${dyno.startsWith('web') ? 'npm start' : 'node dist/worker.js'}\``);
    herokuLine(r + 6_800, 45, 'heroku', dyno, 'State changed from starting to up');
  }
}

function herokuPlatform(start: number): void {
  every(start, 20 * SECOND, (at) => {
    const sev = incidentSev(at);
    for (const dyno of [...webDynos(at), 'worker.1']) {
      const t = at + int(0, 1_500);
      const rss = (dyno === 'web.2' ? 280 + 260 * sev * (at >= S.scale ? 0.75 : 1) : dyno === 'worker.1' ? 190 : 250 + 70 * sev) * between(0.98, 1.02);
      const total = rss + between(8, 14);
      herokuLine(t, 45, 'heroku', dyno,
        `source=${dyno} dyno=${dynoId(dyno)} sample#memory_total=${total.toFixed(2)}MB sample#memory_rss=${rss.toFixed(2)}MB sample#memory_cache=${between(6, 14).toFixed(2)}MB sample#memory_swap=0.00MB sample#memory_pgpgin=${int(1_000_000, 1_500_000)}pages sample#memory_pgpgout=${int(900_000, 1_400_000)}pages sample#memory_quota=512.00MB`);
      const load = skew(0.15 + (dyno.startsWith('web') ? 1.4 * sev : 0), 0.2);
      herokuLine(t + 4, 45, 'heroku', dyno, `source=${dyno} dyno=${dynoId(dyno)} sample#load_avg_1m=${load.toFixed(2)} sample#load_avg_5m=${(load * 0.9).toFixed(2)} sample#load_avg_15m=${(load * 0.8).toFixed(2)}`);
      if (total > 512) herokuLine(t + 30, 45, 'heroku', dyno, 'Error R14 (Memory quota exceeded)');
    }
  });
  let pgTx = 48_812_331;
  let dbSize = 4_318_120_943;
  every(start, MINUTE, (at) => {
    const sev = incidentSev(at);
    pgTx += int(1_500, 2_500);
    dbSize += int(50_000, 150_000);
    const load = skew(0.12 + 0.6 * sev, 0.2);
    herokuLine(at, 134, 'app', 'heroku-postgres',
      `source=DATABASE addon=postgresql-curved-12345 sample#current_transaction=${pgTx} sample#db_size=${dbSize}bytes sample#tables=42 sample#active-connections=${Math.round(skew(9 + 30 * sev, 0.2))} sample#waiting-connections=${sev > 0.5 ? int(1, 6) : 0} sample#index-cache-hit-rate=0.99977 sample#table-cache-hit-rate=0.99903 sample#load-avg-1m=${load.toFixed(2)} sample#load-avg-5m=${(load * 0.9).toFixed(2)} sample#load-avg-15m=${(load * 0.8).toFixed(2)} sample#read-iops=${skew(1.2).toFixed(2)} sample#write-iops=${skew(4.5).toFixed(2)} sample#tmp-disk-used=543600640 sample#tmp-disk-available=72435191808 sample#memory-total=3944356kB sample#memory-free=${int(140_000, 160_000)}kB sample#memory-cached=3311020kB sample#memory-postgres=${int(30_000, 36_000)}kB sample#wal-percentage-used=0.06`);
    // Opsvorn's own uptime check
    router(at + 15 * SECOND, { method: 'GET', path: '/healthz', fwd: '192.0.2.10', dyno: pick(webDynos(at)), service: int(1, 4), status: 200, bytes: 17 });
    // l2met metrics from the app
    for (const dyno of webDynos(at))
      herokuLine(at + 31 * SECOND, 190, 'app', dyno, `source=${dyno} sample#db.pool.in_use=${int(2, 5 + Math.round(10 * sev))} sample#node.event_loop.lag=${skew(4 + 60 * sev).toFixed(1)}ms`);
  }, 7 * SECOND);

  schedule(S.deploy141, (at) => herokuRelease(at, 141, 'ada@acme.example', { deploy: ['3f9c2ab', 'Show delivery estimates on the product page'] }));
  schedule(S.config142, (at) => herokuRelease(at, 142, 'ada@acme.example', { config: 'PAYMENT_TIMEOUT_MS' }));
  schedule(S.deploy143, (at) => herokuRelease(at, 143, 'lin@acme.example', { deploy: ['8e1d4c7', 'Authorize payments before creating the order'] }));
  schedule(S.scale, (at) => {
    herokuLine(at, 45, 'app', 'api', 'Scaled to web@4:Standard-1X worker@1:Standard-1X by user lin@acme.example');
    for (const dyno of ['web.3', 'web.4']) {
      herokuLine(at + 2_000, 45, 'heroku', dyno, `Starting process with command \`npm start\``);
      herokuLine(at + 7_500, 45, 'heroku', dyno, 'State changed from starting to up');
    }
  });
  schedule(S.rollback, (at) => herokuRelease(at, 144, 'lin@acme.example', { rollback: 142 }));
}

// ------------------------------------------------------------------ Vercel: storefront (log drain records)

const VERCEL_PROJECT = `prj_${token62(28)}`;
const VERCEL_TEAM = `team_${token62(24)}`;
const vercelDeployments = {
  live: { id: `dpl_${token62(28)}`, host: `storefront-${lowerId(9)}-acme.vercel.app`, sha: '5d0c9e1' },
  bad: { id: `dpl_${token62(28)}`, host: `storefront-${lowerId(9)}-acme.vercel.app`, sha: '71ab3f2' },
  good: { id: `dpl_${token62(28)}`, host: `storefront-${lowerId(9)}-acme.vercel.app`, sha: 'c4e88d0' },
};
const vercelLive = (at: number) => (at >= S.vercelGood[1] + 3 * SECOND ? vercelDeployments.good : vercelDeployments.live);
const vercelLogId = (at: number) => `${Math.round(at)}${Array.from({ length: 15 }, () => int(0, 9)).join('')}`;
function vercelRecord(at: number, record: Record<string, unknown>): void {
  emit('vercel', at, JSON.stringify({ id: vercelLogId(at), projectId: VERCEL_PROJECT, projectName: 'storefront', timestamp: Math.round(at), ...record }));
}
type Visitor = (typeof VISITORS)[number];
interface VercelRequest {
  method: string;
  path: string;
  status: number;
  ms: number;
  source: 'static' | 'lambda' | 'edge';
  pathType: string;
  bytes: number;
  entrypoint?: string;
  cache?: string;
  logs?: ReadonlyArray<readonly ['info' | 'warning' | 'error', string]>;
  /** A stale page refreshed in the background (proxy.statusCode -1). */
  background?: boolean;
}
function vercelRequest(at: number, v: Visitor, o: VercelRequest): void {
  const end = at + o.ms;
  const dep = vercelLive(at);
  const requestId = `fra1::iad1::${lowerId(5)}-${Math.round(at)}-${hex(6)}`;
  const base = {
    deploymentId: dep.id,
    environment: 'production',
    branch: 'main',
    host: dep.host,
    entrypoint: o.entrypoint,
    requestId,
    statusCode: o.status,
    path: o.path.split('?')[0],
    executionRegion: o.source === 'lambda' ? 'iad1' : 'fra1',
    traceId: hex(16),
    spanId: hex(8),
    proxy: {
      region: 'fra1',
      scheme: 'https',
      clientIp: v.ip,
      userAgent: [v.ua],
      timestamp: Math.round(at),
      method: o.method,
      host: 'shop.acme.example',
      path: o.path,
      referer: 'https://shop.acme.example/',
      statusCode: o.background ? -1 : o.status,
      responseByteSize: o.bytes,
      vercelCache: o.cache ?? 'MISS',
      pathType: o.pathType,
      vercelId: requestId,
      lambdaRegion: o.source === 'lambda' ? 'iad1' : undefined,
    },
  };
  if (o.source === 'static') {
    vercelRecord(end, { ...base, source: 'static', level: 'info' });
    return;
  }
  for (const [level, message] of o.logs ?? []) vercelRecord(end, { ...base, source: o.source, type: level === 'error' ? 'stderr' : 'stdout', level, message });
  if (o.source === 'lambda') {
    const init = chance(0.04) ? ` Init Duration: ${skew(240, 0.2).toFixed(2)} ms` : '';
    vercelRecord(end + 2, {
      ...base,
      source: 'lambda',
      type: 'stdout',
      level: 'info',
      message: `REPORT RequestId: ${uuid()} Duration: ${o.ms.toFixed(2)} ms Billed Duration: ${Math.ceil(o.ms)} ms Memory Size: 1024 MB Max Memory Used: ${int(96, 188)} MB${init}`,
    });
  }
}

// ------------------------------------------------------------------ Cloudflare http_requests and Workers, payments (HEC), egress (HEC raw), checkout-worker (Elasticsearch)

const COLOS = ['FRA', 'AMS', 'LHR', 'CDG', 'IAD', 'EWR', 'SJC', 'NRT', 'SYD', 'GRU'];
function cfHttp(at: number, v: Visitor, method: string, uri: string, o: { status: number; origin: number; ms: number; bytes: number; cache?: string; ua?: string }): string {
  const ray = hex(8);
  const ttfb = Math.round(o.ms + skew(18, 0.3));
  emit('cf-http', at, JSON.stringify({
    ClientCountry: v.country.toLowerCase(),
    ClientIP: v.ip,
    ClientRequestHost: 'shop.acme.example',
    ClientRequestMethod: method,
    ClientRequestProtocol: 'HTTP/2',
    ClientRequestURI: uri,
    ClientRequestUserAgent: o.ua ?? v.ua,
    ClientRequestReferer: 'https://shop.acme.example/',
    EdgeStartTimestamp: `@ns:${Math.round(at)}`,
    EdgeEndTimestamp: `@ns:${Math.round(at + ttfb + 3)}`,
    EdgeResponseStatus: o.status,
    OriginResponseStatus: o.origin,
    CacheCacheStatus: o.cache ?? 'dynamic',
    EdgeTimeToFirstByteMs: ttfb,
    OriginResponseDurationMs: o.origin ? Math.round(o.ms) : 0,
    EdgeResponseBytes: o.bytes,
    RayID: ray,
    ZoneName: 'acme.example',
  }));
  return ray;
}
/** The api-gateway Worker in front of /api/*. */
function cfWorker(at: number, ray: string, method: string, uri: string, status: number, ms: number, logs: ReadonlyArray<readonly ['log' | 'warn' | 'error', string]> = []): void {
  emit('cf-workers', at + ms, JSON.stringify({
    EventTimestampMs: Math.round(at),
    EventType: 'fetch',
    Outcome: 'ok',
    ScriptName: 'api-gateway',
    ScriptTags: ['storefront'],
    ScriptVersion: { Id: '7b8e2f40-3c1d-4f5a-9e6b-2a7c8d9e0f12' },
    CPUTimeMs: int(1, 4),
    WallTimeMs: Math.round(ms),
    Entrypoint: 'default',
    DispatchNamespace: '',
    Event: { RayID: ray, Request: { URL: `https://shop.acme.example${uri}`, Method: method }, Response: { Status: status } },
    Logs: logs.map(([level, message]) => ({ Level: level, Message: [message], TimestampMs: Math.round(at + ms - 1) })),
    Exceptions: [],
  }));
}
function payments(at: number, severity: 'INFO' | 'WARN' | 'ERROR', message: string, properties: Record<string, unknown>): void {
  // splunk-logging (Java) sends the time as a string of epoch seconds
  hecEvent(at, {
    time: (at / SECOND).toFixed(3),
    host: 'app-1',
    source: 'payments',
    sourcetype: '_json',
    index: 'payments',
    fields: { service: 'payments', env: 'production' },
    event: { severity, logger: 'com.acme.payments.AuthorizationService', thread: `http-nio-8443-exec-${int(1, 24)}`, message, properties },
  });
}
const EGRESS_QUERY = 'host=gw-1&source=%2Fvar%2Flog%2Fegress%2Fegress.log&sourcetype=egress_proxy&index=payments';
function egress(end: number, status: number, ms: number): void {
  emit('hec-raw', end, JSON.stringify({
    timestamp: iso(end),
    level: status >= 500 ? 'error' : 'info',
    service: 'egress-proxy',
    msg: 'CONNECT api.processor.example:443',
    client: '10.0.2.31',
    upstream: '198.51.100.10:443',
    status,
    duration_ms: Math.round(ms),
    bytes_up: status >= 500 ? int(500, 900) : int(1_400, 2_200),
    bytes_down: status >= 500 ? 0 : int(3_000, 7_000),
  }), EGRESS_QUERY);
}
function checkoutWorker(at: number, level: 'info' | 'warn' | 'error', message: string, extra: Record<string, unknown>, traceId: string): void {
  const action = JSON.stringify({ create: { _index: 'logs-checkout-default' } });
  emit('es', at, `${action}\n${JSON.stringify({
    '@timestamp': iso(at),
    message,
    log: { level, logger: 'checkout.worker' },
    service: { name: 'checkout-worker', environment: 'production', version: '2.14.1' },
    host: { name: 'app-1' },
    trace: { id: traceId },
    event: { dataset: 'checkout.worker' },
    labels: { team: 'checkout' },
    agent: { type: 'filebeat', version: '8.16.1' },
    ecs: { version: '8.11.0' },
    data_stream: { type: 'logs', dataset: 'checkout', namespace: 'default' },
    ...extra,
  })}\n`);
}

function pageView(at: number): void {
  const v = pick(VISITORS);
  const kind = weighted([['home', 3], ['product', 5], ['cart', 1], ['search', 1]] as const);
  const path = kind === 'home' ? '/' : kind === 'product' ? `/products/${pick(PRODUCTS)}` : kind === 'cart' ? '/cart' : `/search?q=${pick(['boots', 'jacket', 'socks', 'tote'])}`;
  const bytes = int(18_000, 64_000);
  if (kind === 'home' || kind === 'product') {
    const stale = chance(0.03);
    const ms = skew(stale ? 35 : 11, 0.4);
    vercelRequest(at, v, { method: 'GET', path, status: 200, ms, source: 'static', pathType: 'prerender', cache: stale ? 'STALE' : 'HIT', bytes });
    if (stale)
      vercelRequest(at + ms + 20, v, { method: 'GET', path, status: 200, ms: skew(240, 0.3), source: 'lambda', pathType: 'background_func', entrypoint: 'app/products/[slug]/page', bytes, background: true });
    cfHttp(at - 12, v, 'GET', path, { status: 200, origin: 200, ms: ms + 8, bytes });
  } else {
    const ms = skew(kind === 'cart' ? 140 : 210, 0.35);
    vercelRequest(at, v, { method: 'GET', path, status: 200, ms, source: 'lambda', pathType: 'func', entrypoint: `app/${kind}/page`, bytes });
    cfHttp(at - 12, v, 'GET', path, { status: 200, origin: 200, ms: ms + 8, bytes });
  }
}

function apiCall(at: number): void {
  const v = pick(VISITORS);
  const slug = chance(0.4) ? pick(PRODUCTS) : null;
  const path = slug ? `/api/products/${slug}` : '/api/products';
  const herokuMs = skew(35 + 30 * incidentSev(at), 0.4);
  const fnMs = herokuMs + skew(28, 0.3);
  const bytes = int(1_200, 9_000);
  router(at + 15 + herokuMs, { method: 'GET', path: slug ? `/v1/products/${slug}` : '/v1/products?limit=24', fwd: '192.0.2.77', dyno: pick(webDynos(at)), service: herokuMs, status: 200, bytes });
  vercelRequest(at, v, { method: 'GET', path, status: 200, ms: fnMs, source: 'lambda', pathType: 'func', entrypoint: 'app/api/products/route', bytes });
  const ray = cfHttp(at - 14, v, 'GET', path, { status: 200, origin: 200, ms: fnMs + 6, bytes });
  cfWorker(at - 12, ray, 'GET', path, 200, fnMs + 4);
}

function checkout(at: number): void {
  const v = pick(VISITORS);
  const inc = incidentSev(at);
  const outcome = chance(inc * 0.85) ? 'timeout' : chance(0.06) ? 'declined' : 'ok';
  const order = `ord_${token62(14)}`;
  const amount = int(2_400, 38_000);
  const traceId = hex(16);
  const dyno = pick(webDynos(at));
  // payments authorizes through the egress proxy
  const payMs = outcome === 'timeout' ? 10_000 : skew(380 + 1_500 * inc, 0.3);
  const payEnd = at + 80 + payMs;
  egress(payEnd, outcome === 'timeout' ? 504 : 200, payMs);
  const props = { order_id: order, amount_cents: amount, currency: 'USD', processor: 'acme-processor', latency_ms: Math.round(payMs), trace_id: traceId };
  if (outcome === 'ok') payments(payEnd + 4, 'INFO', 'authorization approved', props);
  else if (outcome === 'declined') payments(payEnd + 4, 'WARN', 'authorization declined', { ...props, decline_code: pick(['insufficient_funds', 'card_declined', 'expired_card']) });
  else payments(payEnd + 4, 'ERROR', 'authorization timed out after 10000 ms', props);
  // shop-api v143 waits (and retries) for the authorization, so Heroku's router gives up after 30 s
  const apiMs = outcome === 'timeout' ? 30_000 : payMs + skew(60, 0.3);
  if (outcome === 'timeout') {
    router(at + 30_000, { method: 'POST', path: '/v1/orders', fwd: '192.0.2.77', dyno, service: 30_000, status: 503, bytes: 0, error: ['H12', 'Request timeout'] });
    herokuApp(at + 31_500, dyno, { level: 'error', msg: 'payment authorization did not complete', order_id: order, error: 'PaymentTimeoutError: authorization still pending after 3 attempts', attempts: 3, trace_id: traceId });
  } else {
    router(at + apiMs, { method: 'POST', path: '/v1/orders', fwd: '192.0.2.77', dyno, service: apiMs, status: outcome === 'ok' ? 201 : 402, bytes: outcome === 'ok' ? int(600, 900) : 112 });
    herokuApp(at + apiMs - 2, dyno, outcome === 'ok'
      ? { level: 'info', msg: 'order created', order_id: order, total_cents: amount, duration_ms: Math.round(apiMs), trace_id: traceId }
      : { level: 'warn', msg: 'payment declined', order_id: order, duration_ms: Math.round(apiMs), trace_id: traceId });
  }
  // the storefront's route handler gives up after 10 s
  const fnMs = outcome === 'timeout' ? 10_000 + skew(25, 0.3) : apiMs + skew(40, 0.3);
  const status = outcome === 'timeout' ? 502 : outcome === 'ok' ? 200 : 402;
  vercelRequest(at - 25, v, {
    method: 'POST',
    path: '/api/checkout',
    status,
    ms: fnMs,
    source: 'lambda',
    pathType: 'func',
    entrypoint: 'app/api/checkout/route',
    bytes: status === 200 ? int(400, 700) : 96,
    logs: outcome === 'timeout'
      ? [['error', 'Error: shop-api POST /v1/orders timed out after 10000 ms\n    at POST (/var/task/.next/server/app/api/checkout/route.js:1:4821)']]
      : outcome === 'declined' ? [['warning', `payment declined for ${order}`]] : [['info', `order ${order} created`]],
  });
  const ray = cfHttp(at - 40, v, 'POST', '/api/checkout', { status, origin: status, ms: fnMs + 10, bytes: status === 200 ? 512 : 96 });
  cfWorker(at - 38, ray, 'POST', '/api/checkout', status, fnMs + 8, status >= 500 ? [['warn', `upstream answered ${status} for POST /api/checkout`]] : []);
  // checkout-worker picks the order up from the queue
  if (outcome !== 'ok') return;
  const w = at + apiMs + skew(400, 0.4);
  const ctx = { order: { id: order, amount_cents: amount } };
  checkoutWorker(w, 'info', `reserving inventory for ${order}`, ctx, traceId);
  if (dbRecovering(w) || chance(0.7 * dbSev(w))) {
    checkoutWorker(w + 5_000, 'error', dbRecovering(w) ? 'FATAL: the database system is in recovery mode' : 'could not obtain a connection from the pool within 5000 ms', { ...ctx, error: { type: 'PoolTimeoutError' } }, traceId);
    checkoutWorker(w + 35_000, 'warn', `retrying ${order} (attempt 2 of 5)`, ctx, traceId);
    checkoutWorker(w + 35_300, 'info', `order ${order} confirmed, email queued`, ctx, traceId);
  } else checkoutWorker(w + skew(120, 0.3), 'info', `order ${order} confirmed, email queued`, ctx, traceId);
}

// ------------------------------------------------------------------ Vercel deployments (build logs and webhooks)

function vercelWebhook(at: number, type: string, dep: { id: string; host: string; sha: string }, message: string): void {
  emit('vercel-webhook', at, JSON.stringify({
    id: token62(24),
    type,
    createdAt: Math.round(at),
    region: 'iad1',
    payload: {
      team: { id: VERCEL_TEAM },
      user: { id: token62(24) },
      deployment: {
        id: dep.id,
        name: 'storefront',
        url: dep.host,
        inspectorUrl: `https://vercel.com/acme/storefront/${dep.id.slice(4)}`,
        meta: { githubCommitSha: `${dep.sha}${hex(17)}`, githubCommitRef: 'main', githubCommitMessage: message, githubCommitAuthorLogin: 'lin-acme', githubRepo: 'storefront', githubOrg: 'acme' },
      },
      links: { deployment: `https://vercel.com/acme/storefront/${dep.id.slice(4)}`, project: 'https://vercel.com/acme/storefront' },
      name: 'storefront',
      plan: 'pro',
      project: { id: VERCEL_PROJECT },
      regions: ['iad1'],
      target: 'production',
      type: 'LAMBDAS',
      url: dep.host,
    },
  }));
}
function vercelBuild(span: readonly [number, number], dep: { id: string; host: string; sha: string }, message: string, ok: boolean): void {
  const [start, end] = span;
  const buildId = `bld_${lowerId(9)}`;
  const line = (at: number, text: string, error = false) =>
    vercelRecord(at, { deploymentId: dep.id, buildId, host: dep.host, environment: 'production', branch: 'main', source: 'build', type: error ? 'stderr' : 'stdout', level: error ? 'error' : 'info', message: text });
  schedule(start, (at) => {
    vercelWebhook(at, 'deployment.created', dep, message);
    const steps = [
      'Running build in Washington, D.C., USA (East) – iad1',
      `Cloning github.com/acme/storefront (Branch: main, Commit: ${dep.sha})`,
      'Restored build cache from previous deployment',
      'Running "vercel build"',
      'Running "install" command: `pnpm install`...',
      'Done in 6.4s',
      'Detected Next.js version: 15.1.3',
      'Running "pnpm run build"',
      '   ▲ Next.js 15.1.3',
      '   Creating an optimized production build ...',
    ];
    steps.forEach((text, i) => line(at + 1_500 + i * 4_000, text));
  });
  if (ok)
    schedule(end, (at) => {
      ['   ✓ Compiled successfully', '   ✓ Generating static pages (41/41)', 'Build Completed in /vercel/output [1m 41s]', 'Deploying outputs...', 'Deployment completed'].forEach((text, i) => line(at - 9_000 + i * 2_000, text));
      vercelWebhook(at + 300, 'deployment.succeeded', dep, message);
      vercelWebhook(at + 600, 'deployment.ready', dep, message);
      vercelWebhook(at + 3 * SECOND, 'deployment.promoted', dep, message);
    });
  else
    schedule(end, (at) => {
      line(at - 4_000, 'Failed to compile.', true);
      line(at - 3_990, "./app/(shop)/cart/page.tsx:42:7\nType error: Property 'deliveryEstimate' does not exist on type 'CartLine'.", true);
      line(at - 1_000, 'Error: Command "pnpm run build" exited with 1', true);
      vercelWebhook(at + 400, 'deployment.error', dep, message);
    });
}

// ------------------------------------------------------------------ Netlify: acme-marketing (traffic, functions, edge, WAF, deploys)

const NETLIFY_SITE = uuid();
const NETLIFY_ACCOUNT = hex(12);
const netlifyDeploys = { live: hex(12), bad: hex(12), ok: hex(12) };
const netlifyLive = (at: number) => (at >= S.netlifyOk[1] ? netlifyDeploys.ok : netlifyDeploys.live);
const netlifyLog = (at: number, record: Record<string, unknown>) =>
  emit('netlify', at, JSON.stringify({ account_id: NETLIFY_ACCOUNT, site_id: NETLIFY_SITE, timestamp: iso(at), ...record }));
const MARKETING_PAGES = ['/', '/', '/pricing', '/about', '/careers', '/blog/', '/blog/packing-for-the-alps', '/blog/caring-for-merino', '/blog/rain-shell-buyers-guide', '/stores'];

function netlifyTraffic(at: number): void {
  const v = pick(VISITORS);
  const asset = chance(0.3);
  const missing = !asset && chance(0.03);
  const url = asset ? `/assets/${pick(['app', 'vendor', 'fonts'])}.${hex(4)}.${pick(['js', 'css'])}` : missing ? pick(['/blog/winter-sale-2023', '/careers/designer', '/favicon.png']) : pick(MARKETING_PAGES);
  const status = missing ? 404 : !asset && chance(0.12) ? 304 : 200;
  const ms = skew(asset ? 6 : 14, 0.5);
  netlifyLog(at + ms, {
    log_type: 'traffic',
    request_id: ulid(at),
    deploy_id: netlifyLive(at),
    method: 'GET',
    url,
    status_code: status,
    duration: Math.round(ms),
    request_size: int(380, 900),
    response_size: status === 304 ? 0 : int(2_000, asset ? 180_000 : 60_000),
    content_type: asset ? (url.endsWith('js') ? 'application/javascript' : 'text/css') : 'text/html; charset=UTF-8',
    country: v.country,
    client_ip: v.ip,
    user_agent: v.ua,
    referrer: chance(0.4) ? 'https://www.google.com/' : '',
    firewall_rule: null,
  });
  if (url === '/' && v.country === 'DE')
    netlifyLog(at + 2, { log_type: 'functions', function_type: 'edge', function_name: 'geo-redirect', deploy_id: netlifyLive(at), level: 'info', request_path: '/', content: 'redirecting DE visitor to /de' });
}
function newsletter(at: number): void {
  const fails = chance(0.05);
  const ms = skew(fails ? 1_900 : 310, 0.3);
  const fn = { log_type: 'functions', function_type: 'regular', function_name: 'newsletter-signup', deploy_id: netlifyLive(at), request_id: ulid(at) };
  if (fails) netlifyLog(at + ms - 5, { ...fn, level: 'ERROR', message: 'mailing list API responded 503: upstream unavailable', method: 'POST', path: '/.netlify/functions/newsletter-signup', status_code: 502, duration: Math.round(ms) });
  else netlifyLog(at + ms - 5, { ...fn, level: 'INFO', message: JSON.stringify({ level: 'info', msg: 'subscribed', list: 'weekly', source: 'footer' }), method: 'POST', path: '/.netlify/functions/newsletter-signup', status_code: 200, duration: Math.round(ms) });
  const init = chance(0.1) ? `\tInit Duration: ${skew(180, 0.2).toFixed(2)} ms` : '';
  netlifyLog(at + ms, { ...fn, level: 'REPORT', message: `Duration: ${ms.toFixed(2)} ms\tMemory Usage: ${int(68, 92)} MB${init}` });
}
function netlifyWaf(at: number): void {
  const ip = `198.51.100.${int(160, 190)}`;
  const [url, rule] = pick([['/wp-login.php', 'WordPress login probe'], ['/.env', 'Sensitive file access'], ['/?q=%27%20OR%201%3D1--', 'SQL injection attempt'], ['/cgi-bin/luci', 'Router exploit probe']] as const);
  emit('netlify', at, JSON.stringify({
    policy_id: '6e7f7c60-3e0a-4c7d-9a43-2f9a4bb1c001',
    timestamp: `@ns:${Math.round(at)}`,
    action: { type: 'BLOCK' },
    request: { id: ulid(at), method: 'GET', url: `https://www.acme.example${url}`, client_ip: ip, connection_ip: ip, user_agent: 'Mozilla/5.0 zgrab/0.x', country: 'XX' },
    response: { status: 403, size: 0 },
    rule_sets: [{ id: 'crs-4.0', name: 'OWASP Core Rule Set', rules: [{ id: String(int(913_100, 949_110)), action: 'BLOCK', message: rule }] }],
  }));
}
function netlifyDeploy(span: readonly [number, number], id: string, ok: boolean): void {
  const [start, end] = span;
  const commit = ok ? 'b18e4f2' : '9a7c3d1';
  const title = ok ? 'Fix hero import path' : 'New hero for the winter campaign';
  const hook = (at: number, state: string, extra: Record<string, unknown> = {}) =>
    emit('netlify-webhook', at, JSON.stringify({
      id, site_id: NETLIFY_SITE, build_id: hex(12), state, name: 'acme-marketing',
      url: 'https://www.acme.example', ssl_url: 'https://www.acme.example', admin_url: 'https://app.netlify.com/sites/acme-marketing',
      deploy_url: `http://${id}--acme-marketing.netlify.app`, deploy_ssl_url: `https://${id}--acme-marketing.netlify.app`,
      created_at: iso(start), updated_at: iso(at), published_at: null, error_message: null,
      commit_ref: `${commit}${hex(17)}`, commit_url: `https://github.com/acme/marketing/commit/${commit}`, branch: 'main', context: 'production', title,
      committer: 'ada-acme', framework: 'astro', deploy_source: 'github', manual_deploy: false, skipped: null, locked: null, deploy_time: null,
      ...extra,
    }));
  const log = (at: number, section: string, message: string, level = 'info') => netlifyLog(at, { log_type: 'deploys', deploy_id: id, deploy_section: section, level, message });
  schedule(start, (at) => {
    hook(at, 'building');
    log(at + 1_000, 'initializing', 'Build ready to start');
    log(at + 4_000, 'initializing', `Fetching cached dependencies; preparing repo, commit ${commit}`);
    log(at + 9_000, 'building', '$ npm run build');
    log(at + 11_000, 'building', '> astro build');
  });
  schedule(end, (at) => {
    if (ok) {
      log(at - 30_000, 'building', '[build] 64 page(s) built in 11.82s');
      log(at - 20_000, 'deploying', 'Starting to deploy site from \'dist\'');
      log(at - 8_000, 'deploying', 'Site deploy was successfully initiated');
      log(at - 1_000, 'cleanup', 'Site is live ✨');
      hook(at, 'ready', { published_at: iso(at), deploy_time: Math.round((end - start) / SECOND) });
    } else {
      log(at - 6_000, 'building', "Cannot find module '@acme/ui/hero' imported from src/pages/index.astro", 'error');
      log(at - 5_000, 'building', 'Build script returned non-zero exit code: 2', 'error');
      log(at - 4_000, 'building', 'Failing build: Failed to build site', 'error');
      hook(at, 'error', { error_message: 'Failed during stage \'building site\': Build script returned non-zero exit code: 2' });
    }
  });
}

// ------------------------------------------------------------------ Cloudflare: acme.example (DNS, firewall, a scraper flood)

const DNS_NAMES = [['shop.acme.example', 1], ['shop.acme.example', 28], ['www.acme.example', 1], ['www.acme.example', 65], ['acme.example', 15], ['acme.example', 16], ['_dmarc.acme.example', 16]] as const;
function dnsQuery(at: number): void {
  const missing = chance(0.04);
  const [name, type] = missing ? [pick(['old.acme.example', 'mail2.acme.example', 'staging.acme.example']), 1] : pick(DNS_NAMES);
  emit('cf-dns', at, JSON.stringify({
    ColoCode: pick(COLOS),
    EDNSSubnet: `${pick(VISITORS).ip.split('.').slice(0, 3).join('.')}.0`,
    EDNSSubnetLength: 24,
    QueryName: name,
    QueryType: type,
    ResponseCached: chance(0.7),
    ResponseCode: missing ? 3 : 0,
    SourceIP: pick(['192.0.2.53', '192.0.2.54', '198.51.100.53', '203.0.113.53']),
    Timestamp: `@ns:${Math.round(at)}`,
  }));
}
function firewall(at: number, o: { ip: string; country: string; path: string; query?: string; ua: string; action: string; source: string; description: string; ruleId: string; status: number }): void {
  emit('cf-firewall', at, JSON.stringify({
    Action: o.action,
    ClientIP: o.ip,
    ClientCountry: o.country.toLowerCase(),
    ClientRequestHost: 'shop.acme.example',
    ClientRequestMethod: 'GET',
    ClientRequestPath: o.path,
    ClientRequestQuery: o.query ?? '',
    ClientRequestUserAgent: o.ua,
    Datetime: `@ns:${Math.round(at)}`,
    Description: o.description,
    EdgeResponseStatus: o.status,
    Kind: 'firewall',
    RayID: hex(8),
    RuleID: o.ruleId,
    Source: o.source,
    ZoneName: 'acme.example',
  }));
}
const SCRAPERS = ['203.0.113.250', '203.0.113.251', '203.0.113.252', '203.0.113.253', '203.0.113.254'];
const SCRAPER_UA = 'python-requests/2.32.3';
function floodHit(at: number): void {
  const ip = pick(SCRAPERS);
  const query = `page=${int(1, 400)}`;
  const v = { ip, country: 'SG', ua: SCRAPER_UA };
  // the rate limit kicks in after the first 20 seconds
  if (at < S.flood[0] + 20 * SECOND) {
    const ms = skew(90, 0.3);
    const ray = cfHttp(at, v, 'GET', `/api/products?${query}`, { status: 200, origin: 200, ms, bytes: int(8_000, 12_000) });
    cfWorker(at + 2, ray, 'GET', `/api/products?${query}`, 200, ms);
    return;
  }
  cfHttp(at, v, 'GET', `/api/products?${query}`, { status: 429, origin: 0, ms: 0, bytes: 512, cache: 'unknown' });
  firewall(at, { ip, country: 'SG', path: '/api/products', query: `?${query}`, ua: SCRAPER_UA, action: 'block', source: 'ratelimit', description: 'Rate limit /api/* (100 requests / 10 s per IP)', ruleId: 'f3a9b2c1d4e5f60718293a4b5c6d7e8f', status: 429 });
}
function scannerHit(at: number): void {
  const [path, description, ruleId] = pick([
    ['/wp-admin/install.php', 'WordPress - Dangerous File Upload', '5de7edfa648c4d6891dc3e7f84534ffa'],
    ['/.git/config', 'Information Disclosure - Common Files', '6a61a14f44af4232a44e45aad127592a'],
    ['/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php', 'PHPUnit - Remote Code Execution', 'e0e4f2b3f4d24d0f8a8f3e7b4d1d2c3a'],
  ] as const);
  firewall(at, { ip: `198.51.100.${int(200, 230)}`, country: pick(['NL', 'US', 'RU', 'CN']), path, ua: 'Mozilla/5.0 (compatible; scanner/1.0)', action: 'block', source: 'firewallManaged', description, ruleId, status: 403 });
}

function platforms(start: number): void {
  herokuPlatform(start);
  poisson(start, (at) => 26 * (0.85 + 0.3 * Math.sin(at / (11 * MINUTE))), pageView);
  poisson(start, () => 24, apiCall);
  poisson(start, (at) => 8 * (0.9 + 0.2 * Math.sin(at / (17 * MINUTE))), checkout);
  vercelBuild(S.vercelBad, vercelDeployments.bad, 'Show delivery estimates in the cart', false);
  vercelBuild(S.vercelGood, vercelDeployments.good, 'Show delivery estimates in the cart (fix types)', true);
  poisson(start, () => 15, netlifyTraffic);
  poisson(start, () => 0.5, newsletter);
  poisson(start, () => 0.3, netlifyWaf);
  netlifyDeploy(S.netlifyBad, netlifyDeploys.bad, false);
  netlifyDeploy(S.netlifyOk, netlifyDeploys.ok, true);
  poisson(start, () => 20, dnsQuery);
  poisson(start, () => 0.5, scannerHit);
  poisson(start, (at) => (flooding(at) ? 600 : 0), floodHit);
}

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host: '127.0.0.1',
  baseUrl,
  adminEmail: undefined,
  adminPassword: undefined,
  engine: true,
  logLevel: 'warn',
}).catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { app, ctx } = opsvorn;

async function quit(message: string): Promise<never> {
  console.error(message);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

await app.listen({ port, host: '127.0.0.1' }).catch((err: unknown) =>
  quit((err as NodeJS.ErrnoException).code === 'EADDRINUSE' ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on port ${port}: ${errorMessage(err)}`),
);

let cookie = '';
async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${localUrl}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text.slice(0, 300)}`);
  if (url === '/api/v1/auth/setup') cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (text ? JSON.parse(text) : {}) as T;
}

interface DevDrain {
  token: string;
  url: string;
  secrets: Record<string, string>;
}
const secret = () => randomBytes(20).toString('hex');
async function createDrain(platform: DrainPlatform, name: string, config: DrainCreateInput['config'], secrets: Record<string, string>): Promise<DevDrain> {
  const input: DrainCreateInput = { platform, name, config: { derivedMetrics: true, ...config }, secrets };
  const res = await api<DrainWithToken>('POST', '/api/v1/drains', input);
  return { token: res.token, url: res.url, secrets };
}

const { ingestToken, drains } = await (async () => {
  await api('POST', '/api/v1/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  const { token } = await api<{ token: string }>('POST', '/api/v1/ingest-keys', { name: 'shippers' });
  return {
    ingestToken: token,
    drains: {
      heroku: await createDrain('heroku', 'shop-api', { service: 'shop-api', env: 'production' }, { webhookSecret: secret() }),
      vercel: await createDrain('vercel', 'storefront', { env: 'production' }, { signingSecret: secret(), webhookSecret: secret() }),
      netlify: await createDrain('netlify', 'acme-marketing', { service: 'acme-marketing', env: 'production' }, { jwsSecret: secret(), authorization: `Bearer ${secret()}` }),
      cloudflare: await createDrain('cloudflare', 'acme.example', { env: 'production' }, { authorization: `Bearer ${secret()}` }),
    },
  };
})().catch((err: unknown) => quit(`Could not set up the dev data: ${errorMessage(err)}`));

// The listeners read their settings when Opsvorn starts.
const cert = selfSignedCert();
Object.assign(process.env, {
  OPSVORN_SYSLOG_HOST: '127.0.0.1',
  OPSVORN_SYSLOG_PORT: String(syslogPort),
  OPSVORN_SYSLOG_TLS_PORT: String(tlsPort),
  OPSVORN_SYSLOG_TLS_CERT: cert.cert,
  OPSVORN_SYSLOG_TLS_KEY: cert.key,
  OPSVORN_SYSLOG_INGEST_KEY: ingestToken,
  OPSVORN_GRAPHITE_HOST: '127.0.0.1',
  OPSVORN_GRAPHITE_PORT: String(graphitePort),
  OPSVORN_GRAPHITE_INGEST_KEY: ingestToken,
  OPSVORN_GRAPHITE_TEMPLATES: 'servers.* .host.measurement.field*',
});
await opsvorn.start().catch((err: unknown) => quit(`Opsvorn could not start: ${errorMessage(err)}`));
await sleep(300);
for (const id of ['syslog', 'graphite'] as const) {
  const error = listenerError(id);
  if (error) await quit(`The ${id} listener could not start (${error}). Pick free ports with SHIPPERS_SYSLOG_PORT, SHIPPERS_GRAPHITE_PORT and SHIPPERS_TLS_PORT.`);
}

// ------------------------------------------------------------------ senders, one per shipper

const json = { 'content-type': 'application/json' };
const sign = (algorithm: 'sha1' | 'sha256', key: string, body: string, encoding: 'hex' | 'base64') => createHmac(algorithm, key).update(body).digest(encoding);
const atNs = (body: string) => body.replace(/"@ns:(\d+)"/g, '$1000000');
const logplexToken = `d.${uuid()}`;
const channel = uuid();
interface BulkResult {
  errors?: boolean;
  items?: Array<Record<string, { status?: number; error?: { type?: string; reason?: string } }>>;
}

senders['syslog-udp'] = (items) => sendDatagrams('syslog-udp', syslogPort, items);
senders['syslog-tcp'] = (items) => sendStream('syslog-tcp', items, (chunks) => tcpSend(syslogPort, chunks));
senders['syslog-tls'] = (items) => sendStream('syslog-tls', items, (chunks) => tlsSend(tlsPort, cert.cert, chunks));
senders['graphite-tcp'] = (items) => sendStream('graphite-tcp', items, (chunks) => tcpSend(graphitePort, chunks));
senders['graphite-udp'] = (items) => sendDatagrams('graphite-udp', graphitePort, items, 20);
senders.hec = async (items) => {
  for (const part of chunk(items, 500))
    await post('hec', '/services/collector/event', part.map((i) => i.data).join('\n'), { ...json, authorization: `Splunk ${ingestToken}`, 'x-splunk-request-channel': channel }, 200, items$(part));
};
senders['hec-raw'] = async (items) => {
  const byKey = new Map<string, Item[]>();
  for (const item of items) byKey.set(item.key, [...(byKey.get(item.key) ?? []), item]);
  for (const [key, list] of byKey)
    for (const part of chunk(list, 500))
      await post('hec-raw', `/services/collector/raw?${key}`, part.map((i) => i.data).join('\n'), { authorization: `Splunk ${ingestToken}`, 'x-splunk-request-channel': channel }, 200, items$(part));
};
senders.es = async (items) => {
  const auth = `ApiKey ${Buffer.from(`filebeat:${ingestToken}`).toString('base64')}`;
  for (const part of chunk(items, 500)) {
    const res = (await post('es', '/elasticsearch/_bulk', part.map((i) => i.data).join(''), { 'content-type': 'application/x-ndjson', authorization: auth }, 200, items$(part))) as BulkResult | null;
    if (!res?.errors) continue;
    const failed = (res.items ?? []).map((i) => Object.values(i)[0]).filter((r) => (r?.status ?? 200) >= 300);
    checkDrain('es', { rejected: failed.length, errors: [failed[0]?.error?.reason ?? 'bulk item failed'] });
  }
};
senders.influx = async (items) => {
  for (const part of chunk(items, 1_000))
    await post('influx', '/api/v2/write?org=acme&bucket=telegraf&precision=ns', gzipSync(part.map((i) => i.data).join('')), {
      'content-type': 'text/plain; charset=utf-8',
      'content-encoding': 'gzip',
      authorization: `Token ${ingestToken}`,
      'user-agent': 'Telegraf/1.32.3 Go/1.23.2',
    }, 204, items$(part));
};
senders.heroku = async (items) => {
  for (const part of chunk(items, 200)) {
    const res = await post('heroku', drainPath('heroku', drains.heroku.token), part.map((i) => i.data).join(''), {
      'content-type': 'application/logplex-1',
      'logplex-msg-count': String(part.length),
      'logplex-frame-id': randomBytes(16).toString('hex'),
      'logplex-drain-token': logplexToken,
      'user-agent': 'Logplex/v123',
    }, 200, items$(part));
    checkDrain('heroku', res);
  }
};
senders['heroku-webhook'] = async (items) => {
  for (const { data } of items) {
    const headers = { ...json, 'heroku-webhook-hmac-sha256': sign('sha256', drains.heroku.secrets.webhookSecret!, data, 'base64'), 'user-agent': 'Heroku-Webhooks' };
    checkDrain('heroku-webhook', await post('heroku-webhook', drainPath('heroku', drains.heroku.token, 'webhook'), data, headers, 200, 1));
  }
};
senders.vercel = async (items) => {
  for (const part of chunk(items, 100)) {
    const body = `[${part.map((i) => i.data).join(',')}]`;
    const headers = { ...json, 'x-vercel-signature': sign('sha1', drains.vercel.secrets.signingSecret!, body, 'hex'), 'user-agent': 'Vercel Log Drains' };
    checkDrain('vercel', await post('vercel', drainPath('vercel', drains.vercel.token), body, headers, 200, items$(part)));
  }
};
senders['vercel-webhook'] = async (items) => {
  for (const { data } of items) {
    const headers = { ...json, 'x-vercel-signature': sign('sha1', drains.vercel.secrets.webhookSecret!, data, 'hex'), 'user-agent': 'Vercel Webhooks' };
    checkDrain('vercel-webhook', await post('vercel-webhook', drainPath('vercel', drains.vercel.token, 'webhook'), data, headers, 200, 1));
  }
};
senders.netlify = async (items) => {
  for (const part of chunk(items, 200)) {
    const body = atNs(`[${part.map((i) => i.data).join(',')}]`);
    const headers = { ...json, authorization: drains.netlify.secrets.authorization!, 'user-agent': 'Netlify' };
    checkDrain('netlify', await post('netlify', drainPath('netlify', drains.netlify.token), body, headers, 200, items$(part)));
  }
};
senders['netlify-webhook'] = async (items) => {
  for (const { data } of items) {
    const signature = jws(drains.netlify.secrets.jwsSecret!, { iss: 'netlify', sha256: createHash('sha256').update(data).digest('hex') });
    checkDrain('netlify-webhook', await post('netlify-webhook', drainPath('netlify', drains.netlify.token, 'webhook'), data, { ...json, 'x-webhook-signature': signature, 'user-agent': 'Netlify' }, 200, 1));
  }
};
const logpush = (target: Target, dataset: string) => async (items: Item[]) => {
  for (const part of chunk(items, 1_000)) {
    const body = gzipSync(atNs(`${part.map((i) => i.data).join('\n')}\n`));
    const headers = { 'content-type': 'application/json', 'content-encoding': 'gzip', authorization: drains.cloudflare.secrets.authorization!, 'user-agent': 'Go-http-client/2.0' };
    checkDrain(target, await post(target, drainPath('cloudflare', drains.cloudflare.token, dataset), body, headers, 200, items$(part)));
  }
};
senders['cf-http'] = logpush('cf-http', 'http_requests');
senders['cf-firewall'] = logpush('cf-firewall', 'firewall_events');
senders['cf-workers'] = logpush('cf-workers', 'workers_trace_events');
senders['cf-dns'] = logpush('cf-dns', 'dns_logs');

// ------------------------------------------------------------------ backfill, banner, live traffic

const seededAt = Date.now();
S = makeStory(seededAt);
const start = seededAt - HISTORY;
postgres(start);
bastion(start);
edgeAndBilling(start);
metrics(start);
platforms(start);

console.log(`\n  Shipping the last ${HISTORY / MINUTE} minutes through syslog, Splunk HEC, Elasticsearch, InfluxDB, Graphite and the platform drains …`);
const began = Date.now();
try {
  for (let w = start; w < seededAt; w += WINDOW) {
    const until = Math.min(w + WINDOW, seededAt);
    runUntil(until);
    await flushAll(until);
    console.log(`  … ${Math.round((until - start) / MINUTE)} of ${HISTORY / MINUTE} minutes sent`);
  }
} catch (err) {
  await quit(`Could not send the history: ${errorMessage(err)}`);
}
const width = Math.max(...[...sent.keys()].map((t) => t.length));
console.log(`\n  Sent in ${((Date.now() - began) / SECOND).toFixed(1)} s:`);
for (const lane of LANES)
  for (const target of lane) {
    const s = sent.get(target);
    if (s) console.log(`    ${target.padEnd(width)}  ${String(s.records).padStart(6)} records in ${String(s.requests).padStart(5)} ${s.requests === 1 ? 'request' : 'requests'}${s.failed ? `, ${s.failed} FAILED` : ''}`);
  }

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (shippers dev) is running at ${baseUrl}/logs

  Sign in:        ${EMAIL} / ${PASSWORD}
  Ingest key:     ${ingestToken}

  Syslog:         UDP and TCP 127.0.0.1:${syslogPort}, TLS 127.0.0.1:${tlsPort} (self-signed certificate)
  Graphite:       TCP and UDP 127.0.0.1:${graphitePort} (template "servers.* .host.measurement.field*")
  Splunk HEC:     ${baseUrl}/services/collector  (Authorization: Splunk <ingest key>)
  Elasticsearch:  ${baseUrl}/elasticsearch  (API key: any id, the ingest key as the secret)
  InfluxDB:       ${baseUrl}/api/v2/write  (Authorization: Token <ingest key>)
  Heroku drain:   ${drains.heroku.url}
  Vercel drain:   ${drains.vercel.url}
  Netlify drain:  ${drains.netlify.url}
  Cloudflare:     ${drains.cloudflare.url}/<dataset>
  Setup pages:    ${baseUrl}/data-sources/syslog, ${baseUrl}/data-sources/cloud/heroku, …
  Live:           ${LIVE ? 'every shipper keeps sending (SHIPPERS_LIVE=0 stops after the history)' : 'off'}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function live(): Promise<void> {
  while (!stopping) {
    await sleep(SECOND);
    const now = Date.now();
    runUntil(now);
    try {
      await flushAll(now);
    } catch (err) {
      if (!stopping) warnOnce(`live:${errorMessage(err)}`, `live traffic: ${errorMessage(err)}`);
    }
  }
}
if (LIVE) void live();

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
