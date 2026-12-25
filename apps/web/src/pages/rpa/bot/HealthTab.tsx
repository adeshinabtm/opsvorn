import { clsx } from 'clsx';
import { CalendarCheck, Clock, Gauge, HeartPulse, Sparkles, Timer, TriangleAlert, Turtle } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Scatter, ScatterChart, Tooltip, XAxis, YAxis, ZAxis } from 'recharts';
import type { RpaBot, RpaHealth } from '@shared/rpa';
import { AXIS_PROPS, BAR_CURSOR, ChartTooltip, GRID_PROPS } from '../../../components/charts';
import { QueryState, SectionCard, Stat } from '../../../components/data';
import { SegmentedControl } from '../../../components/form';
import { Badge, Button } from '../../../components/ui';
import { formatDateTime, formatNumber, relativeTime, pluralize } from '../../../lib/format';
import { useRpaHealth } from '../api';
import { formatRate, formatRunMs } from '../parts';

const RANGES = [
  { value: '7', label: '7 days' },
  { value: '14', label: '14 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
];

const dayLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const rateTone = (rate: number | null) => (rate === null ? 'neutral' : rate >= 0.98 ? 'emerald' : rate >= 0.9 ? 'amber' : 'rose');

/** Reliability of one bot: outcomes, durations, failing and self-healing steps, and its SLA. */
export function HealthTab({ bot, onShowStep, onOpenSettings }: { bot: RpaBot; onShowStep: (stepId: string) => void; onOpenSettings: () => void }) {
  const [days, setDays] = useState('14');
  const health = useRpaHealth(bot.id, Number(days));
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-zinc-400">Finished runs of every version. Debug runs of the draft are left out.</p>
        <SegmentedControl size="sm" value={days} onChange={setDays} options={RANGES} />
      </div>
      <QueryState query={health}>{(h) => <HealthBody bot={bot} health={h} onShowStep={onShowStep} onOpenSettings={onOpenSettings} />}</QueryState>
    </div>
  );
}

function HealthBody({ bot, health: h, onShowStep, onOpenSettings }: { bot: RpaBot; health: RpaHealth; onShowStep: (stepId: string) => void; onOpenSettings: () => void }) {
  const savedHours = bot.settings.manualMinutes > 0 ? (h.succeeded * bot.settings.manualMinutes) / 60 : null;
  const showStep = (id: string) => onShowStep(id.split('/').pop() ?? id);
  return (
    <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Runs" value={formatNumber(h.runs)} sub={h.runs ? `${h.succeeded} succeeded, ${h.failed} failed` : 'None finished yet'} icon={<HeartPulse />} />
        <Stat label="Success rate" value={formatRate(h.successRate)} tone={rateTone(h.successRate)} sub={`Last ${pluralize(h.days, 'day')}`} icon={<Gauge />} />
        <Stat label="Median duration" value={formatRunMs(h.p50Ms)} sub="Successful runs" icon={<Clock />} />
        <Stat label="95th percentile" value={formatRunMs(h.p95Ms)} sub="Successful runs" icon={<Timer />} />
        {h.sla ? (
          <Stat label="SLA met" value={formatRate(h.sla.compliance)} tone={rateTone(h.sla.compliance)} sub={`${h.sla.met} met, ${h.sla.missed} missed`} icon={<CalendarCheck />} />
        ) : (
          <Stat
            label="Time saved"
            value={savedHours === null ? '—' : `${savedHours >= 10 ? Math.round(savedHours) : savedHours.toFixed(1)} h`}
            sub={savedHours === null ? 'Set manual minutes in settings' : `${bot.settings.manualMinutes} min of manual work per run`}
            icon={<Sparkles />}
          />
        )}
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <SectionCard title="Runs per day" icon={<HeartPulse />}>
          <DailyChart daily={h.daily} />
        </SectionCard>
        <SectionCard title="Run duration" description={h.p95Ms !== null ? `Dashed line: 95th percentile, ${formatRunMs(h.p95Ms)}` : undefined} icon={<Timer />}>
          <DurationChart health={h} />
        </SectionCard>
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <SectionCard title="Where it fails" description="Steps that ended failed runs, most frequent first." icon={<TriangleAlert />}>
          {h.failuresByStep.length === 0 ? (
            <p className="text-sm text-zinc-500">{h.failed ? 'The failures did not stop at a step.' : 'No failed runs in this period.'}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-zinc-800/80">
              {h.failuresByStep.map((f) => (
                <li key={f.stepId} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
                  <span className="tabular mt-0.5 min-w-8 rounded-md bg-rose-500/10 px-1.5 py-0.5 text-center text-xs font-semibold text-rose-300 ring-1 ring-rose-500/20">{f.count}</span>
                  <div className="min-w-0 flex-1">
                    <button type="button" className="cursor-pointer text-left text-sm font-medium text-zinc-100 hover:text-accent-200" onClick={() => showStep(f.stepId)}>
                      {f.label}
                    </button>
                    {f.lastError && <p className="mt-0.5 line-clamp-2 text-xs text-rose-200/80">{f.lastError}</p>}
                  </div>
                  <span className="shrink-0 text-xs text-zinc-500" title={formatDateTime(f.lastAt)}>
                    {relativeTime(f.lastAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
        <SectionCard
          title="Self-healed targets"
          description="The first way of finding the element failed and a fallback found it. Update these targets before the fallbacks stop working too."
          icon={<Sparkles />}
        >
          {h.fragileSteps.length === 0 ? (
            <p className="text-sm text-zinc-500">{bot.kind === 'api' ? 'This bot calls APIs only, so there are no page elements to find.' : 'Every element was found by its first strategy.'}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-zinc-800/80">
              {h.fragileSteps.map((f) => (
                <li key={f.stepId} className="flex flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0">
                  <div className="flex items-center gap-3">
                    <button type="button" className="min-w-0 flex-1 cursor-pointer truncate text-left text-sm font-medium text-zinc-100 hover:text-accent-200" onClick={() => showStep(f.stepId)}>
                      {f.label}
                    </button>
                    <Badge tone="violet">
                      healed {f.healed} of {f.total}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {Object.entries(f.strategies)
                      .sort((a, b) => b[1] - a[1])
                      .map(([k, n]) => (
                        <span key={k} className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
                          {k} ×{n}
                        </span>
                      ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <SectionCard title="Slowest steps" description="Median time of successful steps." icon={<Turtle />}>
          {h.slowSteps.length === 0 ? (
            <p className="text-sm text-zinc-500">No step timings in this period.</p>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {h.slowSteps.map((s) => {
                const max = h.slowSteps[0]!.p50Ms || 1;
                return (
                  <li key={s.stepId} className="grid grid-cols-[minmax(0,12rem)_1fr_4.5rem] items-center gap-3">
                    <button type="button" className="cursor-pointer truncate text-left text-[13px] text-zinc-200 hover:text-accent-200" title={s.label} onClick={() => showStep(s.stepId)}>
                      {s.label}
                    </button>
                    <div className="h-2 overflow-hidden rounded-full bg-zinc-800/80">
                      <div className="h-full rounded-full bg-accent-400/70" style={{ width: `${Math.max(3, (s.p50Ms / max) * 100)}%` }} />
                    </div>
                    <span className="tabular text-right text-xs text-zinc-300">{formatRunMs(s.p50Ms)}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </SectionCard>
        <SectionCard title="Service level" description={h.sla?.description} icon={<CalendarCheck />}>
          {h.sla ? (
            h.sla.periods.length ? (
              <div className="flex flex-wrap gap-1.5">
                {h.sla.periods.map((p, i) => (
                  <div
                    key={i}
                    title={p.detail}
                    className={clsx(
                      'flex min-w-20 flex-col rounded-lg px-2.5 py-1.5 ring-1',
                      p.met === true && 'bg-emerald-500/10 ring-emerald-500/25',
                      p.met === false && 'bg-rose-500/10 ring-rose-500/30',
                      p.met === null && 'bg-zinc-800/50 ring-zinc-700/60',
                    )}
                  >
                    <span className="text-[11px] text-zinc-400">{p.label}</span>
                    <span className={clsx('text-xs font-medium', p.met === true ? 'text-emerald-300' : p.met === false ? 'text-rose-300' : 'text-zinc-400')}>
                      {p.met === true ? 'Met' : p.met === false ? 'Missed' : 'Pending'}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-zinc-500">No periods to judge yet.</p>
            )
          ) : (
            <div className="flex flex-col items-start gap-3">
              <p className="text-sm text-zinc-400">Set a deadline (for example, every weekday by 09:00) or a maximum duration, and Opsvorn tracks whether each period met it and can page when it is missed.</p>
              <Button size="sm" variant="secondary" onClick={onOpenSettings}>
                Set an SLA
              </Button>
            </div>
          )}
        </SectionCard>
      </div>
    </>
  );
}

function DailyChart({ daily }: { daily: RpaHealth['daily'] }) {
  const data = daily.map((d) => ({ ...d, label: dayLabel(d.day) }));
  const empty = data.every((d) => !d.succeeded && !d.failed && !d.other);
  return (
    <div className="relative h-56">
      {empty && <div className="absolute inset-0 z-10 flex items-center justify-center text-xs text-zinc-500">No finished runs in this period</div>}
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 4, right: 8, left: -18, bottom: 0 }} barCategoryGap="22%">
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="label" {...AXIS_PROPS} interval="preserveStartEnd" minTickGap={20} />
          <YAxis {...AXIS_PROPS} width={40} allowDecimals={false} />
          <Tooltip cursor={BAR_CURSOR} content={(p) => <ChartTooltip props={p} title={(_l, payload) => dayLabel((payload as { day: string }).day)} />} />
          <Bar dataKey="succeeded" name="Succeeded" stackId="r" fill="#34d399" fillOpacity={0.8} isAnimationActive={false} />
          <Bar dataKey="failed" name="Failed or timed out" stackId="r" fill="#fb7185" fillOpacity={0.9} isAnimationActive={false} />
          <Bar dataKey="other" name="Cancelled" stackId="r" fill="#71717a" fillOpacity={0.7} radius={[2, 2, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

type Point = { t: number; s: number; id: string; number: number; status: string; durationMs: number };

function DurationChart({ health: h }: { health: RpaHealth }) {
  const navigate = useNavigate();
  const points: Point[] = h.durations.map((d) => ({ t: new Date(d.at).getTime(), s: d.durationMs / 1000, id: d.id, number: d.number, status: d.status, durationMs: d.durationMs }));
  const ok = points.filter((p) => p.status === 'succeeded');
  const bad = points.filter((p) => p.status !== 'succeeded');
  const open = (d: unknown) => {
    const id = (d as { payload?: Point } | undefined)?.payload?.id;
    if (id) navigate(`/rpa/runs/${id}`);
  };
  const tick = (v: number) => new Date(v).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return (
    <div className="relative h-56">
      {!points.length && <div className="absolute inset-0 z-10 flex items-center justify-center text-xs text-zinc-500">No finished runs in this period</div>}
      <ResponsiveContainer width="100%" height="100%">
        <ScatterChart margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis type="number" dataKey="t" domain={['dataMin', 'dataMax']} tickFormatter={tick} {...AXIS_PROPS} minTickGap={24} scale="time" />
          <YAxis type="number" dataKey="s" {...AXIS_PROPS} width={52} tickFormatter={(v: number) => formatRunMs(v * 1000)} />
          <ZAxis range={[28, 28]} />
          {h.p95Ms !== null && <ReferenceLine y={h.p95Ms / 1000} stroke="var(--color-zinc-400)" strokeDasharray="4 4" strokeOpacity={0.6} />}
          <Tooltip
            cursor={{ stroke: 'var(--color-zinc-600)' }}
            content={(p) => {
              const d = p.payload?.[0]?.payload as Point | undefined;
              if (!p.active || !d) return null;
              return (
                <div className="rounded-lg border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 text-xs shadow-2xl shadow-black/60">
                  <div className="font-medium text-zinc-200">Run #{d.number}</div>
                  <div className="mt-0.5 text-zinc-400">
                    {d.status.replace('_', ' ')} in <span className="tabular text-zinc-100">{formatRunMs(d.durationMs)}</span>
                  </div>
                  <div className="mt-0.5 text-zinc-500">{formatDateTime(new Date(d.t).toISOString(), { second: undefined })}</div>
                </div>
              );
            }}
          />
          <Scatter name="Succeeded" data={ok} fill="#34d399" fillOpacity={0.75} isAnimationActive={false} onClick={open} className="cursor-pointer" />
          <Scatter name="Failed" data={bad} fill="#fb7185" fillOpacity={0.9} isAnimationActive={false} onClick={open} className="cursor-pointer" />
        </ScatterChart>
      </ResponsiveContainer>
    </div>
  );
}
