// Google Cloud routes under /api/v1. Owned by the gcp-azure area.
// - POST /integrations/:token/gcp-monitoring: Cloud Monitoring webhook notification channels
//   (payload versions 1.2 and 1.1) and Error Reporting webhooks → Opsvorn alerts on the key's
//   service. The URL token is the credential (basic auth or ?auth_token= set on the channel are
//   ignored).
// - GET /gcp/overview: push statistics, poll statistics of the GCP accounts and the Pub/Sub push
//   OIDC settings, for the Google Cloud page.
// - PUT /gcp/push-tokens: which Google-signed push tokens to require (none: the ingest key alone).
import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { RateLimiter, requireRole } from '../auth';
import { cloudAccounts } from '../db/schema';
import { badRequest } from '../lib/util';
import { GCP_SA_EMAIL_RE, type GcpOverview, type GcpPushSettings } from '../shared/gcp';
import { gcpAlertEvents } from '../telemetry/gcp/alerts';
import { currentPushSettings, gcpPushSettings, oidcRequired, savePushSettings } from '../telemetry/gcp/oidc';
import { pollStatsList, pushStats } from '../telemetry/gcp/stats';
import { alertWebhook } from './cloud-alerts';
import { audit, type Deps, parse } from './helpers';

const zPushTokens = z.object({
  audience: z.url({ protocol: /^https?$/ }).max(500).nullable(),
  serviceAccounts: z
    .array(z.string().trim().toLowerCase().regex(GCP_SA_EMAIL_RE, 'Not a service account email'))
    .max(100)
    .transform((list) => [...new Set(list)]),
});

export async function gcpRoutes(app: FastifyInstance, { ctx }: Deps) {
  const limiter = new RateLimiter(600, 60_000);
  const stats = pushStats(ctx, 'gcp');

  // Webhooks are JSON, but don't reject one for an unusual Content-Type.
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.post('/integrations/:token/gcp-monitoring', alertWebhook(ctx, limiter, stats, 'gcp-monitoring', gcpAlertEvents));

  app.get('/gcp/overview', { preHandler: requireRole(ctx, 'viewer') }, async (): Promise<GcpOverview> => {
    const rows = await ctx.db.select({ id: cloudAccounts.id }).from(cloudAccounts).where(eq(cloudAccounts.provider, 'gcp')).orderBy(asc(cloudAccounts.name));
    return {
      push: stats.snapshot(),
      accounts: pollStatsList(ctx, 'gcp', rows.map((r) => r.id)),
      oidc: await currentPushSettings(ctx),
      oidcFromEnv: oidcRequired(gcpPushSettings()),
    };
  });

  app.put('/gcp/push-tokens', { preHandler: requireRole(ctx, 'admin') }, async (req): Promise<GcpPushSettings> => {
    const settings = parse(zPushTokens, req.body);
    if (oidcRequired(gcpPushSettings())) throw badRequest('These settings come from the environment of this Opsvorn server.');
    await savePushSettings(ctx, settings);
    await audit(ctx, req, 'gcp.push_tokens.update', 'settings', 'gcp.push', { audience: settings.audience, serviceAccounts: settings.serviceAccounts });
    return settings;
  });
}
