import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { count } from 'drizzle-orm';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { createInitialOwner } from './api/auth';
import { registerApi } from './api/index';
import { loadConfig, type Config } from './config';
import { openDatabase, pgErrorCode } from './db/client';
import { locations, users } from './db/schema';
import { ArtifactStore, getSetting, setSetting, type Ctx } from './engine/context';
import { Engine } from './engine/engine';
import { MaintenanceCache } from './engine/maintenance';
import { collectRoute } from './gitops/openapi';
import { bindWorker } from './hosting/worker';
import { installRequestScope } from './lib/request-scope';
import { Bus, createLogger, errorMessage, HttpError, KeyedMutex } from './lib/util';
import { RunnerQueue } from './runner/queue';
import { closeTasks } from './runner/tasks';
import { bindPostureCloudTransports } from './security/posture/transports';
import { releaseCommits as deployedCommits } from './telemetry/devtools/sources';
import { releaseTableCommits, setCommitSource } from './telemetry/errors/commits';
import { setChangeEventSink } from './telemetry/intake/changes';
import { storeChangeEvents } from './telemetry/insights/events';
import { bindKubernetesPosture } from './telemetry/kubernetes/manifests';
import { VERSION } from './version';

export interface Vigil {
  app: FastifyInstance;
  ctx: Ctx;
  engine: Engine;
  config: Config;
  /** Starts the background engine (if enabled in config). */
  start(): Promise<void>;
  close(): Promise<void>;
}

const PG_ERRORS: Record<string, [number, string]> = {
  '23505': [409, 'A resource with these values already exists'],
  '23503': [400, 'A referenced resource does not exist'],
  '22P02': [400, 'Invalid input value'],
  '23514': [400, 'Value violates a constraint'],
};

/**
 * Paths that name a file the web build could serve. Anything else is a client route, even with a
 * dot in it (IP addresses, metric names, host names), and gets index.html.
 */
const STATIC_FILE_RE = /\.(?:html?|m?js|css|map|json|webmanifest|txt|xml|ico|png|jpe?g|gif|svg|webp|avif|woff2?|ttf|otf|eot|wasm|pdf|zip|gz|br)$/i;

/** Trusts the first `hops` proxies in front of Vigil, matching Fastify's numeric trustProxy. */
function trustHops(hops: number) {
  return (_address: string, hop: number) => hop < hops;
}

async function instanceSecret(ctx: Pick<Ctx, 'db'>, configured?: string): Promise<string> {
  if (configured) return configured;
  const existing = await getSetting<string | null>(ctx.db, 'instance_secret', null);
  if (existing) return existing;
  await setSetting(ctx.db, 'instance_secret', crypto.randomBytes(32).toString('base64url'));
  // Re-read so concurrent first starts against one Postgres converge on the same value.
  return (await getSetting<string | null>(ctx.db, 'instance_secret', null))!;
}

/** Builds a fully wired Vigil instance (database, engine and HTTP app) without listening. */
export async function createVigil(overrides: Partial<Config> = {}, worker?: { origin: string; key: string }): Promise<Vigil> {
  const config = loadConfig(overrides);
  if (worker) {
    if (config.adminEmail || config.adminPassword || config.secret) throw new Error('Hosted workers must not inherit an administrator or shared signing secret.');
    config.hostMetrics = false;
    config.trustProxy = 1;
    config.baseUrl = 'https://unassigned.invalid';
  }
  const log = createLogger(config.logLevel);
  const database = await openDatabase({ databaseUrl: config.databaseUrl, dataDir: config.dataDir });
  const db = database.db;

  const ctx: Ctx = {
    config,
    db,
    dbKind: database.kind,
    bus: new Bus(),
    log,
    secret: await instanceSecret({ db }, config.secret),
    mutex: new KeyedMutex(),
    artifacts: new ArtifactStore(config.dataDir === ':memory:' ? null : path.join(config.dataDir, 'artifacts')),
    maintenance: new MaintenanceCache(db),
    runners: new RunnerQueue(),
    metrics: { checks: new Map(), notificationsSent: 0, notificationsFailed: 0 },
    wake: { dispatcher: () => undefined, scheduler: () => undefined },
    isLeader: () => false,
  };

  await db
    .insert(locations)
    .values({ id: config.locationId, name: config.locationName, kind: 'builtin', region: 'server' })
    .onConflictDoUpdate({ target: locations.id, set: { name: config.locationName, kind: 'builtin' } });

  if (config.adminEmail && config.adminPassword) {
    const [row] = await db.select({ n: count() }).from(users);
    if (!row?.n) {
      await createInitialOwner(ctx, { name: 'Admin', email: config.adminEmail.trim().toLowerCase(), password: config.adminPassword });
      log.info(`created owner account ${config.adminEmail} from VIGIL_ADMIN_EMAIL`);
    }
  }

  const engine = new Engine(ctx, database.pool);

  const app = Fastify({
    logger: false,
    // Fastify accepts a hop count at runtime but not in its types, so pass it as the equivalent function.
    trustProxy: typeof config.trustProxy === 'number' ? trustHops(config.trustProxy) : config.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
    // Signed ack/resolve links carry ~150 character tokens in the path.
    routerOptions: { ignoreTrailingSlash: true, maxParamLength: 1000 },
  });
  app.decorateRequest('user', null);
  installRequestScope(app);
  if (worker) await bindWorker(app, ctx, engine, worker.origin, worker.key);
  // Records every route for the generated OpenAPI document (/api/v1/openapi.json).
  app.addHook('onRoute', collectRoute);
  await app.register(cookie);

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'strict-origin-when-cross-origin');
    if (!reply.hasHeader('x-frame-options')) reply.header('x-frame-options', 'SAMEORIGIN');
    return payload;
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    const code = pgErrorCode(err);
    if (code && PG_ERRORS[code]) {
      const [status, message] = PG_ERRORS[code];
      return reply.code(status).send({ error: message });
    }
    if (err.validation) return reply.code(400).send({ error: err.message });
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    log.error(`${req.method} ${req.url} failed`, err);
    return reply.code(500).send({ error: 'Internal server error' });
  });

  setChangeEventSink(storeChangeEvents);
  bindPostureCloudTransports();
  bindKubernetesPosture();
  // Suspect commits and source links come from the deployments dev tools recorded, else the release table.
  setCommitSource({ releaseCommits: async (c, service, release) => (await deployedCommits(c, service, release)) ?? releaseTableCommits.releaseCommits(c, service, release) });
  await registerApi(app, { ctx, engine });

  const hasWeb = fs.existsSync(path.join(config.webDist, 'index.html'));
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      wildcard: true,
      // With `index: false`, @fastify/static answers `GET /` with 403 instead of falling through to the SPA handler.
      index: 'index.html',
      setHeaders(res, file) {
        res.header('cache-control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  } else {
    log.warn(`web UI not found at ${config.webDist}; run "pnpm build" to serve it (the API works without it)`);
  }

  app.get('/healthz', async () => ({ ok: true, version: VERSION }));

  app.setNotFoundHandler((req, reply) => {
    const url = req.url.split('?')[0] ?? '/';
    const isPage = (req.method === 'GET' || req.method === 'HEAD') && !url.startsWith('/api/') && !STATIC_FILE_RE.test(url);
    if (hasWeb && isPage) {
      return reply.header('cache-control', 'no-cache').type('text/html; charset=utf-8').sendFile('index.html');
    }
    return reply.code(404).send({ error: 'Not found' });
  });

  let closed = false;
  return {
    app,
    ctx,
    engine,
    config,
    async start() {
      if (config.engine && (!worker || config.organization)) await engine.start();
    },
    async close() {
      if (closed) return;
      closed = true;
      await engine.stop();
      // Before the database closes, so task owners can record runs that were cut short.
      await closeTasks(ctx).catch((err) => log.warn(`stopping tasks failed: ${errorMessage(err)}`));
      await app.close();
      await database.close().catch((err) => log.warn(`closing database failed: ${errorMessage(err)}`));
    },
  };
}

