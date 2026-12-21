// Maintenance windows as a status page announces them: the current or next occurrence and its components.
import { maintenanceWindows, statusPageMaintenance } from '../db/schema';
import { nextOccurrence, windowActiveUntil } from '../engine/maintenance';
import type { PageRow } from './pages';

export type WindowRow = typeof maintenanceWindows.$inferSelect;
export type LinkRow = typeof statusPageMaintenance.$inferSelect;

export interface Occurrence {
  status: 'in_progress' | 'scheduled';
  startsAt: Date | null;
  endsAt: Date | null;
}

const FOREVER = 8.64e15;

/** The occurrence in progress at `now`, otherwise the next one starting within `horizonMs`. */
export function occurrenceOf(w: WindowRow, now: Date, horizonMs: number): Occurrence | null {
  const until = windowActiveUntil(w, now);
  if (until) {
    const startsAt = w.strategy === 'recurring' && w.durationMinutes ? new Date(until.getTime() - w.durationMinutes * 60_000) : (w.startsAt ?? w.createdAt);
    return { status: 'in_progress', startsAt, endsAt: until.getTime() >= FOREVER ? null : until };
  }
  if (!w.active) return null;
  const next = nextOccurrence(w, now);
  if (!next || next.getTime() > now.getTime() + horizonMs) return null;
  const endsAt = w.strategy === 'once' ? w.endsAt : w.durationMinutes ? new Date(next.getTime() + w.durationMinutes * 60_000) : null;
  return { status: 'scheduled', startsAt: next, endsAt };
}

/** Components a window affects on a page: the announcement's own list, else those sharing a monitor. */
export function windowComponents(page: Pick<PageRow, 'components'>, w: Pick<WindowRow, 'monitorIds'>, link?: Pick<LinkRow, 'componentIds'> | null): string[] {
  if (link?.componentIds.length) {
    const known = new Set(page.components.map((c) => c.id));
    return link.componentIds.filter((id) => known.has(id));
  }
  return page.components.filter((c) => !w.monitorIds.length || c.monitorIds.some((id) => w.monitorIds.includes(id))).map((c) => c.id);
}

export const windowTitle = (w: Pick<WindowRow, 'title'>, link?: Pick<LinkRow, 'title'> | null) => link?.title.trim() || w.title;
export const windowDescription = (w: Pick<WindowRow, 'description'>, link?: Pick<LinkRow, 'description'> | null) =>
  link?.description.trim() || w.description;
