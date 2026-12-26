import type { SiemSeverity } from './siem';

// Workload security: what the agent sees programs do on machines and in containers.

/** Kinds of events (`@evt.name`), in the order pages show them. */
export const WORKLOAD_EVENTS = [
  { name: 'process_start', label: 'Program started', group: 'programs' },
  { name: 'file_create', label: 'File created', group: 'files' },
  { name: 'file_write', label: 'File changed', group: 'files' },
  { name: 'file_attributes', label: 'Rights of a file changed', group: 'files' },
  { name: 'file_delete', label: 'File deleted', group: 'files' },
  { name: 'package_update', label: 'Packages updated', group: 'files' },
  { name: 'listen', label: 'Port opened', group: 'network' },
  { name: 'module_load', label: 'Kernel module loaded', group: 'kernel' },
] as const;

export type WorkloadEventName = (typeof WORKLOAD_EVENTS)[number]['name'];
export type WorkloadGroup = (typeof WORKLOAD_EVENTS)[number]['group'];

export const WORKLOAD_GROUPS: { id: WorkloadGroup; label: string }[] = [
  { id: 'programs', label: 'Programs' },
  { id: 'files', label: 'Files' },
  { id: 'network', label: 'Ports' },
  { id: 'kernel', label: 'Kernel modules' },
];

export type WorkloadCounts = Record<WorkloadGroup, number>;

export interface WorkloadHost {
  host: string;
  /** When the agent last said that it is watching; it does so every five minutes. */
  reportedAt: number | null;
  /** `audit` when the kernel's audit log tells of every program, `proc` when the agent looks for them itself. */
  method: 'audit' | 'proc' | null;
  /** `own` when the agent may only see the programs of its own user. */
  rights: 'all' | 'own' | null;
  kernel: string | null;
  /** Programs running and files watched at the last report. */
  running: number;
  files: number;
  /** Programs that ended before the agent could read them, and events it left out because there were too many. */
  missed: number;
  events: WorkloadCounts;
  signals: number;
  /** Worst severity among the open signals of the host. */
  severity: SiemSeverity | null;
}

export interface WorkloadSignal {
  id: string;
  title: string;
  severity: SiemSeverity;
  status: string;
  host: string;
  technique: string | null;
  count: number;
  lastSeen: number;
}

export interface WorkloadOverview {
  from: number;
  to: number;
  hosts: WorkloadHost[];
  events: WorkloadCounts;
  /** Events per bucket and group: `[start of the bucket, count]`. */
  series: { step: number; points: Record<WorkloadGroup, [number, number][]> };
  /** Open signals about these hosts, worst first. */
  signals: WorkloadSignal[];
  openSignals: number;
}
