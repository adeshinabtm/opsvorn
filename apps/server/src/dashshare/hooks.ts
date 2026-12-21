import type { FastifyRequest } from 'fastify';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { Dashboard } from '../shared/dashboards';

/** Called after a dashboard update is saved, with the version it replaced: records both in the version history. */
export async function onDashboardSaved(ctx: Ctx, req: FastifyRequest, previous: Dashboard): Promise<void> {
  try {
    // Imported lazily: versions.ts uses api/dashboards.ts, which imports this file.
    const { recordSave } = await import('./versions');
    await recordSave(ctx, req, previous);
  } catch (err) {
    ctx.log.warn(`dashshare: could not record a version of dashboard ${previous.id}: ${errorMessage(err)}`);
  }
}
