import { timingSafeEqual } from 'node:crypto';
import { count, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createInitialOwner } from '../api/auth';
import { audit, parse } from '../api/helpers';
import { users } from '../db/schema';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import type { Engine } from '../engine/engine';
import { conflict, notFound } from '../lib/util';
import { priceEstimate, workspaceOrigin, type Organization } from '../shared/hosting';
import { hostedOrigin, ownerPassword, registration, slotKey } from './registration';

const ASSIGNMENT = 'hosted_organization';
const claim = registration.safeExtend({ password: ownerPassword });

/** One process, database, signing secret and artifact volume per organization. Never recycle a bound worker. */
export async function bindWorker(app: FastifyInstance, ctx: Ctx, engine: Engine, origin: string, key: string) {
  const root = hostedOrigin(origin);
  const secret = Buffer.from(slotKey.parse(key));
  const activate = (organization: Organization) => {
    ctx.config.baseUrl = workspaceOrigin(root, organization.slug);
    ctx.config.organization = { ...organization, tier: organization.tier ?? 'team' };
  };
  const stored = await getSetting<Organization | null>(ctx.db, ASSIGNMENT, null);
  const [row] = await ctx.db.select({ n: count() }).from(users);
  if (Boolean(stored) !== Boolean(row?.n)) throw new Error('Inconsistent hosted workspace. Only start a worker with a fresh database or its original assigned database.');
  if (stored) activate(stored);

  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/healthz' && req.method === 'GET') return;
    if (req.routeOptions.url === '/_opsvorn/assignment') {
      const supplied = Buffer.from(String(req.headers['x-opsvorn-provision'] ?? ''));
      if (supplied.length !== secret.length || !timingSafeEqual(supplied, secret)) throw notFound();
      return;
    }
    if (!ctx.config.organization || req.headers.host?.toLowerCase() !== new URL(ctx.config.baseUrl).host) {
      return reply.code(421).send({ error: 'Unknown organization.' });
    }
  });
  app.get('/_opsvorn/assignment', async () => ({ origin: root, slug: ctx.config.organization?.slug ?? null }));
  app.post('/_opsvorn/assignment', { bodyLimit: 8192 }, async (req) => {
    const body = parse(claim, req.body);
    return ctx.mutex.run('assign-workspace', async () => {
      if (ctx.config.organization) throw conflict('Workspace already assigned.');
      const { slug, tier, cycle, quantities } = body;
      const organization: Organization = { slug, tier, cycle, quantities, estimate: priceEstimate(body), createdAt: new Date().toISOString() };
      await ctx.db.transaction(async (db) => {
        await db.execute(sql`LOCK TABLE ${users} IN SHARE ROW EXCLUSIVE MODE`);
        const owner = await createInitialOwner({ ...ctx, db }, body);
        await setSetting(db, ASSIGNMENT, organization);
        await audit({ ...ctx, db }, req, 'organization.register', 'organization', slug, { ownerId: owner.id, tier, cycle });
      });
      activate(organization);
      if (ctx.config.engine) await engine.start();
      return { origin: root, slug };
    });
  });
}
