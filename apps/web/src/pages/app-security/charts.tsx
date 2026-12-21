import { Area, Bar, CartesianGrid, ComposedChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { AXIS_PROPS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { formatDateTime, formatNumber } from '../../lib/format';
import type { AppsecOverview, AttackRule, AttackStats } from './api';
import { RULE_COLOR, RULE_LABEL } from './util';

const dayTick = (v: string) => new Date(`${v}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/** Open findings over 30 days with the daily opened / fixed counts. */
export function FindingsTrendChart({ trend, height = 220 }: { trend: AppsecOverview['trend']; height?: number }) {
  return (
    <div style={{ height }} className="min-w-0 [&_.recharts-surface:focus:not(:focus-visible)]:outline-none">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <ComposedChart data={trend} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id="appsec-open" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#818cf8" stopOpacity={0.35} />
              <stop offset="100%" stopColor="#818cf8" stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis {...AXIS_PROPS} dataKey="day" tickFormatter={dayTick} minTickGap={28} />
          <YAxis {...AXIS_PROPS} yAxisId="open" width={40} allowDecimals={false} />
          <YAxis {...AXIS_PROPS} yAxisId="daily" orientation="right" width={32} allowDecimals={false} />
          <Tooltip
            isAnimationActive={false}
            cursor={{ fill: '#27272a', fillOpacity: 0.4 }}
            content={(p) => <ChartTooltip props={p} title={(label) => dayTick(String(label))} format={(v) => formatNumber(v)} />}
          />
          <Bar yAxisId="daily" dataKey="opened" name="Opened" fill="#fb7185" fillOpacity={0.55} barSize={6} isAnimationActive={false} />
          <Bar yAxisId="daily" dataKey="fixed" name="Fixed" fill="#34d399" fillOpacity={0.55} barSize={6} isAnimationActive={false} />
          <Area yAxisId="open" dataKey="open" name="Open" type="monotone" stroke="#818cf8" strokeWidth={1.75} fill="url(#appsec-open)" isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Attack events per bucket stacked by rule. */
export function AttackChart({ stats, height = 220 }: { stats: AttackStats; height?: number }) {
  const rules = stats.byRule.map((r) => r.rule);
  const data = stats.series.map((p) => ({ t: new Date(p.ts).getTime(), ...p.byRule }));
  const long = stats.bucketMs >= 3_600_000 * 3;
  const tick = (v: number) =>
    long ? new Date(v).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : new Date(v).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return (
    <div style={{ height }} className="min-w-0 [&_.recharts-surface:focus:not(:focus-visible)]:outline-none">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis {...AXIS_PROPS} dataKey="t" tickFormatter={tick} minTickGap={36} />
          <YAxis {...AXIS_PROPS} width={40} allowDecimals={false} />
          <Tooltip
            isAnimationActive={false}
            cursor={{ fill: '#27272a', fillOpacity: 0.4 }}
            content={(p) => <ChartTooltip props={p} title={(label) => formatDateTime(Number(label), { second: undefined })} format={(v) => formatNumber(v)} />}
          />
          {rules.map((r: AttackRule) => (
            <Bar key={r} dataKey={r} name={RULE_LABEL[r] ?? r} stackId="rules" fill={RULE_COLOR[r] ?? '#71717a'} isAnimationActive={false} maxBarSize={18} />
          ))}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Events per bucket for a single signal. */
export function SignalTimeline({ timeline, height = 140 }: { timeline: Array<{ ts: string; count: number }>; height?: number }) {
  const data = timeline.map((p) => ({ t: new Date(p.ts).getTime(), count: p.count }));
  return (
    <div style={{ height }} className="min-w-0 [&_.recharts-surface:focus:not(:focus-visible)]:outline-none">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis {...AXIS_PROPS} dataKey="t" tickFormatter={(v: number) => new Date(v).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} minTickGap={36} />
          <YAxis {...AXIS_PROPS} width={36} allowDecimals={false} />
          <Tooltip
            isAnimationActive={false}
            cursor={{ fill: '#27272a', fillOpacity: 0.4 }}
            content={(p) => <ChartTooltip props={p} title={(label) => formatDateTime(Number(label), { second: undefined })} format={(v) => formatNumber(v)} />}
          />
          <Bar dataKey="count" name="Events" fill="#f43f5e" fillOpacity={0.75} isAnimationActive={false} maxBarSize={16} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}
