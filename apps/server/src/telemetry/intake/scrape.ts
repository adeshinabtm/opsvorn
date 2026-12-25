// Prometheus-style scraping: the leader instance fetches each enabled target's metrics endpoint on
// its interval and stores the samples as Opsvorn metrics (usage source "scrape"). Like Prometheus,
// every scrape also records `up`, `scrape_duration_seconds` and `scrape_samples_scraped`.
import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { scrapeTargets } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage, waitText } from '../../lib/util';
import type { ScrapePreview, ScrapeStatus } from '../../shared/intake';
import type { MetricSample } from '../types';
import { cumulativeTracker, deliver, type Delivery } from './deliver';
import type { Converted } from './otlp-convert';
import { convertPromSamples, countFamilies, familyOf, isOpenMetrics, type PromParse, parsePromText } from './promtext';
import { openHeaders, SECRET_HEADER } from './secrets';

export type ScrapeTargetRow = typeof scrapeTargets.$inferSelect;

export const SCRAPE_USER_AGENT = 'Opsvorn-Scraper/0.1';
const ACCEPT = 'text/plain;version=0.0.4;q=0.9,application/openmetrics-text;version=1.0.0;q=0.8,*/*;q=0.1';
const MAX_REDIRECTS = 5;
const PREVIEW_SAMPLES = 100;
const MB = 1024 * 1024;

function envInt(name: string, def: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, Math.round(n))) : def;
}

/** OPSVORN_SCRAPE_MAX_MB, OPSVORN_SCRAPE_SAMPLE_LIMIT and OPSVORN_SCRAPE_CONCURRENCY. */
export function scrapeLimits() {
  return {
    maxBytes: envInt('OPSVORN_SCRAPE_MAX_MB', 32, 1, 512) * MB,
    sampleLimit: envInt('OPSVORN_SCRAPE_SAMPLE_LIMIT', 200_000, 100, 5_000_000),
    concurrency: envInt('OPSVORN_SCRAPE_CONCURRENCY', 8, 1, 64),
  };
}

export class ScrapeError extends Error {
  constructor(
    message: string,
    readonly statusCode: number | null = null,
  ) {
    super(message);
  }
}

export interface FetchedMetrics {
  statusCode: number;
  contentType: string | null;
  text: string;
  /** Decompressed body size. */
  bytes: number;
}

export interface FetchMetricsOptions {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

interface RawResponse {
  statusCode: number;
  statusMessage: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);

function requestOnce(url: URL, headers: Record<string, string>, maxBytes: number, signal: AbortSignal): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method: 'GET', headers, signal }, (res) => {
      const statusCode = res.statusCode ?? 0;
      const done = (body: Buffer) => resolve({ statusCode, statusMessage: res.statusMessage ?? '', headers: res.headers, body });
      if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
        res.resume();
        done(Buffer.alloc(0));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new ScrapeError(`The response exceeds ${Math.round(maxBytes / MB)} MB`, statusCode));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => done(Buffer.concat(chunks)));
      res.on('error', reject);
      res.on('close', () => {
        if (!res.complete) reject(new ScrapeError('The connection closed before the response was complete', statusCode));
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function decompress(body: Buffer, encoding: string, maxBytes: number): Promise<Buffer> {
  const enc = encoding.trim().toLowerCase();
  if (!enc || enc === 'identity') return body;
  if (enc !== 'gzip' && enc !== 'x-gzip' && enc !== 'deflate') throw new ScrapeError(`Unsupported response encoding "${enc.slice(0, 40)}"`);
  try {
    if (enc === 'deflate') return await inflate(body, { maxOutputLength: maxBytes }).catch(() => inflateRaw(body, { maxOutputLength: maxBytes }));
    return await gunzip(body, { maxOutputLength: maxBytes });
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw new ScrapeError(`The decompressed response exceeds ${Math.round(maxBytes / MB)} MB`);
    throw new ScrapeError(`Could not decompress the ${enc} response: ${errorMessage(err)}`);
  }
}

function networkError(err: unknown, url: URL): string {
  const code = (err as { code?: string }).code ?? '';
  const where = url.host;
  switch (code) {
    case 'ECONNREFUSED':
      return `Connection refused by ${where}`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `Could not resolve host "${url.hostname}"`;
    case 'ECONNRESET':
      return `Connection reset by ${where}`;
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `Host ${where} is unreachable`;
    case 'ETIMEDOUT':
      return `Connection to ${where} timed out`;
    default:
      if (/CERT|SSL|TLS|SELF_SIGNED/i.test(code)) return `TLS error: ${errorMessage(err)}`;
      return errorMessage(err);
  }
}

/** GETs a metrics endpoint (following up to 5 redirects), returning the decompressed text. */
export async function fetchMetrics(o: FetchMetricsOptions): Promise<FetchedMetrics> {
  const maxBytes = o.maxBytes ?? scrapeLimits().maxBytes;
  const timeout = AbortSignal.timeout(o.timeoutMs);
  const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
  let url = new URL(o.url);
  let headers: Record<string, string> = {
    'user-agent': SCRAPE_USER_AGENT,
    accept: ACCEPT,
    'accept-encoding': 'gzip, deflate',
    'x-prometheus-scrape-timeout-seconds': String(o.timeoutMs / 1000),
  };
  for (const [k, v] of Object.entries(o.headers)) headers[k.toLowerCase()] = v;
  try {
    for (let hop = 0; ; hop++) {
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ScrapeError(`Unsupported URL scheme "${url.protocol}"`);
      const res = await requestOnce(url, headers, maxBytes, signal);
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (hop >= MAX_REDIRECTS) throw new ScrapeError(`Too many redirects (more than ${MAX_REDIRECTS})`, res.statusCode);
        const next = new URL(res.headers.location, url);
        // Credentials are only sent to the origin they were configured for.
        if (next.origin !== url.origin) headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !SECRET_HEADER.test(k)));
        url = next;
        continue;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new ScrapeError(`HTTP ${res.statusCode}${res.statusMessage ? ` ${res.statusMessage}` : ''}`, res.statusCode);
      }
      const body = await decompress(res.body, String(res.headers['content-encoding'] ?? ''), maxBytes);
      return { statusCode: res.statusCode, contentType: res.headers['content-type'] ?? null, text: body.toString('utf8'), bytes: body.length };
    }
  } catch (err) {
    if (timeout.aborted) throw new ScrapeError(`Timed out after ${waitText(o.timeoutMs)}`);
    if (o.signal?.aborted) throw new ScrapeError('The scrape was cancelled');
    if (err instanceof ScrapeError) throw err;
    throw new ScrapeError(networkError(err, url));
  }
}

const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

/** Why an exposition yielded nothing usable, or null when it has samples (or is legitimately empty). */
function emptyReason(parsed: PromParse, res: FetchedMetrics): string | null {
  if (parsed.samples.length || !parsed.errorCount) return null;
  if (/html/i.test(res.contentType ?? '') || /^\s*</.test(res.text)) return 'The response is HTML, not Prometheus metrics; check the URL path (usually /metrics)';
  if (/json/i.test(res.contentType ?? '') || /^\s*[[{]/.test(res.text)) return 'The response is JSON, not Prometheus metrics; check the URL path (usually /metrics)';
  return `No samples could be parsed (${parsed.errors[0]})`;
}

function instanceLabel(url: URL): string {
  return `${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
}

/** The `job` and `instance` labels added to every series of a target. */
export function targetLabels(row: Pick<ScrapeTargetRow, 'name' | 'url'>): Record<string, string> {
  return { job: row.name, instance: instanceLabel(new URL(row.url)) };
}

export interface ScrapeResult {
  status: ScrapeStatus;
  /** The failure, or a warning when the status is ok. */
  error: string | null;
  durationMs: number;
  sampleCount: number;
}

export interface ScrapeSource {
  /** Identifies the endpoint in the state kept for its counters. */
  id: string;
  name: string;
  url: string;
  /** The `instance` label, when it is not the host and port of the URL. */
  instance?: string;
  tags: Record<string, string>;
  host: string | null;
  metricPrefix?: string | null;
}

/**
 * Stores what an endpoint answered, or that it did not (`failure`), with the `up` metric Prometheus
 * users expect. `unavailable` is set when the store could not take it.
 */
export async function storeScrape(
  ctx: Ctx, source: ScrapeSource, res: FetchedMetrics | null, failure: string | null, durationMs: number, now = Date.now(),
): Promise<ScrapeResult & { unavailable?: unknown }> {
  const labels = targetLabels(source);
  if (source.instance) labels.instance = source.instance;
  const { tags, host } = source;
  let status: ScrapeStatus = res ? 'ok' : 'error';
  let error = failure;
  let sampleCount = 0;
  let lineErrors = 0;
  let converted: Converted<MetricSample> & { undo?: () => void } = { records: [], invalid: 0, errors: [] };
  if (res) {
    try {
      const parsed = parsePromText(res.text, { openMetrics: isOpenMetrics(res.contentType), maxSamples: scrapeLimits().sampleLimit });
      sampleCount = parsed.samples.length;
      lineErrors = parsed.errorCount;
      const tracker = cumulativeTracker(ctx);
      const { result: c, undo } = tracker.record(() =>
        convertPromSamples(parsed, { tracker, seriesPrefix: `scrape|${source.id}|${source.url}|`, now, metricPrefix: source.metricPrefix, targetLabels: labels, tags, host }),
      );
      converted = { records: c.records, invalid: c.invalid + parsed.errorCount, errors: [...parsed.errors, ...c.errors].slice(0, 5), undo };
      const empty = emptyReason(parsed, res);
      if (empty) {
        status = 'error';
        error = empty;
      } else if (parsed.errorCount) error = `${plural(parsed.errorCount, 'line')} could not be parsed (${parsed.errors[0]})`;
    } catch (err) {
      status = 'error';
      error = errorMessage(err);
    }
  }
  const synthetic = (name: string, value: number): MetricSample => ({ name, kind: 'gauge', timestamp: now, value, tags: { ...labels, ...tags }, host });
  converted.records.push(synthetic('up', status === 'ok' ? 1 : 0), synthetic('scrape_duration_seconds', durationMs / 1000), synthetic('scrape_samples_scraped', sampleCount));
  let d: Delivery;
  try {
    d = await deliver(ctx, 'metrics', 'scrape', converted, res?.bytes ?? 0, sampleCount + lineErrors + 3);
  } catch (err) {
    return { status: 'error', error: errorMessage(err), durationMs, sampleCount, unavailable: err };
  }
  const storeRejected = d.rejected - converted.invalid;
  const reason = d.errors.find((e) => !converted.errors.includes(e));
  if (storeRejected > 0 && !error) error = `${plural(storeRejected, 'sample')} rejected by storage${reason ? ` (${reason})` : ''}`;
  return { status, error, durationMs, sampleCount };
}

/**
 * Scrapes a target once, stores the samples and records the outcome on the target. Returns null
 * (recording nothing) when `signal` cancelled the scrape.
 */
export async function scrapeTarget(ctx: Ctx, row: ScrapeTargetRow, signal?: AbortSignal): Promise<ScrapeResult | null> {
  const now = Date.now();
  const t0 = performance.now();
  const tags = row.tags ?? {};
  let res: FetchedMetrics | null = null;
  let failure: string | null = null;
  try {
    res = await fetchMetrics({ url: row.url, headers: openHeaders(ctx.secret, row.headers ?? {}), timeoutMs: row.timeoutMs, maxBytes: scrapeLimits().maxBytes, signal });
  } catch (err) {
    if (signal?.aborted) return null;
    failure = errorMessage(err);
  }
  const durationMs = Math.round(performance.now() - t0);
  const source = { id: row.id, name: row.name, url: row.url, tags, host: tags.host || null, metricPrefix: row.metricPrefix };
  const { status, error, sampleCount } = await storeScrape(ctx, source, res, failure, durationMs, now);
  await ctx.db
    .update(scrapeTargets)
    .set({ lastScrapeAt: new Date(now), lastStatus: status, lastError: error ? error.slice(0, 1000) : null, lastDurationMs: durationMs, lastSampleCount: sampleCount })
    .where(eq(scrapeTargets.id, row.id));
  return { status, error, durationMs, sampleCount };
}

const formatValue = (v: number) => (Number.isNaN(v) ? 'NaN' : v === Infinity ? '+Inf' : v === -Infinity ? '-Inf' : String(v));

/** Fetches and parses a target once without storing anything ("test scrape"). */
export async function previewScrape(input: { url: string; headers: Record<string, string>; timeoutMs: number }): Promise<ScrapePreview> {
  const limits = scrapeLimits();
  const t0 = performance.now();
  const failed = (err: unknown, res?: FetchedMetrics): ScrapePreview => ({
    ok: false,
    statusCode: res?.statusCode ?? (err instanceof ScrapeError ? err.statusCode : null),
    durationMs: Math.round(performance.now() - t0),
    bytes: res?.bytes ?? 0,
    contentType: res?.contentType ?? null,
    sampleCount: 0,
    familyCount: 0,
    error: errorMessage(err),
    warnings: [],
    samples: [],
  });
  let res: FetchedMetrics;
  let parsed: PromParse;
  try {
    res = await fetchMetrics({ ...input, maxBytes: limits.maxBytes });
  } catch (err) {
    return failed(err);
  }
  const durationMs = Math.round(performance.now() - t0);
  try {
    parsed = parsePromText(res.text, { openMetrics: isOpenMetrics(res.contentType), maxSamples: limits.sampleLimit });
  } catch (err) {
    return failed(err, res);
  }
  const warnings = [...parsed.errors];
  if (parsed.errorCount > parsed.errors.length) warnings.push(`…and ${plural(parsed.errorCount - parsed.errors.length, 'more line')} that could not be parsed`);
  const error = emptyReason(parsed, res);
  return {
    ok: !error,
    statusCode: res.statusCode,
    durationMs,
    bytes: res.bytes,
    contentType: res.contentType,
    sampleCount: parsed.samples.length,
    familyCount: countFamilies(parsed),
    error,
    warnings,
    samples: parsed.samples.slice(0, PREVIEW_SAMPLES).map((s) => ({
      name: s.name,
      type: familyOf(s.name, parsed.families).family?.type ?? 'untyped',
      labels: s.labels,
      value: formatValue(s.value),
    })),
  };
}

// ---------------------------------------------------------------- scheduling

/** Runs due scrapes with bounded concurrency; scrapes in progress are cancelled on stop. */
export class ScrapeScheduler {
  private inflight = new Map<string, Promise<ScrapeResult | null>>();
  private controller = new AbortController();

  constructor(private readonly ctx: Ctx) {}

  get running(): number {
    return this.inflight.size;
  }

  start(): void {
    if (this.controller.signal.aborted) this.controller = new AbortController();
  }

  async stop(): Promise<void> {
    this.controller.abort();
    await Promise.allSettled([...this.inflight.values()]);
  }

  /** Starts the scrapes that are due (without waiting for them); returns how many started. */
  async tick(): Promise<number> {
    if (this.controller.signal.aborted) return 0;
    const { concurrency } = scrapeLimits();
    if (this.inflight.size >= concurrency) return 0;
    const now = Date.now();
    const due = await this.ctx.db
      .select()
      .from(scrapeTargets)
      .where(and(eq(scrapeTargets.enabled, true), or(isNull(scrapeTargets.nextScrapeAt), lte(scrapeTargets.nextScrapeAt, new Date(now)))))
      .orderBy(sql`${scrapeTargets.nextScrapeAt} asc nulls first`)
      .limit(concurrency + this.inflight.size);
    let started = 0;
    for (const row of due) {
      if (this.inflight.has(row.id)) continue;
      if (this.inflight.size >= concurrency || this.controller.signal.aborted) break;
      // Keep a steady cadence (no drift); after a long pause, resume from now.
      const interval = row.intervalSeconds * 1000;
      const planned = (row.nextScrapeAt?.getTime() ?? now) + interval;
      await this.ctx.db
        .update(scrapeTargets)
        .set({ nextScrapeAt: new Date(planned > now ? planned : now + interval) })
        .where(eq(scrapeTargets.id, row.id));
      void this.launch(row);
      started++;
    }
    return started;
  }

  /** Scrapes a target now, or waits for the scrape of it already in progress. */
  run(row: ScrapeTargetRow): Promise<ScrapeResult | null> {
    return this.inflight.get(row.id) ?? this.launch(row);
  }

  private launch(row: ScrapeTargetRow): Promise<ScrapeResult | null> {
    const p = scrapeTarget(this.ctx, row, this.controller.signal)
      .catch((err: unknown) => {
        this.ctx.log.warn(`scrape of "${row.name}" failed: ${errorMessage(err)}`);
        return null;
      })
      .finally(() => this.inflight.delete(row.id));
    this.inflight.set(row.id, p);
    return p;
  }
}

const schedulers = new WeakMap<Ctx, ScrapeScheduler>();

export function scrapeScheduler(ctx: Ctx): ScrapeScheduler {
  let s = schedulers.get(ctx);
  if (!s) {
    s = new ScrapeScheduler(ctx);
    schedulers.set(ctx, s);
  }
  return s;
}
