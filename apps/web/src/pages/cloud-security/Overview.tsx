import { clsx } from 'clsx';
import { ArrowRight, Boxes, Cloud, ShieldAlert, ShieldCheck, TrendingDown, TrendingUp, Waypoints } from 'lucide-react';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { Bar, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { POSTURE_SEVERITIES, PROVIDER_LABELS, RULE_CATEGORIES, resourceTypeLabel, type PostureOverview } from '@shared/posture';
import { AXIS_PROPS, BAR_CURSOR, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { ButtonLink, Card } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useOverview } from './api';
import {
  AccountStatusBadge,
  BASE,
  categoryLabel,
  CspmHeader,
  dayLabel,
  formatScore,
  ProviderBadge,
  PROVIDER_META,
  RiskFactorBadges,
  RiskMeter,
  ScoreRing,
  scoreText,
  SEVERITY_META,
  SeverityBadge,
  SeverityCounts,
} from './parts';

export default function Overview() {
  useDocumentTitle('Cloud security');
  const overview = useOverview();
  const data = overview.data;
  return (
    <>
      <CspmHeader
        section="overview"
        actions={
          data?.lastScanAt && (
            <span className="text-xs text-zinc-500">
              Last scan <RelativeTime value={data.lastScanAt} />
            </span>
          )
        }
      />
      {overview.isLoading ? (
        <LoadingState />
      ) : overview.error ? (
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      ) : !data?.accounts.length ? (
        <Card>
          <EmptyState
            icon={<Cloud />}
            title="No cloud accounts to scan yet"
            description="Connect an AWS account, Google Cloud project, Azure subscription or Kubernetes cluster under Data sources. Each one shows up here; enable scanning per account in Settings."
            action={
              <ButtonLink to="/data-sources/cloud" variant="primary">
                Connect a cloud account
              </ButtonLink>
            }
          />
        </Card>
      ) : (
        <OverviewBody data={data} />
      )}
    </>
  );
}

function OverviewBody({ data }: { data: PostureOverview }) {
  const evaluated = data.evaluations.pass + data.evaluations.fail;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <ScoreCard data={data} evaluated={evaluated} />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
          <Stat
            label="Open findings"
            value={formatNumber(data.openTotal)}
            icon={<ShieldAlert />}
            tone={data.open.critical ? 'rose' : data.openTotal ? 'amber' : 'emerald'}
            sub={`${data.open.critical} critical · ${data.open.high} high`}
            to={`${BASE}/findings`}
          />
          <Stat label="New in 7 days" value={formatNumber(data.new7d)} tone={data.new7d ? 'amber' : 'neutral'} sub="Failing checks first seen" to={`${BASE}/findings?since=7d`} />
          <Stat label="Resolved in 7 days" value={formatNumber(data.resolved7d)} tone={data.resolved7d ? 'emerald' : 'neutral'} sub="Fixed, deleted or retired" to={`${BASE}/findings?state=resolved`} />
          <Stat label="Resources" value={formatNumber(data.resources)} icon={<Boxes />} sub={`${pluralize(data.accounts.length, 'account')} scanned`} to={`${BASE}/inventory`} />
          <Stat label="Muted" value={formatNumber(data.muted)} sub="Accepted risks" to={`${BASE}/findings?state=muted`} />
          <Stat
            label="Attack paths"
            value={formatNumber(data.attackPaths)}
            icon={<Waypoints />}
            tone={data.attackPaths ? 'rose' : 'neutral'}
            sub="Chained exposures"
            to={`${BASE}/attack-paths`}
          />
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,8fr)_minmax(0,4fr)]">
        <TrendCard data={data} />
        <SectionCard title="Open findings by category" bodyClassName="px-4 py-3">
          <CategoryBars data={data} />
        </SectionCard>
      </div>

      <SectionCard
        title="Compliance"
        description="Share of evaluated resources passing every mapped check, per framework."
        actions={
          <ButtonLink to={`${BASE}/compliance`} size="sm" variant="ghost" icon={<ArrowRight />}>
            All frameworks
          </ButtonLink>
        }
        bodyClassName="grid grid-cols-2 gap-2 p-3 md:grid-cols-3 xl:grid-cols-5"
      >
        {data.compliance.map((fw) => (
          <Link
            key={fw.id}
            to={`${BASE}/compliance/${fw.id}`}
            className="flex items-center gap-3 rounded-lg border border-zinc-800/80 bg-zinc-950/30 px-3 py-2.5 transition-colors hover:border-zinc-700 hover:bg-zinc-900/60"
          >
            <ScoreRing score={fw.score} size={44} stroke={4} />
            <div className="min-w-0">
              <div className="truncate text-[13px] font-medium text-zinc-100">{fw.short}</div>
              <div className="truncate text-[11px] text-zinc-500">
                {fw.controls.failed ? `${fw.controls.failed} failing controls` : fw.controls.passed ? 'All controls pass' : 'No data yet'}
              </div>
            </div>
          </Link>
        ))}
      </SectionCard>

      <div className="grid gap-4 xl:grid-cols-2">
        <SectionCard
          title="Top risky resources"
          description="Ranked by the riskiest open finding, raised by exposure, sensitive data and privileges."
          bodyClassName=""
          actions={
            <ButtonLink to={`${BASE}/inventory?open=1`} size="sm" variant="ghost" icon={<ArrowRight />}>
              Inventory
            </ButtonLink>
          }
        >
          {data.topResources.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {data.topResources.map((r) => (
                <li key={r.id}>
                  <Link to={`${BASE}/inventory/${r.id}`} className="flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/25">
                    <span className={clsx('size-2 shrink-0 rounded-full', SEVERITY_META[r.worst].dot)} title={`Worst: ${SEVERITY_META[r.worst].label}`} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-zinc-100">{r.name}</div>
                      <div className="flex min-w-0 items-center gap-1.5 truncate text-[11px] text-zinc-500">
                        <span className="truncate">
                          {resourceTypeLabel(r.type)} · {r.accountName} · {pluralize(r.open, 'open finding')}
                        </span>
                      </div>
                    </div>
                    <div className="hidden max-w-[45%] lg:block">
                      <RiskFactorBadges factors={r.riskFactors.slice(0, 2)} />
                    </div>
                    <RiskMeter score={r.riskScore} />
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact icon={<ShieldCheck />} title="No risky resources" description="No resource has an open finding." />
          )}
        </SectionCard>

        <SectionCard
          title="Recently introduced"
          description="The newest failing checks across every account."
          bodyClassName=""
          actions={
            <ButtonLink to={`${BASE}/findings?sort=newest`} size="sm" variant="ghost" icon={<ArrowRight />}>
              Findings
            </ButtonLink>
          }
        >
          {data.recent.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {data.recent.map((f) => (
                <li key={f.id}>
                  <Link to={`${BASE}/findings/${f.id}`} className="flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/25">
                    <SeverityBadge severity={f.severity} className="w-[74px] justify-center" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] text-zinc-100">{f.ruleTitle}</div>
                      <div className="truncate text-[11px] text-zinc-500">
                        {f.resource.name} · {f.resource.accountName}
                      </div>
                    </div>
                    <RelativeTime value={f.failingSince ?? f.firstSeenAt} className="text-[11px] text-zinc-500" />
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact icon={<ShieldCheck />} title="Nothing new" description="No new findings recently." />
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="Accounts"
        bodyClassName=""
        actions={
          <ButtonLink to={`${BASE}/settings`} size="sm" variant="ghost" icon={<ArrowRight />}>
            Manage
          </ButtonLink>
        }
      >
        <Table>
          <THead>
            <TH>Account</TH>
            <TH>Status</TH>
            <TH className="text-right">Resources</TH>
            <TH className="text-right">Open findings</TH>
            <TH className="text-right">Score</TH>
            <TH>Owner</TH>
            <TH>Last scan</TH>
          </THead>
          <tbody>
            {data.accounts.map((a) => (
              <TR key={a.id}>
                <TD>
                  <div className="flex items-center gap-2">
                    <ProviderBadge provider={a.provider} />
                    <Link to={`${BASE}/findings?account=${a.id}`} className="text-[13px] font-medium text-zinc-100 hover:underline">
                      {a.name}
                    </Link>
                  </div>
                  {a.externalId && <div className="mt-0.5 font-mono text-[11px] text-zinc-500">{a.externalId}</div>}
                </TD>
                <TD>
                  <AccountStatusBadge account={a} />
                </TD>
                <TD className="tabular text-right text-xs text-zinc-300">{formatNumber(a.resourceCount)}</TD>
                <TD className="tabular text-right text-xs text-zinc-300">{formatNumber(a.openFindings)}</TD>
                <TD className={clsx('tabular text-right text-xs font-medium', scoreText(a.score))}>{formatScore(a.score)}</TD>
                <TD className="text-xs text-zinc-400">{a.serviceName ?? a.owner ?? <span className="text-zinc-600">—</span>}</TD>
                <TD className="text-xs text-zinc-400">
                  <RelativeTime value={a.lastScanAt} fallback="Never" />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      </SectionCard>
    </div>
  );
}

function ScoreCard({ data, evaluated }: { data: PostureOverview; evaluated: number }) {
  const delta = data.scoreDelta;
  return (
    <Card className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center xl:flex-col xl:items-stretch">
      <div className="flex items-center gap-4">
        <ScoreRing score={data.score} size={104} stroke={8} />
        <div className="min-w-0">
          <div className="text-xs font-medium text-zinc-500">Posture score</div>
          <div className={clsx('tabular mt-0.5 text-3xl font-semibold tracking-tight', scoreText(data.score))}>{formatScore(data.score)}</div>
          {delta !== null && delta !== 0 ? (
            <div className={clsx('mt-1 flex items-center gap-1 text-xs', delta > 0 ? 'text-emerald-300' : 'text-rose-300')}>
              {delta > 0 ? <TrendingUp className="size-3.5" /> : <TrendingDown className="size-3.5" />}
              {delta > 0 ? '+' : ''}
              {delta.toFixed(1)} pts in 7 days
            </div>
          ) : (
            <div className="mt-1 text-xs text-zinc-500">Unchanged in 7 days</div>
          )}
          <div className="mt-1 text-[11px] text-zinc-500">
            {formatNumber(data.evaluations.pass)} of {pluralize(evaluated, 'check')} passing
          </div>
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2 border-t border-zinc-800/70 pt-3 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-4 xl:border-t xl:border-l-0 xl:pt-3 xl:pl-0">
        {data.byProvider.map((p) => (
          <Link key={p.provider} to={`${BASE}/findings?provider=${p.provider}`} className="group flex items-center gap-2.5 rounded-md px-1 py-0.5 hover:bg-zinc-800/30">
            <span className="size-2 shrink-0 rounded-sm" style={{ background: PROVIDER_META[p.provider].color }} />
            <span className="min-w-0 flex-1 truncate text-xs text-zinc-300 group-hover:text-zinc-100">{PROVIDER_LABELS[p.provider]}</span>
            <span className="tabular text-[11px] whitespace-nowrap text-zinc-500">{formatNumber(p.open)} open</span>
            <span className={clsx('tabular w-10 text-right text-xs font-medium', scoreText(p.score))}>{formatScore(p.score)}</span>
          </Link>
        ))}
        <SeverityCounts counts={data.open} className="mt-1 px-1" empty="No open findings" />
      </div>
    </Card>
  );
}

function TrendCard({ data }: { data: PostureOverview }) {
  const rows = useMemo(() => data.trend.map((t) => ({ ...t, label: dayLabel(t.day) })), [data.trend]);
  return (
    <SectionCard title="Open findings and score" description="Daily snapshot over the last 30 days." bodyClassName="px-2 pt-3 pb-1">
      {rows.length < 2 ? (
        <EmptyState compact title="Not enough history yet" description="The trend fills in after a few daily scans." />
      ) : (
        <div className="h-56">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={rows} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
              <CartesianGrid {...GRID_PROPS} />
              <XAxis dataKey="label" {...AXIS_PROPS} minTickGap={24} />
              <YAxis yAxisId="count" {...AXIS_PROPS} width={36} allowDecimals={false} />
              <YAxis yAxisId="score" orientation="right" {...AXIS_PROPS} width={40} domain={[0, 100]} tickFormatter={(v: number) => `${v}%`} />
              <Tooltip
                cursor={BAR_CURSOR}
                content={(p) => <ChartTooltip props={p} title={(label) => String(label ?? '')} format={(v, key) => (key === 'score' ? `${v.toFixed(1)}%` : formatNumber(v))} />}
              />
              {POSTURE_SEVERITIES.filter((s) => s !== 'info').map((s) => (
                <Bar key={s} yAxisId="count" dataKey={s} name={SEVERITY_META[s].label} stackId="sev" fill={SEVERITY_META[s].color} fillOpacity={0.75} isAnimationActive={false} maxBarSize={18} />
              ))}
              <Line yAxisId="score" type="monotone" dataKey="score" name="Score" stroke="var(--color-zinc-200)" strokeWidth={1.75} dot={false} connectNulls isAnimationActive={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
    </SectionCard>
  );
}

function CategoryBars({ data }: { data: PostureOverview }) {
  const byCat = new Map(data.byCategory.map((c) => [c.category, c.open]));
  const rows = RULE_CATEGORIES.map((c) => ({ category: c, open: byCat.get(c) ?? 0 })).sort((a, b) => b.open - a.open);
  const max = Math.max(1, ...rows.map((r) => r.open));
  return (
    <ul className="flex flex-col gap-2">
      {rows.map((r) => (
        <li key={r.category}>
          <Link to={`${BASE}/findings?category=${r.category}`} className="group block">
            <div className="flex items-center justify-between text-xs">
              <span className="text-zinc-400 group-hover:text-zinc-200">{categoryLabel(r.category)}</span>
              <span className="tabular text-zinc-500">{r.open}</span>
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-zinc-800">
              <div className="h-full rounded-full bg-accent-500/70" style={{ width: `${(r.open / max) * 100}%` }} />
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}
