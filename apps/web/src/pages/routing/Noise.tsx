import { BellOff, Clock, Lightbulb, Moon, Repeat2, Sparkles, Volume2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { GROUPING_LABELS, type NoiseReport, type NoiseRow, type NoiseSuggestion } from '@shared/paging';
import { AXIS_PROPS, BAR_CURSOR, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, QueryState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { browserTimezone, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { pagingApi, useNoise } from './api';
import { ACTION_TONE, actionText, conditionText, useServiceNames } from './common';

const DAYS = [
  { value: '7', label: '7d' },
  { value: '14', label: '14d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
];

const KIND_ICON = { suppress: BellOff, delay: Clock, grouping: Sparkles, urgency: Moon } as const;
const KIND_LABEL = { suppress: 'Suppression rule', delay: 'Delay rule', grouping: 'Grouping', urgency: 'Urgency' } as const;

export default function Noise() {
  useDocumentTitle('Noise report');
  const [days, setDays] = useState('30');
  const timezone = useMemo(() => browserTimezone(), []);
  const report = useNoise(Number(days), timezone);
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start gap-3">
        <p className="min-w-0 flex-1 text-xs text-zinc-500">
          Where pages come from, which ones fix themselves, and what to change. After-hours means outside each service’s support hours, or weekdays 08:00–18:00 in{' '}
          <span className="text-zinc-300">{timezone}</span> when none are set.
        </p>
        <SegmentedControl size="sm" value={days} onChange={setDays} options={DAYS} />
      </div>
      <QueryState query={report}>{(r) => <ReportBody report={r} />}</QueryState>
    </div>
  );
}

function ReportBody({ report: r }: { report: NoiseReport }) {
  const t = r.totals;
  if (t.alerts === 0)
    return (
      <Card className="p-8">
        <EmptyState icon={<Volume2 />} title="Nothing to report" description={`No alerts were opened in the last ${pluralize(r.days, 'day')}.`} />
      </Card>
    );
  return (
    <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Alerts" value={formatNumber(t.alerts)} sub={`${pluralize(t.events, 'event')}, ${formatNumber(t.paged)} paged`} icon={<Volume2 />} />
        <Stat label="Resolved on their own" value={`${Math.round(t.autoResolvedPct)}%`} sub="closed before anyone acked" tone={t.autoResolvedPct >= 40 ? 'amber' : 'neutral'} />
        <Stat label="After-hours pages" value={formatNumber(t.afterHoursPages)} sub="outside support hours" tone={t.afterHoursPages ? 'amber' : 'emerald'} icon={<Moon />} />
        <Stat label="Flapping" value={formatNumber(t.flapping)} sub="sources reopening repeatedly" tone={t.flapping ? 'rose' : 'emerald'} icon={<Repeat2 />} />
        <Stat
          label="Kept quiet"
          value={formatNumber(t.grouped + t.suppressed)}
          sub={`${formatNumber(t.grouped)} grouped, ${formatNumber(t.suppressed)} suppressed`}
          tone="emerald"
          icon={<BellOff />}
        />
      </div>

      <Suggestions report={r} />

      <div className="grid gap-4 xl:grid-cols-[1.1fr_1fr]">
        <Card className="p-4">
          <div className="mb-3 flex items-baseline gap-2">
            <h2 className="text-sm font-semibold text-zinc-100">Alerts by hour of day</h2>
            <span className="text-xs text-zinc-500">
              {r.timezone}; median time to acknowledge {t.medianAckMinutes === null ? '—' : `${Math.round(t.medianAckMinutes)} min`}
            </span>
          </div>
          <HourChart data={r.byHour} />
        </Card>
        <Card>
          <div className="border-b border-zinc-800/70 px-4 py-3">
            <h2 className="text-sm font-semibold text-zinc-100">After-hours load by service</h2>
          </div>
          {r.afterHours.length === 0 ? (
            <EmptyState compact icon={<Moon />} title="No after-hours pages" description="Nobody was paged outside working hours in this window." />
          ) : (
            <Table>
              <THead>
                <TH>Service</TH>
                <TH className="text-right">After hours</TH>
                <TH className="text-right">All pages</TH>
                <TH className="w-1/3">Share</TH>
              </THead>
              <tbody>
                {r.afterHours.map((a) => (
                  <TR key={a.serviceId}>
                    <TD>
                      <Link to={`/routing/services`} className="text-zinc-200 hover:text-accent-200">
                        {a.serviceName}
                      </Link>
                    </TD>
                    <TD className="text-right tabular">{a.pages}</TD>
                    <TD className="text-right text-zinc-400 tabular">{a.total}</TD>
                    <TD>
                      <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                        <div className="h-full rounded-full bg-amber-400/80" style={{ width: `${a.total ? Math.round((a.pages / a.total) * 100) : 0}%` }} />
                      </div>
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      </div>

      {r.flapping.length > 0 && (
        <NoiseTable
          title="Flapping"
          description="Alerts on the same key that kept reopening; a delay or grouping usually fixes these."
          rows={r.flapping}
          extra={{ label: 'Reopened', render: (row) => `${row.reopenCount}×, open ${row.medianOpenMinutes === null ? '—' : `~${Math.round(row.medianOpenMinutes)} min`}` }}
        />
      )}
      <div className="grid gap-4 xl:grid-cols-2">
        <NoiseTable title="Noisiest sources" description="Integrations, inbound sources and monitors by alerts opened." rows={r.sources} />
        <NoiseTable title="Noisiest monitors" description="Monitors by alerts opened." rows={r.monitors} />
      </div>
    </>
  );
}

function HourChart({ data }: { data: NoiseReport['byHour'] }) {
  const max = Math.max(1, ...data.map((d) => d.alerts));
  const rows = data.map((d) => ({ ...d, label: `${String(d.hour).padStart(2, '0')}:00`, night: d.hour < 8 || d.hour >= 18 }));
  return (
    <div className="h-48">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} barCategoryGap="16%" margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="label" {...AXIS_PROPS} interval={2} />
          <YAxis {...AXIS_PROPS} width={40} allowDecimals={false} domain={[0, max]} />
          <Tooltip
            cursor={BAR_CURSOR}
            content={(p) => <ChartTooltip props={p} format={(v) => pluralize(v, 'alert')} title={(label) => `${String(label)} – ${String(label).slice(0, 2)}:59`} />}
          />
          <Bar dataKey="alerts" name="Alerts" radius={[2, 2, 0, 0]} isAnimationActive={false}>
            {rows.map((r) => (
              <Cell key={r.hour} fill={r.night ? '#fbbf24' : '#818cf8'} fillOpacity={0.8} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
      <div className="mt-1 flex items-center gap-4 text-[11px] text-zinc-500">
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-sm bg-[#818cf8]" /> 08:00–18:00
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-sm bg-[#fbbf24]" /> night
        </span>
      </div>
    </div>
  );
}

function Suggestions({ report }: { report: NoiseReport }) {
  const canEdit = useCan('admin');
  const svc = useServiceNames();
  if (report.suggestions.length === 0)
    return (
      <Card className="flex items-center gap-3 px-4 py-3 text-xs text-zinc-400">
        <Lightbulb className="size-4 text-emerald-300" />
        No suggestions: nothing in this window looks like avoidable noise.
      </Card>
    );
  return (
    <Card>
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
        <Lightbulb className="size-4 text-amber-300" />
        <h2 className="text-sm font-semibold text-zinc-100">Suggestions</h2>
        <span className="text-xs text-zinc-500">One click applies them; every change can be edited or undone under Rules and Grouping.</span>
      </div>
      <ul className="divide-y divide-zinc-800/60">
        {report.suggestions.map((s) => (
          <SuggestionRow key={s.id} s={s} report={report} canEdit={canEdit} serviceName={svc.name} />
        ))}
      </ul>
    </Card>
  );
}

function SuggestionRow({ s, report, canEdit, serviceName }: { s: NoiseSuggestion; report: NoiseReport; canEdit: boolean; serviceName: (id: string | null) => string }) {
  const Icon = KIND_ICON[s.kind];
  const apply = useAction(() => pagingApi.applySuggestion({ id: s.id, days: report.days, timezone: report.timezone }), {
    invalidate: [['paging']],
    success: (res) => (res.ruleId ? `Rule "${s.rule?.name ?? s.title}" created` : `${serviceName(s.serviceId)} updated`),
  });
  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3">
      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-amber-500/10 text-amber-300">
        <Icon className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium text-zinc-100">{s.title}</span>
          <Badge tone="neutral">{KIND_LABEL[s.kind]}</Badge>
          <span className="text-[11px] text-zinc-500">would have affected {pluralize(s.impact, 'alert')}</span>
        </div>
        <p className="mt-0.5 text-xs text-zinc-400">{s.description}</p>
        {s.rule && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="font-semibold text-zinc-500">IF</span>
            {s.rule.conditions.map((c, i) => (
              <code key={i} className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-zinc-300">
                {conditionText(c, serviceName)}
              </code>
            ))}
            <span className="font-semibold text-zinc-500">THEN</span>
            {s.rule.actions.map((a, i) => (
              <Badge key={i} wrap tone={ACTION_TONE[a.type]}>
                {actionText(a, serviceName)}
              </Badge>
            ))}
          </div>
        )}
        {s.grouping && (
          <div className="mt-1.5 text-[11px] text-zinc-500">
            {s.grouping.groupingMode && (
              <>
                Grouping: <span className="text-zinc-300">{GROUPING_LABELS[s.grouping.groupingMode]}</span>
                {s.grouping.groupingWindowMinutes ? `, ${s.grouping.groupingWindowMinutes} min window` : ''}
              </>
            )}
            {s.grouping.urgency && (
              <>
                Urgency: <span className="text-zinc-300">{s.grouping.urgency}</span>
                {s.grouping.supportHours ? ' with support hours' : ''}
              </>
            )}
          </div>
        )}
      </div>
      {canEdit && (
        <Button size="sm" variant="secondary" loading={apply.isPending} onClick={() => apply.mutate()}>
          Apply
        </Button>
      )}
    </li>
  );
}

function NoiseTable<T extends NoiseRow>({
  title,
  description,
  rows,
  extra,
}: {
  title: string;
  description: string;
  rows: T[];
  extra?: { label: string; render: (row: T) => string };
}) {
  return (
    <Card>
      <div className="border-b border-zinc-800/70 px-4 py-3">
        <h2 className="text-sm font-semibold text-zinc-100">{title}</h2>
        <p className="text-xs text-zinc-500">{description}</p>
      </div>
      {rows.length === 0 ? (
        <EmptyState compact icon={<Volume2 />} title="Nothing here" description="No alerts in this window." />
      ) : (
        <Table>
          <THead>
            <TH>Source</TH>
            <TH className="text-right">Alerts</TH>
            <TH className="text-right">Self-resolved</TH>
            <TH priority={3} className="text-right">After hours</TH>
            {extra && <TH>{extra.label}</TH>}
            <TH>Last</TH>
          </THead>
          <tbody>
            {rows.slice(0, 10).map((row) => (
              <TR key={row.key}>
                <TD className="max-w-72">
                  <div className="truncate text-zinc-200" title={row.label}>
                    {row.label}
                  </div>
                  <div className="truncate text-[11px] text-zinc-500">
                    {row.serviceName} · {row.source}
                  </div>
                </TD>
                <TD className="text-right tabular">{row.alerts}</TD>
                <TD className="text-right tabular">
                  <span className={row.alerts && row.autoResolved / row.alerts >= 0.5 ? 'text-amber-300' : 'text-zinc-400'}>
                    {row.alerts ? `${Math.round((row.autoResolved / row.alerts) * 100)}%` : '—'}
                  </span>
                </TD>
                <TD priority={3} className="text-right text-zinc-400 tabular">{row.afterHours}</TD>
                {extra && <TD className="text-xs text-zinc-400">{extra.render(row)}</TD>}
                <TD className="text-xs text-zinc-500">
                  <RelativeTime value={row.lastAt} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
