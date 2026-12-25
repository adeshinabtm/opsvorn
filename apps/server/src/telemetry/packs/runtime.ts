// The packs loop (leader only, every minute): detect technologies, auto-install the packs that
// asked for it once their data shows up, and page when an installed pack's data stops arriving.
import { eq, inArray } from 'drizzle-orm';
import { auditLog, packInstallations, packState } from '../../db/schema';
import { createAlert } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage, utcTime } from '../../lib/util';
import type { TelemetryRuntime } from '../runtime';
import { runDetection } from './detect';
import { resolveNoData } from './health';
import { installPack, resolveNoDataAlert } from './install';
import { findPack } from './registry';

const minutesText = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 120 ? `${m} minute${m === 1 ? '' : 's'}` : m < 2880 ? `${Math.round(m / 60)} hours` : `${Math.round(m / 1440)} days`;
};

/** Installs detected packs that have auto-install on. Returns how many were installed. */
export async function autoInstall(ctx: Ctx): Promise<number> {
  const wanted = await ctx.db.select({ packId: packState.packId, detection: packState.detection }).from(packState).where(eq(packState.autoInstall, true));
  if (!wanted.length) return 0;
  const installed = new Set(
    (await ctx.db.select({ packId: packInstallations.packId }).from(packInstallations).where(inArray(packInstallations.packId, wanted.map((w) => w.packId)))).map((r) => r.packId),
  );
  let n = 0;
  for (const w of wanted) {
    if (installed.has(w.packId) || !(w.detection as { detected?: boolean } | null)?.detected) continue;
    const entry = await findPack(ctx, w.packId);
    if (!entry || entry.def.kind !== 'pack') continue;
    try {
      const res = await installPack(ctx, entry.def, {}, null, { auto: true });
      await ctx.db.insert(auditLog).values({
        userId: null,
        action: 'pack.install',
        entityType: 'pack',
        entityId: entry.def.id,
        meta: { version: entry.def.version, scheme: res.installation.scheme, auto: true, created: res.created },
      });
      ctx.log.info(`Auto-installed the ${entry.def.name} pack (${res.created} resources)`);
      n++;
    } catch (e) {
      ctx.log.warn(`Auto-install of the ${entry.def.name} pack failed: ${errorMessage(e)}`);
    }
  }
  return n;
}

/** Pages (once per outage) when an installed pack's data has stopped, and resolves the page when it resumes. */
export async function checkNoData(ctx: Ctx, now = Date.now()): Promise<{ raised: number; resolved: number }> {
  const insts = await ctx.db.select().from(packInstallations);
  let raised = 0;
  let resolved = 0;
  if (!insts.length) return { raised, resolved };
  const states = new Map((await ctx.db.select().from(packState).where(inArray(packState.packId, insts.map((i) => i.packId)))).map((s) => [s.packId, s]));
  for (const inst of insts) {
    const state = states.get(inst.packId);
    const entry = await findPack(ctx, inst.packId);
    if (!state || !entry) continue;
    const def = entry.def;
    try {
      const settings = resolveNoData(def, state.noData, (inst.options as { serviceId?: string | null }).serviceId ?? null);
      const last = state.lastSeenAt;
      const silent = last ? now - last.getTime() : 0;
      const overdue = Boolean(settings.enabled && settings.serviceId && last && silent > settings.minutes * 60_000);
      if (overdue && last && state.alertSeenAt?.getTime() !== last.getTime()) {
        const { alert } = await createAlert(ctx, {
          serviceId: settings.serviceId!,
          summary: `${def.name}: no data for ${minutesText(silent)}`,
          details: [
            `No ${def.name} telemetry has reached Opsvorn since ${utcTime(last)}.`,
            `The ${def.name} integration pack is installed, so its dashboards and monitors are now blind.`,
            'Check that the collector or agent is running and can reach Opsvorn, and that the API key is valid.',
            '',
            `Integration health: ${ctx.config.baseUrl}/integrations/${def.id}?tab=health`,
          ].join('\n'),
          severity: settings.severity,
          source: 'packs',
          dedupKey: `packs:${inst.id}:nodata`,
          meta: { packId: def.id, installationId: inst.id, lastSeenAt: last.toISOString() },
        });
        await ctx.db.update(packState).set({ alertId: alert.id, alertSeenAt: last, updatedAt: new Date() }).where(eq(packState.packId, def.id));
        raised++;
      } else if (!overdue && state.alertId !== null) {
        const reason = !settings.enabled || !settings.serviceId ? 'no-data paging turned off' : 'data is arriving again';
        await resolveNoDataAlert(ctx, def, state, reason);
        resolved++;
      }
    } catch (e) {
      ctx.log.warn(`No-data check for the ${def.name} pack failed: ${errorMessage(e)}`);
    }
  }
  return { raised, resolved };
}

/** One round of the packs loop. */
export async function packsTick(ctx: Ctx): Promise<void> {
  await runDetection(ctx);
  await autoInstall(ctx);
  await checkNoData(ctx);
}

export const packsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'packs',
      intervalMs: 60_000,
      leaderOnly: true,
      firstDelayMs: 5_000,
      fn: () => packsTick(ctx),
    },
  ],
  services: () => [],
};

