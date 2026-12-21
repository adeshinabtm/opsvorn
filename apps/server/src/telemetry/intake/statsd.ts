// StatsD / DogStatsD over UDP: a line parser, a per-window aggregator and the UDP listener.
//
//   <name>:<value>[:<value>…]|<type>[|@<sample rate>][|#<tag>[:<value>],…][|T<unix seconds>][|c:<container id>]
//     c count (scaled by 1/rate) · g gauge (a leading +/- adjusts the current value) · s set (unique members)
//     ms timer · h histogram · d distribution (count/sum/min/max per flush; timers and histograms add percentiles)
//   _sc|<name>|<status 0-3>[|d:<unix seconds>][|h:<host>][|#<tags>][|m:<message>]   → gauge <name>.status
//   _e{<title length>,<text length>}:<title>|<text>[|d:<unix seconds>][|h:<host>][|k:<aggregation key>][|p:<priority>]
//     [|s:<source type>][|t:<alert type>][|#<tags>]                                → change event (see insights/events.ts)
import dgram from 'node:dgram';
import net from 'node:net';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { EVENT_ALERT_TYPES, type EventAlertType } from '../../shared/insights';
import { eventFromInput, writeChangeEvent, type ChangeEventWrite } from '../insights/events';
import type { MetricSample } from '../types';
import { clip, parseTagList } from './common';
import { deliver } from './deliver';
import type { Converted } from './otlp-convert';
import { statsdConfig, type StatsdConfig } from './statsd-config';

export type StatsdType = 'c' | 'g' | 'ms' | 'h' | 'd' | 's';

const TYPES = new Set<string>(['c', 'g', 'ms', 'h', 'd', 's']);
const MAX_ERRORS = 5;
const MAX_NAME = 200;
const MAX_MEMBER = 256;
/** DogStatsD events kept per flush window; more are dropped. */
const MAX_EVENTS = 1000;
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export interface StatsdSample {
  name: string;
  type: StatsdType;
  /** The numeric value (0 for sets). */
  value: number;
  /** Set member (type "s"). */
  member?: string;
  /** A gauge value with an explicit sign: it adjusts the current value instead of replacing it. */
  relative?: boolean;
  /** Client-side sample rate in (0, 1]. */
  rate: number;
  tags: Record<string, string>;
  host: string | null;
  /** Explicit DogStatsD timestamp (`|T`, epoch ms): such counts and gauges are stored without aggregation. */
  timestamp: number | null;
}

export interface StatsdServiceCheck {
  name: string;
  /** 0 ok, 1 warning, 2 critical, 3 unknown. */
  status: number;
  tags: Record<string, string>;
  host: string | null;
  timestamp: number | null;
}

/** A DogStatsD event (`_e{…}`): stored as a change event. */
export interface StatsdEvent {
  title: string;
  text: string;
  /** `d:` as epoch ms; the receive time is used when absent. */
  timestamp: number | null;
  host: string | null;
  aggregationKey: string | null;
  priority: 'normal' | 'low';
  sourceTypeName: string | null;
  alertType: EventAlertType;
  /** Raw `key:value` tags. */
  tags: string[];
}

export interface StatsdPacket {
  samples: StatsdSample[];
  checks: StatsdServiceCheck[];
  /** Number of valid events (`_e{…}`), listed in `eventItems`. */
  events: number;
  eventItems: StatsdEvent[];
  invalid: number;
  errors: string[];
}

export interface StatsdParseOptions {
  /** Etsy semantics for gauge values with a leading +/- (default true); false treats them as absolute values. */
  relativeGauges?: boolean;
}

function bad(out: StatsdPacket, msg: string): void {
  out.invalid++;
  if (out.errors.length < MAX_ERRORS && !out.errors.includes(msg)) out.errors.push(msg);
}

/** Trims the name and replaces whitespace/control characters; null when no usable name remains. */
function cleanName(raw: string): string | null {
  // eslint-disable-next-line no-control-regex
  const s = raw.trim().replace(/[\s\u0000-\u001f\u007f]+/g, '_').slice(0, MAX_NAME);
  return /[A-Za-z]/.test(s) ? s : null;
}

/** Moves a `host` tag into the host field (an empty host tag means "no host"). */
function takeHost(tags: Record<string, string>, fallback: string | null = null): string | null {
  if (tags.host === undefined) return fallback;
  const host = tags.host || fallback;
  delete tags.host;
  return host;
}

function epochSeconds(raw: string): number | null {
  const s = Number(raw.trim());
  return raw.trim() && Number.isFinite(s) && s > 0 ? Math.floor(s * 1000) : null;
}

function parseMetric(line: string, out: StatsdPacket, relativeGauges: boolean): void {
  const fields = line.split('|');
  const head = fields[0]!;
  const colon = head.indexOf(':');
  if (colon <= 0 || fields.length < 2) return bad(out, `"${clip(line, 60)}": expected <name>:<value>|<type>`);
  const name = cleanName(head.slice(0, colon));
  if (!name) return bad(out, `"${clip(line, 60)}": invalid metric name`);
  const type = fields[1]!.trim();
  if (!TYPES.has(type)) return bad(out, `${name}: unknown metric type "${clip(type, 10)}"`);
  let rate = 1;
  let timestamp: number | null = null;
  const tags: Record<string, string> = {};
  for (let i = 2; i < fields.length; i++) {
    const f = fields[i]!.trim();
    if (f[0] === '@') {
      const r = Number(f.slice(1));
      if (Number.isFinite(r) && r > 0 && r <= 1) rate = r;
    } else if (f[0] === '#') parseTagList(f.slice(1).split(','), tags);
    else if (f[0] === 'T') timestamp = epochSeconds(f.slice(1));
    // c:<container id>, e:<external data> and unknown extensions are ignored.
  }
  const host = takeHost(tags);
  const stamped = type === 'c' || type === 'g' ? timestamp : null;
  for (const raw of head.slice(colon + 1).split(':')) {
    const v = raw.trim();
    if (type === 's') {
      if (!v) bad(out, `${name}: empty set member`);
      else out.samples.push({ name, type, value: 0, member: clip(v, MAX_MEMBER), rate, tags, host, timestamp: null });
      continue;
    }
    const value = NUMBER_RE.test(v) ? Number(v) : NaN;
    if (!Number.isFinite(value)) {
      bad(out, `${name}: invalid value "${clip(v, 20)}"`);
      continue;
    }
    const sample: StatsdSample = { name, type: type as StatsdType, value, rate, tags, host, timestamp: stamped };
    if (type === 'g' && relativeGauges && stamped === null && (v[0] === '+' || v[0] === '-')) sample.relative = true;
    out.samples.push(sample);
  }
}

function parseServiceCheck(line: string, out: StatsdPacket): void {
  const fields = line.split('|');
  const name = cleanName(fields[1] ?? '');
  const status = (fields[2] ?? '').trim();
  if (!name || !/^[0-3]$/.test(status)) return bad(out, `"${clip(line, 60)}": expected _sc|<name>|<status 0-3>`);
  const check: StatsdServiceCheck = { name, status: Number(status), tags: {}, host: null, timestamp: null };
  for (let i = 3; i < fields.length; i++) {
    const f = fields[i]!;
    if (f.startsWith('m:')) break; // the message is last and may contain "|"
    if (f.startsWith('d:')) check.timestamp = epochSeconds(f.slice(2));
    else if (f.startsWith('h:')) check.host = f.slice(2).trim() || null;
    else if (f.startsWith('#')) parseTagList(f.slice(1).split(','), check.tags);
  }
  check.host = takeHost(check.tags, check.host);
  out.checks.push(check);
}

const EVENT_HEAD = /^_e\{(\d{1,6}),(\d{1,6})\}:/;

/** Splits title and text by their declared lengths: UTF-8 bytes per DogStatsD, or characters as some clients count. */
function eventBody(rest: string, titleLen: number, textLen: number): { title: string; text: string; tail: string } | null {
  const end = titleLen + 1 + textLen;
  const bytes = Buffer.from(rest, 'utf8');
  if (bytes.length >= end && bytes[titleLen] === 0x7c && (bytes.length === end || bytes[end] === 0x7c))
    return { title: bytes.toString('utf8', 0, titleLen), text: bytes.toString('utf8', titleLen + 1, end), tail: bytes.toString('utf8', end) };
  if (rest.length >= end && rest[titleLen] === '|' && (rest.length === end || rest[end] === '|'))
    return { title: rest.slice(0, titleLen), text: rest.slice(titleLen + 1, end), tail: rest.slice(end) };
  return null;
}

const isAlertType = (v: string): v is EventAlertType => (EVENT_ALERT_TYPES as readonly string[]).includes(v);

function parseEvent(line: string, out: StatsdPacket): void {
  const head = EVENT_HEAD.exec(line);
  const body = head ? eventBody(line.slice(head[0].length), Number(head[1]), Number(head[2])) : null;
  if (!body) return bad(out, `"${clip(line, 60)}": expected _e{<title length>,<text length>}:<title>|<text>`);
  // Newlines arrive escaped as a literal backslash-n.
  const title = body.title.replaceAll('\\n', ' ').trim();
  if (!title) return bad(out, `"${clip(line, 60)}": empty event title`);
  const event: StatsdEvent = {
    title,
    text: body.text.replaceAll('\\n', '\n'),
    timestamp: null,
    host: null,
    aggregationKey: null,
    priority: 'normal',
    sourceTypeName: null,
    alertType: 'info',
    tags: [],
  };
  for (const f of body.tail.split('|')) {
    const v = f.slice(2).trim();
    if (f.startsWith('d:')) event.timestamp = epochSeconds(v);
    else if (f.startsWith('h:')) event.host = v || null;
    else if (f.startsWith('k:')) event.aggregationKey = v || null;
    else if (f.startsWith('p:')) event.priority = v === 'low' ? 'low' : 'normal';
    else if (f.startsWith('s:')) event.sourceTypeName = v || null;
    else if (f.startsWith('t:')) event.alertType = isAlertType(v) ? v : 'info';
    else if (f.startsWith('#')) for (const t of f.slice(1).split(',')) if (t.trim()) event.tags.push(t.trim());
    // c:<container id>, e:<external data> and unknown fields are ignored.
  }
  out.events++;
  out.eventItems.push(event);
}

/** A DogStatsD event as a change event, mapped like the HTTP events API (`s:` becomes the source); future times are clamped to now. */
export function statsdChangeEvent(e: StatsdEvent, now = Date.now()): ChangeEventWrite {
  const write = eventFromInput(
    {
      title: e.title,
      text: e.text,
      date_happened: Math.min(e.timestamp ?? now, now) / 1000,
      priority: e.priority,
      host: e.host ?? undefined,
      tags: e.tags,
      alert_type: e.alertType,
      aggregation_key: e.aggregationKey ?? undefined,
      source_type_name: e.sourceTypeName ?? undefined,
      source: e.sourceTypeName ? undefined : 'dogstatsd',
    },
    { now, author: null, viaSession: false, retentionDays: Number.POSITIVE_INFINITY },
  );
  return { ...write, meta: { ...write.meta, intake: 'dogstatsd' } };
}

/** Parses one datagram (newline-separated lines). */
export function parseStatsd(text: string, opts: StatsdParseOptions = {}): StatsdPacket {
  const out: StatsdPacket = { samples: [], checks: [], events: 0, eventItems: [], invalid: 0, errors: [] };
  const relativeGauges = opts.relativeGauges !== false;
  // Some clients pad datagrams with NUL bytes.
  const body = text.includes('\0') ? text.replaceAll('\0', '') : text;
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('_sc|')) parseServiceCheck(line, out);
    else if (line.startsWith('_e{')) parseEvent(line, out);
    else parseMetric(line, out, relativeGauges);
  }
  return out;
}

// ---------------------------------------------------------------- aggregation

interface Series {
  name: string;
  tags: Record<string, string>;
  host: string | null;
}
interface CounterSeries extends Series {
  sum: number;
}
interface GaugeSeries extends Series {
  value: number;
  /** Updated in the current window (only those are written). */
  touched: boolean;
  seenAt: number;
}
interface TimerSeries extends Series {
  type: 'ms' | 'h' | 'd';
  /** Observations, each weighted by 1/sample rate. */
  count: number;
  sum: number;
  min: number;
  max: number;
  /** Raw observations seen, and a uniform sample of them for percentiles. */
  seen: number;
  reservoir: number[];
}
interface SetSeries extends Series {
  members: Set<string>;
}
interface CheckSeries extends Series {
  status: number;
  timestamp: number | null;
}

export interface StatsdAggregatorOptions {
  /** Window length: points are stamped with the start of their window. */
  flushMs: number;
  /** Quantiles written as gauges for timers and histograms (default median and p95). */
  percentiles?: number[];
  /** Distinct series held at once (including remembered gauges); new series beyond it are dropped. */
  maxSeries?: number;
  /** Gauges that are not updated for this long are forgotten (the base for relative updates resets to 0). */
  gaugeTtlMs?: number;
  /** Observations kept per timer/histogram and window for percentiles (uniform reservoir sample). */
  reservoirSize?: number;
  /** Members counted per set and window. */
  maxSetSize?: number;
}

export interface StatsdFlush extends Converted<MetricSample> {
  /** Datagram bytes received in the window. */
  bytes: number;
  /** Samples dropped because the series limit was reached. */
  dropped: number;
  /** DogStatsD events received in the window (without `d:` they carry their receive time). */
  events: StatsdEvent[];
  /** Events dropped because the window already held MAX_EVENTS. */
  droppedEvents: number;
}

function seriesKey(name: string, tags: Record<string, string>, host: string | null): string {
  const keys = Object.keys(tags);
  if (keys.length > 1) keys.sort();
  let k = `${name}\u0000${host ?? ''}`;
  for (const t of keys) k += `\u0000${t}=${tags[t]}`;
  return k;
}

/** Linear interpolation between the closest ranks of a sorted sample. */
function quantile(sorted: Float64Array, q: number): number {
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** 0.5 → "median", 0.95 → "95percentile", 0.999 → "999percentile" (DogStatsD naming). */
export function percentileSuffix(q: number): string {
  if (q === 0.5) return 'median';
  return `${String(Number((q * 100).toFixed(4))).replace('.', '')}percentile`;
}

/** Aggregates parsed datagrams into one point per series and window (StatsD flush semantics). */
export class StatsdAggregator {
  private counters = new Map<string, CounterSeries>();
  private gauges = new Map<string, GaugeSeries>();
  private timers = new Map<string, TimerSeries>();
  private sets = new Map<string, SetSeries>();
  private checks = new Map<string, CheckSeries>();
  private direct: MetricSample[] = [];
  private invalid = 0;
  private errors: string[] = [];
  private bytes = 0;
  private dropped = 0;
  private events: StatsdEvent[] = [];
  private droppedEvents = 0;
  private windowStart: number;
  private readonly opts: Required<StatsdAggregatorOptions>;

  constructor(opts: StatsdAggregatorOptions, now = Date.now()) {
    this.opts = {
      percentiles: [0.5, 0.95],
      maxSeries: 100_000,
      gaugeTtlMs: 3_600_000,
      reservoirSize: 2048,
      maxSetSize: 100_000,
      ...opts,
    };
    this.windowStart = this.align(now);
  }

  private align(t: number): number {
    return Math.floor(t / this.opts.flushMs) * this.opts.flushMs;
  }

  /** Series currently held. */
  get size(): number {
    return this.counters.size + this.gauges.size + this.timers.size + this.sets.size + this.checks.size + this.direct.length;
  }

  private room(): boolean {
    if (this.size < this.opts.maxSeries) return true;
    this.dropped++;
    return false;
  }

  add(packet: StatsdPacket, bytes = 0, now = Date.now()): void {
    this.bytes += bytes;
    this.invalid += packet.invalid;
    for (const e of packet.errors) if (this.errors.length < MAX_ERRORS && !this.errors.includes(e)) this.errors.push(e);
    for (const s of packet.samples) this.addSample(s, now);
    for (const c of packet.checks) {
      const key = seriesKey(c.name, c.tags, c.host);
      const cur = this.checks.get(key);
      if (cur) {
        cur.status = c.status;
        cur.timestamp = c.timestamp;
      } else if (this.room()) this.checks.set(key, { name: c.name, tags: c.tags, host: c.host, status: c.status, timestamp: c.timestamp });
    }
    for (const e of packet.eventItems) {
      if (this.events.length < MAX_EVENTS) this.events.push(e.timestamp === null ? { ...e, timestamp: now } : e);
      else this.droppedEvents++;
    }
  }

  private addSample(s: StatsdSample, now: number): void {
    if (s.timestamp !== null) {
      if (this.room()) {
        const count = s.type === 'c';
        this.direct.push({ name: s.name, kind: count ? 'count' : 'gauge', timestamp: s.timestamp, value: count ? s.value / s.rate : s.value, tags: { ...s.tags }, host: s.host });
      }
      return;
    }
    const key = seriesKey(s.name, s.tags, s.host);
    switch (s.type) {
      case 'c': {
        let c = this.counters.get(key);
        if (!c) {
          if (!this.room()) return;
          c = { name: s.name, tags: s.tags, host: s.host, sum: 0 };
          this.counters.set(key, c);
        }
        c.sum += s.value / s.rate;
        return;
      }
      case 'g': {
        let g = this.gauges.get(key);
        if (!g) {
          if (!this.room()) return;
          g = { name: s.name, tags: s.tags, host: s.host, value: 0, touched: false, seenAt: now };
          this.gauges.set(key, g);
        }
        g.value = s.relative ? g.value + s.value : s.value;
        g.touched = true;
        g.seenAt = now;
        return;
      }
      case 's': {
        let set = this.sets.get(key);
        if (!set) {
          if (!this.room()) return;
          set = { name: s.name, tags: s.tags, host: s.host, members: new Set() };
          this.sets.set(key, set);
        }
        if (set.members.size < this.opts.maxSetSize) set.members.add(s.member ?? '');
        return;
      }
      default: {
        let t = this.timers.get(key);
        if (!t) {
          if (!this.room()) return;
          t = { name: s.name, tags: s.tags, host: s.host, type: s.type, count: 0, sum: 0, min: Infinity, max: -Infinity, seen: 0, reservoir: [] };
          this.timers.set(key, t);
        }
        const weight = 1 / s.rate;
        t.count += weight;
        t.sum += s.value * weight;
        if (s.value < t.min) t.min = s.value;
        if (s.value > t.max) t.max = s.value;
        t.seen++;
        if (t.reservoir.length < this.opts.reservoirSize) t.reservoir.push(s.value);
        else {
          const j = Math.floor(Math.random() * t.seen);
          if (j < this.opts.reservoirSize) t.reservoir[j] = s.value;
        }
      }
    }
  }

  /** Closes the current window: returns its points (stamped with the window start) and starts a new one. */
  flush(now = Date.now()): StatsdFlush {
    const ts = this.windowStart;
    const records: MetricSample[] = this.direct;
    const point = (s: Series, name: string, kind: MetricSample['kind'], value: number): MetricSample => ({
      name,
      kind,
      timestamp: ts,
      value,
      tags: { ...s.tags },
      host: s.host,
    });
    for (const c of this.counters.values()) records.push(point(c, c.name, 'count', c.sum));
    for (const g of this.gauges.values()) {
      if (!g.touched) continue;
      records.push(point(g, g.name, 'gauge', g.value));
      g.touched = false;
    }
    for (const t of this.timers.values()) {
      const unit = t.type === 'ms' ? 'ms' : null;
      records.push({ ...point(t, t.name, 'distribution', t.sum / t.count), summary: { count: t.count, sum: t.sum, min: t.min, max: t.max }, unit });
      if (t.type === 'd' || !t.reservoir.length) continue;
      const sorted = Float64Array.from(t.reservoir).sort();
      for (const q of this.opts.percentiles) records.push({ ...point(t, `${t.name}.${percentileSuffix(q)}`, 'gauge', quantile(sorted, q)), unit });
    }
    for (const s of this.sets.values()) records.push(point(s, s.name, 'gauge', s.members.size));
    for (const c of this.checks.values()) records.push({ ...point(c, `${c.name}.status`, 'gauge', c.status), timestamp: c.timestamp ?? ts });

    const result: StatsdFlush = {
      records,
      invalid: this.invalid,
      errors: this.errors,
      bytes: this.bytes,
      dropped: this.dropped,
      events: this.events,
      droppedEvents: this.droppedEvents,
    };
    this.counters = new Map();
    this.timers = new Map();
    this.sets = new Map();
    this.checks = new Map();
    this.direct = [];
    this.invalid = 0;
    this.errors = [];
    this.bytes = 0;
    this.dropped = 0;
    this.events = [];
    this.droppedEvents = 0;
    for (const [key, g] of this.gauges) if (now - g.seenAt > this.opts.gaugeTtlMs) this.gauges.delete(key);
    this.windowStart = Math.max(this.align(now), ts);
    return result;
  }
}

// ---------------------------------------------------------------- UDP listener

/** Records kept for one more attempt when the store is unavailable (UDP senders cannot retry). */
const MAX_RETRY = 50_000;
const RECV_BUFFER = 4 * 1024 * 1024;

export class StatsdListener {
  readonly aggregator: StatsdAggregator;
  /** Datagrams received since start. */
  packets = 0;
  private socket: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private retry: MetricSample[] = [];
  private retryEvents: StatsdEvent[] = [];
  private flushing: Promise<void> = Promise.resolve();
  private stopping: Promise<void> | null = null;

  constructor(
    private readonly ctx: Ctx,
    readonly config: StatsdConfig,
  ) {
    this.aggregator = new StatsdAggregator({ flushMs: config.flushMs, percentiles: config.percentiles });
  }

  /** The bound UDP port (useful with port 0), or null when not listening. */
  get port(): number | null {
    return this.socket ? this.socket.address().port : null;
  }

  async start(): Promise<void> {
    if (this.socket) return;
    if (this.stopping) await this.stopping;
    const { host, port } = this.config;
    const socket = dgram.createSocket({ type: net.isIPv6(host) ? 'udp6' : 'udp4' });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(port, host, () => {
          socket.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      try {
        socket.close();
      } catch {
        // never bound
      }
      throw new Error(`cannot listen on udp://${host}:${port}: ${errorMessage(err)}`);
    }
    socket.on('error', (err) => this.ctx.log.warn(`intake: StatsD socket error: ${errorMessage(err)}`));
    socket.on('message', (msg) => this.receive(msg));
    try {
      socket.setRecvBufferSize(RECV_BUFFER);
    } catch {
      // The OS limit applies.
    }
    this.socket = socket;
    this.stopping = null;
    this.schedule();
    this.ctx.log.info(`StatsD listening on udp://${host}:${this.port} (flush every ${this.config.flushMs / 1000}s)`);
  }

  /** Handles one datagram. */
  receive(msg: Buffer, now = Date.now()): void {
    this.packets++;
    this.aggregator.add(parseStatsd(msg.toString('utf8'), { relativeGauges: this.config.relativeGauges }), msg.length, now);
  }

  private schedule(): void {
    if (!this.socket) return;
    const every = this.config.flushMs;
    // Flush just after each wall-clock window boundary so points line up across instances.
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().finally(() => this.schedule());
    }, every - (Date.now() % every) + 20);
    this.timer.unref();
  }

  /** Writes the current window (flushes never overlap). */
  flush(): Promise<void> {
    const run = this.flushing.then(() => this.flushOnce());
    this.flushing = run.catch(() => undefined);
    return run;
  }

  private async flushOnce(): Promise<void> {
    const f = this.aggregator.flush();
    await this.storeEvents(f);
    const records = this.retry.length ? [...this.retry, ...f.records] : f.records;
    this.retry = [];
    if (f.dropped) this.ctx.log.warn(`intake: StatsD dropped ${f.dropped} samples (too many distinct series)`);
    if (!records.length && !f.invalid && !f.bytes) return;
    try {
      await deliver(this.ctx, 'metrics', 'statsd', { records, invalid: f.invalid, errors: f.errors }, f.bytes);
    } catch (err) {
      // Only this window's points are kept, so a long outage cannot grow the buffer.
      this.retry = f.records.slice(0, MAX_RETRY);
      this.ctx.log.warn(`intake: storing ${records.length} StatsD points failed (${errorMessage(err)}); retrying with the next flush`);
    }
  }

  /** Writes the window's events as change events; those not written get one more attempt with the next flush. */
  private async storeEvents(f: StatsdFlush): Promise<void> {
    if (f.droppedEvents) this.ctx.log.warn(`intake: StatsD dropped ${f.droppedEvents} events (more than ${MAX_EVENTS} in one window)`);
    const events = this.retryEvents.length ? [...this.retryEvents, ...f.events] : f.events;
    this.retryEvents = [];
    const now = Date.now();
    let i = 0;
    try {
      for (; i < events.length; i++) await writeChangeEvent(this.ctx, statsdChangeEvent(events[i]!, now));
    } catch (err) {
      this.retryEvents = events.slice(i, i + MAX_EVENTS);
      this.ctx.log.warn(`intake: storing ${events.length - i} StatsD events failed (${errorMessage(err)}); retrying with the next flush`);
    }
  }

  /** Closes the socket and writes what is pending (idempotent). */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const socket = this.socket;
    if (!socket) return Promise.resolve();
    this.socket = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stopping = (async () => {
      await new Promise<void>((resolve) => socket.close(() => resolve()));
      await this.flush().catch((err: unknown) => this.ctx.log.warn(`intake: final StatsD flush failed: ${errorMessage(err)}`));
    })();
    return this.stopping;
  }
}

const listeners = new WeakMap<Ctx, StatsdListener | null>();

/** The instance's StatsD listener, or null when VIGIL_STATSD_PORT is not set. */
export function statsdListener(ctx: Ctx): StatsdListener | null {
  if (!listeners.has(ctx)) {
    const config = statsdConfig();
    listeners.set(ctx, config ? new StatsdListener(ctx, config) : null);
  }
  return listeners.get(ctx) ?? null;
}
