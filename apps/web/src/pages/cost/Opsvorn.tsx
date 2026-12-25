import { Activity, Info, PiggyBank, Scale, Server, Telescope, TriangleAlert } from 'lucide-react';
import { Link, useSearchParams } from 'react-router';
import type { OpsvornCostReport, OpsvornUsageLine } from '@shared/cost';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatBytes, formatCompact, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useOpsvornCost } from './api';
import { CostChart, CostNav, money, shortDay } from './parts';

const DAY_OPTIONS = [
  { value: '7', label: '7d' },
  { value: '14', label: '14d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
];

const DATADOG_COLOR = '#a78bfa';
const OPSVORN_COLOR = '#34d399';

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
  const report = useOpsvornCost(days);

  return (
    <>
      <PageHeader
        icon={<Telescope />}
        title="Observability cost"
        description="What you pay to run Opsvorn, next to what a hosted provider would charge for the same telemetry. Usage & metering splits usage over teams and budgets."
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

function Report({ report }: { report: OpsvornCostReport }) {
  const admin = useCan('admin');
  const r = report;
  const known = r.opsvornMonthly !== null;
  const savings = r.savingsMonthly ?? 0;
  const saved = known && r.datadogMonthly > 0 ? savings / r.datadogMonthly : null;
  const lines = [...r.lines].sort((a, b) => b.datadog - a.datadog);
  const empty = r.lines.every((l) => l.volume === 0);
  const monthlyOf = (kind: OpsvornUsageLine['kind']) => r.lines.find((l) => l.kind === kind)?.monthlyVolume ?? 0;
  const ingestedGb = r.lines.filter((l) => l.unit === 'GB').reduce((a, l) => a + l.monthlyVolume, 0);

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="At comparison rates" value={perMonth(r.datadogMonthly)} sub="for the same telemetry, monthly run rate" icon={<Telescope />} tone="accent" />
        <Stat
          label="Running Opsvorn"
          value={known ? perMonth(r.opsvornMonthly!) : 'Not set'}
          sub={
            r.opsvornSource === 'bills' ? (
              'from the linked bill rows'
            ) : r.opsvornSource === 'settings' ? (
              'the amount in the settings'
            ) : admin ? (
              <Link to="/cost/settings" className="text-accent-300 hover:text-accent-200">
                Add what you pay to host it
              </Link>
            ) : (
              'An admin can add what hosting it costs'
            )
          }
          icon={<Server />}
          tone="sky"
        />
        <Stat
          label={savings >= 0 ? 'Savings' : 'Opsvorn costs more by'}
          value={known ? perMonth(Math.abs(savings)) : '–'}
          sub={!known ? 'Shown once the hosting cost is known' : saved === null ? 'No billable telemetry yet' : `${Math.abs(Math.round(saved * 100))}% ${saved >= 0 ? 'less' : 'more'} than at comparison rates`}
          icon={<PiggyBank />}
          tone={savings >= 0 ? 'emerald' : 'rose'}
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
            description="Once logs, spans, metrics, RUM or synthetic checks flow into Opsvorn, this page prices them."
          />
        </Card>
      ) : (
        <>
          <SectionCard
            title="Daily cost"
            description={`${shortDay(r.from)} – ${shortDay(r.to)}. Hosts and metric series are spread evenly over the month.${r.opsvornSource === 'bills' ? ' Opsvorn is the daily bill of its machines; days without a bill use the run rate.' : ''}`}
          >
            <CostChart
              type="line"
              showTotal={false}
              buckets={r.daily.map((d) => d.day)}
              series={[
                { key: 'datadog', label: 'Comparison rates', values: r.daily.map((d) => d.datadog), color: DATADOG_COLOR },
                ...(known ? [{ key: 'opsvorn', label: 'Running Opsvorn', values: r.daily.map((d) => d.opsvorn), color: OPSVORN_COLOR }] : []),
              ]}
              height={240}
            />
            <div className="mt-3 flex gap-4 text-xs text-zinc-400">
              <LegendDot color={DATADOG_COLOR} label="Comparison rates" />
              {known && <LegendDot color={OPSVORN_COLOR} label="Running Opsvorn" />}
            </div>
          </SectionCard>

          <SectionCard
            title="By product"
            description={`${
              r.observedDays < r.days - 0.5
                ? `Only about ${formatObserved(r.observedDays)} of telemetry so far: volumes are extrapolated from it to a month.`
                : 'Volumes in the window, scaled to a month.'
            }${known ? ' The Opsvorn column splits what you pay to run Opsvorn in the same proportions.' : ''}`}
            bodyClassName="p-0"
          >
            <Table>
              <THead>
                <TH>Product</TH>
                <TH className="text-right">In {pluralize(r.observedDays < r.days - 0.5 ? Math.max(1, Math.round(r.observedDays)) : r.days, 'day')}</TH>
                <TH className="text-right">Per month</TH>
                <TH className="text-right">Comparison</TH>
                {known && <TH className="text-right">Opsvorn</TH>}
                {known && <TH className="text-right">Saved</TH>}
              </THead>
              <tbody>
                {lines.map((l) => (
                  <LineRow key={l.kind} line={l} known={known} />
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-zinc-800 text-[13px] font-medium">
                  <td className="py-2.5 pr-3 pl-4 text-zinc-300" colSpan={3}>
                    Total
                  </td>
                  <td className="tabular px-3 py-2.5 text-right text-zinc-100">{perMonth(r.datadogMonthly)}</td>
                  {known && <td className="tabular px-3 py-2.5 text-right text-zinc-100">{perMonth(r.opsvornMonthly!)}</td>}
                  {known && <td className={`tabular py-2.5 pr-4 pl-3 text-right ${savings > 0 ? 'text-emerald-300' : 'text-zinc-500'}`}>{perMonth(savings)}</td>}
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
                    <TH className="text-right">Comparison</TH>
                    {known && <TH className="text-right">Opsvorn</TH>}
                  </THead>
                  <tbody>
                    {r.services.map((s) => (
                      <TR key={s.service}>
                        <TD className="max-w-48 truncate font-medium text-zinc-200">{s.service}</TD>
                        <TD className="tabular text-right">{formatCompact(s.logs)}</TD>
                        <TD className="tabular text-right">{formatCompact(s.spans)}</TD>
                        <TD className="tabular text-right">{formatBytes(s.logBytes + s.spanBytes)}</TD>
                        <TD className="tabular text-right text-zinc-200">{perMonth(s.datadog)}</TD>
                        {known && <TD className="tabular text-right">{perMonth(s.opsvorn)}</TD>}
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
          Estimates. Opsvorn is free software, so its side is only what you pay to host it. Comparison rates start from typical list prices and ignore committed-use discounts, included
          allotments and retention tiers.{' '}
          {admin ? (
            <Link to="/cost/settings" className="text-accent-300 hover:text-accent-200">
              Edit the comparison rates
            </Link>
          ) : (
            'An admin can edit the comparison rates'
          )}{' '}
          to match your contract.
        </span>
      </p>
    </div>
  );
}

function LineRow({ line: l, known }: { line: OpsvornUsageLine; known: boolean }) {
  const saved = l.datadog - l.opsvorn;
  return (
    <TR>
      <TD>
        <div className="font-medium text-zinc-200">{l.label}</div>
        {l.note && <div className="mt-0.5 text-[11px] text-zinc-500">{l.note}</div>}
      </TD>
      <TD className="tabular text-right">{volume(l.volume, l.unit)}</TD>
      <TD className="tabular text-right">{volume(l.monthlyVolume, l.unit)}</TD>
      <TD className="tabular text-right text-zinc-200">{perMonth(l.datadog)}</TD>
      {known && <TD className="tabular text-right">{perMonth(l.opsvorn)}</TD>}
      {known && <TD className={saved > 0 ? 'tabular text-right text-emerald-300' : 'tabular text-right text-zinc-500'}>{perMonth(saved)}</TD>}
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
