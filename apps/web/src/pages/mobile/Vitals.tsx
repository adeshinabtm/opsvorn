// Mobile vitals: app start, frozen and slow frames, refresh rate, CPU, memory, ANR and hang rates,
// over time and broken down by version, device, OS version or country.
import { type MobileApp, type MobileAppsResponse, type MobileVitals, VITAL_BREAKDOWNS, type VitalBreakdown, type VitalRow } from '@shared/mobile';
import { clsx } from 'clsx';
import { Gauge } from 'lucide-react';
import { EmptyState, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { TimeseriesChart } from '../../components/timeseries';
import { Card } from '../../components/ui';
import { formatCompact, formatMs, formatPct, countOf } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useMobileOverview, useMobileVitals } from './api';
import { AppRoute, crashFreeText, formatCrashFree, MobileHeader, useMobileQuery, useParam } from './common';
import { VitalsGrid } from './Overview';

const BY_LABELS: Record<VitalBreakdown, string> = { version: 'Version', device: 'Device', os: 'OS version', country: 'Country' };

/** Cold start p90 above these (ms) is slow / excessive (Android vitals uses 5 s as excessive). */
const COLD_START = { slow: 2000, excessive: 5000 };

export default function MobileVitalsPage() {
  return <AppRoute>{(app, data) => <Vitals app={app} data={data} />}</AppRoute>;
}

function Vitals({ app, data: apps }: { app: MobileApp; data: MobileAppsResponse }) {
  useDocumentTitle(`Vitals · ${app.name}`);
  const { range, query } = useMobileQuery('7d');
  const [by, setBy] = useParam('by', 'version');
  const breakdown = (VITAL_BREAKDOWNS as readonly string[]).includes(by) ? (by as VitalBreakdown) : 'version';
  const vitals = useMobileVitals(app.id, { ...query, by: breakdown });
  const overview = useMobileOverview(app.id, { from: range.from, to: range.to });
  return (
    <div>
      <MobileHeader tab="vitals" app={app} apps={apps.apps} range={range} versions={overview.data?.versions.map((v) => v.version) ?? []} />
      <QueryState query={vitals}>
        {(data) =>
          data.summary.sessions === 0 && data.summary.views === 0 ? (
            <Card>
              <EmptyState icon={<Gauge />} title="No sessions in this range" description="Vitals are computed from the views, app starts and errors the SDK reports." />
            </Card>
          ) : (
            <VitalsBody data={data} by={breakdown} onBy={(v) => setBy(v)} from={range.from} to={range.to} onZoom={range.setAbsolute} />
          )
        }
      </QueryState>
    </div>
  );
}

function VitalsBody({
  data,
  by,
  onBy,
  from,
  to,
  onZoom,
}: {
  data: MobileVitals;
  by: VitalBreakdown;
  onBy: (v: VitalBreakdown) => void;
  from: number;
  to: number;
  onZoom: (from: number, to: number) => void;
}) {
  const chart = (title: string, description: string, key: 'coldStartP90' | 'frozenFramesPerHour' | 'memoryAvgMb' | 'anrRate', color: string, format: (v: number) => string) => (
    <SectionCard title={title} description={description}>
      <TimeseriesChart
        type="line"
        height={160}
        from={from}
        to={to}
        onZoom={onZoom}
        syncId="mobile-vitals"
        legend="none"
        format={format}
        series={[{ key, label: title, color, points: data.series.map((p) => [p.t, p[key]]) }]}
        thresholds={key === 'coldStartP90' ? [{ value: COLD_START.excessive, label: 'Excessive', color: '#fb7185' }] : undefined}
      />
    </SectionCard>
  );
  return (
    <div className="flex flex-col gap-4">
      <SectionCard title="Summary" description={`${countOf(data.summary.sessions, 'session')} and ${countOf(data.summary.views, 'view')} in this range`}>
        <VitalsGrid row={data.summary} />
      </SectionCard>
      <div className="grid gap-4 lg:grid-cols-2">
        {chart('Cold start p90', 'Process start to the first frame', 'coldStartP90', '#a78bfa', formatMs)}
        {chart('Frozen frames per hour', 'Frames over 700 ms per hour of foreground time', 'frozenFramesPerHour', '#38bdf8', (v) => formatCompact(v))}
        {chart('Average memory', 'Resident memory per view', 'memoryAvgMb', '#34d399', (v) => `${formatCompact(v)} MB`)}
        {chart('ANR rate', 'Sessions with an Application Not Responding error', 'anrRate', '#fbbf24', (v) => formatPct(v))}
      </div>
      <SectionCard
        title="Breakdown"
        description="The worst values stand out: slow app starts, frozen frames and freezes by segment"
        bodyClassName="p-0"
        actions={<SegmentedControl size="sm" value={by} onChange={onBy} options={VITAL_BREAKDOWNS.map((b) => ({ value: b, label: BY_LABELS[b] }))} />}
      >
        {data.rows.length === 0 ? <p className="px-4 py-3 text-xs text-zinc-500">No data.</p> : <BreakdownTable rows={data.rows} by={by} />}
      </SectionCard>
    </div>
  );
}

function BreakdownTable({ rows, by }: { rows: VitalRow[]; by: VitalBreakdown }) {
  return (
    <Table>
      <THead>
        <TH>{BY_LABELS[by]}</TH>
        <TH className="text-right">Sessions</TH>
        <TH className="text-right">Crash-free</TH>
        <TH className="text-right">Cold start p50 / p90</TH>
        <TH className="text-right">Warm start p90</TH>
        <TH className="text-right">Frozen / h</TH>
        <TH className="text-right">Slow / h</TH>
        <TH className="text-right">FPS</TH>
        <TH className="text-right">Memory</TH>
        <TH className="text-right">ANR</TH>
        <TH className="text-right">Hang</TH>
      </THead>
      <tbody>
        {rows.map((r) => (
          <TR key={r.key}>
            <TD className={clsx('max-w-64 truncate text-zinc-100', by === 'version' && 'font-mono text-xs')}>{r.key || '—'}</TD>
            <TD className="tabular text-right text-zinc-300">{formatCompact(r.sessions)}</TD>
            <TD className={clsx('tabular text-right', crashFreeText(r.crashFreeSessions))}>{formatCrashFree(r.crashFreeSessions)}</TD>
            <TD className="tabular text-right text-zinc-400">
              {formatMs(r.coldStartP50)} /{' '}
              <span
                className={clsx(
                  r.coldStartP90 !== null && r.coldStartP90 >= COLD_START.excessive ? 'text-rose-300' : r.coldStartP90 !== null && r.coldStartP90 >= COLD_START.slow ? 'text-amber-300' : 'text-zinc-200',
                )}
              >
                {formatMs(r.coldStartP90)}
              </span>
            </TD>
            <TD className="tabular text-right text-zinc-400">{formatMs(r.warmStartP90)}</TD>
            <TD className="tabular text-right text-zinc-400">{r.frozenFramesPerHour === null ? '—' : formatCompact(r.frozenFramesPerHour)}</TD>
            <TD className="tabular text-right text-zinc-400">{r.slowFramesPerHour === null ? '—' : formatCompact(r.slowFramesPerHour)}</TD>
            <TD className="tabular text-right text-zinc-400">{r.refreshRateAvg === null ? '—' : r.refreshRateAvg.toFixed(0)}</TD>
            <TD className="tabular text-right text-zinc-400">{r.memoryAvgMb === null ? '—' : `${formatCompact(r.memoryAvgMb)} MB`}</TD>
            <TD className={clsx('tabular text-right', (r.anrRate ?? 0) >= 0.47 ? 'text-amber-300' : 'text-zinc-400')}>{formatPct(r.anrRate)}</TD>
            <TD className="tabular text-right text-zinc-400">{formatPct(r.hangRate)}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}
