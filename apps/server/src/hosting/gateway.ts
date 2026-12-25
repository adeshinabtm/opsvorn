import { randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { isIP } from 'node:net';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { z } from 'zod';
import { parse } from '../api/helpers';
import { RateLimiter } from '../auth';
import { randomToken, sha256 } from '../lib/crypto';
import { badRequest, conflict, forbidden, HttpError, KeyedMutex } from '../lib/util';
import { slugError, workspaceOrigin } from '../shared/hosting';
import { project } from '../shared/project';
import { requestHost } from '../statuspages/pages';
import { hostedOrigin, ownerPassword, registration, slotKey, type Registration } from './registration';

interface Worker {
  url: string;
  key: string;
}

interface Options {
  origin: string;
  workers: Worker[];
  siteDir: string;
  trustEdge?: boolean;
  sendCode(email: string, code: string): Promise<void>;
}

const complete = z.strictObject({ challenge: z.string().length(32), code: z.string().regex(/^\d{8}$/), password: ownerPassword });
const assignment = z.object({ origin: z.string(), slug: z.string().nullable(), domains: z.array(z.string()).default([]) });
const unavailable = () => new HttpError(503, 'No workspace is available right now. Please try again later.');
const internal = '/_opsvorn/assignment';
/** The edge asks here before it gets a certificate for a customer's domain. */
const domainAllowed = '/api/v1/public/status-domains/allowed';
const DOMAINS_TTL_MS = 15_000;

async function inspect(worker: Worker, origin: string, body?: Registration & { password: string }) {
  const res = await fetch(new URL(internal, worker.url), {
    method: body ? 'POST' : 'GET',
    headers: { 'x-opsvorn-provision': worker.key, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
  });
  if (!res.ok) throw unavailable();
  const info = assignment.parse(await res.json());
  if (info.origin !== origin || (info.slug !== null && slugError(info.slug)) || (body && info.slug !== body.slug)) throw unavailable();
  return info;
}

function clientAddress(req: IncomingMessage, trustEdge: boolean) {
  const forwarded = req.headers['x-forwarded-for'];
  const edge = trustEdge && typeof forwarded === 'string' && forwarded.split(',').at(-1)?.trim();
  return (edge && isIP(edge) ? edge : req.socket.remoteAddress) || 'unknown';
}

// Proxy only to fixed private worker URLs. Stream bodies and SSE, never buffer telemetry or forward client-provided routing headers.
function proxy(worker: Worker, req: IncomingMessage, res: ServerResponse, protocol: string, trustEdge: boolean) {
  const headers = { ...req.headers };
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-forwarded-') || ['forwarded', 'x-real-ip', 'x-opsvorn-provision', 'proxy-authorization', 'proxy-connection', 'connection', 'upgrade', 'keep-alive', 'te', 'trailer'].includes(name)) {
      delete headers[name];
    }
  }
  headers['x-forwarded-for'] = clientAddress(req, trustEdge);
  headers['x-forwarded-proto'] = protocol.slice(0, -1);
  const upstream = new URL(worker.url);
  const transport = upstream.protocol === 'https:' ? https : http;
  const out = transport.request(upstream, { path: req.url, method: req.method, headers }, (incoming) => {
    const reply = { ...incoming.headers };
    delete reply.connection;
    delete reply['keep-alive'];
    res.writeHead(incoming.statusCode ?? 502, reply);
    incoming.on('error', () => res.destroy());
    incoming.pipe(res);
  });
  out.on('error', () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502, { 'content-type': 'application/json' }).end('{"error":"Workspace temporarily unavailable."}');
  });
  out.setTimeout(120_000, () => out.destroy());
  res.on('close', () => out.destroy());
  req.on('error', () => out.destroy());
  req.pipe(out);
}

export async function createGateway(options: Options) {
  const base = new URL(hostedOrigin(options.origin));
  const trustEdge = options.trustEdge === true;
  const workers = z.array(z.object({ url: z.url(), key: slotKey })).min(1).parse(options.workers);
  const endpoints = new Set<string>();
  const keys = new Set<string>();
  for (const w of workers) {
    const url = new URL(w.url);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || /^worker-[a-z0-9-]+$/.test(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('Use HTTPS worker origins or private loopback/worker-* endpoints.');
    }
    if (endpoints.has(url.origin) || keys.has(w.key)) throw new Error('Every worker needs a distinct URL and key.');
    endpoints.add(url.origin);
    keys.add(w.key);
  }
  const hostFor = (slug: string) => `${slug}.${base.host}`;
  const publicHosts = new Set([base.host, hostFor('accounts')]);
  // The worker databases are the source of truth. Never allocate with an incomplete view of the fleet.
  let routes = new Map<string, Worker>();
  async function refresh() {
    const names = await Promise.all(workers.map(async (w) => (await inspect(w, base.origin)).slug));
    const current = new Map<string, Worker>();
    for (const [i, name] of names.entries()) {
      if (!name) continue;
      if (current.has(hostFor(name))) throw new Error('Duplicate workspace assignment.');
      current.set(hostFor(name), workers[i]!);
    }
    routes = current;
    return workers.find((_, i) => !names[i]);
  }
  await refresh();

  // Customers' own status page domains. Each worker knows which ones it verified; one that doesn't answer keeps its last list.
  const domains = new Map<Worker, string[]>();
  let domainsReadAt = 0;
  let reading: Promise<unknown> | null = null;
  async function workerForDomain(host: string) {
    if (Date.now() - domainsReadAt > DOMAINS_TTL_MS) {
      reading ??= Promise.allSettled(workers.map(async (w) => domains.set(w, (await inspect(w, base.origin)).domains))).then(() => {
        domainsReadAt = Date.now();
        reading = null;
      });
      await reading;
    }
    return workers.find((w) => domains.get(w)?.includes(requestHost(host)));
  }

  const app = Fastify({
    bodyLimit: 8192,
    serverFactory: (handler) => http.createServer((req, res) => {
      const host = req.headers.host?.toLowerCase() ?? '';
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) return res.writeHead(400).end();
      if (host === hostFor('www')) return res.writeHead(308, { location: base.origin + req.url }).end();
      const own = routes.get(host);
      if (publicHosts.has(host) || req.url === '/healthz' || (!own && req.url.startsWith(`${domainAllowed}?`))) return handler(req, res);
      const forward = (worker?: Worker) => {
        if (!worker || req.url!.startsWith('/_opsvorn/')) return res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('Workspace not found.');
        proxy(worker, req, res, base.protocol, trustEdge);
      };
      if (own || requestHost(host).endsWith(`.${base.hostname}`)) return forward(own);
      void workerForDomain(host).then(forward);
    }),
  });
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) return reply.code(err.statusCode).send({ error: 'Invalid registration request.' });
    console.error('Opsvorn: organization registration failed. Check worker and registration mail availability.');
    return reply.code(503).send({ error: 'Workspace service unavailable. Check your organization address before retrying.' });
  });
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff').header('x-frame-options', 'DENY').header('referrer-policy', 'no-referrer');
    if (req.method === 'POST') {
      if (req.headers.origin !== `${base.protocol}//${req.headers.host}` || req.headers['content-type']?.split(';')[0] !== 'application/json') {
        throw forbidden('Register from the Opsvorn website.');
      }
      reply.header('cache-control', 'no-store');
    }
  });
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/hosting.json', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return { mode: 'hosted', origin: base.origin, available: routes.size < workers.length };
  });
  app.get(domainAllowed, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const { domain } = req.query as { domain?: unknown };
    if (typeof domain === 'string' && (await workerForDomain(domain))) return { ok: true };
    return reply.code(404).send({ ok: false });
  });
  const pending = new Map<string, { input: Registration; digest: Buffer; attempts: number; expires: number }>();
  const mutex = new KeyedMutex();
  const byIp = new RateLimiter(12, 15 * 60_000);
  const byEmail = new RateLimiter(3, 15 * 60_000);
  const attempts = new RateLimiter(30, 15 * 60_000);
  app.post('/api/organizations/start', async (req) => {
    byIp.check(clientAddress(req.raw, trustEdge));
    const input = parse(registration, req.body);
    byEmail.check(input.email);
    if (routes.has(hostFor(input.slug))) throw conflict('This workspace address is taken.');
    for (const [id, item] of pending) if (item.expires <= Date.now()) pending.delete(id);
    if (routes.size >= workers.length || pending.size >= 1000) throw unavailable();
    const challenge = randomToken(24);
    const code = String(randomInt(100_000_000)).padStart(8, '0');
    await options.sendCode(input.email, code);
    pending.set(challenge, { input, digest: Buffer.from(sha256(challenge + code)), attempts: 0, expires: Date.now() + 600_000 });
    return { challenge };
  });
  app.post('/api/organizations/complete', async (req) => {
    attempts.check(clientAddress(req.raw, trustEdge));
    const { challenge, code, password } = parse(complete, req.body);
    const item = pending.get(challenge);
    if (!item || item.expires <= Date.now() || !timingSafeEqual(item.digest, Buffer.from(sha256(challenge + code)))) {
      if (item && (++item.attempts >= 5 || item.expires <= Date.now())) pending.delete(challenge);
      throw badRequest('The verification code is incorrect or expired.');
    }
    pending.delete(challenge);
    return mutex.run('register', async () => {
      const worker = await refresh();
      const { slug } = item.input;
      if (routes.has(hostFor(slug))) throw conflict('This workspace address was just taken. Choose another one.');
      if (!worker) throw unavailable();
      try {
        await inspect(worker, base.origin, { ...item.input, password });
      } catch (err) {
        // A failed response can follow a committed claim. Reconcile before another reservation.
        await refresh();
        throw err;
      }
      routes.set(hostFor(slug), worker);
      return { workspace: workspaceOrigin(base.origin, slug) };
    });
  });
  await app.register(fastifyStatic, { root: options.siteDir, index: 'index.html', redirect: false });
  for (const file of readdirSync(options.siteDir, { recursive: true, encoding: 'utf8' })) {
    const page = file.replaceAll('\\', '/');
    const match = /^([a-z0-9/-]+)\/index\.html$/.exec(page);
    if (match) app.get(`/${match[1]}`, (_req, reply) => reply.sendFile(page));
  }
  // Only the public website carries the recorded demo.
  if (!existsSync(join(options.siteDir, 'demo/index.html'))) {
    for (const path of ['/demo', '/demo/*']) app.get(path, (req, reply) => reply.redirect(project.site + req.url));
  }
  return app;
}
