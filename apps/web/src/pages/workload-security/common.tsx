import { Boxes, FilePen, FilePlus2, FileX2, KeyRound, Package, RadioTower, SquareTerminal, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import type { LogEntry } from '@shared/logs';
import { WORKLOAD_EVENTS, type WorkloadEventName, type WorkloadGroup } from '@shared/workload';
import { SectionNav, SectionTab } from '../../components/data';

export function WorkloadNav() {
  return (
    <SectionNav label="Workload protection">
      <SectionTab to="/workload-security" end>
        Overview
      </SectionTab>
      <SectionTab to="/workload-security/activity">Activity</SectionTab>
      <SectionTab to="/workload-security/setup">Set up</SectionTab>
    </SectionNav>
  );
}

export const GROUP_COLOR: Record<WorkloadGroup, string> = { programs: '#818cf8', files: '#34d399', network: '#fbbf24', kernel: '#f43f5e' };

export const EVENT_ICON: Record<WorkloadEventName, LucideIcon> = {
  process_start: SquareTerminal,
  file_create: FilePlus2,
  file_write: FilePen,
  file_attributes: KeyRound,
  file_delete: FileX2,
  package_update: Package,
  listen: RadioTower,
  module_load: Boxes,
};

const LABEL = new Map<string, string>(WORKLOAD_EVENTS.map((e) => [e.name, e.label]));
export const eventLabel = (name: string | undefined) => LABEL.get(name ?? '') ?? 'Event';

/** What the agent writes into an event (agent/workload/**). */
export interface WorkloadEvent {
  evt?: { name?: WorkloadEventName; category?: string };
  process?: {
    name?: string;
    executable?: string;
    command_line?: string;
    pid?: number;
    parent_pid?: number;
    parent_name?: string;
    parent_command_line?: string;
    ancestors?: string[];
    terminal?: boolean;
    deleted?: boolean;
    from_temp?: boolean;
    folder?: string;
  };
  usr?: { name?: string; id?: string; login?: string };
  container?: { id?: string };
  network?: { destination?: { ip?: string; port?: number }; local?: { ip?: string; port?: number }; reach?: string };
  file?: FileFacts & { path?: string; kind?: string; setuid?: boolean; before?: FileFacts };
  package_update?: boolean;
  files?: { count?: number; paths?: string[] };
  kernel?: { module?: string; unsigned?: boolean; foreign?: boolean };
  repeated?: number;
}

export interface FileFacts {
  sha256?: string;
  size?: number;
  mode?: string;
  owner?: string;
  group?: string;
}

export const eventOf = (log: LogEntry) => log.attributes as WorkloadEvent;

export function activityPath(filters: { host?: string; show?: string; q?: string }, range?: URLSearchParams): string {
  const p = new URLSearchParams();
  for (const key of ['t', 'from', 'to']) {
    const v = range?.get(key);
    if (v) p.set(key, v);
  }
  for (const [k, v] of Object.entries(filters)) if (v) p.set(k, v);
  const s = p.toString();
  return `/workload-security/activity${s ? `?${s}` : ''}`;
}

export const Code = ({ children }: { children: ReactNode }) => <code className="rounded bg-zinc-800/70 px-1 py-0.5 font-mono text-xs text-zinc-200">{children}</code>;
