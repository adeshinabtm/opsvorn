import { clsx } from 'clsx';
import { useCallback, type ReactNode } from 'react';
import { NavLink, useSearchParams } from 'react-router';
import { Select } from '../../components/form';
import type { TimeseriesThreshold } from '../../components/timeseries';
import { Badge } from '../../components/ui';
import { formatCompact, formatDuration, formatNumber } from '../../lib/format';
import { formatDur } from '../apm/util';
import { topicPath, type ChainEntry, type DsmFilters, type DsmMonitor, type LagTrend, type LagView, type Latency } from './api';

// ------------------------------------------------------------------------------------------ systems

export const SYSTEM_LABELS: Record<string, string> = {
  kafka: 'Kafka',
  rabbitmq: 'RabbitMQ',
  sqs: 'Amazon SQS',
  sns: 'Amazon SNS',
  kinesis: 'Amazon Kinesis',
  eventbridge: 'Amazon EventBridge',
  pubsub: 'Google Pub/Sub',
  servicebus: 'Azure Service Bus',
  eventhubs: 'Azure Event Hubs',
  nats: 'NATS',
  redis: 'Redis Streams',
  pulsar: 'Apache Pulsar',
  activemq: 'ActiveMQ',
  jms: 'JMS',
  rocketmq: 'RocketMQ',
  ibmmq: 'IBM MQ',
  mqtt: 'MQTT',
};

/** Systems whose consumers commit offsets (lag in messages is exact); the others report queue depth. */
export const OFFSET_SYSTEMS = new Set(['kafka', 'eventhubs', 'pulsar', 'kinesis', 'redis']);

export const systemLabel = (system: string) => SYSTEM_LABELS[system] ?? system;

const SYSTEM_TONES: Record<string, 'violet' | 'orange' | 'amber' | 'sky' | 'emerald' | 'rose' | 'accent' | 'slate'> = {
  kafka: 'violet',
  rabbitmq: 'orange',
  sqs: 'amber',
  sns: 'amber',
  kinesis: 'amber',
  eventbridge: 'amber',
  pubsub: 'sky',
  servicebus: 'sky',
  eventhubs: 'sky',
  nats: 'emerald',
  redis: 'rose',
  pulsar: 'accent',
};

export const SYSTEM_COLORS: Record<string, string> = {
  kafka: '#a78bfa',
  rabbitmq: '#fb923c',
  sqs: '#fbbf24',
  sns: '#fbbf24',
  kinesis: '#fbbf24',
  eventbridge: '#fbbf24',
  pubsub: '#38bdf8',
  servicebus: '#38bdf8',
  eventhubs: '#38bdf8',
  nats: '#34d399',
  redis: '#fb7185',
  pulsar: '#818cf8',
};
export const systemColor = (system: string | undefined) => (system && SYSTEM_COLORS[system]) || '#a1a1aa';

export function SystemBadge({ system, className }: { system: string; className?: string }) {
  return (
    <Badge tone={SYSTEM_TONES[system] ?? 'slate'} className={clsx('shrink-0', className)} title={systemLabel(system)}>
      {systemLabel(system)}
    </Badge>
  );
}

// ------------------------------------------------------------------------------------------ format

/** Messages per second: "12.4 msg/s". */
export function formatRate(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v === 0) return '0 msg/s';
  if (v < 0.01) return '<0.01 msg/s';
  return `${v < 10 ? formatNumber(Math.round(v * 100) / 100) : formatCompact(v)} msg/s`;
}

/** A message rate; dotted when it was counted from broker offsets because nothing traced sends or reads it. */
export function RateValue({ rate, fromOffsets, what }: { rate: number | null | undefined; fromOffsets?: boolean; what: 'produced' | 'consumed' }) {
  if (!fromOffsets) return <span className="whitespace-nowrap">{formatRate(rate)}</span>;
  const title =
    what === 'produced'
      ? 'Counted from the broker offsets: no traced service produces to this queue'
      : 'Counted from the committed offsets of consumer groups that no traced service belongs to';
  return (
    <span className="cursor-help whitespace-nowrap underline decoration-zinc-600 decoration-dotted underline-offset-4" title={title}>
      {formatRate(rate)}
    </span>
  );
}

/** Lag in time: sub-second lags keep a decimal, longer ones read "4m 12s". */
export function formatLagSeconds(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s)) return '—';
  if (s < 1) return s <= 0 ? '0s' : '<1s';
  if (s < 10) return `${(Math.round(s * 10) / 10).toString()}s`;
  return formatDuration(s);
}

export function formatMessages(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v < 1000 ? formatNumber(Math.round(v)) : formatCompact(v);
}

/**
 * A monitor's threshold lines on a chart, with one short label (names can be long, and charts narrow): on
 * the warning line when there is one, as it is below the critical line and so shown whenever the chart
 * shows either (lines above the data are hidden), and labels between two close lines overlap.
 */
export function monitorThresholds(monitors: DsmMonitor[], format: (v: number) => string): TimeseriesThreshold[] {
  return monitors.flatMap((m) => {
    const critical = { value: m.critical, color: '#fb7185' };
    if (m.warning === null) return [{ ...critical, label: `critical ${format(m.critical)}` }];
    return [critical, { value: m.warning, color: '#fbbf24', label: `warning ${format(m.warning)} · critical ${format(m.critical)}` }];
  });
}

export const formatP = (l: Latency | null | undefined, p: 'p50' | 'p95' | 'p99' = 'p95') => formatDur(l?.[p] ?? null);

/** Lag thresholds for colours: under 30 s is healthy, over 5 min is critical. */
export const LAG_WARN_S = 30;
export const LAG_CRIT_S = 300;
/** Latency thresholds (p95) for colours. */
export const LAT_WARN_MS = 1000;
export const LAT_CRIT_MS = 10_000;

export type Tone = 'ok' | 'warn' | 'crit' | 'none';
export const TONE_COLORS: Record<Tone, string> = { ok: '#34d399', warn: '#fbbf24', crit: '#fb7185', none: '#52525b' };
export const TONE_TEXT: Record<Tone, string> = { ok: 'text-emerald-300', warn: 'text-amber-300', crit: 'text-rose-300', none: 'text-zinc-500' };

export function lagTone(seconds: number | null | undefined): Tone {
  if (seconds === null || seconds === undefined) return 'none';
  if (seconds >= LAG_CRIT_S) return 'crit';
  if (seconds >= LAG_WARN_S) return 'warn';
  return 'ok';
}

export function latencyTone(ms: number | null | undefined): Tone {
  if (ms === null || ms === undefined) return 'none';
  if (ms >= LAT_CRIT_MS) return 'crit';
  if (ms >= LAT_WARN_MS) return 'warn';
  return 'ok';
}

export function LagValue({ seconds, className }: { seconds: number | null | undefined; className?: string }) {
  return <span className={clsx('tabular', TONE_TEXT[lagTone(seconds)], className)}>{formatLagSeconds(seconds)}</span>;
}

const TREND: Record<LagTrend, { label: string; tone: 'emerald' | 'sky' | 'rose' | 'neutral' }> = {
  caught_up: { label: 'Caught up', tone: 'emerald' },
  draining: { label: 'Draining', tone: 'sky' },
  growing: { label: 'Growing', tone: 'rose' },
  steady: { label: 'Steady', tone: 'neutral' },
};

export function TrendBadge({ trend }: { trend: LagTrend | null | undefined }) {
  if (!trend) return <span className="text-zinc-600">—</span>;
  const t = TREND[trend];
  return <Badge tone={t.tone}>{t.label}</Badge>;
}

const BASIS_LABELS: Record<LagView['basis'], string> = {
  offsets: 'Committed offsets',
  lag_metric: 'Lag metric',
  depth: 'Queue depth',
};
export const basisLabel = (b: LagView['basis']) => BASIS_LABELS[b] ?? b;

/** "Drains in 3m" / "Not draining": time-to-drain from the consume rate over the produce rate. */
export function drainLabel(lag: LagView | null | undefined): string {
  if (!lag) return '—';
  if (lag.lag <= 0) return 'Caught up';
  if (lag.drainSeconds === null) return lag.trend === 'growing' ? 'Not draining' : '—';
  return `~${formatDuration(lag.drainSeconds)}`;
}

// ------------------------------------------------------------------------------------------ links

const RANGE_KEYS = ['t', 'from', 'to', 'env'] as const;

export const queuePath = (system: string, topic: string) => `/data-streams/queues/${encodeURIComponent(system)}/${topicPath(topic)}`;
export const pathwayPath = (hash: string) => `/data-streams/pathways/${hash}`;
export const serviceViewPath = (service: string) => `/data-streams?service=${encodeURIComponent(service)}`;

/** Builds links that keep the page's time range and environment. */
export function useDsmLink() {
  const [params] = useSearchParams();
  return useCallback(
    (path: string, extra: Record<string, string | number | null | undefined> = {}) => {
      const [base, query = ''] = path.split('?');
      const next = new URLSearchParams(query);
      for (const k of RANGE_KEYS) {
        const v = params.get(k);
        if (v && !next.has(k)) next.set(k, v);
      }
      for (const [k, v] of Object.entries(extra)) {
        if (v === null || v === undefined || v === '') next.delete(k);
        else next.set(k, String(v));
      }
      const qs = next.toString();
      return qs ? `${base}?${qs}` : base!;
    },
    [params],
  );
}

// ------------------------------------------------------------------------------------------ chain

/** Services and queues of a pathway chain in order: checkout → orders → payments. */
export function chainParts(chain: ChainEntry[]): Array<{ kind: 'service' | 'queue'; label: string; system?: string }> {
  const parts: Array<{ kind: 'service' | 'queue'; label: string; system?: string }> = [];
  const push = (p: { kind: 'service' | 'queue'; label: string; system?: string }) => {
    const last = parts[parts.length - 1];
    if (p.label && !(last && last.kind === p.kind && last.label === p.label)) parts.push(p);
  };
  chain.forEach((c, i) => {
    if (c.direction === 'in') {
      const prev = chain[i - 1];
      if (!prev || prev.direction !== 'out' || prev.destination !== c.destination) push({ kind: 'queue', label: c.destination, system: c.system });
      push({ kind: 'service', label: c.service });
    } else {
      push({ kind: 'service', label: c.service });
      push({ kind: 'queue', label: c.destination, system: c.system });
    }
  });
  return parts;
}

export const chainName = (chain: ChainEntry[]) =>
  chainParts(chain)
    .map((p) => p.label)
    .join(' → ');

export function ChainLabel({ chain, className, max = 8 }: { chain: ChainEntry[]; className?: string; max?: number }) {
  const parts = chainParts(chain);
  const shown = parts.length > max ? [...parts.slice(0, 2), null, ...parts.slice(parts.length - (max - 3))] : parts;
  return (
    <span className={clsx('inline-flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5', className)} title={parts.map((p) => p.label).join(' → ')}>
      {shown.map((p, i) => (
        <span key={i} className="inline-flex items-center gap-1">
          {i > 0 && <span className="text-zinc-600">→</span>}
          {p === null ? (
            <span className="text-zinc-500">…</span>
          ) : p.kind === 'queue' ? (
            <span className="inline-flex items-center gap-1 rounded border border-zinc-700/70 bg-zinc-800/60 px-1.5 py-px font-mono text-[11px] text-zinc-300">
              <span className="size-1.5 rounded-full" style={{ background: systemColor(p.system) }} />
              {p.label}
            </span>
          ) : (
            <span className="text-zinc-100">{p.label}</span>
          )}
        </span>
      ))}
    </span>
  );
}

// ------------------------------------------------------------------------------------------ nav + filters

const NAV = [
  { to: '/data-streams', label: 'Map', end: true },
  { to: '/data-streams/pathways', label: 'Pathways', end: false },
  { to: '/data-streams/queues', label: 'Queues', end: false },
  { to: '/data-streams/monitors', label: 'Monitors', end: false },
  { to: '/data-streams/setup', label: 'Setup', end: false },
];

/** Sub-navigation shared by the Data Streams pages (keeps the time range and environment). */
export function DsmNav() {
  const link = useDsmLink();
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Data streams">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={link(n.to)}
          end={n.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px shrink-0 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          {n.label}
        </NavLink>
      ))}
    </nav>
  );
}

export function FilterSelect({
  value,
  onChange,
  options,
  all,
  label,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  options: Array<{ value: string; label: string }>;
  all: string;
  label: string;
  className?: string;
}) {
  const list = value && !options.some((o) => o.value === value) ? [...options, { value, label: value }] : options;
  return (
    <Select inputSize="sm" className={clsx('w-40', className)} value={value} onChange={(e) => onChange(e.target.value)} options={[{ value: '', label: all }, ...list]} aria-label={label} />
  );
}

/** Environment, messaging system and (optionally) service pickers fed by /data-streams/filters. */
export function DsmFiltersBar({
  filters,
  env,
  setEnv,
  system,
  setSystem,
  service,
  setService,
}: {
  filters: DsmFilters | undefined;
  env: string;
  setEnv: (v: string) => void;
  system?: string;
  setSystem?: (v: string) => void;
  service?: string;
  setService?: (v: string) => void;
}) {
  return (
    <>
      <FilterSelect label="Environment" all="All environments" value={env} onChange={setEnv} options={(filters?.envs ?? []).map((e) => ({ value: e, label: `env:${e}` }))} />
      {setSystem && (
        <FilterSelect label="System" all="All systems" value={system ?? ''} onChange={setSystem} options={(filters?.systems ?? []).map((s) => ({ value: s, label: systemLabel(s) }))} />
      )}
      {setService && (
        <FilterSelect label="Service" all="All services" value={service ?? ''} onChange={setService} options={(filters?.services ?? []).map((s) => ({ value: s, label: s }))} />
      )}
    </>
  );
}

/** A compact grid of label/value cells used on detail pages and side panels. */
export function StatGrid({ items, cols = 3 }: { items: Array<[string, ReactNode, string?]>; cols?: number }) {
  return (
    <div className="grid gap-px overflow-hidden rounded-md border border-zinc-800 bg-zinc-800" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {items.map(([label, value, cls]) => (
        <div key={label} className="bg-zinc-950/80 px-2.5 py-2">
          <div className="text-[10px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
          <div className={clsx('tabular mt-0.5 truncate text-sm font-medium text-zinc-100', cls)}>{value}</div>
        </div>
      ))}
    </div>
  );
}
