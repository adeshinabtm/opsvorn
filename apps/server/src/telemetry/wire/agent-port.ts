// The APM agent port: a separate HTTP/1.1 server answering what Datadog tracing libraries expect
// from a Datadog Agent on port 8126 (trace payloads, /info, stats, the DogStatsD proxy, Jaeger
// /sampling, plus routes added with registerAgentPortRoute). Tracers send no credentials: on
// loopback the port is keyless; traffic is attributed to OPSVORN_APM_AGENT_KEY when it is set.
import os from 'node:os';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Ctx } from '../../engine/context';
import { installRequestScope } from '../../lib/request-scope';
import { HttpError } from '../../lib/util';
import type { TelemetryService } from '../runtime';
import { intakeLimits, type IntakeLimits, registerRawBodies } from '../intake/body';
import { authenticateKey, type IntakePrincipal } from '../intake/keys';
import { installWireErrorHandler, registerTracerRoutes } from './dd-routes';
import { type AllowList, envFlag, envInt, envPort, hostPort, isLoopback, listenErrorMessage, listenerService, type ListenerSettings, parseAllowList } from './listener-util';

export interface ApmAgentConfig {
  host: string;
  port: number;
  /** Ingest key the port's traffic is attributed to (OPSVORN_APM_AGENT_KEY); also required to bind beyond loopback. */
  key: string | null;
  /** OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED: a non-loopback bind without a key. */
  allowUnauthenticated: boolean;
  /** Client addresses allowed to connect (OPSVORN_APM_AGENT_ALLOW_CIDRS); null allows every client. */
  allowList: AllowList | null;
  maxConnections: number;
}

/** The APM agent port settings from the environment (off unless OPSVORN_APM_AGENT_PORT is set). */
export function apmAgentSettings(env: NodeJS.ProcessEnv = process.env): ListenerSettings<ApmAgentConfig> {
  const host = env.OPSVORN_APM_AGENT_HOST?.trim() || '127.0.0.1';
  const { port, error } = envPort(env, 'OPSVORN_APM_AGENT_PORT');
  const off = (problem: string | null) => ({ config: null, error: problem, host, port });
  if (port === null) return off(error);
  const key = env.OPSVORN_APM_AGENT_KEY?.trim() || null;
  const allowUnauthenticated = envFlag(env, 'OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED');
  const allow = parseAllowList('OPSVORN_APM_AGENT_ALLOW_CIDRS', env.OPSVORN_APM_AGENT_ALLOW_CIDRS);
  if (allow.error) return off(allow.error);
  if (!isLoopback(host) && !key && !allowUnauthenticated) {
    return off(
      `The APM agent port binds to ${host}, beyond this machine: set OPSVORN_APM_AGENT_KEY to an ingest key (or OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED=true to accept traces from anyone who can reach it)`,
    );
  }
  const maxConnections = envInt(env, 'OPSVORN_APM_AGENT_MAX_CONNECTIONS', 1024, 1, 100_000);
  return { config: { host, port, key, allowUnauthenticated, allowList: allow.list, maxConnections }, error: null, host, port };
}

/** Builds the agent port's Fastify instance (not listening). */
export async function buildAgentPortApp(ctx: Ctx, config: ApmAgentConfig, limits: IntakeLimits = intakeLimits()): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    trustProxy: false,
    bodyLimit: limits.maxBodyBytes,
    routerOptions: { ignoreTrailingSlash: true },
    // Tracers keep connections open between flushes (every second or so).
    keepAliveTimeout: 30_000,
    requestTimeout: 120_000,
  });
  installRequestScope(app);
  registerRawBodies(app, limits);
  installWireErrorHandler(app, ctx, limits);
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: `${req.method} ${req.url.split('?')[0]} is not an endpoint of the Opsvorn APM agent port` }));

  const { allowList, key } = config;
  app.addHook('onRequest', async (req) => {
    if (allowList && !allowList.allows(req.socket.remoteAddress)) throw new HttpError(403, 'This client address is not allowed to use the APM agent port');
    if (key) {
      // Records the key's last use, and stops the port when the key is revoked.
      try {
        await authenticateKey(ctx, key);
      } catch (err) {
        if (err instanceof HttpError && err.statusCode < 500) throw new HttpError(403, `The APM agent port's key (OPSVORN_APM_AGENT_KEY) is not valid: ${err.message}`);
        throw err;
      }
    }
  });

  // Spans that name no host come from the tracer's machine; for local clients that is this one.
  const hostname = os.hostname();
  registerTracerRoutes(app, { ctx, limits, defaultHost: (req) => (isLoopback(req.socket.remoteAddress) ? hostname : null) });
  return app;
}

export class ApmAgentPort {
  /** Who the port's traffic is attributed to (OPSVORN_APM_AGENT_KEY), after start(). */
  principal: IntakePrincipal | null = null;
  private app: FastifyInstance | null = null;

  constructor(
    private readonly ctx: Ctx,
    readonly config: ApmAgentConfig,
    private readonly limits: IntakeLimits = intakeLimits(),
  ) {}

  /** The bound port (useful with port 0), or null when not listening. */
  get port(): number | null {
    const address = this.app?.server.address();
    return address && typeof address === 'object' ? address.port : null;
  }

  async start(): Promise<void> {
    if (this.app) return;
    const { host, port, key } = this.config;
    if (key) {
      try {
        this.principal = await authenticateKey(this.ctx, key);
      } catch (err) {
        throw new Error(`OPSVORN_APM_AGENT_KEY was rejected: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const app = await buildAgentPortApp(this.ctx, this.config, this.limits);
    try {
      await app.listen({ host, port });
    } catch (err) {
      await app.close().catch(() => undefined);
      throw new Error(`cannot listen on ${hostPort(host, port)}: ${listenErrorMessage(err, port)}`);
    }
    app.server.maxConnections = this.config.maxConnections;
    this.app = app;
    const attribution = this.principal ? `traffic attributed to ingest key "${this.principal.name}"` : 'keyless';
    this.ctx.log.info(`APM agent port listening on http://${hostPort(host, this.port)} (${attribution})`);
    if (!isLoopback(host)) {
      const where = hostPort(host, this.port);
      const restrict = this.config.allowList ? '' : ': restrict it with OPSVORN_APM_AGENT_ALLOW_CIDRS or a firewall';
      if (!key) this.ctx.log.warn(`The APM agent port on ${where} accepts traces without any credentials (OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED=true)${restrict}`);
      else if (!this.config.allowList) this.ctx.log.warn(`The APM agent port on ${where} accepts traces from every client that can reach it${restrict}`);
    }
  }

  /** Stops accepting connections and waits for requests in progress (idempotent). */
  async stop(): Promise<void> {
    const app = this.app;
    this.app = null;
    if (app) await app.close();
  }
}

export function apmAgentService(ctx: Ctx, env: NodeJS.ProcessEnv = process.env): TelemetryService {
  const { config, error } = apmAgentSettings(env);
  return listenerService(ctx, 'apmAgent', 'wire-apm-agent-port', { error, create: config ? () => new ApmAgentPort(ctx, config) : null });
}
