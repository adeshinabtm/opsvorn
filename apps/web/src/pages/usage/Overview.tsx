import { clsx } from 'clsx';
import { ArrowRight, Bell, CalendarClock, Download, Gauge, Tags, Receipt, Scale, Telescope, TrendingUp, Wallet } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { formatChange, USAGE_GROUP_LABELS, type UsageEventRow, type UsageProductLine, type UsageSummary } from '@shared/metering';
import { EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat } from '../../components/data';
import { Badge, buttonClass, ButtonLink, Card } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { csvHref, useUsageSummary } from './api';
import {
  BudgetBar,
  budgetAmount,
  BudgetStatusBadge,
  ChangeBadge,
  dimLabel,
  isBilled,
  money,
  MonthChart,
  MonthPicker,
  monthLabel,
  nextLimitName,
  productLabel,
  quantity,
  RefreshButton,
  ShareBar,
  Sparkline,
  UsageNav,
  rate,
} from './parts';

const GROUP_COLORS: Record<string, string> = {
  oncall: '#fb7185',
  infrastructure: '#38bdf8',
  metrics: '#818cf8',
  logs: '#34d399',
  apm: '#a78bfa',
  rum: '#f472b6',
  synthetics: '#fbbf24',
  testing: '#fb923c',
  other: '#a1a1aa',
};

export function UsageHeader({ month, onMonth, actions }: { month?: string; onMonth?: (m: string) => void; actions?: ReactNode }) {
  return (
    <>
      <PageHeader
        title="Usage & metering"
        icon={<Scale />}
        description="What Opsvorn ingests and indexes, what it costs, who it is attributed to, and the controls that keep it in budget."
        actions={
          <>
            {onMonth && <MonthPicker value={month ?? ''} onChange={onMonth} />}
            {actions}
            <ButtonLink to="/cost/observability" size="sm" variant="ghost" icon={<Telescope />}>
              Compare costs
            </ButtonLink>
            <RefreshButton />
          </>
        }
      />
      <UsageNav />
    </>
  );
}

export default function UsageOverview() {
  useDocumentTitle('Usage & metering');
  const [params, setParams] = useSearchParams();
  const month = params.get('month') ?? '';
  const summary = useUsageSummary(month || undefined);
  const setMonth = (m: string) => setParams(m ? { month: m } : {}, { replace: true });

  return (
    <div>
      <UsageHeader
        month={month}
        onMonth={setMonth}
        actions={
          <a href={csvHref('/usage/estimated-cost', { month: month || undefined })} className={buttonClass('secondary', 'sm', 'gap-1.5')}>
            <Download className="size-3.5" />
            Bill CSV
          </a>
        }
      />
      <QueryState query={summary}>{(s) => <OverviewBody s={s} />}</QueryState>
    </div>
  );
}

function OverviewBody({ s }: { s: UsageSummary }) {
  const current = s.daysElapsed < s.daysInMonth || s.month === new Date().toISOString().slice(0, 7);
  const atRisk = s.budgets.filter((b) => b.enabled && b.status !== 'ok');
  const limits = s.budgets
    .filter((b) => b.enabled && b.measure === 'cost' && b.product === '*' && !b.dimension)
    .flatMap((b) => [
      ...(b.softLimit ? [{ value: b.softLimit, label: `${b.name} (soft)`, tone: 'soft' as const }] : []),
      ...(b.hardLimit ? [{ value: b.hardLimit, label: b.name, tone: 'hard' as const }] : []),
    ]);
  const teamTotal = s.byTeam.reduce((a, t) => a + t.forecastCost, 0);
  const billed = s.products.filter(isBilled);
  const metered = s.products.filter((p) => !isBilled(p));
  const priced = billed.length > 0;

  return (
    <div className="flex flex-col gap-5">
      {!priced && (
        <Card className="flex items-start gap-3 px-4 py-3 text-[13px] text-zinc-300">
          <Tags className="mt-0.5 size-4 shrink-0 text-accent-300" />
          <span>
            <span className="font-medium text-zinc-100">Opsvorn is free, so usage has no cost here.</span> To show teams what their telemetry costs you to keep, set your own rates in the{' '}
            <Link to="/usage/prices" className="text-accent-300 hover:text-accent-200">
              price list
            </Link>
            .
          </span>
        </Card>
      )}
      {priced && (<div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label={current ? 'Month to date' : `${monthLabel(s.month)} bill`}
          value={money(s.cost, s.currency)}
          icon={<Wallet />}
          sub={current ? `${pluralize(s.daysElapsed, 'day')} of ${s.daysInMonth}` : 'Final usage at current prices'}
        />
        <Stat
          label="Forecast at month end"
          value={money(s.forecastCost, s.currency)}
          icon={<TrendingUp />}
          tone={s.previousCost > 0 && s.forecastCost > s.previousCost * 1.1 ? 'amber' : 'neutral'}
          sub={s.previousCost > 0 ? `${formatChange(s.forecastCost, s.previousCost)} vs last month` : 'Linear trend with weekday seasonality'}
        />
        <Stat label="Last month" value={money(s.previousCost, s.currency)} icon={<Receipt />} sub="Billed at today's prices" />
        <Stat
          label="Budgets"
          value={s.budgets.length ? `${atRisk.length} at risk` : 'None'}
          tone={atRisk.some((b) => b.status === 'hard') ? 'rose' : atRisk.length ? 'amber' : 'emerald'}
          icon={<Gauge />}
          sub={s.budgets.length ? `${pluralize(s.budgets.length, 'budget')} tracked` : 'Create one to get warned early'}
          to="/usage/budgets"
        />
      </div>)}

      {priced && (<SectionCard
        title="Daily cost"
        icon={<CalendarClock />}
        description={current ? 'Actual cost per day, the predicted rest of the month, and the cumulative bill against your budgets.' : 'Cost per day and the cumulative bill.'}
      >
        <MonthChart daily={s.daily} forecastCost={s.forecastCost} currency={s.currency} limits={limits} />
      </SectionCard>)}

      <div>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-[13px] font-semibold text-zinc-200">Products</h2>
          <Link to="/usage/prices" className="text-xs text-zinc-500 hover:text-zinc-200">
            Price list
          </Link>
        </div>
        {billed.length > 0 && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {billed.map((p) => (
              <ProductCard key={p.product} p={p} currency={s.currency} />
            ))}
          </div>
        )}
        {metered.length > 0 && (
          <>
            {billed.length > 0 && <h3 className="mt-5 mb-2 text-xs text-zinc-500">Metered, no price set</h3>}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {metered.map((p) => (
                <MeteredCard key={p.product} p={p} />
              ))}
            </div>
          </>
        )}
        {!s.products.length && (
          <Card>
            <EmptyState compact icon={<Scale />} title="No usage yet" description="Usage is collected every five minutes from the data Opsvorn ingests: hosts, metrics, logs, traces, checks and test runs." />
          </Card>
        )}
      </div>

      {priced && (<div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
        <SectionCard title="By team" description="Forecast bill per team (from the team tag, the service owner, or the ingest key)." actions={<Link className="text-xs text-zinc-500 hover:text-zinc-200" to="/usage/attribution">Attribution</Link>}>
          {s.byTeam.length ? (
            <div className="flex flex-col gap-2.5">
              {s.byTeam.slice(0, 8).map((t) => (
                <div key={t.team} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className={clsx('w-36 truncate text-[13px]', t.team ? 'text-zinc-200' : 'text-zinc-500 italic')}>{t.team || 'Unattributed'}</span>
                  <ShareBar share={teamTotal > 0 ? t.forecastCost / teamTotal : 0} className="flex-1" />
                  <span className="ml-auto flex gap-3">
                    <span className="tabular w-20 text-right text-[13px] text-zinc-300">{money(t.cost, s.currency)}</span>
                    <span className="tabular w-20 text-right text-xs text-zinc-500">{money(t.forecastCost, s.currency)}</span>
                  </span>
                </div>
              ))}
              <div className="flex justify-end gap-3 text-[11px] text-zinc-600">
                <span className="w-20 text-right">to date</span>
                <span className="w-20 text-right">forecast</span>
              </div>
            </div>
          ) : (
            <p className="text-xs text-zinc-500">No attributed usage this month.</p>
          )}
        </SectionCard>

        <SectionCard title="Biggest movers" description="Cost of the last 7 days against the 7 before, per product and team, service or ingest key.">
          {s.movers.length ? (
            <div className="flex flex-col divide-y divide-zinc-800/60">
              {s.movers.slice(0, 8).map((m) => (
                <div key={`${m.product}-${m.dimension}-${m.value}`} className="flex items-center gap-3 py-2 first:pt-0 last:pb-0">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] text-zinc-200">
                      {m.value || 'Unattributed'} <span className="text-zinc-500">· {dimLabel(m.dimension).toLowerCase()}</span>
                    </div>
                    <div className="text-xs text-zinc-500">{productLabel(m.product)}</div>
                  </div>
                  <span className="tabular text-xs text-zinc-500">
                    {money(m.previous, s.currency)} → {money(m.current, s.currency)}
                  </span>
                  <span className={clsx('tabular w-20 text-right text-[13px] font-medium', m.delta > 0 ? 'text-rose-300' : 'text-emerald-300')}>
                    {m.delta > 0 ? '+' : '−'}
                    {money(Math.abs(m.delta), s.currency)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">Not enough history yet: movers need two weeks of usage.</p>
          )}
        </SectionCard>
      </div>)}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
        <SectionCard title="Budgets" icon={<Gauge />} actions={<ButtonLink to="/usage/budgets" size="xs" variant="ghost" icon={<ArrowRight />}>Manage</ButtonLink>}>
          {s.budgets.length ? (
            <div className="flex flex-col gap-3">
              {s.budgets.slice(0, 6).map((b) => (
                <div key={b.id}>
                  <div className="mb-1 flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{b.name}</span>
                    <span className="tabular text-xs text-zinc-400">
                      {budgetAmount(b, b.value, s.currency)} / {budgetAmount(b, b.hardLimit ?? b.softLimit, s.currency)}
                    </span>
                    <BudgetStatusBadge status={b.status} enabled={b.enabled} />
                  </div>
                  <BudgetBar budget={b} />
                  {b.projectedDay && b.status !== 'hard' && (
                    <div className="mt-1 text-[11px] text-amber-300/80">
                      Projected to cross its {nextLimitName(b)} on day {b.projectedDay}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <EmptyState compact icon={<Gauge />} title="No budgets" description="Budgets warn on forecasts, notify at a soft limit and page at a hard limit." action={<ButtonLink to="/usage/budgets" size="sm" variant="primary">Create a budget</ButtonLink>} />
          )}
        </SectionCard>

        <SectionCard title="Recent usage events" icon={<Bell />}>
          <EventList events={s.events.slice(0, 8)} />
        </SectionCard>
      </div>
    </div>
  );
}

function MeteredCard({ p }: { p: UsageProductLine }) {
  return (
    <Card className="flex items-end justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <div className="truncate text-xs text-zinc-400">{p.label}</div>
        <div className="tabular mt-0.5 truncate text-[15px] font-semibold text-zinc-100">{quantity(p.accrued, p.unit)}</div>
      </div>
      <Sparkline values={p.sparkline} color={GROUP_COLORS[p.group] ?? '#818cf8'} />
    </Card>
  );
}

function ProductCard({ p, currency }: { p: UsageProductLine; currency: string }) {
  const color = GROUP_COLORS[p.group] ?? '#818cf8';
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium text-zinc-100">{p.label}</div>
          <div className="text-[11px] text-zinc-500">{USAGE_GROUP_LABELS[p.group]}</div>
        </div>
        <ChangeBadge value={p.change} />
      </div>
      <div className="flex items-end justify-between gap-3">
        <div>
          <div className="tabular text-lg font-semibold text-zinc-50">{money(p.cost, currency)}</div>
          <div className="tabular text-xs text-zinc-500">
            forecast {money(p.forecastCost, currency)}
            {p.previousCost > 0 && <> · last month {money(p.previousCost, currency)}</>}
          </div>
        </div>
        <Sparkline values={p.sparkline} color={color} />
      </div>
      <div className="flex items-baseline justify-between gap-3 border-t border-zinc-800/70 pt-2 text-xs text-zinc-500">
        <span className="tabular">
          {quantity(p.accrued, p.unit)}
          {p.aggregation === 'peak' ? ' (p99 hourly)' : p.aggregation === 'average' ? ' (avg hourly)' : ''}
        </span>
        <span className="text-right">
          {rate(p.unitPrice, currency)} {p.blockLabel}
        </span>
      </div>
      {p.committed > 0 && (
        <Badge tone="sky" className="w-fit">
          {p.committed} committed
        </Badge>
      )}
    </Card>
  );
}

const EVENT_TONES: Record<string, 'rose' | 'amber' | 'sky' | 'orange' | 'violet' | 'slate'> = {
  budget_hard: 'rose',
  budget_soft: 'orange',
  budget_forecast: 'amber',
  usage_anomaly: 'violet',
  cardinality_spike: 'sky',
  cap_hit: 'amber',
};

const EVENT_LABELS: Record<string, string> = {
  budget_hard: 'Hard limit',
  budget_soft: 'Soft limit',
  budget_forecast: 'Forecast',
  usage_anomaly: 'Anomaly',
  cardinality_spike: 'Cardinality',
  cap_hit: 'Series cap',
};

export function EventList({ events }: { events: UsageEventRow[] }) {
  if (!events.length) return <p className="text-xs text-zinc-500">No budget, anomaly, cardinality or cap events.</p>;
  return (
    <div className="flex flex-col divide-y divide-zinc-800/60">
      {events.map((e) => (
        <div key={e.id} className="flex items-start gap-3 py-2 first:pt-0 last:pb-0">
          <Badge tone={EVENT_TONES[e.kind] ?? 'slate'} className="mt-0.5 shrink-0">
            {EVENT_LABELS[e.kind] ?? e.kind}
          </Badge>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] text-zinc-200">{e.title}</div>
            <div className="mt-0.5 flex items-center gap-2 text-[11px] text-zinc-500">
              <RelativeTime value={e.createdAt} />
              {e.alertId && (
                <Link to={`/alerts/${e.alertId}`} className="text-indigo-400 hover:text-indigo-300">
                  Paged alert
                </Link>
              )}
              {e.metric && (
                <Link to={`/usage/metrics/detail?metric=${encodeURIComponent(e.metric)}`} className="text-indigo-400 hover:text-indigo-300">
                  {e.metric}
                </Link>
              )}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
