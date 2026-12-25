// Forwarder sinks: HTTP (NDJSON), Splunk HEC, Elasticsearch bulk, Datadog logs, syslog and OTLP/HTTP.
// Each turns queued items into requests and classifies failures (retry or dead-letter).
import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { PipelineSignal } from '../../../shared/pipelines';
import type { WorkingLog } from '../../logs/processors';
import type { SpanInput } from '../../types';
import type { DestinationConfigs, OpenSecrets } from './config';
import {
  datadogLog,
  elasticDocument,
  type EncodedItem,
  frameSyslog,
  item,
  logRecord,
  otlpBody,
  otlpLog,
  otlpSpan,
  spanRecord,
  splunkEvent,
  syslogLine,
} from './encode';
import { errorText, PermanentError, type SendOutcome } from './queue';

const gzip = promisify(zlib.gzip);

export type PipelineEvent = WorkingLog | SpanInput;

export interface Sink {
  encode(e: PipelineEvent, droppedBy: string | null): EncodedItem;
  send(items: EncodedItem[], signal: AbortSignal): Promise<SendOutcome>;
  /** Checks the connection (sends a test event or writes a test object). Returns a summary. */
  test(signal: AbortSignal): Promise<string>;
  close?(): void;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

interface HttpResult {
  status: number;
  text: string;
  bytes: number;
}

/** Sends a request; throws PermanentError for 4xx (except 408 and 429), a plain Error otherwise. */
export async function httpSend(
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string | Buffer; gzip?: boolean },
  signal: AbortSignal,
): Promise<HttpResult> {
  let body = init.body === undefined ? undefined : typeof init.body === 'string' ? Buffer.from(init.body) : init.body;
  const headers: Record<string, string> = { 'user-agent': 'Opsvorn-Pipelines/1.0', ...init.headers };
  if (body && init.gzip) {
    body = await gzip(body);
    headers['content-encoding'] = 'gzip';
  }
  let res: Response;
  try {
    res = await fetch(url, { method: init.method ?? 'POST', headers, body: body as unknown as BodyInit | undefined, signal, redirect: 'manual' });
  } catch (err) {
    throw new Error(`request failed: ${errorText(err)}`);
  }
  const text = (await res.text().catch(() => '')).slice(0, 4000);
  if (res.status >= 200 && res.status < 300) return { status: res.status, text, bytes: body?.length ?? 0 };
  if (res.status >= 300 && res.status < 400) {
    throw new PermanentError(`HTTP ${res.status}: redirected to ${res.headers.get('location') ?? 'another URL'}; use that URL instead`);
  }
  const detail = `HTTP ${res.status}${text ? `: ${oneLine(text).slice(0, 300)}` : ''}`;
  if (res.status === 408 || res.status === 429 || res.status >= 500) throw new Error(detail);
  throw new PermanentError(detail);
}

const joinUrl = (base: string, path: string) => `${base.replace(/\/+$/, '')}${path}`;

function testLog(): WorkingLog {
  return {
    timestamp: Date.now(),
    status: 'info',
    message: 'Opsvorn pipelines destination test',
    service: 'opsvorn',
    host: null,
    source: 'opsvorn',
    env: null,
    attributes: { opsvorn_test: true },
    tags: { opsvorn_test: 'true' },
    traceId: null,
    spanId: null,
  };
}

function testSpan(): SpanInput {
  const now = Date.now() * 1000;
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return {
    traceId: hex(32),
    spanId: hex(16),
    parentSpanId: null,
    service: 'opsvorn',
    name: 'opsvorn.pipelines.test',
    resource: 'destination test',
    kind: 'internal',
    startUs: now,
    durationUs: 1000,
    status: 'ok',
    attributes: { opsvorn_test: true },
    resourceAttributes: {},
    events: [],
    links: [],
  };
}

const testEvent = (signal: PipelineSignal): PipelineEvent => (signal === 'logs' ? testLog() : testSpan());

/** A sink whose test sends one test event through the normal path. */
function withTest(sink: Omit<Sink, 'test'>, signal: PipelineSignal, where: string): Sink {
  return {
    ...sink,
    async test(abort) {
      const out = await sink.send([sink.encode(testEvent(signal), null)], abort);
      if (out.rejected) throw new PermanentError(out.error ?? 'the test event was rejected');
      if (out.retry?.length) throw new Error(out.error ?? 'the test event was not accepted');
      return `Sent a test ${signal === 'logs' ? 'log' : 'span'} to ${where}`;
    },
  };
}

// ---------------------------------------------------------------- HTTP

export function httpSink(signal: PipelineSignal, cfg: DestinationConfigs['http'], secrets: OpenSecrets): Sink {
  return withTest(
    {
      encode: (e, droppedBy) =>
        signal === 'logs'
          ? item(JSON.stringify(logRecord(e as WorkingLog, droppedBy)), (e as WorkingLog).timestamp)
          : item(JSON.stringify(spanRecord(e as SpanInput, droppedBy)), (e as SpanInput).startUs / 1000),
      async send(items, abort) {
        const body = `${items.map((i) => i.text).join('\n')}\n`;
        const res = await httpSend(
          cfg.url,
          { method: cfg.method, headers: { 'content-type': 'application/x-ndjson', ...(secrets.headers ?? {}) }, body, gzip: cfg.compression === 'gzip' },
          abort,
        );
        return { sent: items.length, bytes: res.bytes };
      },
    },
    signal,
    new URL(cfg.url).host,
  );
}

// ---------------------------------------------------------------- Splunk HEC

export function splunkSink(signal: PipelineSignal, cfg: DestinationConfigs['splunk_hec'], secrets: OpenSecrets): Sink {
  if (!secrets.token) throw new PermanentError('The HEC token is not set');
  const url = /\/services\/collector/.test(new URL(cfg.url).pathname) ? cfg.url : joinUrl(cfg.url, '/services/collector/event');
  return withTest(
    {
      encode: (e, droppedBy) => splunkEvent(signal, e, droppedBy, cfg),
      async send(items, abort) {
        const res = await httpSend(url, { headers: { 'content-type': 'application/json', authorization: `Splunk ${secrets.token}` }, body: items.map((i) => i.text).join('\n') }, abort);
        return { sent: items.length, bytes: res.bytes };
      },
    },
    signal,
    `Splunk HEC at ${new URL(url).host}`,
  );
}

// ---------------------------------------------------------------- Elasticsearch

interface BulkItem {
  status?: number;
  error?: { type?: string; reason?: string } | string;
}

function elasticAuth(cfg: DestinationConfigs['elasticsearch'], secrets: OpenSecrets): Record<string, string> {
  if (cfg.auth === 'basic') {
    if (!cfg.username) throw new PermanentError('A username is required for basic authentication');
    return { authorization: `Basic ${Buffer.from(`${cfg.username}:${secrets.password ?? ''}`).toString('base64')}` };
  }
  if (cfg.auth === 'api_key') {
    if (!secrets.apiKey) throw new PermanentError('The API key is not set');
    return { authorization: `ApiKey ${secrets.apiKey}` };
  }
  return {};
}

export function elasticSink(signal: PipelineSignal, cfg: DestinationConfigs['elasticsearch'], secrets: OpenSecrets): Sink {
  const auth = elasticAuth(cfg, secrets);
  const bulk = joinUrl(cfg.url, `/_bulk${cfg.pipeline ? `?pipeline=${encodeURIComponent(cfg.pipeline)}` : ''}`);
  return {
    encode: (e, droppedBy) => elasticDocument(signal, e, droppedBy, cfg.index),
    async send(items, abort) {
      const res = await httpSend(bulk, { headers: { 'content-type': 'application/x-ndjson', ...auth }, body: `${items.map((i) => i.text).join('\n')}\n` }, abort);
      let parsed: { errors?: boolean; items?: Array<Record<string, BulkItem>> };
      try {
        parsed = JSON.parse(res.text || '{}');
      } catch {
        return { sent: items.length, bytes: res.bytes };
      }
      if (!parsed.errors || !Array.isArray(parsed.items)) return { sent: items.length, bytes: res.bytes };
      const retry: EncodedItem[] = [];
      let rejected = 0;
      let error = '';
      parsed.items.forEach((entry, i) => {
        const r = entry ? Object.values(entry)[0] : undefined;
        const status = r?.status ?? 200;
        if (status < 300) return;
        const reason = typeof r?.error === 'string' ? r.error : [r?.error?.type, r?.error?.reason].filter(Boolean).join(': ');
        error ||= `HTTP ${status}${reason ? `: ${reason}` : ''}`;
        if (status === 429 && items[i]) retry.push(items[i]!);
        else rejected++;
      });
      const sent = Math.max(0, items.length - retry.length - rejected);
      return { sent, bytes: res.bytes, retry, rejected, ...(error ? { error: error.slice(0, 300) } : {}) };
    },
    async test(abort) {
      const res = await httpSend(cfg.url, { method: 'GET', headers: auth }, abort);
      try {
        const info = JSON.parse(res.text) as { cluster_name?: string; version?: { number?: string; distribution?: string } };
        const product = info.version?.distribution === 'opensearch' ? 'OpenSearch' : 'Elasticsearch';
        return `Connected to ${product}${info.version?.number ? ` ${info.version.number}` : ''}${info.cluster_name ? ` (cluster ${info.cluster_name})` : ''}`;
      } catch {
        return `Connected to ${new URL(cfg.url).host}`;
      }
    },
  };
}

// ---------------------------------------------------------------- Datadog

export function datadogSink(cfg: DestinationConfigs['datadog'], secrets: OpenSecrets): Sink {
  if (!secrets.apiKey) throw new PermanentError('The Datadog API key is not set');
  const url = cfg.url || `https://http-intake.logs.${cfg.site}/api/v2/logs`;
  return withTest(
    {
      encode: (e, droppedBy) => datadogLog(e as WorkingLog, droppedBy),
      async send(items, abort) {
        const res = await httpSend(
          url,
          { headers: { 'content-type': 'application/json', 'dd-api-key': secrets.apiKey as string }, body: `[${items.map((i) => i.text).join(',')}]`, gzip: cfg.compression === 'gzip' },
          abort,
        );
        return { sent: items.length, bytes: res.bytes };
      },
    },
    'logs',
    `Datadog (${new URL(url).host})`,
  );
}

// ---------------------------------------------------------------- OTLP/HTTP

export function otlpSink(signal: PipelineSignal, cfg: DestinationConfigs['otlp'], secrets: OpenSecrets): Sink {
  const path = signal === 'logs' ? '/v1/logs' : '/v1/traces';
  const url = new URL(cfg.endpoint).pathname.endsWith(path) ? cfg.endpoint : joinUrl(cfg.endpoint, path);
  return withTest(
    {
      encode: (e, droppedBy) => (signal === 'logs' ? otlpLog(e as WorkingLog, droppedBy) : otlpSpan(e as SpanInput, droppedBy)),
      async send(items, abort) {
        const res = await httpSend(url, { headers: { 'content-type': 'application/json', ...(secrets.headers ?? {}) }, body: otlpBody(signal, items), gzip: cfg.compression === 'gzip' }, abort);
        // Partial success: the collector names how many records it rejected.
        let rejected = 0;
        let error: string | undefined;
        try {
          const body = JSON.parse(res.text || '{}') as { partialSuccess?: { rejectedLogRecords?: string | number; rejectedSpans?: string | number; errorMessage?: string } };
          const p = body.partialSuccess;
          rejected = Math.min(items.length, Number(p?.rejectedLogRecords ?? p?.rejectedSpans ?? 0) || 0);
          if (rejected) error = p?.errorMessage || `${rejected} records rejected`;
        } catch {
          rejected = 0;
        }
        return { sent: items.length - rejected, bytes: res.bytes, ...(rejected ? { rejected, error } : {}) };
      },
    },
    signal,
    `the collector at ${new URL(url).host}`,
  );
}

// ---------------------------------------------------------------- syslog

const UDP_MAX_BYTES = 8192;

export function syslogSink(cfg: DestinationConfigs['syslog']): Sink {
  let socket: net.Socket | tls.TLSSocket | null = null;
  let udp: dgram.Socket | null = null;
  const where = `${cfg.protocol.toUpperCase()} ${cfg.host}:${cfg.port}`;

  const connect = (abort: AbortSignal) =>
    new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      const s =
        cfg.protocol === 'tls'
          ? tls.connect({ host: cfg.host, port: cfg.port, servername: net.isIP(cfg.host) ? undefined : cfg.host, rejectUnauthorized: cfg.tlsVerify })
          : net.connect({ host: cfg.host, port: cfg.port });
      const onAbort = () => s.destroy(new Error('connection timed out'));
      abort.addEventListener('abort', onAbort, { once: true });
      const done = (err?: Error) => {
        abort.removeEventListener('abort', onAbort);
        s.off('error', done);
        if (err) {
          s.destroy();
          reject(err);
        } else resolve(s);
      };
      s.once(cfg.protocol === 'tls' ? 'secureConnect' : 'connect', () => done());
      s.once('error', done);
    });

  const stream = async (abort: AbortSignal) => {
    if (socket && !socket.destroyed && socket.writable) return socket;
    const s = await connect(abort);
    s.setKeepAlive(true, 30_000);
    s.on('error', () => s.destroy());
    s.on('close', () => {
      if (socket === s) socket = null;
    });
    // Syslog receivers do not answer; anything they send is ignored.
    s.on('data', () => undefined);
    socket = s;
    return s;
  };

  const write = (s: net.Socket, data: Buffer, abort: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        s.destroy();
        reject(new Error('write timed out'));
      };
      abort.addEventListener('abort', onAbort, { once: true });
      s.write(data, (err) => {
        abort.removeEventListener('abort', onAbort);
        if (err) {
          s.destroy();
          reject(err);
        } else resolve();
      });
    });

  const sendUdp = async (lines: string[], abort: AbortSignal) => {
    if (!udp) {
      udp = dgram.createSocket(net.isIPv6(cfg.host) ? 'udp6' : 'udp4');
      udp.on('error', () => undefined);
      udp.unref();
    }
    const sock = udp;
    let bytes = 0;
    for (const line of lines) {
      if (abort.aborted) throw new Error('send timed out');
      const buf = Buffer.from(line).subarray(0, UDP_MAX_BYTES);
      bytes += buf.length;
      await new Promise<void>((resolve, reject) => sock.send(buf, cfg.port, cfg.host, (err) => (err ? reject(err) : resolve())));
    }
    return bytes;
  };

  const deliver = async (lines: string[], abort: AbortSignal): Promise<number> => {
    if (cfg.protocol === 'udp') return sendUdp(lines, abort);
    const data = Buffer.from(lines.map((l) => frameSyslog(l, cfg.framing)).join(''));
    const s = await stream(abort);
    await write(s, data, abort);
    return data.length;
  };

  return {
    encode: (e, droppedBy) => {
      const log = e as WorkingLog;
      return item(syslogLine(log, droppedBy, cfg), log.timestamp);
    },
    async send(items, abort) {
      const bytes = await deliver(
        items.map((i) => i.text),
        abort,
      );
      return { sent: items.length, bytes };
    },
    async test(abort) {
      await deliver([syslogLine(testLog(), null, cfg)], abort);
      return cfg.protocol === 'udp' ? `Sent a test message over ${where} (UDP cannot confirm delivery)` : `Connected and sent a test message over ${where}`;
    },
    close() {
      socket?.end();
      socket?.destroy();
      socket = null;
      udp?.close();
      udp = null;
    },
  };
}
