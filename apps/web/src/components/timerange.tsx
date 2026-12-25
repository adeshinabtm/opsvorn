import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ChevronDown, Clock, Pause, Play, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { formatDateTime, fromLocalInput, toLocalInput } from '../lib/format';
import { Input } from './form';
import { Popover } from './overlay';
import { Button, IconButton, buttonClass } from './ui';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const UNITS = { m: [MINUTE, 'minute'], h: [HOUR, 'hour'], d: [DAY, 'day'], w: [7 * DAY, 'week'] } as const;

/** Relative ranges offered by default ("Past 15 minutes"…). */
export const TIME_PRESETS = ['5m', '15m', '1h', '4h', '1d', '2d', '7d', '30d'];

/** Parses a relative range such as "15m", "4h", "2d" or "1w" into milliseconds. */
export function parseRelativeRange(key: string | null | undefined): number | null {
  const m = /^(\d{1,4})([mhdw])$/.exec((key ?? '').trim().toLowerCase());
  if (!m) return null;
  const ms = Number(m[1]) * UNITS[m[2] as keyof typeof UNITS][0];
  return ms >= MINUTE && ms <= 400 * DAY ? ms : null;
}

export function relativeRangeLabel(key: string): string {
  const m = /^(\d+)([mhdw])$/.exec(key);
  if (!m) return key;
  const n = Number(m[1]);
  return `Past ${n} ${UNITS[m[2] as keyof typeof UNITS][1]}${n === 1 ? '' : 's'}`;
}

const NICE_STEPS = [1, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * SECOND);

/** A round bucket size giving at most about `points` buckets over `rangeMs`. */
export function stepFor(rangeMs: number, points = 120): number {
  const raw = rangeMs / Math.max(1, points);
  return NICE_STEPS.find((s) => s >= raw) ?? Math.ceil(raw / DAY) * DAY;
}

/** How often a live relative range moves forward. */
const liveIntervalFor = (rangeMs: number) => Math.min(5 * MINUTE, Math.max(10 * SECOND, Math.round(rangeMs / 120)));

export interface TimeRangeState {
  /** Relative range key such as "1h"; null for an absolute range. */
  preset: string | null;
  /** Epoch milliseconds. */
  from: number;
  /** Epoch milliseconds (exclusive). */
  to: number;
  label: string;
  /** True while a relative range advances with the clock. */
  live: boolean;
  paused: boolean;
  setPaused: (paused: boolean) => void;
  setPreset: (key: string) => void;
  /** Switches to an absolute range, e.g. after drag-zooming a chart. Adds a history entry. */
  setAbsolute: (from: number, to: number) => void;
  refresh: () => void;
  /** A round bucket size for this range (see stepFor). */
  step: (points?: number) => number;
}

/**
 * The page's time range, kept in the URL (`t=1h`, or `from`/`to` in epoch ms) so views can be
 * shared and survive reloads. Relative ranges advance on a timer, so put `from`/`to` in query
 * keys (with `placeholderData: keepPreviousData` to avoid flicker).
 *
 * `opts.refreshMs` overrides how often a relative range advances (null stops it; pages with their
 * own auto-refresh menu, such as dashboards, use this). Ticks are skipped while the tab is hidden.
 */
export function useTimeRange(defaultPreset = '1h', opts: { refreshMs?: number | null } = {}): TimeRangeState {
  const { refreshMs } = opts;
  const [params, setParams] = useSearchParams();
  const queryClient = useQueryClient();
  const t = params.get('t');
  const fromParam = Number(params.get('from'));
  const toParam = Number(params.get('to'));
  const absolute = Number.isFinite(fromParam) && Number.isFinite(toParam) && fromParam > 0 && toParam > fromParam;
  const preset = absolute ? null : parseRelativeRange(t) ? t! : defaultPreset;
  const rangeMs = absolute ? toParam - fromParam : (parseRelativeRange(preset) ?? HOUR);
  const [clock, setClock] = useState(() => ({ preset, now: Date.now() }));
  // Restart the clock in the same render as a preset change (picker, links, back/forward), so query
  // keys move once. Restarting it from an effect or before the URL update fetched every query twice.
  if (clock.preset !== preset) setClock({ preset, now: Date.now() });
  const now = clock.now;
  const [paused, setPaused] = useState(false);
  const live = !absolute && !paused && refreshMs !== null;

  useEffect(() => {
    if (!live) return;
    const tick = () => {
      if (!document.hidden) setClock((c) => ({ ...c, now: Date.now() }));
    };
    const id = window.setInterval(tick, refreshMs ?? liveIntervalFor(rangeMs));
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [live, rangeMs, refreshMs]);

  const setPreset = useCallback(
    (key: string) => {
      // Picking the current preset again restarts the clock; a new one restarts it with the URL.
      if (key === preset) setClock({ preset: key, now: Date.now() });
      setPaused(false);
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete('from');
          next.delete('to');
          next.set('t', key);
          return next;
        },
        { replace: true },
      );
    },
    [preset, setParams],
  );

  const setAbsolute = useCallback(
    (from: number, to: number) => {
      if (!(to > from)) return;
      setParams((prev) => {
        const next = new URLSearchParams(prev);
        next.delete('t');
        next.set('from', String(Math.round(from)));
        next.set('to', String(Math.round(to)));
        return next;
      });
    },
    [setParams],
  );

  const refresh = useCallback(() => {
    if (absolute) void queryClient.invalidateQueries({ type: 'active' });
    else setClock((c) => ({ ...c, now: Date.now() }));
  }, [absolute, queryClient]);

  return useMemo(() => {
    const to = absolute ? toParam : now;
    const from = absolute ? fromParam : now - rangeMs;
    return {
      preset,
      from,
      to,
      label: preset ? relativeRangeLabel(preset) : `${formatDateTime(from)} – ${formatDateTime(to)}`,
      live,
      paused,
      setPaused,
      setPreset,
      setAbsolute,
      refresh,
      step: (points?: number) => stepFor(to - from, points),
    };
  }, [absolute, toParam, fromParam, now, rangeMs, preset, live, paused, setPreset, setAbsolute, refresh]);
}

function TimeRangePanel({ value, presets, onDone }: { value: TimeRangeState; presets: string[]; onDone: () => void }) {
  const [custom, setCustom] = useState('');
  const [from, setFrom] = useState(() => toLocalInput(new Date(value.from)));
  const [to, setTo] = useState(() => toLocalInput(new Date(value.to)));
  const customValid = parseRelativeRange(custom) !== null;
  const fromIso = fromLocalInput(from);
  const toIso = fromLocalInput(to);
  const absoluteValid = Boolean(fromIso && toIso && Date.parse(toIso) > Date.parse(fromIso));
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-1">
        {presets.map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => {
              value.setPreset(key);
              onDone();
            }}
            className={clsx(
              'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
              value.preset === key ? 'bg-accent-500/15 text-accent-200' : 'text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100',
            )}
          >
            <span className="tabular w-8 rounded bg-zinc-800 px-1 py-px text-center text-[11px] font-semibold text-zinc-300">{key}</span>
            <span className="truncate">{relativeRangeLabel(key).replace('Past ', '')}</span>
          </button>
        ))}
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!customValid) return;
          value.setPreset(custom.trim().toLowerCase());
          onDone();
        }}
      >
        <Input inputSize="sm" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Other: 3h, 45m, 10d, 2w" aria-label="Custom relative range" />
        <Button type="submit" size="sm" disabled={!customValid}>
          Apply
        </Button>
      </form>
      <div className="border-t border-zinc-800 pt-3">
        <div className="mb-2 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Absolute range</div>
        <div className="flex flex-col gap-2">
          <Input inputSize="sm" type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
          <Input inputSize="sm" type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
          <Button
            size="sm"
            variant="primary"
            disabled={!absoluteValid}
            onClick={() => {
              value.setAbsolute(Date.parse(fromIso!), Date.parse(toIso!));
              onDone();
            }}
          >
            Apply range
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Time range control: relative presets, custom ranges, absolute ranges, live pause and refresh.
 * `liveControl={false}` hides the pause button for pages that render their own auto-refresh control.
 */
export function TimeRangePicker({
  value,
  presets = TIME_PRESETS,
  liveControl = true,
  className,
}: {
  value: TimeRangeState;
  presets?: string[];
  liveControl?: boolean;
  className?: string;
}) {
  return (
    <div className={clsx('flex items-center gap-1', className)}>
      <Popover
        align="right"
        width="w-80"
        trigger={({ open, toggle }) => (
          <button type="button" onClick={toggle} aria-expanded={open} aria-haspopup="dialog" className={clsx(buttonClass('secondary', 'md'), 'max-w-[min(22rem,calc(100vw-4.25rem))] gap-2')}>
            <Clock className="size-3.5 text-zinc-400 max-sm:hidden" />
            <span className="tabular rounded bg-zinc-700/70 px-1.5 py-px text-[11px] font-semibold text-zinc-200">{value.preset ?? 'Fixed'}</span>
            <span className="truncate">{value.label}</span>
            <ChevronDown className="size-3.5 text-zinc-500" />
          </button>
        )}
      >
        {(close) => <TimeRangePanel value={value} presets={presets} onDone={close} />}
      </Popover>
      {value.preset && liveControl && (
        <IconButton label={value.paused ? 'Resume live updates' : 'Pause live updates'} onClick={() => value.setPaused(!value.paused)}>
          {value.paused ? <Play /> : <Pause />}
        </IconButton>
      )}
      <IconButton label="Refresh" onClick={value.refresh}>
        <RefreshCw />
      </IconButton>
    </div>
  );
}
