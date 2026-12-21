import { DateTime, type DurationLikeObject } from 'luxon';
import type { OverrideType, ScheduleLayer, ScheduleRestriction } from '../shared/types';

export interface Interval {
  start: number;
  end: number;
}

export interface Shift {
  userId: string;
  start: Date;
  end: Date;
}

export interface OverrideInput {
  type: OverrideType | string;
  userId: string | null;
  replacesUserId: string | null;
  startAt: Date;
  endAt: Date;
}

export interface ScheduleInput {
  timezone: string;
  layers: ScheduleLayer[];
}

function stepFor(layer: ScheduleLayer): DurationLikeObject {
  const n = Math.max(1, Math.floor(layer.shiftLength || 1));
  if (layer.rotationType === 'hourly') return { hours: n };
  if (layer.rotationType === 'daily') return { days: n };
  return { weeks: n };
}

function approxMs(layer: ScheduleLayer): number {
  const n = Math.max(1, Math.floor(layer.shiftLength || 1));
  return n * (layer.rotationType === 'hourly' ? 3_600_000 : layer.rotationType === 'daily' ? 86_400_000 : 604_800_000);
}

function parseHm(value: string): { hour: number; minute: number } {
  const [h, m] = value.split(':').map(Number);
  return { hour: Math.min(Math.max(h || 0, 0), 24), minute: Math.min(Math.max(m || 0, 0), 59) };
}

/** Expands restriction windows (in the schedule time zone, DST-aware) that overlap [from, to). */
export function restrictionWindows(restrictions: ScheduleRestriction[], tz: string, from: number, to: number): Interval[] {
  const out: Interval[] = [];
  let day = DateTime.fromMillis(from, { zone: tz }).startOf('day').minus({ days: 1 });
  const last = DateTime.fromMillis(to, { zone: tz }).endOf('day');
  while (day <= last) {
    for (const r of restrictions) {
      const days = r.daysOfWeek?.length ? r.daysOfWeek : [1, 2, 3, 4, 5, 6, 7];
      if (!days.includes(day.weekday)) continue;
      const s = parseHm(r.startTime);
      const e = parseHm(r.endTime);
      const start = day.set({ hour: s.hour, minute: s.minute, second: 0, millisecond: 0 });
      let end = day.set({ hour: e.hour === 24 ? 0 : e.hour, minute: e.minute, second: 0, millisecond: 0 });
      if (e.hour === 24 || end <= start) end = end.plus({ days: 1 });
      const iv = { start: start.toMillis(), end: end.toMillis() };
      if (iv.end > from && iv.start < to) out.push(iv);
    }
    day = day.plus({ days: 1 });
  }
  return mergeIntervals(out);
}

export function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const iv of sorted) {
    const prev = out[out.length - 1];
    if (prev && iv.start <= prev.end) prev.end = Math.max(prev.end, iv.end);
    else out.push({ ...iv });
  }
  return out;
}

/** Rotation shifts for one layer clipped to [from, to), honoring restrictions. */
export function layerShifts(layer: ScheduleLayer, tz: string, from: Date, to: Date): Shift[] {
  const participants = layer.participants ?? [];
  if (!participants.length) return [];
  const anchor = DateTime.fromISO(layer.startAt, { zone: tz });
  if (!anchor.isValid) return [];
  const step = stepFor(layer);
  const fromMs = layer.activeFrom ? Math.max(from.getTime(), Date.parse(layer.activeFrom)) : from.getTime();
  const toMs = layer.activeUntil ? Math.min(to.getTime(), Date.parse(layer.activeUntil)) : to.getTime();
  if (toMs <= fromMs || toMs <= anchor.toMillis()) return [];
  const handoff = (k: number) => anchor.plus(Object.fromEntries(Object.entries(step).map(([u, v]) => [u, (v as number) * k]))).toMillis();

  let k = Math.max(0, Math.floor((fromMs - anchor.toMillis()) / approxMs(layer)));
  while (k > 0 && handoff(k) > fromMs) k--;
  while (handoff(k + 1) <= fromMs) k++;

  const raw: Shift[] = [];
  for (let guard = 0; guard < 10_000; guard++, k++) {
    const start = handoff(k);
    if (start >= toMs) break;
    const end = handoff(k + 1);
    const s = Math.max(start, fromMs);
    const e = Math.min(end, toMs);
    if (e > s) raw.push({ userId: participants[k % participants.length]!, start: new Date(s), end: new Date(e) });
  }
  if (!layer.restrictions?.length) return raw;

  const windows = restrictionWindows(layer.restrictions, tz, fromMs, toMs);
  const out: Shift[] = [];
  for (const shift of raw) {
    for (const w of windows) {
      const s = Math.max(shift.start.getTime(), w.start);
      const e = Math.min(shift.end.getTime(), w.end);
      if (e > s) out.push({ userId: shift.userId, start: new Date(s), end: new Date(e) });
    }
  }
  return out;
}

function applyOverrides(base: string[], active: OverrideInput[]): string[] {
  let users = [...base];
  const order: Record<string, number> = { replace: 0, add: 1, remove: 2 };
  const sorted = [...active].sort((a, b) => {
    const ra = a.type === 'replace' && !a.replacesUserId ? -1 : (order[a.type] ?? 3);
    const rb = b.type === 'replace' && !b.replacesUserId ? -1 : (order[b.type] ?? 3);
    return ra - rb;
  });
  for (const o of sorted) {
    if (!o.userId) continue;
    if (o.type === 'replace') {
      if (o.replacesUserId) users = users.map((u) => (u === o.replacesUserId ? o.userId! : u));
      else users = [o.userId];
    } else if (o.type === 'add') {
      users.push(o.userId);
    } else if (o.type === 'remove') {
      users = users.filter((u) => u !== o.userId);
    }
  }
  return [...new Set(users)];
}

/** A layer as stored: shadow (trainee) layers shadow the final rotation without ever being paged as primary. */
export type EngineLayer = ScheduleLayer & { shadow?: boolean };

/** A range during which the final on-call set does not change (an empty set is a coverage gap). */
export interface Segment {
  start: number;
  end: number;
  userIds: string[];
}

export interface ComputedSchedule {
  /** Per-layer shifts (before precedence and overrides). */
  layers: Array<{ layerId: string; name: string; shadow: boolean; shifts: Shift[] }>;
  /** Final on-call shifts after layer precedence and overrides, merged per user. */
  final: Shift[];
  /** Consecutive ranges of [from, to) with the same final on-call set. */
  segments: Segment[];
  /** Ranges of [from, to) where nobody is on call. */
  gaps: Interval[];
  /** Shadow (trainee) shifts: they get the same pages as the primary but are never escalation targets. */
  shadow: Shift[];
}

export const isShadowLayer = (layer: ScheduleLayer): boolean => Boolean((layer as EngineLayer).shadow);

/**
 * Layer precedence: later layers override earlier ones wherever they have coverage
 * (a restricted gap in a higher layer lets the lower layer show through). Shadow layers
 * never take part in precedence.
 */
export function computeSchedule(schedule: ScheduleInput, overrides: OverrideInput[], from: Date, to: Date): ComputedSchedule {
  const tz = schedule.timezone || 'UTC';
  const all = (schedule.layers ?? []).map((l) => ({ layerId: l.id, name: l.name, shadow: isShadowLayer(l), shifts: layerShifts(l, tz, from, to) }));
  const layers = all.filter((l) => !l.shadow);
  const fromMs = from.getTime();
  const toMs = to.getTime();
  const relevantOverrides = overrides.filter((o) => o.endAt.getTime() > fromMs && o.startAt.getTime() < toMs);

  const boundaries = new Set<number>([fromMs, toMs]);
  for (const l of layers) for (const s of l.shifts) boundaries.add(s.start.getTime()).add(s.end.getTime());
  for (const o of relevantOverrides) {
    boundaries.add(Math.max(fromMs, o.startAt.getTime())).add(Math.min(toMs, o.endAt.getTime()));
  }
  const points = [...boundaries].filter((p) => p >= fromMs && p <= toMs).sort((a, b) => a - b);

  const perUser = new Map<string, Interval[]>();
  const segments: Segment[] = [];
  const cursor = layers.map(() => 0);
  for (let i = 0; i < points.length - 1; i++) {
    const s = points[i]!;
    const e = points[i + 1]!;
    if (e <= s) continue;
    let base: string[] = [];
    for (let li = layers.length - 1; li >= 0; li--) {
      const shifts = layers[li]!.shifts;
      // Shifts are sorted and segments advance monotonically, so a per-layer cursor avoids rescanning.
      let c = cursor[li]!;
      while (c < shifts.length && shifts[c]!.end.getTime() <= s) c++;
      cursor[li] = c;
      const hit = shifts[c] && shifts[c]!.start.getTime() <= s ? shifts[c] : undefined;
      if (hit) {
        base = [hit.userId];
        break;
      }
    }
    const active = relevantOverrides.filter((o) => o.startAt.getTime() <= s && o.endAt.getTime() > s);
    const users = applyOverrides(base, active);
    for (const u of users) {
      const list = perUser.get(u) ?? [];
      list.push({ start: s, end: e });
      perUser.set(u, list);
    }
    const key = [...users].sort();
    const prev = segments[segments.length - 1];
    if (prev && prev.end === s && prev.userIds.join(',') === key.join(',')) prev.end = e;
    else segments.push({ start: s, end: e, userIds: key });
  }

  const final: Shift[] = [];
  for (const [userId, intervals] of perUser) {
    for (const iv of mergeIntervals(intervals)) final.push({ userId, start: new Date(iv.start), end: new Date(iv.end) });
  }
  final.sort((a, b) => a.start.getTime() - b.start.getTime() || a.userId.localeCompare(b.userId));

  const shadowPerUser = new Map<string, Interval[]>();
  for (const l of all) {
    if (!l.shadow) continue;
    for (const sh of l.shifts) {
      const list = shadowPerUser.get(sh.userId) ?? [];
      list.push({ start: sh.start.getTime(), end: sh.end.getTime() });
      shadowPerUser.set(sh.userId, list);
    }
  }
  const shadow: Shift[] = [];
  for (const [userId, intervals] of shadowPerUser) {
    for (const iv of mergeIntervals(intervals)) shadow.push({ userId, start: new Date(iv.start), end: new Date(iv.end) });
  }
  shadow.sort((a, b) => a.start.getTime() - b.start.getTime() || a.userId.localeCompare(b.userId));

  const gaps = segments.filter((sg) => !sg.userIds.length).map((sg) => ({ start: sg.start, end: sg.end }));
  return { layers: all, final, segments, gaps, shadow };
}

/** Users on call at `at` (never shadows: those are not escalation targets). */
export function onCallAt(schedule: ScheduleInput, overrides: OverrideInput[], at: Date): string[] {
  const { final } = computeSchedule(schedule, overrides, at, new Date(at.getTime() + 1000));
  return [...new Set(final.filter((s) => s.start.getTime() <= at.getTime()).map((s) => s.userId))];
}

/** Shadow (trainee) users on a shadow layer at `at`. */
export function shadowsAt(schedule: ScheduleInput, at: Date): string[] {
  const tz = schedule.timezone || 'UTC';
  const end = new Date(at.getTime() + 1000);
  const out = new Set<string>();
  for (const l of schedule.layers ?? []) {
    if (!isShadowLayer(l)) continue;
    for (const s of layerShifts(l, tz, at, end)) if (s.start.getTime() <= at.getTime()) out.add(s.userId);
  }
  return [...out];
}

export interface HandoffBoundary {
  at: number;
  /** People going off call at `at`. */
  outgoing: string[];
  /** People coming on call at `at`. */
  incoming: string[];
  /** When the outgoing people's (contiguous) shift began; clipped to the computed range. */
  shiftStart: number;
}

/**
 * Shift changes: someone goes off and someone else comes on (directly, or after a gap). Temporary
 * additions (an "add" override) and people simply going off are not handoffs.
 */
export function handoffBoundaries(segments: Segment[]): HandoffBoundary[] {
  const out: HandoffBoundary[] = [];
  for (let i = 1; i < segments.length; i++) {
    const cur = segments[i]!;
    let prevIdx = i - 1;
    let prev = segments[prevIdx]!;
    if (!cur.userIds.some((u) => !prev.userIds.includes(u))) continue;
    if (!prev.userIds.length) {
      // Coming on after a gap: the handoff is from whoever was on before it.
      if (prevIdx === 0) continue;
      prevIdx -= 1;
      prev = segments[prevIdx]!;
      if (!prev.userIds.length) continue;
    }
    const outgoing = prev.userIds.filter((u) => !cur.userIds.includes(u));
    const incoming = cur.userIds.filter((u) => !prev.userIds.includes(u));
    if (!outgoing.length || !incoming.length) continue;
    let shiftStart = prev.start;
    for (let j = prevIdx - 1; j >= 0; j--) {
      const sg = segments[j]!;
      if (sg.end !== shiftStart || !outgoing.some((u) => sg.userIds.includes(u))) break;
      shiftStart = sg.start;
    }
    out.push({ at: cur.start, outgoing, incoming, shiftStart });
  }
  return out;
}
