import { Activity, Info, PiggyBank, Scale, Server, Telescope, TriangleAlert } from 'lucide-react';
import { Link, useSearchParams } from 'react-router';
import type { VigilCostReport, VigilUsageLine } from '@shared/cost';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatBytes, formatCompact, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useVigilCost } from './api';
import { CostChart, CostNav, money, shortDay } from './parts';

const DAY_OPTIONS = [
  { value: '7', label: '7d' },
  { value: '14', label: '14d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
];

const DATADOG_COLOR = '#a78bfa';
const VIGIL_COLOR = '#34d399';

function volume(v: number, unit: string): string {
  if (unit === 'GB') return v >= 100 ? `${formatCompact(v)} GB` : `${v.toFixed(v >= 10 ? 1 : 2)} GB`;
  return `${formatCompact(v)} ${v === 1 && unit !== 'series' ? unit.replace(/s$/, '') : unit}`;
}

const perMonth = (v: number) => `${money(v)}/mo`;

/** "a day" or "N days" for the telemetry a young install has. */
const formatObserved = (days: number) => (days < 1.5 ? 'a day' : pluralize(Math.round(days), 'day'));

export default function ObservabilityCost() {
  useDocumentTitle('Observability cost');
  const [params, setParams] = useSearchParams();
  const raw = params.get('days');
  const days = DAY_OPTIONS.some((o) => o.value === raw) ? Number(raw) : 30;
  const report = useVigilCost(days);

  return (
    <>
      <PageHeader
        icon={<Telescope />}
        title="Observability cost"
        description="What the telemetry this Opsvorn install receives would cost on Datadog at list price, next to what it costs to run yourself. Usage & metering charges it back to teams at your own prices."
        actions={
          <>
            <SegmentedControl
              size="sm"
              options={DAY_OPTIONS}
              value={String(days)}
              onChange={(v) =>
                setParams(
                  (p) => {
                    const next = new URLSearchParams(p);
                    if (v === '30') next.delete('days');
                    else next.set('days', v);
                    return next;
                  },
                  { replace: true },
                )
              }
            />
            <ButtonLink to="/usage" size="sm" variant="ghost" icon={<Scale />}>
              Usage & metering
            </ButtonLink>
          </>
        }
      />
      <CostNav />
      {report.error ? (
        <ErrorState error={report.error} onRetry={() => void report.refetch()} />
      ) : !report.data ? (
        <LoadingState />
      ) : (
        <Report report={report.data} />
      )}
    </>
  );
}

function Report({ report }: { report: VigilCostReport }) {
  const admin = useCan('admin');
  const r = report;
  const billed = r.infraMonthly !== null;
  const actual = r.infraMonthly ?? r.vigilMonthly;
  const vigilLabel = billed ? 'Opsvorn, from your bills' : 'Opsvorn estimate';
  const saved = r.datadogMonthly > 0 ? r.savingsMonthly / r.datadogMonthly : null;
  const lines = [...r.lines].sort((a, b) => b.datadog - a.datadog);
  const empty = r.lines.every((l) => l.volume === 0);
  const monthlyOf = (kind: VigilUsageLine['kind']) => r.lines.find((l) => l.kind === kind)?.monthlyVolume ?? 0;
  const ingestedGb = r.lines.filter((l) => l.unit === 'GB').reduce((a, l) => a + l.monthlyVolume, 0);

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Datadog at list price" value={perMonth(r.datadogMonthly)} sub="for the same telemetry, monthly run rate" icon={<Telescope />} tone="accent" />
        <Stat
          label={billed ? 'Opsvorn, from your bills' : 'Opsvorn, estimated'}
          value={perMonth(actual)}
          sub={
            billed ? (
              `Price-book estimate ${perMonth(r.vigilMonthly)}`
            ) : admin ? (
              <>
                From the price book.{' '}
                <Link to="/cost/settings" className="text-accent-300 hover:text-accent-200">
                  Use your bills
                </Link>
              </>
            ) : (
              'compute and storage at your price book'
            )
          }
          icon={<Server />}
          tone="sky"
        />
        <Stat
          label={r.savingsMonthly >= 0 ? 'Savings' : 'Opsvorn costs more by'}
          value={perMonth(Math.abs(r.savingsMonthly))}
          sub={saved === null ? 'No billable telemetry yet' : `${Math.abs(Math.round(saved * 100))}% ${saved >= 0 ? 'less' : 'more'} than Datadog`}
          icon={<PiggyBank />}
          tone={r.savingsMonthly >= 0 ? 'emerald' : 'rose'}
        />
        <Stat
          label="Telemetry per month"
          value={volume(ingestedGb, 'GB')}
          sub={`${volume(monthlyOf('spans_indexed'), 'spans')} · ${volume(monthlyOf('logs_indexed'), 'logs')} · ${volume(monthlyOf('infra_hosts'), 'hosts')}`}
          icon={<Activity />}
          tone="neutral"
        />
      </div>

      {empty ? (
        <Card>
          <EmptyState
            icon={<Telescope />}
            title="No telemetry in this window"
            description="Once logs, spans, metrics, RUM or synthetic checks flow into Opsvorn, this page prices them both ways."
          />
        </Card>
      ) : (
        <>
          <SectionCard
            title="Daily cost"
            description={`${shortDay(r.from)} – ${shortDay(r.to)}. Hosts and metric series are spread evenly over the month.${billed ? ' Opsvorn is the daily bill of its machines; days without a bill use the run rate.' : ''}`}
          >
            <CostChart
              type="line"
              showTotal={false}
              buckets={r.daily.map((d) => d.day)}
              series={[
                { key: 'datadog', label: 'Datadog list price', values: r.daily.map((d) => d.datadog), color: DATADOG_COLOR },
                { key: 'vigil', label: vigilLabel, values: r.daily.map((d) => d.vigil), color: VIGIL_COLOR },
              ]}
              height={240}
            />
            <div className="mt-3 flex gap-4 text-xs text-zinc-400">
              <LegendDot color={DATADOG_COLOR} label="Datadog list price" />
              <LegendDot color={VIGIL_COLOR} label={vigilLabel} />
            </div>
          </SectionCard>

          <SectionCard
            title="By product"
            description={`${
              r.observedDays < r.days - 0.5
                ? `Only about ${formatObserved(r.observedDays)} of telemetry so far: volumes are extrapolated from it to a month and priced with both price books.`
                : 'Volumes in the window, scaled to a month, priced with both price books.'
            }${billed ? ' The Opsvorn column splits your Opsvorn bill in proportion to the price-book estimate.' : ''}`}
            bodyClassName="p-0"
          >
            <Table>
              <THead>
                <TH>Product</TH>
                <TH className="text-right">In {pluralize(r.observedDays < r.days - 0.5 ? Math.max(1, Math.round(r.observedDays)) : r.days, 'day')}</TH>
                <TH className="text-right">Per month</TH>
                <TH className="text-right">Datadog</TH>
                <TH className="text-right">Opsvorn</TH>
                <TH className="text-right">Saved</TH>
              </THead>
              <tbody>
                {lines.map((l) => (
                  <LineRow key={l.kind} line={l} />
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-zinc-800 text-[13px] font-medium">
                  <td className="py-2.5 pr-3 pl-4 text-zinc-300" colSpan={3}>
                    Total
                  </td>
                  <td className="tabular px-3 py-2.5 text-right text-zinc-100">{perMonth(r.datadogMonthly)}</td>
                  <td className="tabular px-3 py-2.5 text-right text-zinc-100">{perMonth(actual)}</td>
                  <td className={`tabular py-2.5 pr-4 pl-3 text-right ${r.savingsMonthly > 0 ? 'text-emerald-300' : 'text-zinc-500'}`}>
                    {perMonth(r.savingsMonthly)}
                  </td>
                </tr>
              </tfoot>
            </Table>
          </SectionCard>

          <div className="grid gap-5 xl:grid-cols-2">
            <SectionCard title="By service" description="Each service's share of the stored logs and spans, applied to the volume metered in the window." bodyClassName="p-0">
              {r.services.length ? (
                <Table>
                  <THead>
                    <TH>Service</TH>
                    <TH className="text-right">Logs</TH>
                    <TH className="text-right">Spans</TH>
                    <TH className="text-right">Volume</TH>
                    <TH className="text-right">Datadog</TH>
                    <TH className="text-right">Opsvorn</TH>
                  </THead>
                  <tbody>
                    {r.services.map((s) => (
                      <TR key={s.service}>
                        <TD className="max-w-48 truncate font-medium text-zinc-200">{s.service}</TD>
                        <TD className="tabular text-right">{formatCompact(s.logs)}</TD>
                        <TD className="tabular text-right">{formatCompact(s.spans)}</TD>
                        <TD className="tabular text-right">{formatBytes(s.logBytes + s.spanBytes)}</TD>
                        <TD className="tabular text-right text-zinc-200">{perMonth(s.datadog)}</TD>
                        <TD className="tabular text-right">{perMonth(s.vigil)}</TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              ) : (
                <div className="px-4 py-8 text-center text-xs text-zinc-500">No logs or spans with a service in the window.</div>
              )}
            </SectionCard>
            <SectionCard title="By intake source" description="Where the telemetry came in, including rejected payloads." bodyClassName="p-0">
              {r.sources.length ? (
                <Table>
                  <THead>
                    <TH>Source</TH>
                    <TH>Signal</TH>
                    <TH className="text-right">Items</TH>
                    <TH className="text-right">Volume</TH>
                    <TH className="text-right">Rejected</TH>
                  </THead>
                  <tbody>
                    {r.sources.map((s) => (
                      <TR key={`${s.source}|${s.signal}`}>
                        <TD className="font-medium text-zinc-200">{s.label}</TD>
                        <TD className="capitalize">{s.signal}</TD>
                        <TD className="tabular text-right">{formatNumber(s.count)}</TD>
                        <TD className="tabular text-right">{formatBytes(s.bytes)}</TD>
                        <TD className={s.rejected ? 'tabular text-right text-amber-300' : 'tabular text-right text-zinc-500'}>{formatNumber(s.rejected)}</TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              ) : (
                <div className="px-4 py-8 text-center text-xs text-zinc-500">No intake recorded in the window.</div>
              )}
            </SectionCard>
          </div>
        </>
      )}

      {r.warnings.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-xs text-amber-200/90">
          <div className="mb-1 flex items-center gap-1.5 font-medium">
            <TriangleAlert className="size-3.5" /> Partial data
          </div>
          <ul className="list-disc space-y-0.5 pl-5">
            {r.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      <p className="flex items-start gap-2 text-xs leading-relaxed text-zinc-500">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        <span>
          Estimates. Datadog figures use its published list prices (annual billing, US site) and ignore committed-use discounts, per-host allotments and
          retention tiers; {billed ? 'Opsvorn figures show underlying machine costs' : 'Opsvorn figures use a modeling price book'}, not the hosted subscription price.{' '}
          {admin ? (
            <Link to="/cost/settings" className="text-accent-300 hover:text-accent-200">
              Edit both price books
            </Link>
          ) : (
            'An admin can edit both price books'
          )}{' '}
          to match your contracts and machines.
        </span>
      </p>
    </div>
  );
}

function LineRow({ line: l }: { line: VigilUsageLine }) {
  const saved = l.datadog - l.vigil;
  return (
    <TR>
      <TD>
        <div className="font-medium text-zinc-200">{l.label}</div>
        {l.note && <div className="mt-0.5 text-[11px] text-zinc-500">{l.note}</div>}
      </TD>
      <TD className="tabular text-right">{volume(l.volume, l.unit)}</TD>
      <TD className="tabular text-right">{volume(l.monthlyVolume, l.unit)}</TD>
      <TD className="tabular text-right text-zinc-200">{perMonth(l.datadog)}</TD>
      <TD className="tabular text-right">{perMonth(l.vigil)}</TD>
      <TD className={saved > 0 ? 'tabular text-right text-emerald-300' : 'tabular text-right text-zinc-500'}>{perMonth(saved)}</TD>
    </TR>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="h-0.5 w-3 rounded" style={{ background: color }} />
      {label}
    </span>
  );
}
