import clsx from 'clsx';
import { AlertTriangle, BarChart3, Coins, Gauge, MessagesSquare, Plug, Wrench } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { AiUsageBucket, AiUsageReport } from '@shared/assistant';
import { formatTokens } from '@shared/assistant';
import { AXIS_PROPS, BAR_CURSOR, CHART_COLORS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl, Toggle } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatCompact, formatDateTime, formatMs, formatNumber, relativeTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useUsage } from './api';
import { AssistantNav, formatUsd } from './util';

const FEATURE_LABELS: Record<string, string> = {
  chat: 'Chat',
  investigation: 'Investigations',
  nlquery: 'Ask AI queries',
  summary: 'Summaries',
  eval: 'Evals',
  test: 'Model tests',
  mcp: 'MCP calls',
};

const dayDate = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1);
};

export function UsagePage() {
  useDocumentTitle('Usage · Assistant');
  const admin = useCan('admin');
  const [days, setDays] = useState('30');
  const [all, setAll] = useState(admin);
  const usage = useUsage(Number(days), admin && all);
  const r = usage.data;
  return (
    <div>
      <PageHeader
        icon={<BarChart3 />}
        title="Usage"
        description="Requests, tokens and estimated cost by day, feature, model and person, plus every MCP call. Costs use the prices set on each model."
        actions={
          <div className="flex items-center gap-3">
            {admin && <Toggle size="sm" checked={all} onChange={setAll} label="Everyone" />}
            <SegmentedControl
              size="sm"
              value={days}
              onChange={setDays}
              options={[
                { value: '7', label: '7 days' },
                { value: '30', label: '30 days' },
                { value: '90', label: '90 days' },
              ]}
            />
          </div>
        }
        className="mb-4"
      />
      <AssistantNav />
      {usage.isLoading ? (
        <LoadingState />
      ) : usage.error || !r ? (
        <ErrorState error={usage.error ?? new Error('No usage data')} onRetry={() => void usage.refetch()} />
      ) : (
        <UsageReport r={r} />
      )}
    </div>
  );
}

function UsageReport({ r }: { r: AiUsageReport }) {
  const tokens = r.totals.tokensIn + r.totals.tokensOut;
  const limit = r.today.limit;
  const pct = limit ? Math.min(100, (r.today.tokens / limit) * 100) : 0;
  const data = r.byDay.map((d) => ({ ...d, label: dayDate(d.day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) }));
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Requests" icon={<MessagesSquare />} value={formatNumber(r.totals.requests)} sub={`${r.scope === 'all' ? 'Everyone' : 'You'} · last ${pluralize(r.days, 'day')}`} />
        <Stat label="Tokens" icon={<Gauge />} value={formatTokens(tokens)} sub={`${formatTokens(r.totals.tokensIn)} in · ${formatTokens(r.totals.tokensOut)} out`} />
        <Stat label="Estimated cost" icon={<Coins />} value={formatUsd(r.totals.costUsd)} sub="At the prices set per model" />
        <Stat label="MCP calls" icon={<Plug />} value={formatNumber(r.totals.mcpCalls)} sub={<Link to="/assistant/mcp" className="hover:text-zinc-300">Connect a client →</Link>} />
        <Stat
          label="Errors"
          icon={<AlertTriangle />}
          tone={r.totals.errors ? 'rose' : 'neutral'}
          value={formatNumber(r.totals.errors)}
          sub={r.totals.requests ? `${((r.totals.errors / r.totals.requests) * 100).toFixed(1)}% of requests` : 'No requests'}
        />
      </div>

      <Card className="px-4 py-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px]">
          <span className="font-medium text-zinc-200">Your tokens today</span>
          <span className="text-zinc-400 tabular-nums">
            {formatNumber(r.today.tokens)}
            {limit ? ` of ${formatNumber(limit)}` : ''}
          </span>
          {limit ? (
            <div className="h-1.5 min-w-40 flex-1 overflow-hidden rounded-full bg-zinc-800">
              <div className={clsx('h-full rounded-full', pct >= 90 ? 'bg-rose-400' : pct >= 70 ? 'bg-amber-400' : 'bg-accent-400')} style={{ width: `${pct}%` }} />
            </div>
          ) : (
            <span className="text-zinc-600">No daily limit</span>
          )}
        </div>
      </Card>

      <SectionCard title="Tokens per day" description="Input and output tokens across every feature" icon={<BarChart3 />}>
        {r.totals.requests === 0 ? (
          <EmptyState compact icon={<BarChart3 />} title="No usage yet" description="Ask the assistant something and it shows up here." />
        ) : (
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} margin={{ top: 4, right: 4, left: -8, bottom: 0 }}>
                <CartesianGrid {...GRID_PROPS} />
                <XAxis dataKey="label" {...AXIS_PROPS} interval="preserveStartEnd" minTickGap={16} />
                <YAxis {...AXIS_PROPS} width={44} tickFormatter={(v: number) => formatCompact(v)} />
                <Tooltip
                  cursor={BAR_CURSOR}
                  content={(p) => (
                    <ChartTooltip
                      props={p}
                      format={(v) => formatNumber(v)}
                      title={(_l, payload) => {
                        const d = payload as (typeof data)[number] | undefined;
                        return d
                          ? `${dayDate(d.day).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} · ${pluralize(d.requests, 'request')} · ${formatUsd(d.costUsd)}`
                          : '';
                      }}
                    />
                  )}
                />
                <Bar dataKey="tokensIn" name="Input tokens" stackId="t" fill={CHART_COLORS[0]} fillOpacity={0.85} isAnimationActive={false} />
                <Bar dataKey="tokensOut" name="Output tokens" stackId="t" fill={CHART_COLORS[1]} fillOpacity={0.85} radius={[2, 2, 0, 0]} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </SectionCard>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <BucketTable title="By feature" rows={r.byFeature} label={(b) => FEATURE_LABELS[b.key] ?? b.label} />
        <BucketTable title="By model" rows={r.byProvider} />
        {r.scope === 'all' ? (
          <BucketTable title="By person" rows={r.byUser} />
        ) : (
          <SectionCard title="By person" bodyClassName="p-0">
            <EmptyState compact title="Only your own usage" description="Admins can switch to everyone." />
          </SectionCard>
        )}
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <SectionCard title="Most used tools" icon={<Wrench />} description="Tools the assistant and MCP clients called">
          {r.topTools.length ? (
            <ul className="flex flex-col gap-1.5">
              {r.topTools.slice(0, 12).map((t) => (
                <li key={t.tool} className="flex items-center gap-3 text-[12px]">
                  <span className="w-44 shrink-0 truncate font-mono text-[11.5px] text-zinc-300">{t.tool}</span>
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                    <div className="h-full rounded-full bg-accent-400/80" style={{ width: `${(t.calls / r.topTools[0]!.calls) * 100}%` }} />
                  </div>
                  <span className="w-10 shrink-0 text-right text-zinc-500 tabular-nums">{formatNumber(t.calls)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="py-6 text-center text-[12px] text-zinc-600">No tool calls yet</div>
          )}
        </SectionCard>
        <SectionCard title="Recent MCP calls" icon={<Plug />} description="From editors and agents connected to /mcp" bodyClassName="p-0">
          {r.recentMcp.length ? (
            <Table>
              <THead>
                <TH>When</TH>
                <TH>Tool</TH>
                <TH>Who</TH>
                <TH className="text-right">Took</TH>
              </THead>
              <tbody>
                {r.recentMcp.slice(0, 12).map((c, i) => (
                  <TR key={i}>
                    <TD className="whitespace-nowrap text-zinc-500" title={formatDateTime(c.at)}>
                      {relativeTime(c.at)}
                    </TD>
                    <TD className="font-mono text-[11.5px] text-zinc-300">
                      {c.tool ?? '—'} {!c.ok && <Badge tone="rose">error</Badge>}
                    </TD>
                    <TD className="text-zinc-400">{c.user ?? '—'}</TD>
                    <TD className="text-right text-zinc-500 tabular-nums">{formatMs(c.durationMs)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact icon={<Plug />} title="No MCP calls yet" description="Connect VS Code, Claude or Cursor from the MCP server tab." />
          )}
        </SectionCard>
      </div>
    </div>
  );
}

function BucketTable({ title, rows, label }: { title: string; rows: AiUsageBucket[]; label?: (b: AiUsageBucket) => string }) {
  return (
    <SectionCard title={title} bodyClassName="p-0">
      {rows.length ? (
        <Table>
          <THead>
            <TH>Name</TH>
            <TH className="text-right">Requests</TH>
            <TH className="text-right">Tokens</TH>
            <TH className="text-right">Cost</TH>
          </THead>
          <tbody>
            {rows.map((b) => (
              <TR key={b.key}>
                <TD className="w-full max-w-0 text-zinc-300">
                  <div className="line-clamp-2 break-words" title={label ? label(b) : b.label}>
                    {label ? label(b) : b.label}
                  </div>
                </TD>
                <TD className="text-right text-zinc-400 tabular-nums">{formatNumber(b.requests)}</TD>
                <TD className="text-right text-zinc-400 tabular-nums">{formatTokens(b.tokensIn + b.tokensOut)}</TD>
                <TD className="text-right text-zinc-400 tabular-nums">{formatUsd(b.costUsd)}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      ) : (
        <div className="py-6 text-center text-[12px] text-zinc-600">Nothing yet</div>
      )}
    </SectionCard>
  );
}
