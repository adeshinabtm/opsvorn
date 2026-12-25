import { clsx } from 'clsx';
import { Activity, Clock3, Flame, LifeBuoy } from 'lucide-react';
import type { ReactNode } from 'react';
import { DORA_BANDS, FAILURE_REASON_LABELS, FAILURE_REASONS, type DoraBand, type DoraMetric, type DoraMetricKey, type DoraSummary, type DoraThresholds } from '@shared/devtools';
import { Card } from '../../components/ui';
import { lineColor } from '../../lib/colors';
import { pluralize } from '../../lib/format';
import { BAND_META, BandBadge, fmtSpan, LeadStageLegend, LeadTimeBar, metricExpr, MonitorThis, Trend } from './parts';

/** Deploys per day, shown per week or month when rarer. */
export function fmtFrequency(perDay: number): string {
  if (perDay >= 1) return `${perDay >= 10 ? Math.round(perDay) : perDay.toFixed(1)}/day`;
  if (perDay * 7 >= 1) return `${(perDay * 7).toFixed(1)}/week`;
  if (perDay === 0) return '0/day';
  return `${(perDay * 30).toFixed(1)}/month`;
}

const fmtPct = (v: number) => `${v < 10 ? v.toFixed(1) : Math.round(v)}%`;

interface MetricDef {
  key: DoraMetricKey;
  title: string;
  icon: ReactNode;
  hint: string;
  higherIsBetter: boolean;
  format: (v: number) => string;
  color: string;
  expr: (tags: Record<string, string[] | undefined>) => string;
}

export const DORA_METRICS: MetricDef[] = [
  {
    key: 'deploymentFrequency',
    title: 'Deployment frequency',
    icon: <Activity />,
    hint: 'Successful deploys per service and environment per day',
    higherIsBetter: true,
    format: fmtFrequency,
    color: '#a78bfa',
    expr: (t) => metricExpr('sum', 'dora.deployments', { ...t, status: 'success' }, '.as_count()'),
  },
  {
    key: 'leadTime',
    title: 'Lead time for changes',
    icon: <Clock3 />,
    hint: 'Median time from the first commit of a change to its deploy finishing',
    higherIsBetter: false,
    format: fmtSpan,
    color: '#38bdf8',
    expr: (t) => metricExpr('p50', 'dora.lead_time', t),
  },
  {
    key: 'changeFailureRate',
    title: 'Change failure rate',
    icon: <Flame />,
    hint: 'Share of deploys that failed, were rolled back, needed a hotfix or paged on-call',
    higherIsBetter: false,
    format: fmtPct,
    color: '#fb7185',
    expr: (t) => metricExpr('sum', 'dora.change_failures', t, '.as_count()'),
  },
  {
    key: 'recoveryTime',
    title: 'Recovery time',
    icon: <LifeBuoy />,
    hint: 'Median time from a failed deploy to the next good deploy or the alert resolving',
    higherIsBetter: false,
    format: fmtSpan,
    color: '#34d399',
    expr: (t) => metricExpr('p50', 'dora.recovery_time', t),
  },
];

/** Responsive area sparkline (nulls leave gaps). */
function MiniChart({ series, color }: { series: Array<[number, number | null]>; color: string }) {
  const vals = series.map((p) => p[1]);
  const max = Math.max(0, ...vals.map((v) => v ?? 0));
  if (vals.filter((v) => v !== null).length < 2) return <div className="h-10" />;
  const n = vals.length;
  const segments: Array<Array<[number, number]>> = [];
  let cur: Array<[number, number]> = [];
  vals.forEach((v, i) => {
    if (v === null) {
      if (cur.length) segments.push(cur);
      cur = [];
      return;
    }
    cur.push([(i / (n - 1)) * 100, max > 0 ? 38 - (v / max) * 34 : 38]);
  });
  if (cur.length) segments.push(cur);
  const line = (pts: Array<[number, number]>) => pts.map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(2)},${py.toFixed(2)}`).join('');
  return (
    <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="h-10 w-full overflow-visible" aria-hidden>
      {segments.map((pts, i) => (
        <g key={i}>
          <path d={`${line(pts)}L${pts.at(-1)![0].toFixed(2)},40L${pts[0]![0].toFixed(2)},40Z`} fill={color} fillOpacity={0.12} />
          {pts.length > 1 ? (
            <path d={line(pts)} fill="none" stroke={lineColor(color)} strokeWidth={1.5} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
          ) : (
            <circle cx={pts[0]![0]} cy={pts[0]![1]} r={1.2} fill={color} />
          )}
        </g>
      ))}
    </svg>
  );
}

function subline(key: DoraMetricKey, s: DoraSummary): string {
  switch (key) {
    case 'deploymentFrequency':
      return `${pluralize(s.deploymentFrequency.total, 'deploy')} across ${pluralize(s.deploymentFrequency.services, 'service')}`;
    case 'leadTime':
      return s.leadTime.p90 !== null ? `p90 ${fmtSpan(s.leadTime.p90)} · ${pluralize(s.leadTime.breakdown?.changes ?? 0, 'change')}` : 'No changes linked yet';
    case 'changeFailureRate':
      return `${s.changeFailureRate.failed} of ${pluralize(s.changeFailureRate.total, 'deploy')} failed`;
    case 'recoveryTime':
      return `${s.recoveryTime.recovered} recovered · ${s.recoveryTime.open} open`;
  }
}

export function DoraTiles({ summary, tags }: { summary: DoraSummary; tags: Record<string, string[] | undefined> }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {DORA_METRICS.map((d) => {
        const m = summary[d.key] as DoraMetric;
        return (
          <Card key={d.key} className="flex flex-col p-4" data-testid={`dora-${d.key}`}>
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-zinc-400 [&_svg]:size-3.5 [&_svg]:text-zinc-500" title={d.hint}>
                {d.icon}
                <span className="truncate">{d.title}</span>
              </div>
              <BandBadge band={m.band} />
            </div>
            <div className="tabular mt-2 text-2xl font-semibold tracking-tight text-zinc-50">{m.value !== null ? d.format(m.value) : '—'}</div>
            <div className="mt-0.5 truncate text-xs text-zinc-500">{subline(d.key, summary)}</div>
            <div className="mt-3">
              <MiniChart series={m.series} color={d.color} />
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <Trend value={m.value} previous={m.previous} higherIsBetter={d.higherIsBetter} format={d.format} />
              <MonitorThis expr={d.expr(tags)} />
            </div>
          </Card>
        );
      })}
    </div>
  );
}

/** The overall band with the thresholds behind each metric's band. */
export function BandSummary({ summary, thresholds }: { summary: DoraSummary; thresholds: DoraThresholds }) {
  const band = summary.band;
  const ranges: Record<DoraMetricKey, (b: DoraBand) => string> = {
    deploymentFrequency: (b) => (b === 'low' ? `< ${fmtFrequency(thresholds.frequencyPerDay.medium)}` : `≥ ${fmtFrequency(thresholds.frequencyPerDay[b])}`),
    leadTime: (b) => (b === 'low' ? `> ${fmtSpan(thresholds.leadTimeHours.medium * 3_600_000)}` : `≤ ${fmtSpan(thresholds.leadTimeHours[b] * 3_600_000)}`),
    changeFailureRate: (b) => (b === 'low' ? `> ${thresholds.changeFailurePct.medium}%` : `≤ ${thresholds.changeFailurePct[b]}%`),
    recoveryTime: (b) => (b === 'low' ? `> ${fmtSpan(thresholds.recoveryHours.medium * 3_600_000)}` : `≤ ${fmtSpan(thresholds.recoveryHours[b] * 3_600_000)}`),
  };
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="text-xs font-medium text-zinc-400">Overall performance</div>
        <BandBadge band={band} />
        <span className="text-xs text-zinc-500">The median of the four metric bands (thresholds from the DORA research program, editable in settings).</span>
      </div>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-left text-xs whitespace-nowrap">
          <thead>
            <tr className="text-zinc-500">
              <th className="py-1 pr-3 font-medium">Metric</th>
              {DORA_BANDS.map((b) => (
                <th key={b} className="px-1 py-1 font-medium">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2 rounded-full" style={{ background: BAND_META[b].color }} />
                    {BAND_META[b].label}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {DORA_METRICS.map((d) => {
              const current = (summary[d.key] as DoraMetric).band;
              return (
                <tr key={d.key} className="border-t border-zinc-800/60">
                  <td className="py-1.5 pr-3 text-zinc-300" title={d.hint}>
                    {d.title}
                  </td>
                  {DORA_BANDS.map((b) => (
                    <td key={b} className={clsx('tabular px-1 py-1.5', current === b ? 'font-semibold text-zinc-50' : 'text-zinc-500')}>
                      <span className={clsx('rounded py-0.5', current === b && 'px-1.5 ring-1 ring-inset')} style={current === b ? { background: `${BAND_META[b].color}1f`, ['--tw-ring-color' as string]: `${BAND_META[b].color}66` } : undefined}>
                        {ranges[d.key](b)}
                      </span>
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export function LeadTimeCard({ summary }: { summary: DoraSummary }) {
  const b = summary.leadTime.breakdown;
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-medium text-zinc-400">Where lead time goes</div>
        <span className="text-xs text-zinc-500">Medians of {pluralize(b?.changes ?? 0, 'change')}</span>
      </div>
      {b ? (
        <>
          <LeadTimeBar breakdown={b} className="[&>div:first-child]:h-3" />
          <LeadStageLegend breakdown={b} />
        </>
      ) : (
        <p className="text-xs text-zinc-500">Lead time needs pushes or merged pull requests from GitHub or GitLab for the deployed commits.</p>
      )}
    </Card>
  );
}

export function FailureReasonsCard({ summary }: { summary: DoraSummary }) {
  const reasons = summary.changeFailureRate.reasons;
  const total = Object.values(reasons).reduce((a, n) => a + (n ?? 0), 0);
  return (
    <Card className="flex flex-col gap-2 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-medium text-zinc-400">Why deploys failed</div>
        <span className="text-xs text-zinc-500">{pluralize(total, 'failure')}</span>
      </div>
      {total ? (
        <ul className="flex flex-col gap-1.5">
          {FAILURE_REASONS.filter((r) => reasons[r]).map((r) => (
            <li key={r} className="flex items-center gap-2 text-xs">
              <span className="w-36 shrink-0 text-zinc-300">{FAILURE_REASON_LABELS[r]}</span>
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800/80">
                <div className="h-full rounded-full bg-rose-400/80" style={{ width: `${((reasons[r] ?? 0) / total) * 100}%` }} />
              </div>
              <span className="tabular w-6 text-right text-zinc-200">{reasons[r]}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-zinc-500">No failed deploys in this period.</p>
      )}
    </Card>
  );
}
