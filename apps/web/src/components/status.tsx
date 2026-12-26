import { clsx } from 'clsx';
import {
  ArrowLeftRight,
  BookUser,
  Bug,
  Cable,
  ChartLine,
  Clock,
  Combine,
  Container,
  Cylinder,
  Database,
  DatabaseZap,
  FolderOpen,
  Gamepad2,
  Globe,
  HeartPulse,
  Inbox,
  KeyRound,
  Layers,
  Leaf,
  Lock,
  Mail,
  MailOpen,
  MousePointerClick,
  Network,
  Pickaxe,
  Plug,
  PlugZap,
  Rabbit,
  Radar,
  RadioTower,
  Router,
  ScrollText,
  Send,
  Server,
  SquareTerminal,
  TabletSmartphone,
  Waypoints,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { isTelemetryMonitorType } from '@shared/monitorquery';
import { MONITOR_GROUPS, PROTOCOL_SPECS, type MonitorGroup } from '@shared/protocols';
import { PROTOCOL_TYPES, type ProtocolType } from '@shared/types';
import { MONITOR_TYPES, type AlertStatus, type IncidentImpact, type IncidentStatus, type MonitorStatus, type MonitorType, type PublicState, type Role, type Severity } from '../lib/types';
import { formatDateTime, formatMs, titleCase } from '../lib/format';
import { Badge, type BadgeTone } from './ui';

type AnyStatus = MonitorStatus | 'pending';

export const STATUS_META: Record<AnyStatus, { label: string; dot: string; text: string; tone: BadgeTone; bar: string }> = {
  up: { label: 'Up', dot: 'bg-emerald-400', text: 'text-emerald-300', tone: 'emerald', bar: 'bg-emerald-500' },
  down: { label: 'Down', dot: 'bg-rose-500', text: 'text-rose-300', tone: 'rose', bar: 'bg-rose-500' },
  degraded: { label: 'Degraded', dot: 'bg-amber-400', text: 'text-amber-300', tone: 'amber', bar: 'bg-amber-400' },
  maintenance: { label: 'Maintenance', dot: 'bg-sky-400', text: 'text-sky-300', tone: 'sky', bar: 'bg-sky-400' },
  paused: { label: 'Paused', dot: 'bg-slate-500', text: 'text-slate-400', tone: 'slate', bar: 'bg-slate-600' },
  pending: { label: 'Pending', dot: 'bg-slate-400', text: 'text-slate-300', tone: 'slate', bar: 'bg-slate-500' },
};

export function StatusDot({ status, pulse, className }: { status: AnyStatus; pulse?: boolean; className?: string }) {
  const meta = STATUS_META[status] ?? STATUS_META.pending;
  const animate = pulse ?? status === 'down';
  return (
    <span className={clsx('relative inline-flex size-2.5 shrink-0', className)}>
      {animate && <span className={clsx('absolute inset-0 animate-pulse-ring rounded-full', meta.dot)} />}
      <span className={clsx('relative inline-flex size-2.5 rounded-full', meta.dot)} />
    </span>
  );
}

/** Telemetry monitors (metric, log, APM, error tracking, composite) read as alert / warn / OK / no data. */
const TELEMETRY_STATUS_LABELS: Partial<Record<AnyStatus, string>> = { up: 'OK', down: 'Alert', degraded: 'Warn', pending: 'No data' };

/** The status label, in the vocabulary of the monitor type when given. */
export function statusLabel(status: AnyStatus, type?: string): string {
  const meta = STATUS_META[status] ?? STATUS_META.pending;
  return (type && isTelemetryMonitorType(type) && TELEMETRY_STATUS_LABELS[status]) || meta.label;
}

export function StatusPill({ status, type, className }: { status: AnyStatus; type?: string; className?: string }) {
  const meta = STATUS_META[status] ?? STATUS_META.pending;
  return (
    <Badge tone={meta.tone} className={className}>
      <span className={clsx('size-1.5 rounded-full', meta.dot)} />
      {statusLabel(status, type)}
    </Badge>
  );
}

export const SEVERITY_META: Record<Severity, { label: string; tone: BadgeTone; bar: string }> = {
  critical: { label: 'Critical', tone: 'rose', bar: 'bg-rose-500' },
  high: { label: 'High', tone: 'orange', bar: 'bg-orange-500' },
  warning: { label: 'Warning', tone: 'amber', bar: 'bg-amber-400' },
  info: { label: 'Info', tone: 'sky', bar: 'bg-sky-400' },
};
export const SEVERITIES: Severity[] = ['critical', 'high', 'warning', 'info'];

export function SeverityBadge({ severity, className }: { severity: Severity; className?: string }) {
  const meta = SEVERITY_META[severity] ?? SEVERITY_META.info;
  return (
    <Badge tone={meta.tone} className={className}>
      {meta.label}
    </Badge>
  );
}

export const ALERT_STATUS_META: Record<AlertStatus, { label: string; tone: BadgeTone; dot: string }> = {
  triggered: { label: 'Triggered', tone: 'rose', dot: 'bg-rose-500' },
  acknowledged: { label: 'Acknowledged', tone: 'amber', dot: 'bg-amber-400' },
  resolved: { label: 'Resolved', tone: 'emerald', dot: 'bg-emerald-400' },
};

export function AlertStatusBadge({ status, className }: { status: AlertStatus; className?: string }) {
  const meta = ALERT_STATUS_META[status];
  return (
    <Badge tone={meta.tone} className={className}>
      <span className={clsx('size-1.5 rounded-full', meta.dot)} />
      {meta.label}
    </Badge>
  );
}

export const INCIDENT_STATUS_META: Record<IncidentStatus, { label: string; tone: BadgeTone }> = {
  investigating: { label: 'Investigating', tone: 'rose' },
  identified: { label: 'Identified', tone: 'orange' },
  monitoring: { label: 'Monitoring', tone: 'sky' },
  resolved: { label: 'Resolved', tone: 'emerald' },
};
export const INCIDENT_STATUSES: IncidentStatus[] = ['investigating', 'identified', 'monitoring', 'resolved'];

export function IncidentStatusBadge({ status }: { status: IncidentStatus }) {
  const meta = INCIDENT_STATUS_META[status];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

export const IMPACT_META: Record<IncidentImpact, { label: string; tone: BadgeTone }> = {
  none: { label: 'No impact', tone: 'slate' },
  minor: { label: 'Minor', tone: 'amber' },
  major: { label: 'Major', tone: 'orange' },
  critical: { label: 'Critical', tone: 'rose' },
};
export const IMPACTS: IncidentImpact[] = ['none', 'minor', 'major', 'critical'];

export function ImpactBadge({ impact }: { impact: IncidentImpact }) {
  const meta = IMPACT_META[impact];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

export const PUBLIC_STATE_META: Record<PublicState, { label: string; dot: string; text: string; bg: string; ring: string }> = {
  operational: { label: 'Operational', dot: 'bg-emerald-400', text: 'text-emerald-300', bg: 'bg-emerald-500', ring: 'ring-emerald-500/30' },
  degraded: { label: 'Degraded performance', dot: 'bg-amber-400', text: 'text-amber-300', bg: 'bg-amber-500', ring: 'ring-amber-500/30' },
  partial_outage: { label: 'Partial outage', dot: 'bg-orange-400', text: 'text-orange-300', bg: 'bg-orange-500', ring: 'ring-orange-500/30' },
  major_outage: { label: 'Major outage', dot: 'bg-rose-500', text: 'text-rose-300', bg: 'bg-rose-600', ring: 'ring-rose-500/30' },
  maintenance: { label: 'Under maintenance', dot: 'bg-sky-400', text: 'text-sky-300', bg: 'bg-sky-500', ring: 'ring-sky-500/30' },
  unknown: { label: 'No data', dot: 'bg-slate-500', text: 'text-slate-400', bg: 'bg-slate-600', ring: 'ring-slate-500/30' },
};

type TypeMeta = { label: string; icon: LucideIcon; description: string; group: MonitorGroup };

const PROTOCOL_ICONS: Record<ProtocolType, LucideIcon> = {
  grpc: Cable,
  websocket: ArrowLeftRight,
  udp: Send,
  ntp: Clock,
  smtp: Mail,
  imap: Inbox,
  pop3: MailOpen,
  ssh: SquareTerminal,
  ftp: FolderOpen,
  ldap: BookUser,
  snmp: Router,
  radius: KeyRound,
  docker: Container,
  postgres: Database,
  mysql: Cylinder,
  mssql: Server,
  mongodb: Leaf,
  redis: DatabaseZap,
  kafka: Layers,
  rabbitmq: Rabbit,
  mqtt: RadioTower,
  steam: Gamepad2,
  minecraft: Pickaxe,
};

/** Label, icon, one-line description and picker group of every monitor type (protocol types come from shared/protocols.ts). */
export const MONITOR_TYPE_META: Record<MonitorType, TypeMeta> = {
  http: { label: 'HTTP(S)', icon: Globe, description: 'Status code, keyword and assertions on any URL', group: 'Web' },
  tls: { label: 'TLS certificate', icon: Lock, description: 'Certificate validity and days until expiry', group: 'Web' },
  api: { label: 'API test', icon: Workflow, description: 'Multi-step requests with assertions and variables', group: 'Synthetics' },
  browser: { label: 'Browser', icon: MousePointerClick, description: 'Real Chromium user journeys with screenshots', group: 'Synthetics' },
  mobile: { label: 'Mobile app test', icon: TabletSmartphone, description: 'Native Android and iOS journeys on devices through Appium', group: 'Synthetics' },
  tcp: { label: 'TCP port', icon: Plug, description: 'Open a socket to a host and port, optionally TLS', group: 'Network' },
  dns: { label: 'DNS', icon: Network, description: 'Resolve records over UDP, TCP or HTTPS and compare the answer', group: 'Network' },
  ping: { label: 'Ping', icon: Radar, description: 'ICMP reachability and packet loss', group: 'Network' },
  heartbeat: { label: 'Heartbeat', icon: HeartPulse, description: 'Cron jobs and workers ping Opsvorn on a schedule', group: 'Infrastructure' },
  plugin: { label: 'Plugin check', icon: PlugZap, description: 'Check types added by installed plugins', group: 'Infrastructure' },
  ...(Object.fromEntries(
    PROTOCOL_TYPES.map((t) => {
      const s = PROTOCOL_SPECS[t];
      return [t, { label: s.label, icon: PROTOCOL_ICONS[t], description: s.description, group: s.group }];
    }),
  ) as Record<ProtocolType, TypeMeta>),
  metric: { label: 'Metric', icon: ChartLine, description: 'Thresholds, trends and anomalies', group: 'Telemetry' },
  log: { label: 'Log', icon: ScrollText, description: 'Count or measure matching logs', group: 'Telemetry' },
  apm: { label: 'APM', icon: Waypoints, description: 'Rates, errors and latency of traces', group: 'Telemetry' },
  event: { label: 'Event', icon: RadioTower, description: 'Deployments, config and cloud change events', group: 'Telemetry' },
  error_tracking: { label: 'Error tracking', icon: Bug, description: 'New, regressed or high-impact issues', group: 'Telemetry' },
  composite: { label: 'Composite', icon: Combine, description: 'Combine monitors with boolean logic', group: 'Telemetry' },
};

const GROUP_DESCRIPTIONS: Record<MonitorGroup, string> = {
  Web: 'Websites, HTTP APIs, certificates and real-time endpoints',
  Synthetics: 'Multi-step API tests, real browser journeys and native mobile app tests',
  Network: 'Reachability, ports, name resolution and time',
  Email: 'Mail servers: banner, TLS and login',
  'Data stores': 'Connect, authenticate and query databases and caches',
  Messaging: 'Brokers and queues',
  Infrastructure: 'Jobs, servers, directories, devices, containers and game servers',
  Telemetry: 'Alert on the metrics, logs, traces and errors you send to Opsvorn, or combine monitors',
};

/** The monitor type picker: every type in its group, in MONITOR_TYPES order. */
const MONITOR_TYPE_ORDER: readonly MonitorType[] = MONITOR_TYPES;
export const MONITOR_TYPE_CATEGORIES: Array<{ label: MonitorGroup; description: string; types: MonitorType[] }> = MONITOR_GROUPS.map((g) => ({
  label: g,
  description: GROUP_DESCRIPTIONS[g],
  types: MONITOR_TYPE_ORDER.filter((t) => MONITOR_TYPE_META[t].group === g),
}));

/** Synthetic checks vs telemetry monitors (the monitor list's type filter). */
export const MONITOR_TYPE_GROUPS: Array<{ label: string; description: string; types: MonitorType[] }> = [
  {
    label: 'Synthetics & uptime',
    description: 'Probe endpoints, ports, protocols, certificates and jobs from the outside',
    types: MONITOR_TYPE_ORDER.filter((t) => !isTelemetryMonitorType(t)),
  },
  { label: 'Telemetry', description: 'Alert on the metrics, logs, traces and errors you send to Opsvorn, or combine monitors', types: MONITOR_TYPE_ORDER.filter((t) => isTelemetryMonitorType(t)) },
];

export function MonitorTypeIcon({ type, className }: { type: MonitorType; className?: string }) {
  const Icon = MONITOR_TYPE_META[type]?.icon ?? Globe;
  return <Icon className={clsx('size-4 shrink-0 text-zinc-500', className)} />;
}

export function MonitorTypeBadge({ type }: { type: MonitorType }) {
  const meta = MONITOR_TYPE_META[type];
  const Icon = meta?.icon ?? Globe;
  return (
    <Badge tone="neutral" icon={<Icon />}>
      {meta?.label ?? titleCase(type)}
    </Badge>
  );
}

/** Compact strip of recent check results (oldest → newest). */
export function ResultStrip({
  points,
  slots = 30,
  className,
}: {
  points: Array<{ status: 'up' | 'down'; latencyMs: number; at: string }>;
  slots?: number;
  className?: string;
}) {
  const recent = points.slice(-slots);
  const pad = Math.max(0, slots - recent.length);
  return (
    <div className={clsx('flex h-5 items-stretch gap-[2px]', className)}>
      {Array.from({ length: pad }).map((_, i) => (
        <span key={`p${i}`} className="w-[3px] rounded-[1px] bg-zinc-800/70" />
      ))}
      {recent.map((p, i) => (
        <span
          key={i}
          title={`${p.status.toUpperCase()} · ${formatMs(p.latencyMs)} · ${formatDateTime(p.at, { second: '2-digit' })}`}
          className={clsx('w-[3px] rounded-[1px]', p.status === 'up' ? 'bg-emerald-500/80 hover:bg-emerald-400' : 'bg-rose-500 hover:bg-rose-400')}
        />
      ))}
    </div>
  );
}

/** Colour class for an uptime percentage (0–100). */
export function uptimeColor(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'text-zinc-500';
  if (v >= 99.9) return 'text-emerald-300';
  if (v >= 99) return 'text-lime-300';
  if (v >= 95) return 'text-amber-300';
  return 'text-rose-300';
}

export function uptimeBarColor(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'bg-zinc-800';
  if (v >= 99.9) return 'bg-emerald-500';
  if (v >= 99) return 'bg-lime-500';
  if (v >= 95) return 'bg-amber-400';
  if (v >= 80) return 'bg-orange-500';
  return 'bg-rose-500';
}

export const ROLE_TONES: Record<Role, BadgeTone> = { owner: 'violet', admin: 'accent', responder: 'emerald', viewer: 'slate' };

export function RoleBadge({ role }: { role: Role }) {
  return <Badge tone={ROLE_TONES[role]}>{titleCase(role)}</Badge>;
}
