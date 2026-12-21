import type { UseQueryResult } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { BellOff, Filter, Hexagon, SearchX } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { useNavigate } from 'react-router';
import { HOST_FILL_KEYS, HOST_FILLS, type HostFill, type HostMapCell, type HostMapGroup, type HostMapResponse } from '@shared/infrastructure';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { MultiSelect, SegmentedControl, Select } from '../../components/form';
import { Button, Card } from '../../components/ui';
import { FILL_THRESHOLDS, formatFill, HEAT_GRADIENT, heatColor, hostHref, HOST_STATUS_META, NO_DATA_COLOR, orderedTags, tagText } from './parts';

export const MAX_GROUP_KEYS = 3;
export type MapScale = 'rel' | 'abs';

const SQRT3 = Math.sqrt(3);
const GAP = 1.6;
const BOX_PAD = 12;
const MIN_BOX_WIDTH = 168;
const MAX_HEADER_WIDTH = 320;
/** Approximate advance of the 11px monospace font used in group headers. */
const HEADER_CHAR_WIDTH = 6.8;
/** Header padding, border, the filter button and the host count. */
const HEADER_CHROME = 70;
const STALE_STROKE = '#fbbf24';
const DOWN_STROKE = '#fb7185';

/** Cell radius by fleet size: large hexagons for a handful of hosts, small ones for thousands. */
function radiusFor(total: number): number {
  if (total <= 40) return 20;
  if (total <= 150) return 15;
  if (total <= 600) return 11;
  if (total <= 2500) return 8;
  return 6;
}

/** A pointy-top hexagon centered on the origin. */
function hexPath(r: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i - Math.PI / 6;
    pts.push(`${(r * Math.cos(a)).toFixed(2)},${(r * Math.sin(a)).toFixed(2)}`);
  }
  return `M${pts.join('L')}Z`;
}

function gridSize(n: number, cols: number, r: number) {
  const w = SQRT3 * r;
  const rows = Math.max(1, Math.ceil(n / cols));
  return { width: Math.min(n, cols) * w + (rows > 1 ? w / 2 : 0), height: 2 * r + (rows - 1) * 1.5 * r };
}

/** Columns for a cluster: roughly 3:1 for the whole fleet, roughly 2:1 for group boxes. */
function columnsFor(n: number, r: number, available: number, single: boolean): number {
  const w = SQRT3 * r;
  const max = Math.max(1, Math.floor((available - BOX_PAD * 2 - w / 2) / w));
  return Math.max(1, Math.min(max, n, Math.ceil(Math.sqrt(n * (single ? 3.2 : 2.2)))));
}

/** Wide enough for the longest header line, so tag values are not cut off. */
function headerWidth(key: HostMapGroup['key'], group: string[]): number {
  const longest = Math.max(0, ...group.map((g) => (key[g] === null ? `no ${g}` : `${g}:${key[g] || '(empty)'}`).length));
  return Math.min(MAX_HEADER_WIDTH, Math.ceil(longest * HEADER_CHAR_WIDTH + HEADER_CHROME));
}

type ColorFor = (cell: HostMapCell) => string;

const HexGrid = memo(function HexGrid({ hosts, cols, r, colorFor, fill, label }: { hosts: HostMapCell[]; cols: number; r: number; colorFor: ColorFor; fill: HostFill; label: string }) {
  const w = SQRT3 * r;
  const { width, height } = gridSize(hosts.length, cols, r);
  const d = useMemo(() => hexPath(r - GAP), [r]);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={label} className="block max-w-full overflow-visible">
      {hosts.map((h, i) => {
        const row = Math.floor(i / cols);
        const col = i % cols;
        const x = w / 2 + col * w + (row % 2 ? w / 2 : 0);
        const y = r + row * 1.5 * r;
        const stroke = h.status === 'down' ? DOWN_STROKE : h.status === 'stale' ? STALE_STROKE : 'transparent';
        return (
          <path
            key={h.name}
            d={d}
            transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`}
            fill={colorFor(h)}
            fillOpacity={h.status === 'down' ? 0.45 : 1}
            stroke={stroke}
            strokeWidth={h.status === 'up' ? 0 : 1.5}
            data-host={h.name}
            tabIndex={0}
            role="link"
            aria-label={`${h.name}: ${HOST_FILLS[fill].short} ${formatFill(h.value, fill)}, ${HOST_STATUS_META[h.status].label.toLowerCase()}${h.muted ? ', muted' : ''}`}
            className="cursor-pointer outline-none hover:brightness-125 hover:[stroke-width:2px] hover:stroke-zinc-100 focus-visible:[stroke-width:2.5px] focus-visible:stroke-white"
          />
        );
      })}
    </svg>
  );
});

function groupLabel(key: HostMapGroup['key'], group: string[]): string {
  return group.map((g) => (key[g] === null ? `no ${g}` : tagText(g, key[g]!))).join(' · ');
}

function GroupTitle({ groupKey, group }: { groupKey: HostMapGroup['key']; group: string[] }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5 font-mono text-[11px]">
      {group.map((g) =>
        groupKey[g] === null ? (
          <span key={g} className="text-zinc-500 italic">
            no {g}
          </span>
        ) : (
          <span key={g} className="min-w-0 truncate" title={tagText(g, groupKey[g]!)}>
            <span className="text-zinc-500">{g}:</span>
            <span className="text-zinc-200">{groupKey[g] === '' ? '(empty)' : groupKey[g]}</span>
          </span>
        ),
      )}
    </span>
  );
}

function Tooltip({ cell, fill, x, y, below }: { cell: HostMapCell; fill: HostFill; x: number; y: number; below: boolean }) {
  const meta = HOST_STATUS_META[cell.status];
  const tags = orderedTags(cell.tags).slice(0, 8);
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute z-20 w-64 rounded-lg border border-zinc-700/80 bg-zinc-900/95 p-3 text-xs shadow-2xl shadow-black/60 backdrop-blur"
      style={{ left: x, top: y, transform: below ? 'translate(-50%, 10px)' : 'translate(-50%, calc(-100% - 10px))' }}
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-semibold text-zinc-100">{cell.name}</span>
        {cell.muted && <BellOff className="size-3.5 shrink-0 text-zinc-500" aria-label="Muted" />}
        <span className={clsx('shrink-0 text-[11px] font-medium', meta.text)}>{meta.label}</span>
      </div>
      <div className="mt-2 flex items-baseline justify-between gap-2 border-t border-zinc-800 pt-2">
        <span className="text-zinc-500">{HOST_FILLS[fill].label}</span>
        <span className="tabular text-sm font-semibold text-zinc-100">{formatFill(cell.value, fill)}</span>
      </div>
      {tags.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {tags.map(([k, v]) => (
            <span key={k} className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
              {tagText(k, v)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function Legend({ fill, lo, hi }: { fill: HostFill; lo: number | null; hi: number | null }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-zinc-500">
      <div className="flex items-center gap-2" aria-label={`Color scale from ${formatFill(lo, fill)} to ${formatFill(hi, fill)}`}>
        <span className="tabular min-w-8 text-right">{formatFill(lo, fill)}</span>
        <span className="h-2 w-28 rounded-full" style={{ background: HEAT_GRADIENT }} />
        <span className="tabular min-w-8">{formatFill(hi, fill)}</span>
      </div>
      <span className="flex items-center gap-1.5">
        <span className="size-2.5 rounded-sm" style={{ background: NO_DATA_COLOR }} /> No data
      </span>
      <span className="flex items-center gap-1.5">
        <span className="size-2.5 rounded-sm border-[1.5px]" style={{ borderColor: STALE_STROKE }} /> Stale
      </span>
      <span className="flex items-center gap-1.5">
        <span className="size-2.5 rounded-sm border-[1.5px]" style={{ borderColor: DOWN_STROKE }} /> Down
      </span>
    </div>
  );
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

function MapBody({ data, scale, onFilterGroup }: { data: HostMapResponse; scale: MapScale; onFilterGroup: (key: HostMapGroup['key']) => void }) {
  const navigate = useNavigate();
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<{ name: string; x: number; y: number; below: boolean } | null>(null);
  const fill = data.fill;
  const grouped = data.group.length > 0;
  const r = radiusFor(data.total);

  const [lo, hi] = useMemo<[number | null, number | null]>(() => {
    if (scale === 'abs' || data.min === null || data.max === null || data.max - data.min < 1e-9) return [0, FILL_THRESHOLDS[fill].max];
    return [data.min, data.max];
  }, [scale, data.min, data.max, fill]);

  const colorFor = useCallback<ColorFor>(
    (cell) => (cell.value === null || lo === null || hi === null ? NO_DATA_COLOR : heatColor((cell.value - lo) / (hi - lo || 1))),
    [lo, hi],
  );

  const byName = useMemo(() => {
    const m = new Map<string, HostMapCell>();
    for (const g of data.groups) for (const h of g.hosts) m.set(h.name, h);
    return m;
  }, [data.groups]);

  const show = (el: Element) => {
    const name = el.getAttribute('data-host');
    const root = ref.current;
    if (!name || !root) return;
    const box = root.getBoundingClientRect();
    const cell = el.getBoundingClientRect();
    const x = Math.min(Math.max(cell.left + cell.width / 2 - box.left, 136), Math.max(136, box.width - 136));
    const top = cell.top - box.top;
    const below = cell.top < 190;
    setHover({ name, x, y: below ? top + cell.height : top, below });
  };
  const target = (e: { target: EventTarget }) => (e.target as Element).closest?.('[data-host]') ?? null;

  const onMouseOver = (e: MouseEvent) => {
    const el = target(e);
    if (el) show(el);
    else setHover(null);
  };
  const onFocus = (e: FocusEvent) => {
    const el = target(e);
    if (el) show(el);
  };
  const open = (el: Element | null) => {
    const name = el?.getAttribute('data-host');
    if (name) navigate(hostHref(name));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const el = target(e);
      if (el) {
        e.preventDefault();
        open(el);
      }
    } else if (e.key === 'Escape') setHover(null);
  };

  const hovered = hover ? byName.get(hover.name) : undefined;

  return (
    <div
      ref={ref}
      className="relative"
      onMouseOver={onMouseOver}
      onMouseLeave={() => setHover(null)}
      onFocus={onFocus}
      onBlur={() => setHover(null)}
      onClick={(e) => open(target(e))}
      onKeyDown={onKeyDown}
    >
      {width > 0 && (
        <div className={clsx(grouped ? 'flex flex-wrap items-stretch gap-3' : '')}>
          {data.groups.map((g) => {
            const cols = columnsFor(g.hosts.length, r, width, !grouped);
            const label = grouped ? groupLabel(g.key, data.group) : 'All hosts';
            if (!grouped) {
              return (
                <div key="all" className="flex justify-center py-2">
                  <HexGrid hosts={g.hosts} cols={cols} r={r} colorFor={colorFor} fill={fill} label={label} />
                </div>
              );
            }
            const { width: gridWidth } = gridSize(g.hosts.length, cols, r);
            const filterable = data.group.some((k) => g.key[k] !== null);
            return (
              <section
                key={label}
                aria-label={label}
                className="max-w-full rounded-lg border border-zinc-800/80 bg-zinc-950/40"
                style={{ width: Math.max(MIN_BOX_WIDTH, headerWidth(g.key, data.group), Math.ceil(gridWidth) + BOX_PAD * 2 + 2) }}
              >
                <header className="group/gh flex items-start justify-between gap-2 border-b border-zinc-800/60 px-3 py-2">
                  <GroupTitle groupKey={g.key} group={data.group} />
                  <span className="flex shrink-0 items-center gap-1.5">
                    {filterable && (
                      <button
                        type="button"
                        className="cursor-pointer text-zinc-600 opacity-0 transition-opacity group-hover/gh:opacity-100 hover:text-zinc-200 focus-visible:opacity-100"
                        title="Filter to this group"
                        aria-label={`Filter to ${label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onFilterGroup(g.key);
                        }}
                      >
                        <Filter className="size-3" />
                      </button>
                    )}
                    <span className="tabular text-[11px] text-zinc-500">{g.hosts.length}</span>
                  </span>
                </header>
                <div className="p-3">
                  <HexGrid hosts={g.hosts} cols={cols} r={r} colorFor={colorFor} fill={fill} label={label} />
                </div>
              </section>
            );
          })}
        </div>
      )}
      {hover && hovered && <Tooltip cell={hovered} fill={fill} x={hover.x} y={hover.y} below={hover.below} />}
    </div>
  );
}

export function HostMap({
  query,
  fill,
  group,
  scale,
  tagKeys,
  filtered,
  onFill,
  onGroup,
  onScale,
  onFilterGroup,
  onClear,
}: {
  query: UseQueryResult<HostMapResponse>;
  fill: HostFill;
  group: string[];
  scale: MapScale;
  tagKeys: Array<{ key: string; count: number }>;
  filtered: boolean;
  onFill: (fill: HostFill) => void;
  onGroup: (group: string[]) => void;
  onScale: (scale: MapScale) => void;
  onFilterGroup: (key: HostMapGroup['key']) => void;
  onClear: () => void;
}) {
  const data = query.data;
  const groupOptions = useMemo(() => {
    const opts = tagKeys.map((t) => ({ value: t.key, label: t.key, hint: `${t.count} host${t.count === 1 ? '' : 's'}` }));
    for (const g of group) if (!opts.some((o) => o.value === g)) opts.push({ value: g, label: g, hint: '' });
    return opts;
  }, [tagKeys, group]);

  const lo = data && scale === 'rel' && data.min !== null && data.max !== null && data.max - data.min >= 1e-9 ? data.min : 0;
  const hi = data && scale === 'rel' && data.min !== null && data.max !== null && data.max - data.min >= 1e-9 ? data.max : FILL_THRESHOLDS[fill].max;

  return (
    <Card className={clsx('transition-opacity', query.isPlaceholderData && 'opacity-70')}>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-zinc-800/70 px-4 py-3">
        <label className="flex items-center gap-2 whitespace-nowrap text-xs text-zinc-400">
          Fill by
          <Select
            inputSize="sm"
            aria-label="Fill by"
            className="w-56"
            value={fill}
            onChange={(e) => onFill(e.target.value as HostFill)}
            options={HOST_FILL_KEYS.map((k) => ({ value: k, label: HOST_FILLS[k].label }))}
          />
        </label>
        <div className="flex max-w-full items-center gap-2 text-xs text-zinc-400">
          <span className="whitespace-nowrap">Group by</span>
          <div className="w-72 min-w-0">
            <MultiSelect
              options={groupOptions}
              value={group}
              onChange={(v) => onGroup(v.slice(0, MAX_GROUP_KEYS))}
              placeholder={tagKeys.length ? `Tags (up to ${MAX_GROUP_KEYS})` : 'No tags yet'}
              emptyText="No matching tag keys"
            />
          </div>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-3">
          {data && <Legend fill={fill} lo={lo} hi={hi} />}
          <SegmentedControl
            size="sm"
            value={scale}
            onChange={onScale}
            options={[
              { value: 'rel', label: 'Relative' },
              { value: 'abs', label: 'Absolute' },
            ]}
          />
        </div>
      </div>
      <div className="p-4">
        {!data ? (
          query.error ? (
            <ErrorState error={query.error} onRetry={() => void query.refetch()} />
          ) : (
            <LoadingState label="Loading host map…" />
          )
        ) : data.total === 0 ? (
          <EmptyState
            icon={filtered ? <SearchX /> : <Hexagon />}
            title="No hosts match"
            description={filtered ? 'Try a different search or status filter.' : 'No hosts have reported yet.'}
            action={
              filtered ? (
                <Button size="sm" onClick={onClear}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <MapBody data={data} scale={scale} onFilterGroup={onFilterGroup} />
        )}
      </div>
    </Card>
  );
}
