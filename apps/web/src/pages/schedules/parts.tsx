import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, CalendarClock, Eye, Globe2, Plus, Trash2, X } from 'lucide-react';
import { useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { browserTimezone, formatInZone, fromZonedInput, timezones, TIMELINE_COLORS, toZonedInput } from '../../lib/format';
import { useAction, useUsers } from '../../lib/hooks';
import type { Schedule, ScheduleLayer, ScheduleRestriction, Shift } from '../../lib/types';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Avatar, Badge, Button, IconButton } from '../../components/ui';
import { OC, oc, useTemplates, type OcLayerInput, type OnCallLayer, type TemplateId, type TemplateParams, type TemplatePreview } from '../on-call/api';

export const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const UNIT: Record<ScheduleLayer['rotationType'], [string, string]> = {
  hourly: ['hour', 'hours'],
  daily: ['day', 'days'],
  weekly: ['week', 'weeks'],
};

export function rotationSummary(l: Pick<ScheduleLayer, 'rotationType' | 'shiftLength'>): string {
  const [one, many] = UNIT[l.rotationType];
  return l.shiftLength === 1 ? `Hands off every ${one}` : `Hands off every ${l.shiftLength} ${many}`;
}

function dayRange(days: number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  if (sorted.length === 7) return 'Every day';
  if (sorted.join() === '1,2,3,4,5') return 'Weekdays';
  if (sorted.join() === '6,7') return 'Weekends';
  const runs: string[] = [];
  let start = sorted[0]!;
  let prev = start;
  for (const d of [...sorted.slice(1), -1]) {
    if (d === prev + 1) {
      prev = d;
      continue;
    }
    runs.push(start === prev ? DAY_LABELS[start - 1]! : `${DAY_LABELS[start - 1]}–${DAY_LABELS[prev - 1]}`);
    start = d;
    prev = d;
  }
  return runs.join(', ');
}

export function restrictionSummary(r: ScheduleRestriction): string {
  return `${dayRange(r.daysOfWeek)} ${r.startTime}–${r.endTime}`;
}

/** Stable colour per user, ordered by first appearance across the schedule. */
export function useUserColors(schedule: Pick<Schedule, 'layers'> | undefined, extra: string[] = []) {
  return useMemo(() => {
    const ids: string[] = [];
    for (const l of schedule?.layers ?? []) for (const p of l.participants) if (!ids.includes(p)) ids.push(p);
    for (const p of extra) if (!ids.includes(p)) ids.push(p);
    const map = new Map(ids.map((id, i) => [id, TIMELINE_COLORS[i % TIMELINE_COLORS.length]!]));
    return (id: string) => map.get(id) ?? 'bg-zinc-600/70';
  }, [schedule, extra.join()]); // eslint-disable-line react-hooks/exhaustive-deps
}

/* ------------------------------------------------------------------ */
/* Time zone helpers                                                   */
/* ------------------------------------------------------------------ */

/** `YYYY-MM-DD` plus `n` calendar days. */
export function addDays(ymd: string, n: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** The calendar day an instant falls on in `tz`. */
export function zonedDay(t: number, tz: string): string {
  return toZonedInput(new Date(t).toISOString(), tz).slice(0, 10);
}

/** Midnight at the start of `ymd` in `tz`, as epoch ms (DST aware). */
export function zonedMidnight(ymd: string, tz: string): number {
  return Date.parse(fromZonedInput(`${ymd}T00:00`, tz) ?? `${ymd}T00:00:00Z`);
}

/** A window of `days` whole days in `tz` around `anchor`: a day of context first for week+ views. */
export function zonedWindow(anchor: number, days: number, tz: string): { from: number; to: number } {
  const first = addDays(zonedDay(anchor, tz), days >= 7 ? -1 : 0);
  return { from: zonedMidnight(first, tz), to: zonedMidnight(addDays(first, days), tz) };
}

/* ------------------------------------------------------------------ */
/* Timeline                                                            */
/* ------------------------------------------------------------------ */

export interface TimelineShift extends Shift {
  /** Extra tooltip line. */
  detail?: string;
  /** Overrides the row's bar styling. */
  className?: string;
}

export type TimelineVariant = 'shadow' | 'override' | 'request' | 'timeoff' | 'holiday';

export interface TimelineRow {
  id: string;
  label: ReactNode;
  sub?: ReactNode;
  shifts: TimelineShift[];
  emphasis?: boolean;
  variant?: TimelineVariant;
  /** Drag across this row to pick a time range (see `onSelect`). */
  selectable?: boolean;
}

export interface TimelineBand {
  start: number;
  end: number;
  kind: 'gap' | 'holiday';
  label: string;
}

function lanes(shifts: TimelineShift[]): TimelineShift[][] {
  const out: Array<{ end: number; items: TimelineShift[] }> = [];
  for (const s of [...shifts].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const start = Date.parse(s.start);
    const lane = out.find((l) => l.end <= start);
    if (lane) {
      lane.items.push(s);
      lane.end = Date.parse(s.end);
    } else out.push({ end: Date.parse(s.end), items: [s] });
  }
  return out.length ? out.map((l) => l.items) : [[]];
}

const STRIPES: Record<'timeoff' | 'gap', CSSProperties> = {
  timeoff: { backgroundImage: 'repeating-linear-gradient(135deg, rgba(245,158,11,.28) 0 5px, rgba(245,158,11,.1) 5px 10px)' },
  gap: { backgroundImage: 'repeating-linear-gradient(135deg, rgba(244,63,94,.32) 0 5px, rgba(244,63,94,.12) 5px 10px)' },
};

const VARIANT_CLASS: Record<'request' | 'timeoff' | 'holiday', string> = {
  request: 'border border-dashed border-amber-400/80 bg-amber-500/15 text-amber-100',
  timeoff: 'border border-amber-500/50 text-amber-50',
  holiday: 'border border-violet-400/40 bg-violet-500/25 text-violet-100',
};

interface Tip {
  x: number;
  y: number;
  /** Open to the left / above when close to the right / bottom edge. */
  flipX: boolean;
  flipY: boolean;
  title: string;
  lines: string[];
}

const TIP_FORMAT: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };

function spanText(ms: number): string {
  const h = ms / 3_600_000;
  if (h < 1) return `${Math.round(ms / 60_000)}m`;
  if (h < 48) return `${Math.round(h * 10) / 10}h`;
  return `${Math.round((h / 24) * 10) / 10}d`;
}

export function ShiftTimeline({
  from,
  to,
  rows,
  colorFor,
  timezone = browserTimezone(),
  bands = [],
  focusAt,
  onSelect,
}: {
  from: number;
  to: number;
  rows: TimelineRow[];
  colorFor: (userId: string) => string;
  /** Ticks, labels and tooltips are shown in this zone. */
  timezone?: string;
  /** Gaps (no one on call) and holidays, shaded across every row. */
  bands?: TimelineBand[];
  /** Draws a marker, e.g. the time a link pointed at. */
  focusAt?: number | null;
  /** Called after a drag across a `selectable` row. */
  onSelect?: (start: Date, end: Date) => void;
}) {
  const span = to - from;
  const pct = (t: number) => `${((Math.min(Math.max(t, from), to) - from) / span) * 100}%`;
  const width = (a: number, b: number) => ((Math.min(b, to) - Math.max(a, from)) / span) * 100;
  const days = Math.round(span / 86_400_000);
  const box = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<Tip | null>(null);
  const [sel, setSel] = useState<{ rowId: string; a: number; b: number } | null>(null);
  const snap = days <= 1 ? 15 * 60_000 : days <= 7 ? 30 * 60_000 : 3_600_000;
  const fmt = (t: number | string) => formatInZone(new Date(t), timezone, TIP_FORMAT);

  const ticks = useMemo(() => {
    const out: Array<{ t: number; label: string; major: boolean; weekend: boolean; width?: number }> = [];
    if (days <= 1) {
      const hourFmt = new Intl.DateTimeFormat(undefined, { timeZone: timezone, hour: 'numeric', minute: '2-digit' });
      for (let t = Math.ceil(from / 900_000) * 900_000; t <= to; t += 900_000) {
        const [h, m] = toZonedInput(new Date(t).toISOString(), timezone).slice(11, 16).split(':').map(Number);
        if (m === 0 && h! % 3 === 0) out.push({ t, label: hourFmt.format(new Date(t)), major: h === 0, weekend: false });
      }
      return out;
    }
    const every = days > 21 ? 3 : 1;
    const dayFmt = new Intl.DateTimeFormat(undefined, { timeZone: timezone, ...(days > 10 ? { month: 'short', day: 'numeric' } : { weekday: 'short', month: 'short', day: 'numeric' }) });
    let day = zonedDay(from, timezone);
    for (let i = 0; i < 400; i++) {
      const t = zonedMidnight(day, timezone);
      if (t >= to) break;
      const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
      if (t >= from)
        out.push({
          t,
          label: i % every === 0 ? dayFmt.format(new Date(t)) : '',
          major: day.endsWith('-01'),
          weekend: dow === 0 || dow === 6,
          width: ((zonedMidnight(addDays(day, 1), timezone) - t) / span) * 100,
        });
      day = addDays(day, 1);
    }
    return out;
  }, [from, to, days, span, timezone]);

  const now = Date.now();
  const showNow = now > from && now < to;
  const showFocus = focusAt != null && focusAt >= from && focusAt <= to;

  const showTip = (e: { clientX: number; clientY: number }, title: string, lines: string[]) => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    setTip({ x, y, flipX: x > r.width - 260, flipY: y > r.height - 90, title, lines });
  };
  const timeAt = (e: ReactPointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    return Math.round((from + frac * span) / snap) * snap;
  };

  return (
    <div className="overflow-x-auto">
      <div ref={box} className="relative min-w-[720px]" onMouseLeave={() => setTip(null)}>
        <div className="flex">
          <div className="w-44 shrink-0" />
          <div className="relative h-7 flex-1 border-b border-zinc-800/80">
            {ticks.map(
              (tk) =>
                tk.label && (
                  <span key={tk.t} className="absolute top-1.5 pl-1 text-[10px] whitespace-nowrap text-zinc-500" style={{ left: pct(tk.t) }}>
                    {tk.label}
                  </span>
                ),
            )}
          </div>
        </div>
        <div className="relative">
          {rows.map((row) => {
            const ls = lanes(row.shifts);
            const selecting = sel?.rowId === row.id;
            return (
              <div key={row.id} className={clsx('flex border-b border-zinc-800/50 last:border-b-0', row.emphasis && 'bg-zinc-900/40')}>
                <div className="flex w-44 shrink-0 flex-col justify-center py-2 pr-3">
                  <div className={clsx('truncate text-xs', row.emphasis ? 'font-semibold text-zinc-100' : 'text-zinc-300')}>{row.label}</div>
                  {row.sub && <div className="truncate text-[10px] text-zinc-500">{row.sub}</div>}
                </div>
                <div
                  className={clsx('relative flex-1 py-1.5', row.selectable && onSelect && 'cursor-crosshair touch-pan-y select-none')}
                  onPointerDown={
                    row.selectable && onSelect
                      ? (e) => {
                          if (e.button !== 0) return;
                          e.currentTarget.setPointerCapture(e.pointerId);
                          const t = timeAt(e);
                          setTip(null);
                          setSel({ rowId: row.id, a: t, b: t });
                        }
                      : undefined
                  }
                  onPointerMove={selecting ? (e) => setSel({ ...sel!, b: timeAt(e) }) : undefined}
                  onPointerUp={
                    selecting
                      ? () => {
                          const a = Math.min(sel!.a, sel!.b);
                          const b = Math.max(sel!.a, sel!.b);
                          setSel(null);
                          if (b - a >= snap) onSelect?.(new Date(a), new Date(b));
                        }
                      : undefined
                  }
                  onPointerCancel={selecting ? () => setSel(null) : undefined}
                >
                  {ticks.map((tk) => (
                    <div
                      key={tk.t}
                      className={clsx('absolute inset-y-0 border-l', tk.major ? 'border-zinc-700/70' : 'border-zinc-800/60', tk.weekend && 'bg-zinc-800/20')}
                      style={{ left: pct(tk.t), width: tk.width !== undefined ? `${tk.width}%` : undefined }}
                    />
                  ))}
                  {bands.map((b) =>
                    b.end <= from || b.start >= to ? null : b.kind === 'gap' && row.emphasis ? (
                      <div
                        key={`${b.kind}-${b.start}`}
                        className="absolute inset-y-1.5 flex items-center overflow-hidden rounded-md border border-rose-500/50 px-1.5 text-[11px] font-medium text-rose-100"
                        style={{ ...STRIPES.gap, left: pct(b.start), width: `max(${width(b.start, b.end)}%, 3px)` }}
                        onMouseMove={(e) => showTip(e, 'Nobody on call', [`${fmt(b.start)} → ${fmt(b.end)}`, `${spanText(b.end - b.start)} uncovered`])}
                        onMouseLeave={() => setTip(null)}
                      >
                        {width(b.start, b.end) > 7 && <span className="truncate">No one on call</span>}
                      </div>
                    ) : (
                      <div
                        key={`${b.kind}-${b.start}`}
                        className={clsx('pointer-events-none absolute inset-y-0', b.kind === 'gap' ? 'bg-rose-500/[0.07]' : 'bg-violet-400/[0.07]')}
                        style={{ left: pct(b.start), width: `${width(b.start, b.end)}%` }}
                      />
                    ),
                  )}
                  <div className="relative flex flex-col gap-1">
                    {ls.map((lane, li) => (
                      <div key={li} className="relative h-6">
                        {lane.map((s) => {
                          const start = Date.parse(s.start);
                          const end = Date.parse(s.end);
                          if (end <= from || start >= to) return null;
                          const w = width(start, end);
                          const look =
                            s.className ??
                            (row.variant === 'request' || row.variant === 'timeoff' || row.variant === 'holiday'
                              ? VARIANT_CLASS[row.variant]
                              : clsx(
                                  'text-zinc-50',
                                  colorFor(s.userId),
                                  row.variant === 'override' ? 'ring-2 ring-zinc-50/35 ring-inset' : 'ring-1 ring-black/20 ring-inset',
                                  row.variant === 'shadow' && 'border border-dashed border-zinc-50/60 opacity-60',
                                ));
                          return (
                            <div
                              key={`${s.userId}-${s.start}-${s.end}`}
                              role="img"
                              aria-label={`${s.name}, ${fmt(start)} to ${fmt(end)}`}
                              onMouseMove={(e) => (sel ? undefined : showTip(e, s.name, [`${fmt(start)} → ${fmt(end)}`, spanText(end - start), ...(s.detail ? [s.detail] : [])]))}
                              onMouseLeave={() => setTip(null)}
                              className={clsx('absolute inset-y-0 flex items-center overflow-hidden rounded-md px-1.5 text-[11px] font-medium shadow-sm', look)}
                              style={{ ...(row.variant === 'timeoff' ? STRIPES.timeoff : {}), left: pct(start), width: `max(${w}%, 3px)` }}
                            >
                              {w > 4 && <span className="truncate">{s.name}</span>}
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                  {selecting && sel!.a !== sel!.b && (
                    <div
                      className="pointer-events-none absolute inset-y-0.5 z-10 rounded-md border border-accent-400/80 bg-accent-500/25"
                      style={{ left: pct(Math.min(sel!.a, sel!.b)), width: `${width(Math.min(sel!.a, sel!.b), Math.max(sel!.a, sel!.b))}%` }}
                    >
                      <span className="absolute -top-5 left-0 rounded bg-accent-600 px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-white shadow">
                        {fmt(Math.min(sel!.a, sel!.b))} → {fmt(Math.max(sel!.a, sel!.b))}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
          {(showNow || showFocus) && (
            <div className="pointer-events-none absolute inset-y-0 right-0 left-44">
              {showFocus && (
                <div className="absolute inset-y-0 w-px bg-sky-400/80" style={{ left: pct(focusAt!) }}>
                  <span className="absolute -top-1 -translate-x-1/2 rounded bg-sky-600 px-1 text-[9px] font-semibold text-white uppercase">here</span>
                </div>
              )}
              {showNow && (
                <div className="absolute inset-y-0 w-px bg-rose-400/80" style={{ left: pct(now) }}>
                  <span className="absolute -top-1 -translate-x-1/2 rounded bg-rose-600 px-1 text-[9px] font-semibold text-white uppercase">now</span>
                </div>
              )}
            </div>
          )}
        </div>
        {tip && (
          <div
            className="pointer-events-none absolute z-20 max-w-64 rounded-lg border border-zinc-700 bg-zinc-900/95 px-2.5 py-1.5 shadow-xl backdrop-blur"
            style={{
              left: tip.x + 14,
              top: tip.y + 16,
              transform: `translate(${tip.flipX ? 'calc(-100% - 28px)' : '0'}, ${tip.flipY ? 'calc(-100% - 32px)' : '0'})`,
            }}
          >
            <div className="text-xs font-medium text-zinc-100">{tip.title}</div>
            {tip.lines.map((l, i) => (
              <div key={i} className="text-[11px] whitespace-nowrap text-zinc-400">
                {l}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Participants (ordered)                                              */
/* ------------------------------------------------------------------ */

export function ParticipantList({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const users = useUsers();
  const names = new Map((users.data ?? []).map((u) => [u.id, u.name]));
  const move = (i: number, d: -1 | 1) => {
    const next = [...value];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j]!, next[i]!];
    onChange(next);
  };
  return (
    <div className="flex flex-col gap-2">
      {value.length > 0 && (
        <ol className="divide-y divide-zinc-800/70 overflow-hidden rounded-lg border border-zinc-800">
          {value.map((id, i) => (
            <li key={`${id}-${i}`} className="flex items-center gap-2.5 bg-zinc-950/40 px-2.5 py-1.5">
              <span className="tabular w-4 text-right text-[11px] text-zinc-500">{i + 1}</span>
              <Avatar name={names.get(id) ?? '?'} size="sm" />
              <span className="flex-1 truncate text-[13px] text-zinc-200">{names.get(id) ?? 'Unknown user'}</span>
              <IconButton label="Move up" size="sm" variant="ghost" disabled={i === 0} onClick={() => move(i, -1)}>
                <ArrowUp />
              </IconButton>
              <IconButton label="Move down" size="sm" variant="ghost" disabled={i === value.length - 1} onClick={() => move(i, 1)}>
                <ArrowDown />
              </IconButton>
              <IconButton label="Remove" size="sm" variant="ghost" onClick={() => onChange(value.filter((_, k) => k !== i))}>
                <X />
              </IconButton>
            </li>
          ))}
        </ol>
      )}
      <MultiSelect
        single
        value={[]}
        onChange={(v) => v[0] && onChange([...value, v[0]])}
        placeholder={value.length ? 'Add another person…' : 'Add people to the rotation…'}
        options={(users.data ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }))}
        emptyText="No users"
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Restrictions                                                        */
/* ------------------------------------------------------------------ */

const PRESETS: Array<{ label: string; value: ScheduleRestriction[] }> = [
  { label: 'Business hours', value: [{ daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00' }] },
  { label: 'Weeknights', value: [{ daysOfWeek: [1, 2, 3, 4, 5], startTime: '17:00', endTime: '09:00' }] },
  { label: 'Weekends', value: [{ daysOfWeek: [6, 7], startTime: '00:00', endTime: '24:00' }] },
];

function RestrictionEditor({ value, onChange }: { value: ScheduleRestriction[]; onChange: (v: ScheduleRestriction[]) => void }) {
  const set = (i: number, patch: Partial<ScheduleRestriction>) => onChange(value.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-zinc-500">Presets:</span>
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => onChange(p.value.map((r) => ({ ...r, daysOfWeek: [...r.daysOfWeek] })))}
            className="rounded-md border border-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-zinc-700 hover:bg-zinc-800/60"
          >
            {p.label}
          </button>
        ))}
      </div>
      {value.map((r, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/40 p-2">
          <div className="flex gap-0.5">
            {DAY_LABELS.map((d, di) => {
              const day = di + 1;
              const on = r.daysOfWeek.includes(day);
              return (
                <button
                  key={d}
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    const days = on ? r.daysOfWeek.filter((x) => x !== day) : [...r.daysOfWeek, day].sort();
                    if (days.length) set(i, { daysOfWeek: days });
                  }}
                  className={clsx(
                    'w-9 rounded-md py-1 text-[11px] font-medium transition-colors',
                    on ? 'bg-accent-500/20 text-accent-100 ring-1 ring-accent-500/40' : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300',
                  )}
                >
                  {d}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-1.5">
            <Input type="time" inputSize="sm" value={r.startTime} onChange={(e) => set(i, { startTime: e.target.value })} aria-label="Start time" className="w-28" />
            <span className="text-xs text-zinc-500">to</span>
            <Input
              type="time"
              inputSize="sm"
              value={r.endTime === '24:00' ? '00:00' : r.endTime}
              onChange={(e) => set(i, { endTime: e.target.value })}
              aria-label="End time"
              className="w-28"
            />
          </div>
          <span className="text-[11px] text-zinc-500">{r.endTime <= r.startTime || r.endTime === '24:00' ? '(ends next day)' : ''}</span>
          <IconButton label="Remove window" size="sm" variant="ghost" className="ml-auto" onClick={() => onChange(value.filter((_, k) => k !== i))}>
            <Trash2 />
          </IconButton>
        </div>
      ))}
      <div>
        <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => onChange([...value, { daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00' }])}>
          Add time window
        </Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Layer modal                                                         */
/* ------------------------------------------------------------------ */

export function defaultHandoff(timezone: string, rotationType: ScheduleLayer['rotationType'] = 'weekly'): string {
  const today = toZonedInput(new Date().toISOString(), timezone).slice(0, 10);
  const d = new Date(`${today}T00:00:00Z`);
  if (rotationType === 'weekly') {
    const dow = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() - (dow - 1));
  }
  return fromZonedInput(`${d.toISOString().slice(0, 10)}T09:00`, timezone) ?? new Date().toISOString();
}

export function LayerModal({
  open,
  onClose,
  layer,
  timezone,
  index,
  onSave,
  saving,
}: {
  open: boolean;
  onClose: () => void;
  layer?: OnCallLayer;
  timezone: string;
  index: number;
  onSave: (l: OcLayerInput) => void;
  saving?: boolean;
}) {
  const [name, setName] = useState(layer?.name ?? `Rotation ${index + 1}`);
  const [rotationType, setRotationType] = useState<ScheduleLayer['rotationType']>(layer?.rotationType ?? 'weekly');
  const [shiftLength, setShiftLength] = useState<number | null>(layer?.shiftLength ?? 1);
  const [start, setStart] = useState(toZonedInput(layer?.startAt ?? defaultHandoff(timezone), timezone));
  const [activeFrom, setActiveFrom] = useState(layer?.activeFrom ? toZonedInput(layer.activeFrom, timezone) : '');
  const [activeUntil, setActiveUntil] = useState(layer?.activeUntil ? toZonedInput(layer.activeUntil, timezone) : '');
  const [participants, setParticipants] = useState<string[]>(layer?.participants ?? []);
  const [shadow, setShadow] = useState(Boolean(layer?.shadow));
  const [restricted, setRestricted] = useState(Boolean(layer?.restrictions?.length));
  const [restrictions, setRestrictions] = useState<ScheduleRestriction[]>(
    layer?.restrictions?.length ? layer.restrictions : [{ daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00' }],
  );
  const startIso = fromZonedInput(start, timezone);
  const fromIso = activeFrom ? fromZonedInput(activeFrom, timezone) : null;
  const untilIso = activeUntil ? fromZonedInput(activeUntil, timezone) : null;
  const valid = name.trim() && shiftLength && shiftLength >= 1 && startIso && (!activeFrom || (fromIso && fromIso >= startIso)) && (!activeUntil || (untilIso && untilIso > (fromIso ?? startIso)));
  const [one, many] = UNIT[rotationType];

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<CalendarClock />}
      title={layer ? `Edit ${layer.name}` : 'Add rotation'}
      description="People take turns in order. Later rotations override earlier ones wherever they have someone on call."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!valid}
            loading={saving}
            onClick={() =>
              onSave({
                ...(layer?.id ? { id: layer.id } : {}),
                name: name.trim(),
                rotationType,
                shiftLength: shiftLength ?? 1,
                startAt: startIso!,
                ...(fromIso ? { activeFrom: fromIso } : {}),
                ...(untilIso ? { activeUntil: untilIso } : {}),
                participants,
                restrictions: restricted ? restrictions.map((r) => ({ ...r, endTime: r.endTime === '00:00' ? '24:00' : r.endTime })) : [],
                ...(shadow ? { shadow: true } : {}),
              })
            }
          >
            {layer ? 'Save rotation' : 'Add rotation'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid>
          <Field label="Name" required htmlFor="layer-name">
            <Input id="layer-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
          </Field>
          <Field label="Rotation">
            <SegmentedControl
              value={rotationType}
              onChange={setRotationType}
              options={[
                { value: 'hourly', label: 'Hourly' },
                { value: 'daily', label: 'Daily' },
                { value: 'weekly', label: 'Weekly' },
              ]}
            />
          </Field>
          <Field label="Shift length" hint={`Each person is on call for ${shiftLength ?? 1} ${shiftLength === 1 ? one : many}.`}>
            <NumberInput value={shiftLength} onChange={setShiftLength} min={1} max={365} suffix={shiftLength === 1 ? one : many} />
          </Field>
          <Field label="First handoff" hint={`In the schedule time zone (${timezone}).`} htmlFor="layer-start">
            <Input id="layer-start" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
          </Field>
          <Field label="Coverage starts" hint="Optional. Keeps the original handoff order." htmlFor="layer-from">
            <Input id="layer-from" type="datetime-local" min={start} value={activeFrom} onChange={(e) => setActiveFrom(e.target.value)} />
          </Field>
          <Field label="Coverage ends" hint="Leave blank for an ongoing rotation." htmlFor="layer-until">
            <Input id="layer-until" type="datetime-local" min={activeFrom || start} value={activeUntil} onChange={(e) => setActiveUntil(e.target.value)} />
          </Field>
        </FormGrid>
        <Field label="Participants" hint="The rotation starts with the first person at the first handoff.">
          <ParticipantList value={participants} onChange={setParticipants} />
        </Field>
        <div className="flex flex-col gap-3 rounded-lg border border-zinc-800/80 p-3">
          <Toggle checked={restricted} onChange={setRestricted} label="Restrict to specific times" description="Outside these windows, earlier rotations (or nobody) are on call." />
          {restricted && <RestrictionEditor value={restrictions} onChange={setRestrictions} />}
        </div>
        <div className="rounded-lg border border-zinc-800/80 p-3">
          <Toggle
            checked={shadow}
            onChange={setShadow}
            label="Shadow rotation (training)"
            description="Participants get a copy of every page while they shadow, but are never escalated to and never count as coverage."
          />
        </div>
        {startIso && (
          <p className="text-[11px] text-zinc-500">
            First handoff {formatInZone(startIso, timezone)} ({timezone}) · your time {formatInZone(startIso, browserTimezone())}
          </p>
        )}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Schedule create / edit                                              */
/* ------------------------------------------------------------------ */

type TemplateChoice = TemplateId | 'blank';
type Region = { name: string; participants: string[] };

const BLANK = { id: 'blank' as const, name: 'Start blank', description: 'No rotations yet. Add and fine-tune them on the schedule page.' };
const WEEKDAYS = DAY_LABELS.map((d, i) => ({ value: String(i + 1), label: d }));

/** What the template will produce: coverage, gaps and hours per person over the next four weeks. */
function TemplatePreviewPanel({ preview, fetching, error }: { preview?: TemplatePreview; fetching: boolean; error: unknown }) {
  const users = useUsers();
  const names = new Map((users.data ?? []).map((u) => [u.id, u.name]));
  if (error) return <p className="text-xs text-rose-300">{error instanceof Error ? error.message : 'Could not preview this template.'}</p>;
  if (!preview) return null;
  const hours = Object.entries(preview.hours).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...hours.map(([, h]) => h));
  const full = preview.coveragePct >= 100;
  return (
    <div className={clsx('flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 transition-opacity', fetching && 'opacity-60')}>
      <div className="flex flex-wrap items-center gap-2">
        <Eye className="size-3.5 text-zinc-500" />
        <span className="text-xs font-medium text-zinc-300">Preview · next 4 weeks</span>
        <Badge tone={full ? 'emerald' : 'amber'} className="ml-auto">
          {preview.coveragePct}% covered
        </Badge>
        {preview.gaps.length > 0 && <Badge tone="rose">{preview.gaps.length === 1 ? '1 gap' : `${preview.gaps.length} gaps`}</Badge>}
        {preview.timezone === 'UTC' && <Badge tone="neutral">UTC</Badge>}
      </div>
      <ul className="flex flex-col gap-1">
        {preview.layers.map((l) => (
          <li key={l.id} className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-400">
            <span className="font-medium text-zinc-200">{l.name}</span>
            <span>· {rotationSummary(l)}</span>
            {l.restrictions?.map((r, i) => (
              <Badge key={i} tone="sky">
                {restrictionSummary(r)}
              </Badge>
            ))}
            {l.shadow && <Badge tone="violet">shadow</Badge>}
            <span className="text-zinc-500">
              · {l.participants.length} {l.participants.length === 1 ? 'person' : 'people'}
            </span>
          </li>
        ))}
      </ul>
      {hours.length > 0 && (
        <div className="flex flex-col gap-1">
          {hours.map(([id, h]) => (
            <div key={id} className="flex items-center gap-2 text-[11px]">
              <span className="w-28 truncate text-zinc-300">{names.get(id) ?? 'Unknown user'}</span>
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                <div className="h-full rounded-full bg-accent-500/70" style={{ width: `${(h / max) * 100}%` }} />
              </div>
              <span className="tabular w-12 text-right text-zinc-500">{Math.round(h)}h</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ScheduleFormModal({
  open,
  onClose,
  schedule,
}: {
  open: boolean;
  onClose: () => void;
  schedule?: Pick<Schedule, 'id' | 'name' | 'description' | 'timezone'>;
}) {
  const navigate = useNavigate();
  const [name, setName] = useState(schedule?.name ?? '');
  const [description, setDescription] = useState(schedule?.description ?? '');
  const [timezone, setTimezone] = useState(schedule?.timezone ?? browserTimezone());
  const zones = useMemo(() => timezones(), []);
  const templates = useTemplates();
  const [template, setTemplate] = useState<TemplateChoice>('weekly');
  const [participants, setParticipants] = useState<string[]>([]);
  const [secondary, setSecondary] = useState<string[]>([]);
  const [hubs, setHubs] = useState<'2' | '3'>('3');
  const [regions, setRegions] = useState<Region[] | null>(null);
  const [handoffTime, setHandoffTime] = useState('09:00');
  const [handoffDay, setHandoffDay] = useState('1');

  const info = templates.data?.templates.find((t) => t.id === template);
  const defaults = (n: '2' | '3'): Region[] => (templates.data?.regions[n] ?? []).map((r) => ({ name: r.name, participants: [] }));
  const hubList = regions ?? defaults(hubs);
  const windows = templates.data?.regions[hubs] ?? [];
  const uses = (k: 'participants' | 'secondary' | 'regions') => Boolean(info?.inputs.includes(k));
  const weekly = template === 'weekly' || template === 'business-hours' || template === 'shadow';

  const params: TemplateParams = {
    timezone,
    participants,
    ...(uses('secondary') && secondary.length ? { secondary } : {}),
    ...(uses('regions') ? { regions: hubList } : {}),
    ...(template === 'day-night' || template === 'follow-the-sun' ? {} : { handoffTime }),
    ...(weekly ? { handoffDay: Number(handoffDay) } : {}),
  };
  const ready =
    template !== 'blank' && Boolean(info) && (uses('regions') ? hubList.length > 0 && hubList.every((r) => r.name.trim() && r.participants.length) : participants.length > 0);
  const preview = useQuery({
    queryKey: [OC, 'template-preview', template, params],
    queryFn: () => oc.previewTemplate(template as TemplateId, params),
    enabled: open && !schedule && ready,
    placeholderData: keepPreviousData,
    retry: false,
  });

  const save = useAction(
    async () => {
      if (schedule) return oc.updateSchedule(schedule.id, { name: name.trim(), description, timezone });
      const built = ready ? await oc.previewTemplate(template as TemplateId, params) : null;
      return oc.createSchedule({ name: name.trim(), description, timezone: built?.timezone ?? timezone, layers: built?.layers ?? [] });
    },
    {
      invalidate: ['schedules', 'schedule', 'oncall', 'overview', OC],
      success: schedule ? 'Schedule updated' : 'Schedule created',
      onSuccess: (s) => {
        onClose();
        if (!schedule) navigate(`/schedules/${s.id}`);
      },
    },
  );
  const canSave = Boolean(name.trim()) && (Boolean(schedule) || template === 'blank' || ready);
  const setRegion = (i: number, patch: Partial<Region>) => setRegions(hubList.map((r, k) => (k === i ? { ...r, ...patch } : r)));

  return (
    <Modal
      open={open}
      onClose={onClose}
      size={schedule ? 'md' : 'lg'}
      icon={<CalendarClock />}
      title={schedule ? 'Edit schedule' : 'New on-call schedule'}
      description={schedule ? undefined : 'Schedules decide who gets paged when an escalation policy targets them. Start from a proven rotation shape.'}
      footer={
        <>
          {!schedule && template !== 'blank' && !ready && (
            <span className="mr-auto text-[11px] text-zinc-500">{uses('regions') ? 'Name every hub and add people to each.' : 'Add at least one person to the rotation.'}</span>
          )}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={() => save.mutate()}>
            {schedule ? 'Save' : 'Create schedule'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) save.mutate();
        }}
      >
        <FormGrid>
          <Field label="Name" required htmlFor="schedule-name">
            <Input id="schedule-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Platform primary" maxLength={200} />
          </Field>
          <Field label="Time zone" hint={info?.timezone ? `This template runs in ${info.timezone}.` : 'Handoffs and restrictions use this zone (DST aware).'}>
            <Select value={info?.timezone ?? timezone} disabled={Boolean(info?.timezone)} onChange={(e) => setTimezone(e.target.value)} options={zones.map((z) => ({ value: z, label: z }))} />
          </Field>
        </FormGrid>
        <Field label="Description" htmlFor="schedule-desc">
          <Textarea id="schedule-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
        </Field>
        {!schedule && (
          <>
            <Field label="Rotation template" hint="Templates only fill in rotations; everything stays editable afterwards.">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Rotation template">
                {[...(templates.data?.templates ?? []), BLANK].map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={template === t.id}
                    onClick={() => setTemplate(t.id)}
                    className={clsx(
                      'rounded-lg border px-3 py-2 text-left transition-colors',
                      template === t.id ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 hover:border-zinc-700 hover:bg-zinc-800/40',
                    )}
                  >
                    <div className="flex items-center gap-1.5 text-[13px] font-medium text-zinc-100">
                      {t.id === 'follow-the-sun' && <Globe2 className="size-3.5 text-sky-300" />}
                      {t.name}
                    </div>
                    <div className="mt-0.5 text-[11px] leading-snug text-zinc-500">{t.description}</div>
                  </button>
                ))}
              </div>
            </Field>
            {template !== 'blank' && info && (
              <div className="flex flex-col gap-3 rounded-lg border border-zinc-800/80 p-3">
                {uses('participants') && (
                  <Field label={info.labels.participants ?? 'Rotation'} hint="In handoff order.">
                    <ParticipantList value={participants} onChange={setParticipants} />
                  </Field>
                )}
                {uses('secondary') && (
                  <Field
                    label={info.labels.secondary ?? 'Second group'}
                    hint={template === 'shadow' ? 'Trainees shadow whoever is on call each week.' : 'Optional. Leave empty to reuse the people above.'}
                  >
                    <ParticipantList value={secondary} onChange={setSecondary} />
                  </Field>
                )}
                {uses('regions') && (
                  <div className="flex flex-col gap-3">
                    <SegmentedControl
                      size="sm"
                      value={hubs}
                      onChange={(v) => {
                        setHubs(v);
                        setRegions(null);
                      }}
                      options={[
                        { value: '2', label: '2 hubs (12h each)' },
                        { value: '3', label: '3 hubs (8h each)' },
                      ]}
                    />
                    {hubList.map((r, i) => (
                      <div key={i} className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-950/40 p-2.5">
                        <div className="flex items-center gap-2">
                          <Input inputSize="sm" value={r.name} onChange={(e) => setRegion(i, { name: e.target.value })} aria-label={`Hub ${i + 1} name`} className="w-40" maxLength={60} />
                          {windows[i] && (
                            <span className="text-[11px] text-zinc-500">
                              covers {windows[i]!.window[0]}–{windows[i]!.window[1]} UTC
                            </span>
                          )}
                        </div>
                        <ParticipantList value={r.participants} onChange={(v) => setRegion(i, { participants: v })} />
                      </div>
                    ))}
                  </div>
                )}
                {(weekly || template === 'daily') && (
                  <FormGrid>
                    {weekly && (
                      <Field label="Handoff day">
                        <Select value={handoffDay} onChange={(e) => setHandoffDay(e.target.value)} options={WEEKDAYS} />
                      </Field>
                    )}
                    <Field label="Handoff time" hint={`In ${timezone}.`} htmlFor="tpl-time">
                      <Input id="tpl-time" type="time" value={handoffTime} onChange={(e) => setHandoffTime(e.target.value)} />
                    </Field>
                  </FormGrid>
                )}
                {ready && <TemplatePreviewPanel preview={preview.data} fetching={preview.isFetching} error={preview.error} />}
              </div>
            )}
          </>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
