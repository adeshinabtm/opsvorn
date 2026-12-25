// Autofix outcomes: how many problems became patches, pull requests and merged fixes, and how fast.
import { BarChart3, GitMerge, GitPullRequestDraft, Timer, Undo2, Wand2 } from 'lucide-react';
import { useState } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { AUTOFIX_FIXER_LABELS, AUTOFIX_SOURCE_LABELS, type AutofixFixer, type AutofixMetricsRow, type AutofixSource } from '@shared/autofix';
import { AXIS_PROPS, BAR_CURSOR, CHART_COLORS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, PageHeader, QueryState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { formatNumber, formatPct, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useAutofixMetrics } from './api';
import { AutofixNav, formatDurationMs } from './parts';

const RANGES = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
] as const;
type Range = (typeof RANGES)[number]['value'];

const dayDate = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1);
};

const rate = (n: number, of: number) => (of ? formatPct((n / of) * 100, 0) : '—');

function Breakdown({ title, rows, label }: { title: string; rows: AutofixMetricsRow[]; label: (key: string) => string }) {
  return (
    <SectionCard title={title} bodyClassName="p-0">
      {rows.length ? (
        <Table>
          <THead>
            <TH />
            <TH className="text-right">Sessions</TH>
            <TH className="text-right">Patched</TH>
            <TH className="text-right">Opened</TH>
            <TH className="text-right">Merged</TH>
          </THead>
          <tbody>
            {rows.map((r) => (
              <TR key={r.key}>
                <TD className="text-zinc-200">{label(r.key)}</TD>
                <TD className="tabular text-right">{formatNumber(r.sessions)}</TD>
                <TD className="tabular text-right">
                  {formatNumber(r.patched)} <span className="text-[11px] text-zinc-600">{rate(r.patched, r.sessions)}</span>
                </TD>
                <TD className="tabular text-right">{formatNumber(r.opened)}</TD>
                <TD className="tabular text-right text-emerald-300">{formatNumber(r.merged)}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      ) : (
        <p className="px-4 py-3 text-xs text-zinc-500">No sessions in this range.</p>
      )}
    </SectionCard>
  );
}

export default function MetricsPage() {
  useDocumentTitle('Autofix metrics');
  const [range, setRange] = useState<Range>('30');
  const metrics = useAutofixMetrics(Number(range));
  return (
    <div>
      <PageHeader
        icon={<Wand2 />}
        title="Autofix"
        description="How many problems became validated patches, draft pull requests and merged fixes, and how long each took."
        actions={<SegmentedControl<Range> value={range} onChange={setRange} options={RANGES.map((r) => ({ value: r.value, label: r.label }))} />}
      />
      <AutofixNav />
      <QueryState query={metrics}>
        {(m) => {
          const data = m.daily.map((d) => ({ ...d, label: dayDate(d.day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) }));
          return (
            <div className="space-y-5">
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Stat label="Fix sessions" value={formatNumber(m.sessions)} sub={`${pluralize(m.suggested, 'suggestion')} · ${formatNumber(m.failed)} failed`} icon={<Wand2 />} />
                <Stat label="Validated patches" value={formatNumber(m.patched)} sub={`${rate(m.patched, m.sessions)} of sessions`} icon={<BarChart3 />} tone="sky" />
                <Stat label="Pull requests opened" value={formatNumber(m.opened)} sub={`CI passed ${formatNumber(m.ciPassed)} · failed ${formatNumber(m.ciFailed)}`} icon={<GitPullRequestDraft />} tone="accent" />
                <Stat
                  label="Merged"
                  value={formatNumber(m.merged)}
                  sub={m.acceptanceRate !== null ? `${formatPct(m.acceptanceRate * 100, 0)} accepted · ${formatNumber(m.closed)} closed` : `${formatNumber(m.closed)} closed`}
                  icon={<GitMerge />}
                  tone="emerald"
                />
                <Stat label="Median time to pull request" value={formatDurationMs(m.medianToPrMs)} sub="From the signal to the draft" icon={<Timer />} />
                <Stat label="Median time to merge" value={formatDurationMs(m.medianToMergeMs)} sub="From the draft to the merge" icon={<Timer />} />
                <Stat label="Reverted" value={formatNumber(m.reverted)} sub={m.merged ? `${rate(m.reverted, m.merged)} of merged fixes` : 'No merged fixes'} icon={<Undo2 />} tone={m.reverted ? 'amber' : 'neutral'} />
                <Stat label="CI pass rate" value={rate(m.ciPassed, m.ciPassed + m.ciFailed)} sub="Of pull requests whose CI finished" icon={<BarChart3 />} tone={m.ciFailed > m.ciPassed ? 'rose' : 'neutral'} />
              </div>

              <SectionCard title="Per day" description="Sessions started, pull requests opened and fixes merged" icon={<BarChart3 />}>
                {m.sessions === 0 ? (
                  <EmptyState compact icon={<BarChart3 />} title="No fix sessions in this range" />
                ) : (
                  <div className="h-56">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={data} margin={{ top: 4, right: 4, left: -8, bottom: 0 }}>
                        <CartesianGrid {...GRID_PROPS} />
                        <XAxis dataKey="label" {...AXIS_PROPS} interval="preserveStartEnd" minTickGap={16} />
                        <YAxis {...AXIS_PROPS} width={36} allowDecimals={false} />
                        <Tooltip
                          cursor={BAR_CURSOR}
                          content={(p) => (
                            <ChartTooltip
                              props={p}
                              format={(v) => formatNumber(v)}
                              title={(_l, payload) => {
                                const d = payload as (typeof data)[number] | undefined;
                                return d ? dayDate(d.day).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : '';
                              }}
                            />
                          )}
                        />
                        <Legend formatter={(name) => <span className="text-zinc-400">{name}</span>} wrapperStyle={{ fontSize: 11 }} iconSize={8} />
                        <Bar dataKey="sessions" name="Sessions" fill={CHART_COLORS[0]} fillOpacity={0.85} radius={[2, 2, 0, 0]} isAnimationActive={false} />
                        <Bar dataKey="opened" name="Pull requests" fill={CHART_COLORS[4]} fillOpacity={0.85} radius={[2, 2, 0, 0]} isAnimationActive={false} />
                        <Bar dataKey="merged" name="Merged" fill={CHART_COLORS[1]} fillOpacity={0.85} radius={[2, 2, 0, 0]} isAnimationActive={false} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </SectionCard>

              <div className="grid gap-5 lg:grid-cols-2">
                <Breakdown title="By source" rows={m.bySource} label={(k) => AUTOFIX_SOURCE_LABELS[k as AutofixSource] ?? k} />
                <Breakdown title="By fixer" rows={m.byFixer} label={(k) => AUTOFIX_FIXER_LABELS[k as AutofixFixer] ?? k} />
              </div>
            </div>
          );
        }}
      </QueryState>
    </div>
  );
}
