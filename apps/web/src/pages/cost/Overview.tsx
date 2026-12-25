import { ArrowRight, BellRing, CircleDollarSign, Compass, Upload, Wallet } from 'lucide-react';
import { Link } from 'react-router';
import { providerLabel, type CostOverview } from '@shared/cost';
import { ErrorState, LoadingState, PageHeader, SectionCard, Stat } from '../../components/data';
import { ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useCostOverview } from './api';
import { AnomalyStatusBadge, BudgetBar, CostChart, CostNav, Delta, dayWithYear, explorerHref, formatShare, money, NoCostData, ShareList, shortDay } from './parts';

export default function Overview() {
  useDocumentTitle('Cloud cost');
  const overview = useCostOverview();
  const admin = useCan('admin');
  const data = overview.data;

  return (
    <>
      <PageHeader
        icon={<CircleDollarSign />}
        title="Cloud cost"
        description="Spend from AWS, Azure, Google Cloud and SaaS bills, allocated to teams and Opsvorn services, with budgets, anomaly paging and unit economics."
        meta={data?.dataThrough ? <span>Billing data through {dayWithYear(data.dataThrough)}</span> : undefined}
        actions={
          <>
            {admin && (
              <ButtonLink to="/cost/imports" icon={<Upload />}>
                Billing data
              </ButtonLink>
            )}
            <ButtonLink to="/cost/explorer" variant="primary" icon={<Compass />}>
              Explore costs
            </ButtonLink>
          </>
        }
      />
      <CostNav />
      {data ? (
        data.dataThrough ? (
          <OverviewBody data={data} />
        ) : (
          <Card>
            <NoCostData />
          </Card>
        )
      ) : overview.error ? (
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      ) : (
        <LoadingState />
      )}
    </>
  );
}

function OverviewBody({ data }: { data: CostOverview }) {
  const c = data.currency;
  const allocated = data.allocatedShare;
  const days = data.daily.map((d) => d.day);
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Month to date"
          value={money(data.monthToDate, c)}
          sub={
            <>
              <Delta value={data.monthToDate} previous={data.previousMonthToDate} /> vs the same days last month
            </>
          }
          to={explorerHref({ preset: 'mtd', group: 'service' })}
        />
        <Stat
          label="Forecast this month"
          value={money(data.forecastMonth, c)}
          sub={`${money(data.forecastLow, c)} – ${money(data.forecastHigh, c)} · last month ${money(data.previousMonth, c)}`}
          tone={data.previousMonth && data.forecastMonth > data.previousMonth * 1.1 ? 'amber' : 'neutral'}
        />
        <Stat
          label="Last 30 days"
          value={money(data.last30, c)}
          sub={
            <>
              <Delta value={data.last30} previous={data.previous30} /> vs the 30 days before
            </>
          }
          to={explorerHref({ preset: '30d', group: 'provider' })}
        />
        <Stat
          label="Allocated to teams"
          value={formatShare(allocated)}
          sub={allocated === null ? 'No cost in the last 30 days' : `${money(data.last30 * (1 - allocated), c)} has no team yet`}
          tone={allocated === null ? 'neutral' : allocated >= 0.9 ? 'emerald' : allocated >= 0.7 ? 'amber' : 'rose'}
          to="/cost/allocation"
        />
      </div>

      <SectionCard
        title="Daily cost"
        description={`Last ${pluralize(data.daily.length, 'day')}, amortized, with the 7-day average`}
        actions={
          <Link to={explorerHref({ preset: '90d', group: 'service' })} className="flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100">
            By service <ArrowRight className="size-3" />
          </Link>
        }
      >
        <CostChart buckets={days} series={[{ key: 'cost', label: 'Cost', values: data.daily.map((d) => d.cost), color: '#818cf8' }]} currency={c} height={240} average={7} />
      </SectionCard>

      <div className="grid gap-5 lg:grid-cols-3">
        <SectionCard title="Top cloud services" description="Last 30 days">
          <ShareList items={data.topServices} currency={c} total={data.last30} href={(i) => explorerHref({ preset: '30d', group: 'usage_type', filter: { service: [i.value] } })} />
        </SectionCard>
        <SectionCard title="Teams" description="Last 30 days, after allocation rules" actions={<SmallLink to={explorerHref({ preset: '30d', group: 'team' })}>All teams</SmallLink>}>
          <ShareList
            items={data.topTeams}
            currency={c} total={data.last30}
            href={(i) => explorerHref({ preset: '30d', group: 'service', filter: { team: [i.value] } })}
            empty={<AllocationHint />}
          />
        </SectionCard>
        <SectionCard title="Opsvorn services" description="Cost behind the services you page for" actions={<SmallLink to={explorerHref({ preset: '30d', group: 'opsvorn_service' })}>All services</SmallLink>}>
          <ShareList
            items={data.topOpsvornServices}
            currency={c} total={data.last30}
            href={(i) => explorerHref({ preset: '30d', group: 'service', filter: { opsvorn_service: [i.value] } })}
            empty={<AllocationHint />}
          />
        </SectionCard>
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <SectionCard title="Accounts" description="Last 30 days">
          <ShareList items={data.topAccounts} currency={c} total={data.last30} href={(i) => explorerHref({ preset: '30d', group: 'service', filter: { account: [i.value] } })} />
        </SectionCard>
        <SectionCard
          title="Anomalies"
          description={data.anomalies.open ? pluralize(data.anomalies.open, 'open anomaly', 'open anomalies') : 'No open anomalies'}
          icon={<BellRing />}
          actions={<SmallLink to="/cost/anomalies">View all</SmallLink>}
          bodyClassName="p-2"
        >
          {data.anomalies.latest.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {data.anomalies.latest.map((a) => (
                <li key={a.id}>
                  <Link to={`/cost/anomalies/${a.id}`} className="flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-zinc-800/40">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] text-zinc-200">{a.service}</div>
                      <div className="truncate text-xs text-zinc-500">
                        {providerLabel(a.provider)} · {a.accountName || a.billingAccountId} · {shortDay(a.day)}
                      </div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="tabular text-[13px] font-medium text-rose-300">+{money(a.delta, c)}</div>
                      <AnomalyStatusBadge status={a.status} />
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <div className="px-2 py-6 text-center text-xs text-zinc-500">Daily costs look normal. Opsvorn checks every scope after each import.</div>
          )}
        </SectionCard>
        <SectionCard
          title="Budgets"
          description={
            data.budgets.total
              ? `${data.budgets.over} over · ${data.budgets.atRisk} at risk · ${pluralize(data.budgets.total, 'budget')}`
              : 'No budgets yet'
          }
          icon={<Wallet />}
          actions={<SmallLink to="/cost/budgets">View all</SmallLink>}
        >
          {data.budgets.worst.length ? (
            <ul className="space-y-3.5">
              {data.budgets.worst.map((b) => {
                const state = b.pctActual >= 100 ? 'over' : b.pctForecast >= 100 ? 'at_risk' : 'ok';
                return (
                  <li key={b.id}>
                    <Link to={`/cost/budgets/${b.id}`} className="-mx-1.5 block rounded-md px-1.5 py-0.5 hover:bg-zinc-800/40">
                      <div className="flex items-baseline justify-between gap-2 text-[13px]">
                        <span className="truncate text-zinc-200">{b.name}</span>
                        <span className="tabular shrink-0 text-xs text-zinc-400">
                          {b.pctActual.toFixed(0)}% · forecast <span className={state === 'ok' ? 'text-zinc-300' : state === 'over' ? 'text-rose-300' : 'text-amber-300'}>{b.pctForecast.toFixed(0)}%</span>
                        </span>
                      </div>
                      <BudgetBar pctActual={b.pctActual} pctForecast={b.pctForecast} state={state} className="mt-1.5" />
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="py-6 text-center text-xs text-zinc-500">
              Budgets alert a channel or page a service before spend runs over. <Link to="/cost/budgets" className="text-accent-300 hover:text-accent-200">Create one</Link>
            </div>
          )}
        </SectionCard>
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <SectionCard title="Providers" description="Last 30 days">
          <ShareList items={data.providers.map((p) => ({ ...p, label: providerLabel(p.value) }))} currency={c} total={data.last30} colorful href={(i) => explorerHref({ preset: '30d', group: 'service', filter: { provider: [i.value] } })} />
        </SectionCard>
        <div className="flex flex-col justify-center gap-1 rounded-xl border border-dashed border-zinc-800 px-5 py-4 text-xs text-zinc-500 lg:col-span-2">
          <span>
            {pluralize(data.imports.count, 'import')} of billing data
            {data.imports.lastAt ? `, the latest ${relativeTime(data.imports.lastAt)}` : ''}. Costs are amortized: Savings Plans, reservations and committed use discounts are spread over the usage they cover.
          </span>
          <Link to="/cost/imports" className="w-fit text-accent-300 hover:text-accent-200">
            Manage billing data and scheduled exports
          </Link>
        </div>
      </div>
    </div>
  );
}

function SmallLink({ to, children }: { to: string; children: string }) {
  return (
    <Link to={to} className="flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100">
      {children} <ArrowRight className="size-3" />
    </Link>
  );
}

function AllocationHint() {
  return (
    <span>
      Nothing allocated yet. <Link to="/cost/allocation" className="text-accent-300 hover:text-accent-200">Add allocation rules</Link> to map bills to teams and services.
    </span>
  );
}
