import type { IntakeSource } from '@shared/intake';
import { INTAKE_SOURCE_LABELS, INTAKE_SOURCES } from '@shared/intake';
import type { TelemetrySignal } from '@shared/telemetry';
import { clsx } from 'clsx';
import { Activity, ChartLine, Cloud, CloudCog, CloudLightning, CloudSun, Cpu, Database, Diamond, Dog, Droplets, Flame, FlameKindling, Gauge, Hexagon, PenLine, Radar, ScrollText, Search, Server, Telescope, Triangle, Waypoints } from 'lucide-react';
import type { ReactNode } from 'react';
import { CHART_COLORS } from '../../components/charts';
import { Badge, type BadgeTone } from '../../components/ui';
import { inkColor } from '../../lib/colors';
import { relativeTime } from '../../lib/format';
import { GitBranch } from 'lucide-react';

export const SIGNAL_META: Record<
  TelemetrySignal,
  {
    label: string;
    tone: BadgeTone;
    color: string;
    icon: ReactNode;
    unit: string;
  }
> = {
  metrics: {
    label: 'Metrics',
    tone: 'sky',
    color: '#38bdf8',
    icon: <ChartLine />,
    unit: 'points',
  },
  logs: {
    label: 'Logs',
    tone: 'emerald',
    color: '#34d399',
    icon: <ScrollText />,
    unit: 'events',
  },
  spans: {
    label: 'Traces',
    tone: 'violet',
    color: '#a78bfa',
    icon: <Waypoints />,
    unit: 'spans',
  },
  profiles: {
    label: 'Profiles',
    tone: 'orange',
    color: '#fb923c',
    icon: <FlameKindling />,
    unit: 'profiles',
  },
};

export function sourceColor(source: IntakeSource): string {
  return CHART_COLORS[Math.max(0, INTAKE_SOURCES.indexOf(source)) % CHART_COLORS.length]!;
}

export const SOURCE_ICONS: Record<IntakeSource, ReactNode> = {
  otlp: <Telescope />,
  datadog: <Dog />,
  prometheus: <Flame />,
  scrape: <Radar />,
  loki: <ScrollText />,
  zipkin: <Waypoints />,
  statsd: <Gauge />,
  pyroscope: <FlameKindling />,
  pprof: <Cpu />,
  fluent: <Droplets />,
  syslog: <Server />,
  splunk: <Search />,
  elasticsearch: <Database />,
  influxdb: <Activity />,
  graphite: <PenLine />,
  aws: <Cloud />,
  gcp: <CloudCog />,
  azure: <CloudLightning />,
  cloudflare: <CloudSun />,
  vercel: <Triangle />,
  heroku: <Hexagon />,
  netlify: <Diamond />,
  devtools: <GitBranch />,
};

export function SourceName({ source }: { source: IntakeSource }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <span
        className="flex size-6 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950 text-zinc-400 [&_svg]:size-3.5"
        style={{ color: inkColor(sourceColor(source)) }}
      >
        {SOURCE_ICONS[source]}
      </span>
      <span className="truncate font-medium text-zinc-100">{sourceLabel(source)}</span>
    </span>
  );
}

export const sourceLabel = (source: string) => INTAKE_SOURCE_LABELS[source as IntakeSource] ?? source;

export function SignalBadges({ signals, className }: { signals: TelemetrySignal[]; className?: string }) {
  return (
    <span className={clsx('inline-flex flex-wrap items-center gap-1', className)}>
      {signals.map((s) => (
        <Badge key={s} tone={SIGNAL_META[s].tone} icon={SIGNAL_META[s].icon}>
          {SIGNAL_META[s].label}
        </Badge>
      ))}
    </span>
  );
}

/** Data received within the last five minutes counts as live. */
export const LIVE_MS = 5 * 60_000;

export function isLive(lastSeenAt: string | null | undefined, now = Date.now()): boolean {
  return Boolean(lastSeenAt) && now - new Date(lastSeenAt!).getTime() < LIVE_MS;
}

export function LiveBadge({ lastSeenAt }: { lastSeenAt: string | null }) {
  if (!lastSeenAt) return <Badge tone="neutral">No data</Badge>;
  return isLive(lastSeenAt) ? (
    <Badge tone="emerald" title={`Last data ${relativeTime(lastSeenAt)}`}>
      <span className="relative flex size-1.5">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" />
        <span className="relative inline-flex size-1.5 rounded-full bg-emerald-400" />
      </span>
      Live
    </Badge>
  ) : (
    <Badge tone="slate" title={`Last data ${relativeTime(lastSeenAt)}`}>
      Idle
    </Badge>
  );
}

/** Small numbered step marker used by the setup guide. */
export function StepNumber({ n, done }: { n: number; done?: boolean }) {
  return (
    <span
      className={clsx(
        'tabular flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ring-1 ring-inset',
        done ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30' : 'bg-zinc-800 text-zinc-300 ring-zinc-700',
      )}
    >
      {done ? '✓' : n}
    </span>
  );
}
