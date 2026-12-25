import { inArray } from 'drizzle-orm';
import type { DB } from '../db/client';
import { powerpacks } from '../db/schema';
import { resolvePowerpacks, usedPowerpacks, type PowerpackInput, type Widget } from '../shared/dashboards';

/** The dashboards with the current widgets of their powerpacks in place. */
export async function withAllPowerpacks<T extends { widgets: Widget[] }>(db: DB, dashboards: T[]): Promise<T[]> {
  const ids = [...new Set(dashboards.flatMap((d) => usedPowerpacks(d.widgets)))];
  if (!ids.length) return dashboards;
  const rows = await db
    .select({ id: powerpacks.id, name: powerpacks.name, variables: powerpacks.variables, widgets: powerpacks.widgets })
    .from(powerpacks)
    .where(inArray(powerpacks.id, ids));
  const packs = new Map(rows.map((r) => [r.id, r as unknown as Pick<PowerpackInput, 'name' | 'variables' | 'widgets'>]));
  return dashboards.map((d) => ({ ...d, widgets: resolvePowerpacks(d.widgets, packs) }));
}

export const withPowerpacks = async <T extends { widgets: Widget[] }>(db: DB, dashboard: T): Promise<T> => (await withAllPowerpacks(db, [dashboard]))[0]!;
