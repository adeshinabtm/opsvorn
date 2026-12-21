import crypto from 'node:crypto';
import { DateTime } from 'luxon';
import { computeSchedule, type EngineLayer } from '../engine/oncall';

// Common rotation shapes as ready-made layers. Templates only produce layer JSON; the schedule
// engine (engine/oncall.ts) does the rest, so a template is fully editable after it is applied.

export interface RegionInput {
  name: string;
  participants: string[];
}

export interface TemplateParams {
  timezone: string;
  /** The main rotation (business hours, day shift, primary). */
  participants: string[];
  /** The second group (after hours, night shift, shadows). Falls back to `participants`. */
  secondary?: string[];
  /** Follow-the-sun hubs in order (2 or 3). */
  regions?: RegionInput[];
  /** HH:mm in the schedule time zone. */
  handoffTime?: string;
  /** ISO weekday of the weekly handoff (1 = Monday). */
  handoffDay?: number;
  /** Anchor rotations at this instant instead of the most recent handoff. */
  startAt?: string;
}

export interface TemplateInfo {
  id: string;
  name: string;
  description: string;
  /** Which inputs the template uses. */
  inputs: Array<'participants' | 'secondary' | 'regions'>;
  /** Labels for the inputs, for forms. */
  labels: { participants?: string; secondary?: string };
  /** Follow-the-sun windows are defined in UTC. */
  timezone?: string;
}

export const TEMPLATES: TemplateInfo[] = [
  {
    id: 'weekly',
    name: 'Weekly rotation, 24×7',
    description: 'One person on call around the clock for a week, handing off on Monday morning.',
    inputs: ['participants'],
    labels: { participants: 'Rotation' },
  },
  {
    id: 'daily',
    name: 'Daily rotation, 24×7',
    description: 'A new person every day at the handoff time. Spreads load thin for small, busy teams.',
    inputs: ['participants'],
    labels: { participants: 'Rotation' },
  },
  {
    id: 'business-hours',
    name: 'Business hours + after hours',
    description: 'A weekday 09:00–17:00 rotation on top of a weekly after-hours rotation covering nights and weekends.',
    inputs: ['participants', 'secondary'],
    labels: { participants: 'Business hours', secondary: 'After hours' },
  },
  {
    id: 'follow-the-sun',
    name: 'Follow the sun',
    description: 'Two or three hubs each cover their daytime (UTC windows), so nobody is paged at night.',
    inputs: ['regions'],
    labels: {},
    timezone: 'UTC',
  },
  {
    id: 'day-night',
    name: '12-hour day / night split',
    description: 'Day shift 08:00–20:00 and night shift 20:00–08:00, each rotating daily.',
    inputs: ['participants', 'secondary'],
    labels: { participants: 'Day shift', secondary: 'Night shift' },
  },
  {
    id: 'shadow',
    name: 'Weekly with shadows (training)',
    description: 'A weekly 24×7 rotation plus a shadow layer: trainees get the same pages but are never escalated to.',
    inputs: ['participants', 'secondary'],
    labels: { participants: 'Rotation', secondary: 'Shadows (trainees)' },
  },
];

/** UTC windows for 2 and 3 hubs (start, end): each hub covers roughly its working day. */
const SUN_WINDOWS: Record<number, Array<[string, string]>> = {
  2: [
    ['07:00', '19:00'],
    ['19:00', '07:00'],
  ],
  3: [
    ['23:00', '07:00'],
    ['07:00', '15:00'],
    ['15:00', '23:00'],
  ],
};

const DEFAULT_REGION_NAMES: Record<number, string[]> = { 2: ['EMEA', 'Americas'], 3: ['APAC', 'EMEA', 'Americas'] };

export function regionDefaults(count: 2 | 3): Array<{ name: string; window: [string, string] }> {
  return SUN_WINDOWS[count]!.map((window, i) => ({ name: DEFAULT_REGION_NAMES[count]![i]!, window }));
}

const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

function hm(value: string | undefined, fallback: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value ?? '') ?? /^(\d{1,2}):(\d{2})$/.exec(fallback)!;
  return { hour: Math.min(23, Number(m[1])), minute: Math.min(59, Number(m[2])) };
}

/** The most recent handoff at or before now (so the rotation is already running when applied). */
function anchor(tz: string, unit: 'day' | 'week', time: { hour: number; minute: number }, day = 1, now = DateTime.now()): DateTime {
  const local = now.setZone(tz);
  let at = (unit === 'week' ? local.startOf('week').plus({ days: Math.min(7, Math.max(1, day)) - 1 }) : local.startOf('day')).set({
    hour: time.hour,
    minute: time.minute,
  });
  if (at > local) at = at.minus(unit === 'week' ? { weeks: 1 } : { days: 1 });
  return at;
}

const rotate = <T>(list: T[], by: number) => (list.length ? [...list.slice(by % list.length), ...list.slice(0, by % list.length)] : list);

export function buildTemplate(id: string, params: TemplateParams, now = new Date()): { timezone: string; layers: EngineLayer[] } {
  const info = TEMPLATES.find((t) => t.id === id);
  if (!info) throw new Error(`Unknown template "${id}"`);
  const tz = info.timezone ?? params.timezone ?? 'UTC';
  const nowDt = DateTime.fromJSDate(now) as DateTime<true>;
  const time = hm(params.handoffTime, '09:00');
  const primary = params.participants ?? [];
  const secondary = params.secondary?.length ? params.secondary : primary;
  const layer = (name: string, rotationType: EngineLayer['rotationType'], start: DateTime, participants: string[], extra: Partial<EngineLayer> = {}): EngineLayer => ({
    id: crypto.randomUUID(),
    name,
    rotationType,
    shiftLength: 1,
    startAt: (params.startAt ? DateTime.fromISO(params.startAt) : start).toUTC().toISO()!,
    participants,
    ...extra,
  });
  const weekStart = anchor(tz, 'week', time, params.handoffDay ?? 1, nowDt);
  const dayStart = anchor(tz, 'day', time, 1, nowDt);

  switch (id) {
    case 'weekly':
      return { timezone: tz, layers: [layer('Primary', 'weekly', weekStart, primary)] };
    case 'daily':
      return { timezone: tz, layers: [layer('Primary', 'daily', dayStart, primary)] };
    case 'business-hours':
      return {
        timezone: tz,
        layers: [
          layer('After hours', 'weekly', weekStart, secondary),
          layer('Business hours', 'weekly', weekStart, primary, {
            restrictions: [{ daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00' }],
          }),
        ],
      };
    case 'follow-the-sun': {
      const regions = (params.regions ?? []).filter((r) => r.name.trim());
      if (regions.length !== 2 && regions.length !== 3) throw new Error('Follow the sun needs 2 or 3 regions');
      const windows = SUN_WINDOWS[regions.length]!;
      const base = params.startAt ? DateTime.fromISO(params.startAt, { zone: 'UTC' }).startOf('day') : DateTime.fromJSDate(now, { zone: 'UTC' }).startOf('week');
      return {
        timezone: 'UTC',
        layers: regions.map((r, i) => {
          const [startTime, endTime] = windows[i]!;
          // Each hub hands over at the start of its own window, so no window (a night one crossing
          // midnight included) is ever split between two people.
          let start = base.set(hm(startTime, '00:00'));
          if (!params.startAt && start.toMillis() > now.getTime()) start = start.minus({ weeks: 1 });
          const l = layer(r.name.trim(), 'weekly', start, r.participants, { restrictions: [{ daysOfWeek: ALL_DAYS, startTime, endTime }] });
          return { ...l, startAt: start.toUTC().toISO()! };
        }),
      };
    }
    case 'day-night': {
      const dayAt = anchor(tz, 'day', { hour: 8, minute: 0 }, 1, nowDt);
      // Without a separate night group, offset the night rotation so the same person is never on both.
      const nights = params.secondary?.length ? params.secondary : rotate(primary, Math.max(1, Math.floor(primary.length / 2)));
      return {
        timezone: tz,
        layers: [
          layer('Day', 'daily', dayAt, primary, { restrictions: [{ daysOfWeek: ALL_DAYS, startTime: '08:00', endTime: '20:00' }] }),
          layer('Night', 'daily', dayAt, nights, { restrictions: [{ daysOfWeek: ALL_DAYS, startTime: '20:00', endTime: '08:00' }] }),
        ],
      };
    }
    case 'shadow':
      return {
        timezone: tz,
        layers: [layer('Primary', 'weekly', weekStart, primary), layer('Shadow', 'weekly', weekStart, params.secondary ?? [], { shadow: true })],
      };
    default:
      throw new Error(`Unknown template "${id}"`);
  }
}

export interface TemplatePreview {
  timezone: string;
  layers: EngineLayer[];
  from: string;
  to: string;
  /** Uncovered ranges in the next four weeks. */
  gaps: Array<{ start: string; end: string }>;
  /** On-call hours per user over the preview window (final schedule, shadows excluded). */
  hours: Record<string, number>;
  coveragePct: number;
}

export function previewTemplate(id: string, params: TemplateParams, now = new Date()): TemplatePreview {
  const built = buildTemplate(id, params, now);
  const from = now;
  const to = new Date(now.getTime() + 28 * 86_400_000);
  const computed = computeSchedule(built, [], from, to);
  const hours: Record<string, number> = {};
  for (const sh of computed.final) hours[sh.userId] = (hours[sh.userId] ?? 0) + (sh.end.getTime() - sh.start.getTime()) / 3_600_000;
  const gapMs = computed.gaps.reduce((sum, g) => sum + (g.end - g.start), 0);
  return {
    ...built,
    from: from.toISOString(),
    to: to.toISOString(),
    gaps: computed.gaps.map((g) => ({ start: new Date(g.start).toISOString(), end: new Date(g.end).toISOString() })),
    hours: Object.fromEntries(Object.entries(hours).map(([k, v]) => [k, Math.round(v * 10) / 10])),
    coveragePct: Math.round((1 - gapMs / (to.getTime() - from.getTime())) * 1000) / 10,
  };
}
