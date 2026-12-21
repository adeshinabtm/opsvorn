// Google Cloud routes under /api/v1. Owned by the gcp-azure area.
// - POST /integrations/:token/gcp-monitoring: Cloud Monitoring webhook notification channels
//   (payload versions 1.2 and 1.1) and Error Reporting webhooks → Vigil alerts on the key's
//   service. The URL token is the credential (basic auth or ?auth_token= set on the channel are
//   ignored).
// - GET /gcp/overview: push statistics, poll statistics of the GCP accounts and the Pub/Sub push
//   OIDC settings, for the Google Cloud page.
import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { RateLimiter, requireRole } from '../auth';
import { cloudAccounts } from '../db/schema';
import type { GcpOverview } from '../shared/gcp';
import { gcpAlertEvents } from '../telemetry/gcp/alerts';
import { gcpPushSettings } from '../telemetry/gcp/oidc';
import { pollStatsList, pushStats } from '../telemetry/gcp/stats';
import { alertWebhook } from './cloud-alerts';
import type { Deps } from './helpers';

export async function gcpRoutes(app: FastifyInstance, { ctx }: Deps) {
  const limiter = new RateLimiter(600, 60_000);
  const stats = pushStats(ctx, 'gcp');

  // Webhooks are JSON, but don't reject one for an unusual Content-Type.
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.post('/integrations/:token/gcp-monitoring', alertWebhook(ctx, limiter, stats, 'gcp-monitoring', gcpAlertEvents));

  app.get('/gcp/overview', { preHandler: requireRole(ctx, 'viewer') }, async (): Promise<GcpOverview> => {
    const rows = await ctx.db.select({ id: cloudAccounts.id }).from(cloudAccounts).where(eq(cloudAccounts.provider, 'gcp')).orderBy(asc(cloudAccounts.name));
    return { push: stats.snapshot(), accounts: pollStatsList(ctx, 'gcp', rows.map((r) => r.id)), oidc: gcpPushSettings() };
  });
}
