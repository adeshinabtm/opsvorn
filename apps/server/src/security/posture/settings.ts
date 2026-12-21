// The singleton posture settings row (scan interval, alert policy, digest, retention).
import { eq } from 'drizzle-orm';
import { postureSettings } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { POSTURE_SEVERITIES, type PostureSettings, type PostureSeverity } from '../../shared/posture';

export type SettingsRow = typeof postureSettings.$inferSelect;

const severityOrOff = (v: string, fallback: PostureSeverity | 'off'): PostureSeverity | 'off' =>
  v === 'off' || (POSTURE_SEVERITIES as readonly string[]).includes(v) ? (v as PostureSeverity | 'off') : fallback;

export async function loadSettingsRow(ctx: Ctx): Promise<SettingsRow> {
  const [row] = await ctx.db.select().from(postureSettings).where(eq(postureSettings.id, 'default'));
  if (row) return row;
  await ctx.db.insert(postureSettings).values({ id: 'default' }).onConflictDoNothing();
  const [created] = await ctx.db.select().from(postureSettings).where(eq(postureSettings.id, 'default'));
  return created!;
}

export function toSettings(row: SettingsRow): PostureSettings {
  return {
    scanIntervalMinutes: row.scanIntervalMinutes,
    notifyMinSeverity: severityOrOff(row.notifyMinSeverity, 'high'),
    pageMinSeverity: severityOrOff(row.pageMinSeverity, 'critical'),
    channelIds: row.channelIds ?? [],
    defaultServiceId: row.defaultServiceId,
    digestEnabled: row.digestEnabled,
    digestHour: row.digestHour,
    snapshotRetentionDays: row.snapshotRetentionDays,
    configChangeEvents: row.configChangeEvents,
  };
}

export async function loadSettings(ctx: Ctx): Promise<PostureSettings> {
  return toSettings(await loadSettingsRow(ctx));
}

export async function saveSettings(ctx: Ctx, patch: Partial<PostureSettings>): Promise<PostureSettings> {
  await loadSettingsRow(ctx);
  const set: Partial<SettingsRow> = { updatedAt: new Date() };
  if (patch.scanIntervalMinutes !== undefined) set.scanIntervalMinutes = patch.scanIntervalMinutes;
  if (patch.notifyMinSeverity !== undefined) set.notifyMinSeverity = patch.notifyMinSeverity;
  if (patch.pageMinSeverity !== undefined) set.pageMinSeverity = patch.pageMinSeverity;
  if (patch.channelIds !== undefined) set.channelIds = [...new Set(patch.channelIds)];
  if (patch.defaultServiceId !== undefined) set.defaultServiceId = patch.defaultServiceId;
  if (patch.digestEnabled !== undefined) set.digestEnabled = patch.digestEnabled;
  if (patch.digestHour !== undefined) set.digestHour = patch.digestHour;
  if (patch.snapshotRetentionDays !== undefined) set.snapshotRetentionDays = patch.snapshotRetentionDays;
  if (patch.configChangeEvents !== undefined) set.configChangeEvents = patch.configChangeEvents;
  const [row] = await ctx.db.update(postureSettings).set(set).where(eq(postureSettings.id, 'default')).returning();
  return toSettings(row!);
}
