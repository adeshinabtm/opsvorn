import { clsx } from 'clsx';
import { BellRing, Clock, Download, Moon, Scale, Siren, Timer, Users } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { AXIS_PROPS, BAR_CURSOR, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, QueryState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { MultiSelect, SegmentedControl } from '../../components/form';
import { Avatar, Badge } from '../../components/ui';
import { useUser } from '../../lib/auth';
import { browserTimezone, formatDuration } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { oc, useBurden, useOcSchedules, type BurdenQuery, type BurdenReport } from './api';
import { formatHours } from './common';

const RANGES = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
];

const SPLIT = [
  { key: 'business', label: 'Business hours', color: 'bg-sky-400/70' },
  { key: 'evenings', label: 'Evenings and nights', color: 'bg-violet-400/80' },
  { key: 'weekend', label: 'Weekends', color: 'bg-amber-400/80' },
  { key: 'holiday', label: 'Holidays', color: 'bg-rose-400/80' },
] as const;

const shortDay = (iso: string) => {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) });
};

function fairnessTone(f: number | null): 'emerald' | 'amber' | 'rose' | 'neutral' {
  if (f === null) return 'neutral';
  return f >= 0.9 ? 'emerald' : f >= 0.75 ? 'amber' : 'rose';
}

const pct = (f: number | null) => (f === null ? '—' : `${Math.round(f * 100)}%`);

/** Business / evenings / weekend / holiday share of someone's hours, as one bar. */
function SplitBar({ row }: { row: { hours: number; business: number; offHours: number; weekend: number; holiday: number } }) {
  if (!row.hours) return <div className="h-2 w-full rounded-full bg-zinc-800/70" />;
  const evenings = Math.max(0, row.offHours - row.weekend - row.holiday);
  const parts = { business: row.business, evenings, weekend: row.weekend, holiday: row.holiday };
  return (
    <div
      className="flex h-2 w-full overflow-hidden rounded-full bg-zinc-800/70"
      title={SPLIT.map((s) => `${s.label}: ${formatHours(parts[s.key])}`).join('\n')}
    >
      {SPLIT.map((s) => (parts[s.key] > 0 ? <div key={s.key} className={s.color} style={{ width: `${(parts[s.key] / row.hours) * 100}%` }} /> : null))}
    </div>
  );
}

function PagesChart({ report, tz }: { report: BurdenReport; tz: string }) {
  const data = useMemo(() => {
    const byDate = new Map(report.byDay.map((d) => [d.date, d]));
    const out: Array<{ date: string; day: number; night: number }> = [];
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    const seen = new Set<string>();
    for (let t = Date.parse(report.from); t < Date.parse(report.to) + 86_400_000; t += 3_600_000 * 6) {
      const date = fmt.format(new Date(t));
      if (seen.has(date) || t > Date.parse(report.to)) continue;
      seen.add(date);
      const d = byDate.get(date);
      out.push({ date, day: (d?.pages ?? 0) - (d?.nightPages ?? 0), night: d?.nightPages ?? 0 });
    }
    return out;
  }, [report, tz]);
  if (!report.totals.pages)
    return <div className="flex h-44 items-center justify-center rounded-md border border-dashed border-zinc-800 text-xs text-zinc-500">No pages in this period</div>;
  return (
    <div className="h-44">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} barCategoryGap="22%" margin={{ top: 4, right: 4, left: -20, bottom: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis
            dataKey="date"
            {...AXIS_PROPS}
            interval="preserveStartEnd"
            minTickGap={24}
            tickFormatter={(v: string) => new Date(`${v}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
          />
          <YAxis {...AXIS_PROPS} width={36} allowDecimals={false} />
          <Tooltip
            cursor={BAR_CURSOR}
            content={(p) => (
              <ChartTooltip
                props={p}
                format={(v) => String(v)}
                title={(l) => new Date(`${String(l)}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}
              />
            )}
          />
          <Bar dataKey="day" name="Daytime pages" stackId="p" fill="#818cf8" fillOpacity={0.8} isAnimationActive={false} />
          <Bar dataKey="night" name="Night pages (22:00–07:00)" stackId="p" fill="#a78bfa" radius={[2, 2, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function PeopleTable({ report }: { report: BurdenReport }) {
  const max = Math.max(1, ...report.users.map((u) => u.share));
  return (
    <Table>
      <THead>
        <TH>Person</TH>
        <TH className="text-right">On call</TH>
        <TH className="w-48">When</TH>
        <TH className="text-right">Pages</TH>
        <TH className="text-right">At night</TH>
        <TH className="text-right">Time to ack</TH>
        <TH className="text-right">Burden</TH>
        <TH className="w-40">Share</TH>
      </THead>
      <tbody>
        {report.users.map((u) => (
          <TR key={u.userId}>
            <TD>
              <span className="flex items-center gap-2">
                <Avatar name={u.name} size="xs" />
                <span className="min-w-0">
                  <span className="block truncate text-zinc-100">{u.name}</span>
                  <span className="block truncate text-[11px] text-zinc-500">{u.timezone}</span>
                </span>
              </span>
            </TD>
            <TD className="text-right text-zinc-300 tabular-nums">
              {formatHours(u.hours)}
              <span className="block text-[11px] text-zinc-500">{u.shifts} shift{u.shifts === 1 ? '' : 's'}</span>
            </TD>
            <TD>
              <SplitBar row={u} />
              <span className="mt-1 block text-[11px] text-zinc-500 tabular-nums">{u.hours ? `${Math.round((u.offHours / u.hours) * 100)}% outside business hours` : 'not on call'}</span>
            </TD>
            <TD className="text-right text-zinc-300 tabular-nums">{u.pages}</TD>
            <TD className={clsx('text-right tabular-nums', u.nightPages ? 'text-violet-300' : 'text-zinc-500')}>{u.nightPages}</TD>
            <TD className="text-right text-zinc-400 tabular-nums">{formatDuration(u.mttaSeconds)}</TD>
            <TD className="text-right font-medium text-zinc-100 tabular-nums">{u.score}</TD>
            <TD>
              <div className="flex items-center gap-2">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                  <div className="h-full rounded-full bg-accent-400" style={{ width: `${(u.share / max) * 100}%` }} />
                </div>
                <span className="w-11 text-right text-xs text-zinc-400 tabular-nums">{u.share}%</span>
              </div>
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function SchedulesTable({ report }: { report: BurdenReport }) {
  return (
    <Table>
      <THead>
        <TH>Schedule</TH>
        <TH className="text-right">People</TH>
        <TH className="text-right">Covered</TH>
        <TH className="text-right">Outside business hours</TH>
        <TH className="text-right">Pages</TH>
        <TH className="text-right">Uncovered</TH>
        <TH className="text-right">Fairness</TH>
      </THead>
      <tbody>
        {report.schedules.map((s) => (
          <TR key={s.id}>
            <TD>
              <Link to={`/schedules/${s.id}`} className="text-zinc-100 hover:underline">
                {s.name}
              </Link>
              <span className="block text-[11px] text-zinc-500">{s.timezone}</span>
            </TD>
            <TD className="text-right text-zinc-400 tabular-nums">{s.participants}</TD>
            <TD className="text-right text-zinc-300 tabular-nums">{formatHours(s.hours)}</TD>
            <TD className="text-right text-zinc-400 tabular-nums">{formatHours(s.offHours)}</TD>
            <TD className="text-right text-zinc-300 tabular-nums">
              {s.pages}
              {s.nightPages > 0 && <span className="ml-1 text-[11px] text-violet-300">({s.nightPages} night)</span>}
            </TD>
            <TD className={clsx('text-right tabular-nums', s.gapHours ? 'text-rose-300' : 'text-zinc-500')}>{s.gapHours ? formatHours(s.gapHours) : '—'}</TD>
            <TD className="text-right">
              <Badge tone={fairnessTone(s.fairness)} title={`Hours only: ${pct(s.fairnessHours)}`}>
                {pct(s.fairness)}
              </Badge>
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

export default function ReportsPage() {
  useDocumentTitle('On-call reports');
  const [range, setRange] = useState('30');
  const [scheduleIds, setScheduleIds] = useState<string[]>([]);
  const schedules = useOcSchedules();
  const tz = useUser().timezone || browserTimezone();
  const query = useMemo<BurdenQuery>(() => {
    const to = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000);
    const from = new Date(to.getTime() - Number(range) * 86_400_000);
    return { from: from.toISOString(), to: to.toISOString(), tz, ...(scheduleIds.length ? { scheduleIds: scheduleIds.join(',') } : {}) };
  }, [range, scheduleIds, tz]);
  const q = useBurden(query);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl options={RANGES} value={range} onChange={setRange} size="sm" />
        <div className="w-72">
          <MultiSelect
            value={scheduleIds}
            onChange={setScheduleIds}
            placeholder="All schedules"
            options={(schedules.data ?? []).map((s) => ({ value: s.id, label: s.name, hint: s.timezone }))}
          />
        </div>
        <a
          href={oc.burdenCsvUrl(query)}
          download
          className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-md border border-zinc-700/80 bg-zinc-800/60 px-3 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
        >
          <Download className="size-3.5" />
          Export CSV
        </a>
      </div>
      <QueryState query={q}>
        {(r) => (
          <>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              <Stat label="On-call hours" value={formatHours(r.totals.hours)} sub={`${shortDay(r.from)} – ${shortDay(r.to)}`} icon={<Clock />} />
              <Stat
                label="Off hours"
                value={r.totals.hours ? `${Math.round((r.totals.offHours / r.totals.hours) * 100)}%` : '—'}
                sub={`${formatHours(r.totals.offHours)} of ${formatHours(r.totals.hours)}`}
                icon={<Moon />}
              />
              <Stat label="Pages" value={r.totals.pages} icon={<BellRing />} />
              <Stat label="Night pages" value={r.totals.nightPages} sub="22:00–07:00 their time" icon={<Siren />} tone={r.totals.nightPages ? 'amber' : 'neutral'} />
              <Stat label="Mean time to ack" value={formatDuration(r.totals.mttaSeconds)} icon={<Timer />} />
              <Stat
                label="Fairness"
                value={pct(r.fairness)}
                sub={r.fairness === null ? 'no rotation' : r.fairness >= 0.9 ? 'evenly shared' : r.fairness >= 0.75 ? 'somewhat uneven' : 'uneven: rebalance'}
                icon={<Scale />}
                tone={fairnessTone(r.fairness) === 'neutral' ? 'neutral' : fairnessTone(r.fairness)}
              />
            </div>
            <SectionCard title="Pages per day" icon={<BellRing />} description={`Days in ${tz}`}>
              <PagesChart report={r} tz={tz} />
            </SectionCard>
            <SectionCard
              title="Who carried it"
              icon={<Users />}
              bodyClassName="p-0"
              description={`Burden = hours outside business hours ×${r.weights.offHour} + weekend and holiday hours ×${r.weights.weekendHour} + pages ×${r.weights.page} + night pages ×${r.weights.nightPage}`}
              actions={
                <span className="hidden items-center gap-3 text-[11px] text-zinc-500 lg:flex">
                  {SPLIT.map((s) => (
                    <span key={s.key} className="flex items-center gap-1">
                      <span className={clsx('size-2 rounded-sm', s.color)} />
                      {s.label}
                    </span>
                  ))}
                </span>
              }
            >
              {r.users.length ? <PeopleTable report={r} /> : <EmptyState compact icon={<Users />} title="Nobody was on call" description="No shifts or pages in this period." />}
            </SectionCard>
            <SectionCard
              title="By schedule"
              icon={<Scale />}
              bodyClassName="p-0"
              description="Fairness is Jain’s index over everyone in the rotation: 100% means the burden was shared evenly."
            >
              {r.schedules.length ? <SchedulesTable report={r} /> : <EmptyState compact icon={<Scale />} title="No schedules" />}
            </SectionCard>
          </>
        )}
      </QueryState>
    </div>
  );
}
