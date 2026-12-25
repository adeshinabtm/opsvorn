// Root intake endpoints for log shippers and metric agents that speak another product's API:
// Splunk HTTP Event Collector (/services/collector/…), the Elasticsearch bulk API
// (/elasticsearch/…) and InfluxDB line protocol (/api/v2/write, /write, /query, /ping, also under
// /influxdb/…). One scope per protocol so every response, errors included, is in that protocol's
// format. All use ingest keys, from the places each protocol's clients put credentials.
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx } from '../engine/context';
import { errorMessage, HttpError } from '../lib/util';
import { decodeBody, type IntakeLimits, intakeLimits, registerRawBodies } from '../telemetry/intake/body';
import { clip, isObject } from '../telemetry/intake/common';
import { deliver } from '../telemetry/intake/deliver';
import { authenticateKey, extractKeyFrom, type IntakePrincipal, MISSING_KEY_MESSAGE } from '../telemetry/intake/keys';
import { LruMap } from '../telemetry/shippers/common';
import {
  bulkResponse,
  docResponse,
  esClusterHealth,
  esContentType,
  esDocToLog,
  esEmptySearch,
  esError,
  esId,
  esInfo,
  esLicense,
  esVersion,
  esXpack,
  parseBulk,
} from '../telemetry/shippers/elasticsearch';
import { AckTracker, HEC, type HecDefaults, type HecParseResult, type HecStatus, parseAckRequest, parseHecEvents, parseHecRaw, validChannel } from '../telemetry/shippers/hec';
import { parseLineProtocol, parsePrecision } from '../telemetry/shippers/lineprotocol';
import type { Routes } from './helpers';

type AuthReason = 'missing' | 'malformed' | 'invalid' | 'forbidden';

/** A refused credential; each protocol renders it in its own error format. */
class AuthFailure extends HttpError {
  constructor(
    status: number,
    message: string,
    readonly reason: AuthReason,
  ) {
    super(status, message);
  }
}

/** Route option marking a route that needs no key (health checks, not-found catch-alls). */
const PUBLIC = { config: { public: true } };
const isPublic = (req: FastifyRequest) => Boolean((req.routeOptions.config as unknown as { public?: boolean } | undefined)?.public);

async function checkKey(ctx: Ctx, key: string | null): Promise<IntakePrincipal> {
  if (!key) throw new AuthFailure(401, MISSING_KEY_MESSAGE, 'missing');
  try {
    return await authenticateKey(ctx, key);
  } catch (err) {
    if (err instanceof HttpError && (err.statusCode === 401 || err.statusCode === 403)) {
      throw new AuthFailure(err.statusCode, err.message, err.statusCode === 401 ? 'invalid' : 'forbidden');
    }
    throw err;
  }
}

/** A query parameter as a trimmed string (the first one when repeated). */
function qs(req: FastifyRequest, name: string, max = 200): string | null {
  const v = (req.query as Record<string, unknown> | undefined)?.[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s.trim() ? s.trim().slice(0, max) : null;
}

function headerValue(req: FastifyRequest, name: string): string | null {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' ? s : null;
}

function statusOf(err: FastifyError): number {
  if (err instanceof HttpError) return err.statusCode;
  return err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
}

function tooLargeMessage(err: FastifyError, limits: IntakeLimits): string {
  return err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? `Request body exceeds ${Math.round(limits.maxBodyBytes / 1048576)} MB` : err.message;
}

function logFailure(ctx: Ctx, req: FastifyRequest, err: Error): void {
  // The URL may carry a key (?token=, ?p=, ?api-key=): log the route pattern only.
  ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'shippers intake'} failed: ${errorMessage(err)}`, err);
}

function bodyText(buf: Buffer): string {
  const text = buf.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// ---------------------------------------------------------------- Splunk HEC

/** `Authorization: Splunk` (or another scheme) without a token. */
const BARE_SCHEME_RE = /^(splunk|bearer|basic|token)$/i;

/** Splunk HTTP Event Collector under /services/collector, with Splunk's status codes and bodies. */
function hecPlugin(ctx: Ctx, limits: IntakeLimits) {
  return async (app: FastifyInstance) => {
    registerRawBodies(app, limits);
    const body = { bodyLimit: limits.maxBodyBytes };
    const principals = new WeakMap<FastifyRequest, IntakePrincipal>();
    const acks = new AckTracker();

    const send = (reply: FastifyReply, s: HecStatus, extra?: Record<string, unknown>) => reply.code(s.status).send({ text: s.text, code: s.code, ...extra });
    const notFound = (_req: FastifyRequest, reply: FastifyReply) => reply.code(404).send({ text: 'The requested URL was not found on this server.', code: 404 });
    const channelOf = (req: FastifyRequest) => headerValue(req, 'x-splunk-request-channel')?.trim() || qs(req, 'channel', 500);
    const ackKey = (req: FastifyRequest, channel: string) => `${principals.get(req)?.keyId ?? 'anonymous'}:${channel}`;

    app.addHook('onRequest', async (req) => {
      if (isPublic(req)) return;
      const auth = headerValue(req, 'authorization')?.trim();
      if (auth && BARE_SCHEME_RE.test(auth)) throw new AuthFailure(401, HEC.invalidAuthorization.text, 'malformed');
      principals.set(req, await checkKey(ctx, extractKeyFrom(req.headers, req.query) ?? qs(req, 'token', 500)));
    });

    app.setErrorHandler((err: FastifyError, req, reply) => {
      if (err instanceof AuthFailure) {
        return send(reply, err.reason === 'missing' ? HEC.tokenRequired : err.reason === 'malformed' ? HEC.invalidAuthorization : HEC.invalidToken);
      }
      const status = statusOf(err);
      if (status === 413) return reply.code(413).send({ text: tooLargeMessage(err, limits) });
      if (status === 503 || status === 429) {
        reply.header('retry-after', '30');
        return send(reply, HEC.serverBusy);
      }
      if (status >= 500) {
        if (!(err instanceof HttpError)) logFailure(ctx, req, err);
        return send(reply, HEC.internalError);
      }
      return reply.code(status).send({ text: err.message, code: HEC.invalidDataFormat.code });
    });

    async function store(p: HecParseResult, bytes: number): Promise<void> {
      const total = p.logs.length + p.metrics.length + p.invalid;
      if (!total) return;
      const logBytes = Math.round((bytes * p.logs.length) / total);
      if (p.logs.length) await deliver(ctx, 'logs', 'splunk', { records: p.logs, invalid: 0, errors: [] }, logBytes);
      if (p.metrics.length || p.invalid) await deliver(ctx, 'metrics', 'splunk', { records: p.metrics, invalid: p.invalid, errors: p.errors }, bytes - logBytes);
    }

    async function ingest(req: FastifyRequest, reply: FastifyReply, raw: boolean) {
      const channel = channelOf(req);
      if (channel && !validChannel(channel)) return send(reply, HEC.invalidChannel);
      const { buffer } = await decodeBody(req, limits);
      const defaults: HecDefaults = { host: qs(req, 'host'), source: qs(req, 'source'), sourcetype: qs(req, 'sourcetype'), index: qs(req, 'index') };
      const parsed = raw ? parseHecRaw(bodyText(buffer), defaults) : parseHecEvents(bodyText(buffer), defaults);
      // Like Splunk, events before a malformed one are kept.
      await store(parsed, buffer.length);
      if (parsed.failure) {
        const { error, event } = parsed.failure;
        return send(reply, error, error.code === HEC.noData.code ? undefined : { 'invalid-event-number': event });
      }
      return send(reply, HEC.success, channel ? { ackId: acks.issue(ackKey(req, channel)) } : undefined);
    }

    for (const path of ['/', '/event', '/event/1.0']) app.post(path, body, (req, reply) => ingest(req, reply, false));
    for (const path of ['/raw', '/raw/1.0']) app.post(path, body, (req, reply) => ingest(req, reply, true));

    app.post('/ack', body, async (req, reply) => {
      const channel = channelOf(req);
      if (!channel) return send(reply, HEC.channelMissing);
      if (!validChannel(channel)) return send(reply, HEC.invalidChannel);
      const { buffer } = await decodeBody(req, limits);
      const ids = parseAckRequest(bodyText(buffer));
      if (!ids) return send(reply, HEC.invalidDataFormat);
      return reply.code(200).send({ acks: acks.query(ackKey(req, channel), ids) });
    });

    for (const path of ['/health', '/health/1.0']) app.get(path, PUBLIC, async (_req, reply) => send(reply, HEC.healthy));
    app.all('/*', PUBLIC, notFound);
    app.setNotFoundHandler(notFound);
  };
}

// ---------------------------------------------------------------- Elasticsearch

/** An error with an Elasticsearch exception type. */
class EsFailure extends HttpError {
  constructor(
    status: number,
    readonly type: string,
    reason: string,
  ) {
    super(status, reason);
  }
}

const ES_CHALLENGES = ['Basic realm="security", charset="UTF-8"', 'Bearer realm="security"', 'ApiKey'];
/** Resources that shippers create at startup (templates, policies, pipelines, data streams). */
const ES_STUBS = ['_index_template', '_component_template', '_template', '_ilm/policy', '_ingest/pipeline', '_data_stream'] as const;
type StubKind = (typeof ES_STUBS)[number];
/** Stored stub bodies are kept up to this size (larger ones are acknowledged and stored empty). */
const STUB_BODY_MAX = 64 * 1024;

interface StoredStub {
  body: Record<string, unknown>;
  at: number;
}

function stubMissing(kind: StubKind, name: string): unknown {
  switch (kind) {
    case '_index_template':
      return esError(404, 'resource_not_found_exception', `index template matching [${name}] not found`);
    case '_component_template':
      return esError(404, 'resource_not_found_exception', `component template matching [${name}] not found`);
    case '_ilm/policy':
      return esError(404, 'resource_not_found_exception', `Lifecycle policy not found: ${name}`);
    case '_data_stream':
      return esError(404, 'index_not_found_exception', `no such index [${name}]`);
    default:
      return {};
  }
}

function stubFound(kind: StubKind, name: string, stored: StoredStub): unknown {
  switch (kind) {
    case '_index_template':
      return { index_templates: [{ name, index_template: stored.body }] };
    case '_component_template':
      return { component_templates: [{ name, component_template: stored.body }] };
    case '_ilm/policy':
      return { [name]: { version: 1, modified_date: new Date(stored.at).toISOString(), policy: isObject(stored.body.policy) ? stored.body.policy : stored.body } };
    case '_data_stream':
      return {
        data_streams: [
          { name, timestamp_field: { name: '@timestamp' }, indices: [], generation: 1, status: 'GREEN', template: name, hidden: false, system: false, allow_custom_routing: false },
        ],
      };
    default:
      return { [name]: stored.body };
  }
}

/**
 * Elasticsearch-compatible API under /elasticsearch: product check, bulk and single-document
 * writes (stored as logs), and acknowledging stubs for the template/policy calls shippers make.
 */
function esPlugin(ctx: Ctx, limits: IntakeLimits) {
  return async (app: FastifyInstance) => {
    registerRawBodies(app, limits);
    const body = { bodyLimit: limits.maxBodyBytes };
    const stubs = new LruMap<string, StoredStub>(200);
    const indices = new LruMap<string, number>(1000);
    const version = (req: FastifyRequest) => esVersion(req.headers, process.env.OPSVORN_ELASTICSEARCH_VERSION);
    const esPath = (req: FastifyRequest) => (req.url.split('?')[0] ?? '').replace(/^\/elasticsearch/, '') || '/';
    const noHandler = (req: FastifyRequest, reply: FastifyReply) =>
      reply.code(400).send({ error: `no handler found for uri [${clip(esPath(req), 300)}] and method [${req.method}]`, status: 400 });

    app.addHook('onRequest', async (req, reply) => {
      reply.header('x-elastic-product', 'Elasticsearch');
      reply.type(esContentType(req.headers));
      await checkKey(ctx, extractKeyFrom(req.headers, req.query));
    });
    // Fastify rewrites JSON media types (quoting parameters, adding a charset): send the exact one.
    app.addHook('onSend', async (req, reply, payload) => {
      reply.header('content-type', esContentType(req.headers));
      return payload;
    });

    app.setErrorHandler((err: FastifyError, req, reply) => {
      reply.type(esContentType(req.headers));
      if (err instanceof AuthFailure) {
        if (err.statusCode === 403) return reply.code(403).send(esError(403, 'security_exception', err.message));
        reply.header('www-authenticate', ES_CHALLENGES);
        const reason =
          err.reason === 'missing'
            ? `missing authentication credentials for REST request [${clip(esPath(req), 300)}]`
            : 'unable to authenticate with provided credentials and anonymous access is not allowed for this request';
        return reply.code(401).send(esError(401, 'security_exception', reason));
      }
      if (err instanceof EsFailure) return reply.code(err.statusCode).send(esError(err.statusCode, err.type, err.message));
      const status = statusOf(err);
      if (status === 413) return reply.code(413).send(esError(413, 'request_entity_too_large', tooLargeMessage(err, limits)));
      if (status === 503 || status === 429) reply.header('retry-after', '30');
      if (status === 429) return reply.code(429).send(esError(429, 'es_rejected_execution_exception', err.message));
      if (status === 503) return reply.code(503).send(esError(503, 'unavailable_shards_exception', err.message));
      if (status >= 500) {
        if (!(err instanceof HttpError)) logFailure(ctx, req, err);
        return reply.code(500).send(esError(500, 'exception', err instanceof HttpError ? err.message : 'Internal server error'));
      }
      return reply.code(status).send(esError(status, status === 400 ? 'parse_exception' : 'illegal_argument_exception', err.message));
    });

    /** The JSON object body of a request (`{}` when empty and `allowEmpty`). */
    async function jsonBody(req: FastifyRequest, errorType: string, allowEmpty: boolean): Promise<{ value: Record<string, unknown>; bytes: number }> {
      const { buffer } = await decodeBody(req, limits);
      const text = bodyText(buffer);
      if (!text.trim()) {
        if (allowEmpty) return { value: {}, bytes: 0 };
        throw new EsFailure(400, 'parse_exception', 'request body is required');
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch (err) {
        throw new EsFailure(400, errorType, `[1:1] failed to parse: ${clip((err as Error).message, 200)}`);
      }
      if (!isObject(value)) throw new EsFailure(400, errorType, 'failed to parse: the request body is not a JSON object');
      return { value, bytes: buffer.length };
    }

    app.get('/', async (req) => esInfo(version(req)));

    async function bulk(req: FastifyRequest, reply: FastifyReply) {
      const started = performance.now();
      const { index } = req.params as { index?: string };
      const { buffer } = await decodeBody(req, limits);
      const parsed = parseBulk(bodyText(buffer), index ?? null);
      if (parsed.failure) throw new EsFailure(400, parsed.failure.type, parsed.failure.reason);
      if (!parsed.items.length) throw new EsFailure(400, 'action_request_validation_exception', 'Validation Failed: 1: no requests added;');
      let invalid = 0;
      for (const item of parsed.items) if (item.error) invalid++;
      if (parsed.logs.length || invalid) await deliver(ctx, 'logs', 'elasticsearch', { records: parsed.logs, invalid, errors: parsed.errors }, buffer.length);
      for (const name of new Set(parsed.items.map((i) => i.index))) indices.set(name, Date.now());
      return reply.code(200).send(bulkResponse(parsed.items, performance.now() - started));
    }
    app.route({ method: ['POST', 'PUT'], url: '/_bulk', ...body, handler: bulk });
    app.route({ method: ['POST', 'PUT'], url: '/:index/_bulk', ...body, handler: bulk });

    async function indexDoc(req: FastifyRequest, reply: FastifyReply) {
      const { index, id } = req.params as { index: string; id?: string };
      const { value, bytes } = await jsonBody(req, 'document_parsing_exception', false);
      await deliver(ctx, 'logs', 'elasticsearch', { records: [esDocToLog(value, index)], invalid: 0, errors: [] }, bytes);
      indices.set(index, Date.now());
      return reply.code(201).send(docResponse(index, id ?? esId()));
    }
    app.post('/:index/_doc', body, indexDoc);
    app.route({ method: ['POST', 'PUT'], url: '/:index/_doc/:id', ...body, handler: indexDoc });
    app.route({ method: ['POST', 'PUT'], url: '/:index/_create/:id', ...body, handler: indexDoc });

    app.post('/:index/_update/:id', body, async (req, reply) => {
      const { index, id } = req.params as { index: string; id: string };
      const { value, bytes } = await jsonBody(req, 'document_parsing_exception', false);
      const doc = isObject(value.doc) ? value.doc : isObject(value.upsert) ? value.upsert : null;
      if (!doc) {
        if (value.script !== undefined) throw new EsFailure(400, 'illegal_argument_exception', 'scripted updates are not supported by Opsvorn');
        throw new EsFailure(400, 'action_request_validation_exception', 'Validation Failed: 1: script or doc is missing;');
      }
      await deliver(ctx, 'logs', 'elasticsearch', { records: [esDocToLog({ ...doc }, index)], invalid: 0, errors: [] }, bytes);
      indices.set(index, Date.now());
      return reply.code(200).send({ ...docResponse(index, id), result: 'updated' });
    });

    app.get('/_license', async () => esLicense());
    app.get('/_xpack', async (req) => esXpack(version(req)));
    app.get('/_cluster/health', async () => esClusterHealth());
    // Sniffing is not supported (the nodes list is empty): clients must disable it.
    const nodes = async () => ({ _nodes: { total: 0, successful: 0, failed: 0 }, cluster_name: 'opsvorn', nodes: {} });
    app.get('/_nodes', nodes);
    app.get('/_nodes/*', nodes);

    for (const kind of ES_STUBS) {
      const url = `/${kind}/:name`;
      const nameOf = (req: FastifyRequest) => (req.params as { name: string }).name;
      app.get(url, async (req, reply) => {
        const stored = stubs.get(`${kind}/${nameOf(req)}`);
        return stored ? stubFound(kind, nameOf(req), stored) : reply.code(404).send(stubMissing(kind, nameOf(req)));
      });
      app.route({
        method: ['PUT', 'POST'],
        url,
        ...body,
        handler: async (req) => {
          const { value, bytes } = await jsonBody(req, 'parse_exception', true);
          stubs.set(`${kind}/${nameOf(req)}`, { body: bytes <= STUB_BODY_MAX ? value : {}, at: Date.now() });
          return { acknowledged: true };
        },
      });
      app.delete(url, async (req) => {
        stubs.delete(`${kind}/${nameOf(req)}`);
        return { acknowledged: true };
      });
    }
    app.get('/_alias/:name', async (req, reply) => reply.code(404).send({ error: `alias [${(req.params as { name: string }).name}] missing`, status: 404 }));

    const search = async () => esEmptySearch();
    app.route({ method: ['GET', 'POST'], url: '/_search', ...body, handler: search });
    app.route({ method: ['GET', 'POST'], url: '/:index/_search', ...body, handler: search });
    const refresh = async () => ({ _shards: { total: 1, successful: 1, failed: 0 } });
    app.route({ method: ['GET', 'POST'], url: '/_refresh', handler: refresh });
    app.route({ method: ['GET', 'POST'], url: '/:index/_refresh', handler: refresh });

    const indexOf = (req: FastifyRequest) => (req.params as { index: string }).index;
    const missingIndex = (reply: FastifyReply, index: string) => reply.code(404).send(esError(404, 'index_not_found_exception', `no such index [${index}]`));
    app.get('/:index', async (req, reply) => {
      const index = indexOf(req);
      if (!indices.has(index)) return missingIndex(reply, index);
      return { [index]: { aliases: {}, mappings: {}, settings: { index: { number_of_shards: '1', number_of_replicas: '0', provided_name: index } } } };
    });
    app.put('/:index', body, async (req) => {
      await jsonBody(req, 'parse_exception', true);
      indices.set(indexOf(req), Date.now());
      return { acknowledged: true, shards_acknowledged: true, index: indexOf(req) };
    });
    app.delete('/:index', async (req) => {
      indices.delete(indexOf(req));
      return { acknowledged: true };
    });
    app.get('/:index/_mapping', async (req, reply) => (indices.has(indexOf(req)) ? { [indexOf(req)]: { mappings: {} } } : missingIndex(reply, indexOf(req))));
    app.get('/:index/_settings', async (req, reply) => (indices.has(indexOf(req)) ? { [indexOf(req)]: { settings: {} } } : missingIndex(reply, indexOf(req))));
    const acknowledge = async (req: FastifyRequest) => {
      await jsonBody(req, 'parse_exception', true);
      return { acknowledged: true };
    };
    app.route({ method: ['PUT', 'POST'], url: '/:index/_mapping', ...body, handler: acknowledge });
    app.put('/:index/_settings', body, acknowledge);

    app.all('/*', noHandler);
    app.setNotFoundHandler(noHandler);
  };
}

// ---------------------------------------------------------------- InfluxDB

/** Reported in X-Influxdb-Version: Opsvorn serves the InfluxDB 2.x write API and the 1.x compatibility API. */
const INFLUX_VERSION = 'v2.7.11';
const V2_CODES: Record<number, string> = {
  400: 'invalid',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not found',
  413: 'request too large',
  415: 'unsupported media type',
  429: 'too many requests',
  503: 'unavailable',
};

/**
 * InfluxDB write endpoints (2.x `/api/v2/write`, 1.x `/write`), `/ping` and a `/query` stub for
 * Telegraf's `CREATE DATABASE`. Registered at the root and under /influxdb (which also has
 * `/influxdb/health`).
 */
function influxPlugin(ctx: Ctx, limits: IntakeLimits, prefixed: boolean) {
  return async (app: FastifyInstance) => {
    registerRawBodies(app, limits);
    const body = { bodyLimit: limits.maxBodyBytes };

    app.addHook('onRequest', async (req, reply) => {
      reply.header('x-influxdb-version', INFLUX_VERSION);
      reply.header('x-influxdb-build', 'OSS');
      if (isPublic(req)) return;
      // 1.x clients may send credentials as ?u=&p= (the key is the password).
      await checkKey(ctx, extractKeyFrom(req.headers, req.query) ?? qs(req, 'p', 500) ?? qs(req, 'u', 500));
    });

    app.setErrorHandler((err: FastifyError, req, reply) => {
      const status = statusOf(err);
      const v2 = (req.routeOptions.url ?? req.url.split('?')[0] ?? '').includes('/api/v2/');
      let message = err.message;
      if (err instanceof AuthFailure) {
        if (status === 401) message = v2 ? 'unauthorized access' : err.reason === 'missing' ? 'unable to parse authentication credentials' : 'authorization failed';
      } else if (status === 413) message = tooLargeMessage(err, limits);
      else if (status >= 500 && !(err instanceof HttpError)) {
        logFailure(ctx, req, err);
        message = 'internal error';
      }
      if (status === 503 || status === 429) reply.header('retry-after', '30');
      if (v2) {
        const code = V2_CODES[status] ?? (status >= 500 ? 'internal error' : 'invalid');
        reply.header('x-platform-error-code', code);
        return reply.code(status).send({ code, message });
      }
      if (status === 401) reply.header('www-authenticate', 'Basic realm="InfluxDB"');
      else reply.header('x-influxdb-error', message.replace(/[^\t\x20-\x7e]+/g, ' ').slice(0, 1024));
      return reply.code(status).send({ error: message });
    });

    async function write(req: FastifyRequest, reply: FastifyReply, v2: boolean) {
      const rawPrecision = qs(req, 'precision', 20);
      const precision = parsePrecision(rawPrecision, v2);
      if (!precision) throw new HttpError(400, `invalid precision ${JSON.stringify(rawPrecision)} (use ${v2 ? 'ns, us, ms or s' : 'n, u, ms, s, m or h'})`);
      const db = qs(req, v2 ? 'bucket' : 'db', 255);
      const { buffer } = await decodeBody(req, limits);
      const parsed = parseLineProtocol(bodyText(buffer), { precision, now: Date.now(), tags: db ? { db } : {} });
      if (parsed.stringFields) reply.header('x-opsvorn-dropped-string-fields', String(parsed.stringFields));
      if (!parsed.lines) return reply.code(204).send();
      const d = await deliver(ctx, 'metrics', 'influxdb', { records: parsed.samples, invalid: parsed.invalid, errors: parsed.errors }, buffer.length);
      if (d.rejected > 0) {
        // Telegraf drops (rather than retries) batches whose error says "partial write" or "unable to parse".
        const reasons = d.errors.join('\n') || `${d.rejected} points rejected`;
        const parseOnly = d.accepted === 0 && d.errors.length > 0 && d.errors.every((e) => e.startsWith('unable to parse'));
        throw new HttpError(400, parseOnly ? reasons : `partial write: ${reasons} dropped=${d.rejected}`);
      }
      return reply.code(204).send();
    }

    app.post('/api/v2/write', body, (req, reply) => write(req, reply, true));
    app.post('/write', body, (req, reply) => write(req, reply, false));
    app.get('/ping', PUBLIC, async (req, reply) => (qs(req, 'verbose') === 'true' ? reply.code(200).send({ version: INFLUX_VERSION }) : reply.code(204).send()));
    app.route({ method: ['GET', 'POST'], url: '/query', ...body, handler: async () => ({ results: [{ statement_id: 0 }] }) });

    if (prefixed) {
      app.get('/health', PUBLIC, async () => ({
        name: 'influxdb',
        message: 'ready for queries and writes',
        status: 'pass',
        checks: [],
        version: INFLUX_VERSION,
        commit: 'opsvorn',
      }));
      const notFound = (_req: FastifyRequest, reply: FastifyReply) => reply.code(404).send({ code: 'not found', message: 'path not found' });
      app.all('/*', PUBLIC, notFound);
      app.setNotFoundHandler(notFound);
    }
  };
}

/**
 * Splunk HEC (/services/collector), Elasticsearch (/elasticsearch) and InfluxDB (root and
 * /influxdb) intake. Owned by the shippers area.
 */
export const shippersIntakeRoutes: Routes = async (app, { ctx }) => {
  const limits = intakeLimits();
  await app.register(hecPlugin(ctx, limits), { prefix: '/services/collector' });
  await app.register(esPlugin(ctx, limits), { prefix: '/elasticsearch' });
  await app.register(influxPlugin(ctx, limits, false));
  await app.register(influxPlugin(ctx, limits, true), { prefix: '/influxdb' });
};
