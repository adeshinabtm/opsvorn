// SIEM settings: who gets paged or notified about signals, evaluation delay, forwarder, retention.
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { parse, zId } from '../../api/helpers';
import { channels, services } from '../../db/schema';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { DEFAULT_SIEM_SETTINGS, SIEM_SEVERITIES, type SiemSettings } from '../../shared/siem';

const KEY = 'siem.settings';

export async function getSiemSettings(ctx: Ctx): Promise<SiemSettings> {
  const stored = await getSetting<Partial<SiemSettings>>(ctx.db, KEY, {});
  return { ...DEFAULT_SIEM_SETTINGS, ...stored };
}

const zSettings = z.object({
  serviceId: zId.nullable().optional(),
  pageMinSeverity: z.enum(SIEM_SEVERITIES).optional(),
  channelIds: z.array(zId).max(20).optional(),
  notifyMinSeverity: z.enum(SIEM_SEVERITIES).optional(),
  evaluationDelaySeconds: z.number().int().min(0).max(3600).optional(),
  auditForwarder: z.boolean().optional(),
  signalRetentionDays: z.number().int().min(1).max(3650).optional(),
});

export async function saveSiemSettings(ctx: Ctx, data: unknown): Promise<SiemSettings> {
  const patch = parse(zSettings, data);
  if (patch.serviceId) {
    const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, patch.serviceId));
    if (!svc) throw badRequest('Service not found');
  }
  if (patch.channelIds?.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, patch.channelIds));
    if (found.length !== new Set(patch.channelIds).size) throw badRequest('Notification channel not found');
  }
  const next: SiemSettings = { ...(await getSiemSettings(ctx)) };
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) (next as unknown as Record<string, unknown>)[k] = v;
  await setSetting(ctx.db, KEY, next);
  return next;
}
