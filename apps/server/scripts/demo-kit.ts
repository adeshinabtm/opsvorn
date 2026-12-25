// The contract between `pnpm demo` and the demo data of each pillar (scripts/demo-<team>.ts).
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../src/engine/context';
import type { DemoApi } from './demo-observability';
import type { SimTrace } from './demo-shop';

export interface DemoKit {
  ctx: Ctx;
  /** Signed in as the demo admin (Ada); paths without /api/ get the /api/v1 prefix. */
  api: DemoApi;
  /** For requests that need their own headers, such as intake endpoints and webhooks outside /api/v1 (`pnpm demo` sets it). */
  app?: Pick<FastifyInstance, 'inject'>;
  /** Where Opsvorn will listen (it is not listening yet while seeds run; use `api` or `ctx`). */
  baseUrl: string;
  /** The fake Acme shop, already listening: a safe HTTP target for checks, load tests, synthetics and bots. */
  shopUrl: string;
  /** A fake Redis that answers PING with PONG (127.0.0.1). */
  cachePort: number;
  /** When the story started (ms): the Stripe outage began 34 minutes before it. */
  start: number;
  /** Core story ids: on-call services, people, the public status page, the ops channel. */
  story: {
    people: Record<'ada' | 'grace' | 'alan' | 'katherine', { id: string; name?: string; email?: string }>;
    services: { checkout: string; payments: string; search: string };
    /** The public status page (slug `acme`); `component(name)` is the id of 'Storefront', 'Checkout', 'Search' or 'Payments'. */
    statusPage: { id: string; component: (name: string) => string };
    opsChannelId: string;
  };
  /** Creates an ingest key and returns its token. */
  ingestKey(name: string): Promise<string>;
  log(message: string): void;
}

export interface DemoPillar {
  /** Lines for the startup banner, e.g. "Load tests:   3 scenarios against the shop (/load-tests)". */
  lines?: string[];
  /** Called once Opsvorn listens and the engine runs: start live feeds here. */
  start?: () => void;
  stop?: () => void | Promise<void>;
  /** Called on every simulated shop trace before it is stored, e.g. to tag its root span. Keep it cheap. */
  decorateTrace?: (trace: SimTrace) => void;
}

export type DemoSeed = (kit: DemoKit) => Promise<DemoPillar | undefined>;
