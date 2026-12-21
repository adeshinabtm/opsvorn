// Paging health: canary failures raise an alert on a dedicated service and post to the health channels.
import { eq } from 'drizzle-orm';
import { escalationPolicies, services } from '../db/schema';
import { createAlert, resolveServiceAlerts } from '../engine/alerts';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { noticeMessage, notifyChannels } from '../notify/send';
import { loadPagingSettings, savePagingSettings } from './settings';

export const HEALTH_SOURCE = 'paging-health';
export const HEALTH_SERVICE_NAME = 'Paging health';

/** The service canary alerts are raised on; created (and pointed at the health policy) on first use. */
export async function healthService(ctx: Ctx): Promise<string> {
  return ctx.mutex.run('paging:health-service', async () => {
    const settings = await loadPagingSettings(ctx, true);
    let policyId = settings.healthPolicyId;
    if (policyId) {
      const [p] = await ctx.db.select({ id: escalationPolicies.id }).from(escalationPolicies).where(eq(escalationPolicies.id, policyId));
      if (!p) policyId = null;
    }
    if (settings.healthServiceId) {
      const [s] = await ctx.db.select().from(services).where(eq(services.id, settings.healthServiceId));
      if (s) {
        if (policyId && s.escalationPolicyId !== policyId) await ctx.db.update(services).set({ escalationPolicyId: policyId }).where(eq(services.id, s.id));
        return s.id;
      }
    }
    const [created] = await ctx.db
      .insert(services)
      .values({
        name: HEALTH_SERVICE_NAME,
        description: 'Raised by Opsvorn when a paging canary keeps failing: pages may not be reaching people.',
        escalationPolicyId: policyId,
      })
      .returning({ id: services.id });
    await savePagingSettings(ctx, { healthServiceId: created!.id });
    return created!.id;
  });
}

export const canaryDedupKey = (canaryId: string) => `paging:canary:${canaryId}`;

export async function raiseCanaryAlert(ctx: Ctx, canary: { id: string; name: string; consecutiveFailures: number }, provider: string, error: string): Promise<void> {
  try {
    const serviceId = await healthService(ctx);
    const summary = `Paging canary "${canary.name}" is failing (${canary.consecutiveFailures} runs in a row)`;
    await createAlert(
      ctx,
      {
        serviceId,
        summary,
        details: `Test pages through ${provider} are not getting through. Last error: ${error}\n\nPeople relying on this delivery path may not be paged. Check the provider status and credentials under Routing → Paging health.`,
        severity: 'critical',
        source: HEALTH_SOURCE,
        dedupKey: canaryDedupKey(canary.id),
        meta: { canaryId: canary.id, provider },
      },
      { via: 'canary', name: 'Paging canary' },
    );
    const settings = await loadPagingSettings(ctx);
    if (settings.healthChannelIds.length) {
      await notifyChannels(
        ctx,
        settings.healthChannelIds,
        noticeMessage(ctx, {
          title: `Paging canary failing: ${canary.name}`,
          text: `Test pages via ${provider} failed ${canary.consecutiveFailures} times in a row. Last error: ${error}`,
          url: '/routing/health',
          state: 'down',
          severity: 'critical',
          dedupKey: canaryDedupKey(canary.id),
        }),
      );
    }
  } catch (err) {
    ctx.log.error(`could not raise paging health alert for canary ${canary.id}: ${errorMessage(err)}`);
  }
}

export async function resolveCanaryAlert(ctx: Ctx, canary: { id: string; name: string }, provider: string): Promise<void> {
  try {
    const settings = await loadPagingSettings(ctx);
    if (!settings.healthServiceId) return;
    const n = await resolveServiceAlerts(ctx, settings.healthServiceId, canaryDedupKey(canary.id), 'paging canary recovered');
    if (n && settings.healthChannelIds.length) {
      await notifyChannels(
        ctx,
        settings.healthChannelIds,
        noticeMessage(ctx, {
          title: `Paging canary recovered: ${canary.name}`,
          text: `Test pages via ${provider} are getting through again.`,
          url: '/routing/health',
          state: 'up',
          severity: 'info',
        }),
      );
    }
  } catch (err) {
    ctx.log.error(`could not resolve paging health alert for canary ${canary.id}: ${errorMessage(err)}`);
  }
}
