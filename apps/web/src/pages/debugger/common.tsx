import clsx from 'clsx';
import { AlertTriangle, ChevronRight, CircleDot, CircleSlash, Clock, EyeOff, Gauge, Unplug } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { probeValueText, type Probe, type ProbeKind, type ProbeSourceLine, type ProbeState, type ProbeValue } from '@shared/debugger';
import { SectionNav, SectionTab } from '../../components/data';
import { Badge, type BadgeTone } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { isActive } from './api';

export function DebuggerNav() {
  return (
    <SectionNav label="Live debugger">
      <SectionTab to="/debugger" end>
        Points
      </SectionTab>
      <SectionTab to="/debugger/setup">Set up</SectionTab>
    </SectionNav>
  );
}

export const KIND_LABEL: Record<ProbeKind, string> = { log: 'Log point', metric: 'Metric point' };

interface Look {
  label: string;
  tone: BadgeTone;
  icon: ReactNode;
  about: string;
}

const STATES: Record<ProbeState, Look> = {
  installed: { label: 'Recording', tone: 'emerald', icon: <CircleDot />, about: 'The process watches the line.' },
  sampled: { label: 'Recording a part', tone: 'amber', icon: <Gauge />, about: 'The line runs so often that looking at every run would slow the process down, so it looks at some of them.' },
  waiting: { label: 'Waiting for the file', tone: 'sky', icon: <Clock />, about: "The process hasn't loaded this file yet. Check the path if it stays like this." },
  error: { label: "Can't record", tone: 'rose', icon: <AlertTriangle />, about: 'The process can’t watch this line.' },
};

export function StateBadge({ state }: { state: ProbeState }) {
  const s = STATES[state];
  return (
    <Badge tone={s.tone} icon={s.icon} title={s.about}>
      {s.label}
    </Badge>
  );
}

/** One word for all processes: what most helps is whether anything is recorded at all. */
export function ProbeStatus({ probe }: { probe: Pick<Probe, 'enabled' | 'expired' | 'states' | 'service'> }) {
  if (!isActive(probe)) {
    return (
      <Badge tone="slate" icon={<CircleSlash />}>
        Ended
      </Badge>
    );
  }
  const n = (s: ProbeState) => probe.states[s] ?? 0;
  const state: ProbeState | null = n('installed') ? 'installed' : n('sampled') ? 'sampled' : n('error') ? 'error' : n('waiting') ? 'waiting' : null;
  if (state) return <StateBadge state={state} />;
  return (
    <Badge tone="slate" icon={<Unplug />} title={`No process of ${probe.service} has asked for it yet.`}>
      No process yet
    </Badge>
  );
}

export const processesText = (p: Pick<Probe, 'states'>): string => {
  const on = (p.states.installed ?? 0) + (p.states.sampled ?? 0);
  const all = on + (p.states.waiting ?? 0) + (p.states.error ?? 0);
  return on === all ? pluralize(all, 'process', 'processes') : `${on} of ${pluralize(all, 'process', 'processes')}`;
};

export function Place({ file, line, className }: { file: string; line: number; className?: string }) {
  const at = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1;
  return (
    <span className={clsx('font-mono text-xs wrap-anywhere', className)}>
      <span className="text-zinc-500">{file.slice(0, at)}</span>
      <span className="text-zinc-200">{file.slice(at)}</span>
      <span className="text-zinc-500">:{line}</span>
    </span>
  );
}

/** Lines of code as the process runs them, with the watched line marked. */
export function SourceLines({ lines, at }: { lines: ProbeSourceLine[]; at: number }) {
  return (
    <div className="overflow-x-auto py-2 font-mono text-xs leading-5" tabIndex={0} role="group" aria-label={`Code around line ${at}`}>
      <table className="w-full border-collapse">
        <tbody>
          {lines.map((l) => (
            <tr key={l.line} className={clsx(l.line === at && 'bg-accent-500/10')}>
              <td className={clsx('w-px pr-3 pl-4 text-right whitespace-nowrap select-none', l.line === at ? 'text-accent-300' : 'text-zinc-600')}>
                <span className={clsx('mr-2 inline-block size-1.5 rounded-full align-middle', l.line === at ? 'bg-accent-400' : 'bg-transparent')} />
                {l.line}
              </td>
              <td className={clsx('pr-4 whitespace-pre', l.line === at ? 'text-zinc-100' : 'text-zinc-400')}>{l.text || ' '}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const SKIPPED: Record<NonNullable<ProbeValue['skipped']>, string> = {
  depth: 'nested too deep to record',
  redacted: 'hidden',
  getter: 'computed by the object, not read',
  proxy: 'a proxy, not read',
  limit: 'left out, the record was full',
  error: 'could not be read',
};

function valueColor(v: ProbeValue): string {
  if (v.type === 'string') return 'text-emerald-300';
  if (v.type === 'number' || v.type === 'bigint' || v.type === 'int' || v.type === 'float') return 'text-sky-300';
  if (v.type === 'boolean' || v.type === 'bool') return 'text-violet-300';
  return 'text-zinc-400';
}

function children(v: ProbeValue): Array<[string, ProbeValue]> {
  if (v.items) return v.items.map((x, i) => [String(i), x]);
  if (v.entries) return v.entries.map(([k, x]) => [k.type === 'string' && k.value !== undefined ? k.value : probeValueText(k), x]);
  return Object.entries(v.fields ?? {});
}

function Variable({ name, value, depth }: { name: string; value: ProbeValue; depth: number }) {
  const inner = children(value);
  const [open, setOpen] = useState(depth === 0 && inner.length <= 12);
  const more = Math.max(0, (value.size ?? 0) - inner.length);
  const indent = { paddingLeft: `${depth * 16}px` };
  const label = (
    <>
      <span className="text-zinc-200">{name}</span>
      <span className="text-zinc-600">: </span>
    </>
  );
  if (!inner.length) {
    return (
      <div style={indent} className="flex gap-1 py-0.5 wrap-anywhere">
        <span className="size-4 shrink-0" />
        <span className="min-w-0">
          {label}
          {value.skipped ? (
            <span className="inline-flex items-center gap-1 text-zinc-500 italic">
              {value.skipped === 'redacted' && <EyeOff className="size-3" />}
              {value.type !== 'unknown' && value.skipped !== 'redacted' && `${value.type}, `}
              {SKIPPED[value.skipped]}
            </span>
          ) : (
            <span className={clsx('whitespace-pre-wrap', valueColor(value))}>
              {value.type === 'string' ? JSON.stringify(value.value ?? '') : probeValueText(value)}
              {value.type === 'string' && more > 0 && value.size && <span className="text-zinc-500"> … {pluralize(value.size, 'character')}</span>}
            </span>
          )}
        </span>
      </div>
    );
  }
  return (
    <div>
      <button
        type="button"
        style={indent}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer gap-1 rounded py-0.5 text-left wrap-anywhere hover:bg-zinc-800/40"
      >
        <ChevronRight className={clsx('mt-0.5 size-4 shrink-0 text-zinc-500 transition-transform', open && 'rotate-90')} />
        <span className="min-w-0">
          {label}
          <span className="text-zinc-500">{open ? `${value.type}${value.items || value.entries ? ` (${value.size ?? inner.length})` : ''}` : probeValueText(value)}</span>
        </span>
      </button>
      {open && (
        <>
          {inner.map(([k, v], i) => (
            <Variable key={`${i}:${k}`} name={k} value={v} depth={depth + 1} />
          ))}
          {more > 0 && (
            <div style={{ paddingLeft: `${(depth + 1) * 16 + 20}px` }} className="py-0.5 text-zinc-500 italic">
              {more} more not recorded
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function VariableTree({ variables }: { variables: Record<string, ProbeValue> }) {
  return (
    <div className="font-mono text-xs leading-5">
      {Object.entries(variables).map(([name, v]) => (
        <Variable key={name} name={name} value={v} depth={0} />
      ))}
    </div>
  );
}

/** A link that opens the form with the place filled in, from a stack frame for example. */
export function newPointHref(p: { service: string; env?: string | null; file: string; line: number; kind?: ProbeKind }): string {
  const q = new URLSearchParams({ new: p.kind ?? 'log', service: p.service, file: p.file, line: String(p.line) });
  if (p.env) q.set('env', p.env);
  return `/debugger?${q}`;
}
