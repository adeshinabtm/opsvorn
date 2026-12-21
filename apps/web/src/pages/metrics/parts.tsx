import { clsx } from 'clsx';
import { ChartLine, ChartNoAxesColumn, ListTree } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { metricChartScale, type MetricKind, type MetricSeries } from '@shared/metrics';
import { PageHeader, Tabs } from '../../components/data';
import { CHART_COLORS } from '../../components/charts';
import { Badge, type BadgeTone } from '../../components/ui';

export type MetricsTab = 'explorer' | 'summary' | 'volume';

const LAST_EXPLORER_KEY = 'vigil.metrics.explorer';

/** Remembers the explorer's query string so the Explorer tab returns to the last view. */
export function rememberExplorerSearch(search: string) {
  try {
    sessionStorage.setItem(LAST_EXPLORER_KEY, search);
  } catch {
    /* storage unavailable */
  }
}

function lastExplorerSearch(): string {
  try {
    return sessionStorage.getItem(LAST_EXPLORER_KEY) ?? '';
  } catch {
    return '';
  }
}

export function MetricsHeader({ tab, actions, description }: { tab: MetricsTab; actions?: ReactNode; description?: ReactNode }) {
  const navigate = useNavigate();
  return (
    <>
      <PageHeader
        icon={<ChartLine />}
        title="Metrics"
        description={description ?? 'Query, graph and combine every metric sent over OpenTelemetry, the Datadog API, StatsD or Prometheus.'}
        actions={actions}
        className="mb-4"
      />
      <Tabs<MetricsTab>
        className="mb-4"
        value={tab}
        onChange={(v) => navigate(v === 'explorer' ? `/metrics${lastExplorerSearch()}` : `/metrics/${v}`)}
        tabs={[
          { value: 'explorer', label: 'Explorer', icon: <ChartLine /> },
          { value: 'summary', label: 'Summary', icon: <ListTree /> },
          { value: 'volume', label: 'Volume', icon: <ChartNoAxesColumn /> },
        ]}
      />
    </>
  );
}

const KIND_TONE: Record<MetricKind, BadgeTone> = { gauge: 'sky', count: 'emerald', rate: 'amber', distribution: 'violet' };

export function MetricTypeBadge({ type, className }: { type: MetricKind | null | undefined; className?: string }) {
  if (!type) return null;
  return (
    <Badge tone={KIND_TONE[type] ?? 'neutral'} className={className}>
      {type}
    </Badge>
  );
}

// ---------------------------------------------------------------- series presentation

const BAND_COLOR = '#71717a';
const FORECAST_COLOR = '#c084fc';

/** Colors for a response: distinct palette colors per series, muted ones for anomaly bands. */
export function seriesColors(series: MetricSeries[]): Map<string, string> {
  const colors = new Map<string, string>();
  let i = 0;
  for (const s of series) {
    if (s.band === 'upper' || s.band === 'lower') colors.set(s.id, BAND_COLOR);
    else if (s.band === 'forecast') colors.set(s.id, FORECAST_COLOR);
    else colors.set(s.id, CHART_COLORS[i++ % CHART_COLORS.length]);
  }
  return colors;
}

/** The unit shared by every series, or null when they differ (values are then shown unitless). */
export function commonUnit(series: MetricSeries[]): string | null {
  const units = new Set(series.map((s) => s.unit ?? ''));
  return units.size === 1 ? [...units][0] || null : null;
}

type ChartPoints = { points: Array<[number, number | null]> };

/**
 * Chart series rescaled into one display unit (GiB, s…) with a compact formatter for the axis and tooltip,
 * plus the unit left out of those labels ("request/s") as a caption. Stacked charts size the unit by the stack.
 */
export function useChartScale<T extends ChartPoints>(series: T[], unit: string | null, stacked = false) {
  return useMemo(() => {
    let max = 0;
    const totals = new Map<number, number>();
    for (const s of series) {
      for (const [t, v] of s.points) {
        if (v === null) continue;
        const size = stacked ? (totals.get(t) ?? 0) + Math.abs(v) : Math.abs(v);
        if (stacked) totals.set(t, size);
        if (size > max) max = size;
      }
    }
    const { factor, format, caption } = metricChartScale(unit, max);
    const scaled =
      factor === 1 ? series : series.map((s) => ({ ...s, points: s.points.map(([t, v]): [number, number | null] => [t, v === null ? null : v * factor]) }));
    return { series: scaled, format, caption };
  }, [series, unit, stacked]);
}

/** The expression with the character at `position` highlighted, for parse errors. */
export function ErrorCaret({ text, position, error, className }: { text: string; position: number; error: string; className?: string }) {
  const at = Math.max(0, Math.min(position, text.length));
  const before = text.slice(Math.max(0, at - 60), at);
  const ch = text.slice(at, at + 1);
  const after = text.slice(at + 1, at + 40);
  return (
    <div className={clsx('flex min-w-0 flex-col gap-1 text-[11px]', className)}>
      <div className="text-rose-300">
        {error}
        <span className="ml-1.5 text-rose-400/60">(character {at + 1})</span>
      </div>
      {text && (
        <div className="truncate font-mono text-zinc-500">
          {at > 60 && '…'}
          {before}
          <span className="rounded-sm bg-rose-500/30 text-rose-100 underline decoration-rose-400 decoration-wavy underline-offset-2">{ch || '\u00a0'}</span>
          {after}
          {at + 41 < text.length && '…'}
        </div>
      )}
    </div>
  );
}
