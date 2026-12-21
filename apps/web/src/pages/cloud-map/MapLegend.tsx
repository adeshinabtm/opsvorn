import { clsx } from 'clsx';
import { ChevronDown, Info } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { CATEGORY_LABELS, HOST_METRIC_INFO, RESOURCE_CATEGORIES, type EdgeKind, type FindingSeverity, type HealthStatus, type HostMetric, type MapResponse } from '@shared/cloudmap';
import { formatNumber } from '../../lib/format';
import { hoursLabel } from './MapControls';
import { ACTION_COLORS, CATEGORY_COLORS, countOf, EDGE_LABELS, EDGE_STYLE, formatMetric, HEALTH_COLORS, HEALTH_LABELS, heatColor, SEVERITY_COLORS, SHIELD, Swatch } from './parts';

const KEY = 'vigil.cloudmap.legend';
/** The host map's fill for hosts without a value. */
const EMPTY_FILL = '#3f3f46';
const HEALTH_ORDER: HealthStatus[] = ['ok', 'warn', 'critical', 'unknown'];
const SEVERITIES: FindingSeverity[] = ['critical', 'high', 'medium', 'low'];

/** Open unless closed before; starts closed on small screens, where it would cover most of the map. */
function readOpen(): boolean {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved) return saved === '1';
  } catch {
    // Storage unavailable: use the default.
  }
  return typeof window === 'undefined' || window.innerWidth >= 1024;
}

/** One line per meaning: a short title on the left, the marks on the right. */
function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-start gap-x-2">
      <div className="truncate text-[10px] leading-4 font-semibold tracking-wider text-zinc-500 uppercase">{title}</div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 leading-4">
        {children}
        {hint && <span className="text-[10px] text-zinc-500">{hint}</span>}
      </div>
    </div>
  );
}

function Gradient({ max, unit, label }: { max: number; unit: string; label: string }) {
  const stops = [0, 0.25, 0.5, 0.75, 1].map((r) => `${heatColor(r)} ${r * 100}%`).join(', ');
  return (
    <div className="w-full pt-1">
      <div className="h-2 rounded-sm" style={{ background: `linear-gradient(to right, ${stops})` }} />
      <div className="tabular mt-0.5 flex justify-between gap-2 text-[10px] text-zinc-500">
        <span>{formatMetric(0, unit)}</span>
        <span className="truncate text-zinc-400">{label}</span>
        <span>{formatMetric(max, unit)}</span>
      </div>
    </div>
  );
}

function Shield({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-zinc-400">
      <svg width="10" height="12" viewBox="-5 -6 10 12.5" className="shrink-0" aria-hidden>
        <path d={SHIELD} fill={color} />
      </svg>
      {label}
    </span>
  );
}

function EdgeSwatch({ kind }: { kind: EdgeKind }) {
  const s = EDGE_STYLE[kind];
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-zinc-400">
      <svg width="16" height="6" className="shrink-0" aria-hidden>
        <line x1="0" y1="3" x2="16" y2="3" stroke={s.color === '#3f3f46' ? '#52525b' : s.color} strokeWidth={s.width + 0.5} strokeDasharray={s.dash} />
      </svg>
      {EDGE_LABELS[kind]}
    </span>
  );
}

/** What the colours, marks and lines mean, limited to what the current view and overlays draw. */
export default function MapLegend({ map, hostFill, hours, className }: { map: MapResponse; hostFill: 'metric' | 'health'; hours: number; className?: string }) {
  const [open, setOpen] = useState(readOpen);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(KEY, next ? '1' : '0');
    } catch {
      // Storage unavailable: the choice lasts until the page reloads.
    }
  };

  const { view, overlays: o, layout } = map;
  const hex = view === 'hostmap';
  const iso = view === 'isometric';
  const categories = useMemo(() => {
    const present = new Set(layout.nodes.map((n) => n.category));
    return RESOURCE_CATEGORIES.filter((c) => present.has(c));
  }, [layout]);
  const edgeKinds = useMemo(() => {
    const present = new Set(layout.edges.filter((e) => !iso || e.kind !== 'contains').map((e) => e.kind));
    return (Object.keys(EDGE_STYLE) as EdgeKind[]).filter((k) => present.has(k));
  }, [layout, iso]);
  const metric = useMemo(() => {
    if (!o.metric) return null;
    let top = 0;
    for (const v of Object.values(o.metric.values)) if (v > top) top = v;
    const info = HOST_METRIC_INFO[o.metric.name as HostMetric];
    return { label: info?.label ?? o.metric.name, unit: o.metric.unit, max: info?.max ?? (top > 0 ? top : 1) };
  }, [o.metric]);
  const stats = layout.stats;

  return (
    <div className={clsx('flex w-[23.5rem] max-w-[calc(100%-4.5rem)] flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/90 shadow-lg shadow-black/40 backdrop-blur', className)}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="focus-ring flex h-8 shrink-0 cursor-pointer items-center gap-1.5 px-3 text-[11px] font-medium text-zinc-300 hover:text-zinc-50"
      >
        <Info className="size-3.5 text-zinc-500" aria-hidden />
        <span className="flex-1 text-left">Legend</span>
        <ChevronDown className={clsx('size-3.5 text-zinc-500 transition-transform', open && 'rotate-180')} aria-hidden />
      </button>
      {open && (
        <div className="min-h-0 overflow-y-auto">
          <div className="space-y-1.5 border-t border-zinc-800/80 px-3 py-2">
            {hex &&
              (hostFill === 'health' || !metric ? (
                <Row title="Colour">
                  {HEALTH_ORDER.map((h) => (
                    <Swatch key={h} color={HEALTH_COLORS[h]} label={HEALTH_LABELS[h]} shape="square" />
                  ))}
                  <Swatch color={EMPTY_FILL} label="Not monitored" shape="square" />
                </Row>
              ) : (
                <Row title="Colour">
                  <Gradient {...metric} />
                  <Swatch color={EMPTY_FILL} label="No data" shape="square" />
                </Row>
              ))}
            {iso && categories.length > 0 && (
              <Row title="Resources">
                {categories.map((c) => (
                  <Swatch key={c} color={CATEGORY_COLORS[c]} label={CATEGORY_LABELS[c]} shape="square" />
                ))}
              </Row>
            )}
            {!hex && o.health && (
              <Row title="Health" hint={iso ? 'block outline' : undefined}>
                {(iso ? (['warn', 'critical'] as HealthStatus[]) : HEALTH_ORDER).map((h) => (
                  <Swatch key={h} color={HEALTH_COLORS[h]} label={HEALTH_LABELS[h]} shape={iso ? 'ring' : 'dot'} />
                ))}
              </Row>
            )}
            {!hex && o.security && (
              <Row title="Security">
                {SEVERITIES.map((s) => (
                  <Shield key={s} color={SEVERITY_COLORS[s]} label={s[0]!.toUpperCase() + s.slice(1)} />
                ))}
              </Row>
            )}
            {!hex && o.changes && (
              <Row title="Changes" hint={`last ${hoursLabel(hours)}`}>
                <Swatch color={ACTION_COLORS.created} label="Created" shape="ring" />
                <Swatch color={ACTION_COLORS.changed} label="Changed" shape="ring" />
              </Row>
            )}
            {!hex && metric && (
              <Row title="Metric">
                <Gradient {...metric} label={iso ? `${metric.label} · block height` : metric.label} />
              </Row>
            )}
            {!hex && o.cost && (
              <Row title="Cost">
                <span className="text-[11px] text-zinc-400">
                  {!iso ? 'Last 30 days on each card; group headers show the total' : metric ? 'Last 30 days, in each block’s tooltip' : 'Taller blocks cost more (last 30 days)'}
                </span>
              </Row>
            )}
            {!hex && edgeKinds.length > 0 && (
              <Row title="Links">
                {edgeKinds.map((k) => (
                  <EdgeSwatch key={k} kind={k} />
                ))}
              </Row>
            )}
          </div>
          <div className="tabular border-t border-zinc-800/80 px-3 py-1.5 text-[10px] text-zinc-500">
            {countOf(stats.resources, 'resource')} on {countOf(stats.nodes, 'node')}
            {stats.aggregated > 0 && ` · ${formatNumber(stats.aggregated)} folded`}
            {!hex && ` · ${countOf(stats.edges, 'connection')}`}
          </div>
        </div>
      )}
    </div>
  );
}
