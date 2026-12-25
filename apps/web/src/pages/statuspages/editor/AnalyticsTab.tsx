import { ChartLine, Code, Eye, Globe, MousePointerClick, UserMinus, UserPlus, Users } from 'lucide-react';
import { useState } from 'react';
import { Area, Bar, BarChart, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { AXIS_PROPS, BAR_CURSOR, ChartTooltip, GRID_PROPS } from '../../../components/charts';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat } from '../../../components/data';
import { SegmentedControl } from '../../../components/form';
import { lineColor } from '../../../lib/colors';
import { formatCompact, formatNumber } from '../../../lib/format';
import { usePageAnalytics, type AdminPageDetail } from '../api';

const RANGES = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
];

/** Days are UTC; formatting noon keeps the calendar date in every timezone within ±12 hours. */
const dayLabel = (day: string, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, opts);

const tooltipTitle = (label: string | number | undefined) => dayLabel(String(label), { weekday: 'short', month: 'short', day: 'numeric' });

/** Joins grow up and departures grow down from zero; ticks mark only the two peaks and zero. */
function subscriptionScale(days: { subscribes: number; unsubscribes: number }[]) {
  const up = Math.max(1, ...days.map((d) => d.subscribes));
  const down = Math.max(0, ...days.map((d) => d.unsubscribes));
  return { up, down, ticks: down ? [-down, 0, up] : [0, up] };
}

export function AnalyticsTab({ page }: { page: AdminPageDetail }) {
  const [range, setRange] = useState('30');
  const q = usePageAnalytics(page.id, Number(range));
  const data = q.data;
  const net = data ? data.totals.subscribes - data.totals.unsubscribes : 0;
  const maxRef = Math.max(1, ...(data?.referrers.map((r) => r.views) ?? []));
  const refTotal = data?.referrers.reduce((a, r) => a + r.views, 0) ?? 0;
  const empty = data && !data.totals.views && !data.totals.apiCalls && !data.totals.subscribes && !data.totals.unsubscribes;
  const subScale = subscriptionScale(data?.days ?? []);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-zinc-500">Counted without cookies. Visitors are unique per day; signed-in Opsvorn users are not counted.</p>
        <SegmentedControl size="sm" value={range} onChange={setRange} options={RANGES} />
      </div>
      {q.isLoading ? (
        <LoadingState className="py-16" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : data ? (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat label="Page views" value={formatNumber(data.totals.views)} icon={<Eye />} />
            <Stat label="Visitors" value={formatNumber(data.totals.visitors)} sub="Sum of daily uniques" icon={<Users />} />
            <Stat label="API requests" value={formatNumber(data.totals.apiCalls)} sub="Plus feeds, badges, embeds" icon={<Code />} />
            <Stat label="Active subscribers" value={formatNumber(data.activeSubscribers)} icon={<UserPlus />} tone="accent" />
            <Stat
              label="Net new subscribers"
              value={`${net > 0 ? '+' : ''}${formatNumber(net)}`}
              sub={`${formatNumber(data.totals.subscribes)} joined · ${formatNumber(data.totals.unsubscribes)} left`}
              icon={<UserMinus />}
              tone={net > 0 ? 'emerald' : net < 0 ? 'rose' : 'neutral'}
            />
          </div>
          {empty ? (
            <SectionCard title="Traffic" icon={<ChartLine />}>
              <EmptyState compact icon={<MousePointerClick />} title="No visits yet" description="Views, API requests and subscriptions show up here once people use the page." />
            </SectionCard>
          ) : (
            <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
              <div className="space-y-5">
                <SectionCard
                  title="Traffic"
                  icon={<ChartLine />}
                  actions={
                    <div className="flex items-center gap-3 text-[11px] text-zinc-500">
                      <Legend color="#818cf8" label="Views" />
                      <Legend color="#34d399" label="Visitors" />
                      <Legend color="#fbbf24" label="API requests (right axis)" dashed />
                    </div>
                  }
                >
                  <div className="h-64">
                    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                      <ComposedChart data={data.days} margin={{ top: 5, right: -4, left: -12, bottom: 0 }}>
                        <defs>
                          <linearGradient id="sp-views" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor="#818cf8" stopOpacity={0.35} />
                            <stop offset="100%" stopColor="#818cf8" stopOpacity={0} />
                          </linearGradient>
                        </defs>
                        <CartesianGrid {...GRID_PROPS} />
                        <XAxis dataKey="day" {...AXIS_PROPS} tickFormatter={(d: string) => dayLabel(d)} minTickGap={32} />
                        <YAxis yAxisId="visits" {...AXIS_PROPS} tickFormatter={(v: number) => formatCompact(v)} width={48} allowDecimals={false} />
                        {/* API traffic is often 10-100x page views, so it gets its own scale on the right. */}
                        <YAxis
                          yAxisId="api"
                          orientation="right"
                          {...AXIS_PROPS}
                          tick={{ ...AXIS_PROPS.tick, fill: '#b45309' }}
                          tickFormatter={(v: number) => formatCompact(v)}
                          width={44}
                          allowDecimals={false}
                        />
                        <Tooltip content={(p) => <ChartTooltip props={p} title={tooltipTitle} format={(v) => formatNumber(v)} />} />
                        <Area yAxisId="visits" type="monotone" dataKey="views" name="Views" stroke="#818cf8" strokeWidth={1.75} fill="url(#sp-views)" isAnimationActive={false} />
                        <Line yAxisId="visits" type="monotone" dataKey="visitors" name="Visitors" stroke={lineColor('#34d399')} strokeWidth={1.5} dot={false} isAnimationActive={false} />
                        <Line yAxisId="api" type="monotone" dataKey="apiCalls" name="API requests" stroke={lineColor('#fbbf24')} strokeWidth={1.25} strokeDasharray="4 3" dot={false} isAnimationActive={false} />
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>
                </SectionCard>
                <SectionCard
                  title="Subscriptions"
                  icon={<UserPlus />}
                  actions={
                    <div className="flex items-center gap-3 text-[11px] text-zinc-500">
                      <Legend color="#10b981" label="Joined" />
                      <Legend color="#f43f5e" label="Left" />
                    </div>
                  }
                >
                  <div className="h-36">
                    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                      <BarChart data={data.days.map((d) => ({ ...d, left: -d.unsubscribes }))} margin={{ top: 0, right: 8, left: -12, bottom: 0 }} stackOffset="sign" barCategoryGap={2}>
                        <CartesianGrid {...GRID_PROPS} />
                        <XAxis dataKey="day" {...AXIS_PROPS} tickFormatter={(d: string) => dayLabel(d)} minTickGap={32} />
                        <YAxis
                          {...AXIS_PROPS}
                          width={48}
                          allowDecimals={false}
                          domain={[-subScale.down, subScale.up]}
                          ticks={subScale.ticks}
                          tickFormatter={(v: number) => formatCompact(Math.abs(v))}
                        />
                        <Tooltip
                          cursor={BAR_CURSOR}
                          content={(p) => <ChartTooltip props={p} title={tooltipTitle} format={(v) => formatNumber(Math.abs(v))} />}
                        />
                        <Bar dataKey="subscribes" name="Joined" stackId="s" fill="#10b981" fillOpacity={0.8} isAnimationActive={false} radius={[2, 2, 0, 0]} />
                        <Bar dataKey="left" name="Left" stackId="s" fill="#f43f5e" fillOpacity={0.8} isAnimationActive={false} radius={[0, 0, 2, 2]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </SectionCard>
              </div>
              <SectionCard title="Top referrers" icon={<Globe />} description="Where page views came from" bodyClassName="">
                {data.referrers.length ? (
                  <ul className="divide-y divide-zinc-800/70">
                    {data.referrers.map((r) => (
                      <li key={r.host} className="relative px-4 py-2.5">
                        <span className="absolute inset-y-1 left-1 rounded bg-accent-500/10" style={{ width: `calc(${(r.views / maxRef) * 100}% - 0.5rem)` }} />
                        <div className="relative flex items-center gap-3 text-xs">
                          <span className="min-w-0 flex-1 truncate text-zinc-200">{r.host}</span>
                          <span className="tabular text-zinc-400">{formatNumber(r.views)}</span>
                          <span className="tabular w-10 text-right text-zinc-500">{refTotal ? Math.round((r.views / refTotal) * 100) : 0}%</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <EmptyState compact icon={<Globe />} title="No referrers" description="Direct visits and bookmarks don't send one." />
                )}
              </SectionCard>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

function Legend({ color, label, dashed }: { color: string; label: string; dashed?: boolean }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="h-0.5 w-3 rounded" style={dashed ? { borderTop: `1px dashed ${color}` } : { background: color }} />
      {label}
    </span>
  );
}
