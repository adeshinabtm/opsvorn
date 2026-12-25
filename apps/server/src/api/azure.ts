// Azure routes under /api/v1. Owned by the gcp-azure area.
// - POST /integrations/:token/azure-monitor: Azure Monitor action group webhooks → Opsvorn alerts on
//   the key's service: the common alert schema (metric, log search, activity log, Service Health,
//   Resource Health, smart detection alerts), plus the older non-common metric, log search and
//   activity log payloads and budget notifications. The URL token is the credential (the bearer
//   token of a "secure webhook" is ignored).
// - GET /azure/overview: push and poll statistics for the Azure page.
import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { RateLimiter, requireRole } from '../auth';
import { cloudAccounts } from '../db/schema';
import type { AzureOverview } from '../shared/azure';
import { azureAlertEvents } from '../telemetry/azure/alerts';
import { pollStatsList, pushStats } from '../telemetry/gcp/stats';
import { alertWebhook } from './cloud-alerts';
import type { Deps } from './helpers';

export async function azureRoutes(app: FastifyInstance, { ctx }: Deps) {
  const limiter = new RateLimiter(600, 60_000);
  const stats = pushStats(ctx, 'azure');

  // Action groups send JSON, but don't reject a webhook for an unusual Content-Type.
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.post('/integrations/:token/azure-monitor', alertWebhook(ctx, limiter, stats, 'azure-monitor', azureAlertEvents));

  app.get('/azure/overview', { preHandler: requireRole(ctx, 'viewer') }, async (): Promise<AzureOverview> => {
    const rows = await ctx.db.select({ id: cloudAccounts.id }).from(cloudAccounts).where(eq(cloudAccounts.provider, 'azure')).orderBy(asc(cloudAccounts.name));
    return { push: stats.snapshot(), accounts: pollStatsList(ctx, 'azure', rows.map((r) => r.id)) };
  });
}
