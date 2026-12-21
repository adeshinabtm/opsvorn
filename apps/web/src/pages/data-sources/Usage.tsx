import type { IntakeSource, UsageResponse, UsageSeries } from '@shared/intake';
import type { TelemetrySignal } from '@shared/telemetry';
import { Activity, ChartColumnStacked, Database, HardDrive, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesSeries } from '../../components/timeseries';
import { Badge, Card } from '../../components/ui';
import { formatBytes, formatCompact, formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useTelemetryUsage } from './api';
import { SIGNAL_META, SignalBadges, SourceName, sourceColor, sourceLabel } from './parts';

const USAGE_PRESETS = ['1d', '2d', '7d', '30d', '90d'];

type Measure = 'count' | 'bytes';

export default function Usage() {
  useDocumentTitle('Usage · Data sources');
  const range = useTimeRange('7d');
  const usage = useTelemetryUsage(range.from, range.to);
  const [measure, setMeasure] = useState<Measure>('count');
  const data = usage.data;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-semibold text-zinc-100">Ingestion usage</h2>
          <p className="text-xs text-zinc-500">Records and uncompressed bytes received per hour, by signal and by source.</p>
        </div>
        <div className="flex items-center gap-2">
          <SegmentedControl
            value={measure}
            onChange={setMeasure}
            options={[
              { value: 'count', label: 'Records' },
              { value: 'bytes', label: 'Bytes' },
            ]}
          />
          <TimeRangePicker value={range} presets={USAGE_PRESETS} />
        </div>
      </div>
      {usage.isLoading ? (
        <Card>
          <LoadingState label="Loading usage…" />
        </Card>
      ) : usage.error || !data ? (
        <Card>
          <ErrorState error={usage.error} onRetry={() => void usage.refetch()} />
        </Card>
      ) : (
        <UsageBody data={data} measure={measure} onZoom={range.setAbsolute} fetching={usage.isFetching} />
      )}
    </div>
  );
}

function toSeries<K extends string>(list: Array<UsageSeries<K>>, measure: Measure, label: (k: K) => string, color: (k: K) => string): TimeseriesSeries[] {
  return list.map((s) => ({
    key: s.key,
    label: label(s.key),
    color: color(s.key),
    points: s.points.map((p) => [p.t, p[measure]] as [number, number]),
  }));
}

function UsageBody({
  data,
  measure,
  onZoom,
  fetching,
}: {
  data: UsageResponse;
  measure: Measure;
  onZoom: (from: number, to: number) => void;
  fetching: boolean;
}) {
  const fmt = measure === 'bytes' ? formatBytes : formatCompact;
  const signals = useMemo(
    () =>
      toSeries<TelemetrySignal>(
        data.bySignal,
        measure,
        (k) => SIGNAL_META[k].label,
        (k) => SIGNAL_META[k].color,
      ),
    [data, measure],
  );
  const sources = useMemo(() => toSeries<IntakeSource>(data.bySource, measure, sourceLabel, sourceColor), [data, measure]);
  const rejected = useMemo<TimeseriesSeries[]>(
    () => [
      {
        key: 'rejected',
        label: 'Rejected records',
        color: '#fb7185',
        points: data.bySignal[0]?.points.map((p, i) => [p.t, data.bySignal.reduce((n, s) => n + (s.points[i]?.rejected ?? 0), 0)]) ?? [],
      },
    ],
    [data],
  );
  const stepHours = Math.round(data.step / 3_600_000);
  const stepLabel = stepHours >= 24 && stepHours % 24 === 0 ? `${stepHours / 24} d` : `${stepHours} h`;
  const total = data.totals;
  const hasData = total.count > 0 || total.bytes > 0;
  const activeSources = data.bySource.filter((s) => s.count > 0).length;

  return (
    <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Records received" icon={<Activity />} value={formatCompact(total.count)} sub={`${formatNumber(total.count)} in range`} />
        <Stat label="Data received" icon={<HardDrive />} value={formatBytes(total.bytes)} sub="Uncompressed payload size" />
        <Stat
          label="Rejected"
          icon={<ShieldAlert />}
          tone={total.rejected ? 'rose' : 'neutral'}
          value={formatCompact(total.rejected)}
          sub={total.rejected && total.count ? `${((total.rejected / total.count) * 100).toFixed(2)}% of records` : 'Nothing dropped'}
        />
        <Stat
          label="Active sources"
          icon={<Database />}
          value={activeSources}
          sub={
            activeSources
              ? data.bySource
                  .slice(0, 3)
                  .map((s) => sourceLabel(s.key))
                  .join(', ')
              : 'No data in range'
          }
        />
      </div>
      {!hasData ? (
        <Card>
          <EmptyState
            icon={<ChartColumnStacked />}
            title="No telemetry received in this range"
            description="Send data from a source on the Get started tab, or pick a longer time range."
          />
        </Card>
      ) : (
        <>
          <div className="grid gap-5 xl:grid-cols-2">
            <SectionCard
              title={measure === 'bytes' ? 'Bytes by signal' : 'Records by signal'}
              icon={<ChartColumnStacked />}
              description={`${stepLabel} buckets`}
            >
              <TimeseriesChart
                series={signals}
                type="bars"
                stacked
                height={230}
                from={data.from}
                to={data.to}
                format={fmt}
                onZoom={onZoom}
                loading={fetching}
                syncId="usage"
              />
            </SectionCard>
            <SectionCard
              title={measure === 'bytes' ? 'Bytes by source' : 'Records by source'}
              icon={<ChartColumnStacked />}
              description={`${stepLabel} buckets`}
            >
              <TimeseriesChart
                series={sources}
                type="bars"
                stacked
                height={230}
                from={data.from}
                to={data.to}
                format={fmt}
                onZoom={onZoom}
                loading={fetching}
                syncId="usage"
              />
            </SectionCard>
          </div>
          <div className="grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <SectionCard
              title="Rejected records"
              icon={<ShieldAlert />}
              description="Invalid records and records storage refused (for example, outside the accepted time window)."
            >
              {total.rejected > 0 ? (
                <TimeseriesChart series={rejected} type="bars" height={140} from={data.from} to={data.to} onZoom={onZoom} legend="none" syncId="usage" />
              ) : (
                <div className="flex h-[140px] flex-col items-center justify-center gap-1.5 text-center">
                  <ShieldCheck className="size-5 text-emerald-400" />
                  <div className="text-sm text-zinc-300">Nothing was rejected in this range</div>
                </div>
              )}
            </SectionCard>
            <SignalsTable data={data} />
          </div>
          <SourcesTable data={data} />
        </>
      )}
    </>
  );
}

function ShareBar({ value, total, color }: { value: number; total: number; color: string }) {
  const pct = total > 0 ? (value / total) * 100 : 0;
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-28 overflow-hidden rounded-full bg-zinc-800">
        <div
          className="h-full rounded-full"
          style={{
            width: `${Math.max(pct, value > 0 ? 2 : 0)}%`,
            backgroundColor: color,
          }}
        />
      </div>
      <span className="tabular w-11 text-right text-xs text-zinc-400">{pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}%</span>
    </div>
  );
}

function SourcesTable({ data }: { data: UsageResponse }) {
  return (
    <SectionCard title="Top sources" icon={<Database />} bodyClassName="">
      <Table>
        <THead>
          <TH>Source</TH>
          <TH>Signals</TH>
          <TH className="text-right">Records</TH>
          <TH>Share</TH>
          <TH className="text-right">Bytes</TH>
          <TH className="text-right">Rejected</TH>
        </THead>
        <tbody>
          {data.bySource.map((s) => (
            <TR key={s.key}>
              <TD>
                <SourceName source={s.key} />
              </TD>
              <TD>
                <SignalBadges signals={s.signals} />
              </TD>
              <TD className="tabular text-right text-zinc-200">{formatNumber(s.count)}</TD>
              <TD>
                <ShareBar value={s.count} total={data.totals.count} color={sourceColor(s.key)} />
              </TD>
              <TD className="tabular text-right whitespace-nowrap text-zinc-400">{formatBytes(s.bytes)}</TD>
              <TD className="tabular text-right">
                {s.rejected ? <Badge tone="rose">{formatNumber(s.rejected)}</Badge> : <span className="text-zinc-600">0</span>}
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}

function SignalsTable({ data }: { data: UsageResponse }) {
  return (
    <SectionCard title="By signal" icon={<Activity />} bodyClassName="">
      <Table>
        <THead>
          <TH>Signal</TH>
          <TH className="text-right">Records</TH>
          <TH className="text-right">Bytes</TH>
        </THead>
        <tbody>
          {data.bySignal.map((s) => (
            <TR key={s.key}>
              <TD>
                <span className="inline-flex items-center gap-2">
                  <span className="size-2 rounded-sm" style={{ backgroundColor: SIGNAL_META[s.key].color }} />
                  <span className="font-medium text-zinc-100">{SIGNAL_META[s.key].label}</span>
                  <span className="text-xs text-zinc-500">{SIGNAL_META[s.key].unit}</span>
                </span>
              </TD>
              <TD className="tabular text-right text-zinc-200">{formatNumber(s.count)}</TD>
              <TD className="tabular text-right whitespace-nowrap text-zinc-400">{formatBytes(s.bytes)}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}
