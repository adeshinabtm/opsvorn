// The builder canvas: the trigger and the step tree as a top-down flow. Branching steps draw
// their child lists as side-by-side lanes; "+" buttons between steps insert new ones.
import clsx from 'clsx';
import { ArrowDown, ArrowUp, CircleAlert, Copy, Ellipsis, EyeOff, Eye, Flag, Plus, RotateCcw, ShieldAlert, Trash2, TriangleAlert } from 'lucide-react';
import { createContext, Fragment, useContext, type ReactNode } from 'react';
import { ACTION_MAP, childLists, describeTrigger, stepTitle, type ValidationIssue, type WorkflowDefinition, type WorkflowStep } from '@shared/workflows';
import { Menu } from '../../../components/overlay';
import { categoryLabel, pluralize } from '../../../lib/format';
import { StepGlyph, TRIGGER_META, TriggerIcon } from '../common';
import type { ListAddr } from './tree';
import { isRiskyStep, ROOT } from './tree';

export type Selection = 'trigger' | 'settings' | { step: string };

export const isStep = (s: Selection, id: string) => typeof s === 'object' && s.step === id;

export type StepCommand = 'up' | 'down' | 'duplicate' | 'toggle' | 'delete';

interface CanvasCtx {
  selected: Selection;
  onSelect: (s: Selection) => void;
  issues: Map<string, ValidationIssue[]>;
  risky: Set<string>;
  connections: Map<string, string>;
  readOnly: boolean;
  onInsert: (addr: ListAddr, index: number) => void;
  onCommand: (id: string, cmd: StepCommand) => void;
  onAddLane: (id: string) => void;
}

const Ctx = createContext<CanvasCtx | null>(null);
const useCanvas = () => useContext(Ctx)!;

export function Canvas({ def, ...ctx }: CanvasCtx & { def: WorkflowDefinition }) {
  return (
    <Ctx.Provider value={ctx}>
      <div
        className="relative h-full overflow-auto rounded-xl border border-zinc-800/80 bg-zinc-950 bg-[radial-gradient(circle,rgb(63_63_70/0.45)_1px,transparent_1px)] bg-[size:20px_20px]"
        onClick={(e) => e.target === e.currentTarget && ctx.onSelect('settings')}
      >
        <div className="inline-flex min-w-full flex-col items-center px-10 pt-8 pb-16">
          <TriggerNode def={def} />
          <FlowList steps={def.steps} addr={ROOT} root />
        </div>
      </div>
    </Ctx.Provider>
  );
}

const CARD = 'relative w-[21rem] rounded-lg border bg-zinc-900 shadow-sm shadow-black/40 transition-colors';

function TriggerNode({ def }: { def: WorkflowDefinition }) {
  const { selected, onSelect, issues } = useCanvas();
  const t = def.trigger;
  const meta = TRIGGER_META[t.type];
  const list = issues.get('trigger') ?? [];
  const on = selected === 'trigger';
  return (
    <button
      type="button"
      onClick={() => onSelect('trigger')}
      className={clsx(CARD, 'flex cursor-pointer items-start gap-3 p-3 text-left', on ? 'border-accent-500/70 ring-1 ring-accent-500/40' : 'border-zinc-700/80 hover:border-zinc-600')}
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent-500/15 text-accent-300 ring-1 ring-accent-500/30 ring-inset">
        <TriggerIcon type={t.type} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">When · {meta.label} trigger</span>
        <span className="mt-0.5 block truncate text-[13px] font-medium text-zinc-100">{describeTrigger(t)}</span>
        {t.condition?.trim() ? (
          <span className="mt-0.5 block truncate font-mono text-[11px] text-zinc-500">if {t.condition}</span>
        ) : (
          <span className="mt-0.5 block truncate text-[11px] text-zinc-500">{meta.hint}</span>
        )}
      </span>
      <IssueMark list={list} />
    </button>
  );
}

function IssueMark({ list }: { list: ValidationIssue[] }) {
  const errors = list.filter((i) => i.level === 'error').length;
  if (!list.length) return null;
  return (
    <span title={list.map((i) => i.message).join('\n')} className={clsx('absolute -top-2 -right-2 grid size-5 place-items-center rounded-full ring-2 ring-zinc-950', errors ? 'bg-rose-500 text-white' : 'bg-amber-400 text-zinc-950')}>
      {errors ? <CircleAlert className="size-3" /> : <TriangleAlert className="size-3" />}
    </span>
  );
}

function FlowList({ steps, addr, root }: { steps: WorkflowStep[]; addr: ListAddr; root?: boolean }) {
  const { readOnly } = useCanvas();
  if (!steps.length && !root) return <EmptyLane addr={addr} />;
  return (
    <div className="flex flex-col items-center">
      {steps.map((s, i) => (
        <Fragment key={s.id}>
          <Insert addr={addr} index={i} first={i === 0 && !root} />
          <StepNode step={s} index={i} count={steps.length} />
        </Fragment>
      ))}
      <Insert addr={addr} index={steps.length} last={!root} />
      {root && (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1 text-[11px] font-medium text-zinc-500">
          <Flag className="size-3" />
          {steps.length ? 'Run ends' : readOnly ? 'No steps' : 'Add the first step'}
        </span>
      )}
    </div>
  );
}

function Insert({ addr, index, first, last }: { addr: ListAddr; index: number; first?: boolean; last?: boolean }) {
  const { onInsert, readOnly } = useCanvas();
  const line = 'w-px bg-zinc-700';
  if (readOnly) return <div className={clsx(line, first ? 'h-2' : last ? 'h-0' : 'h-6')} />;
  return (
    <div className="group/ins flex flex-col items-center">
      <div className={clsx(line, first ? 'h-1' : 'h-2.5')} />
      <button
        type="button"
        title="Add a step here"
        aria-label="Add a step here"
        onClick={() => onInsert(addr, index)}
        className="focus-ring grid size-5 cursor-pointer place-items-center rounded-full border border-zinc-700 bg-zinc-900 text-zinc-500 transition-all hover:scale-110 hover:border-accent-500 hover:bg-accent-500/15 hover:text-accent-200"
      >
        <Plus className="size-3" />
      </button>
      <div className={clsx(line, last ? 'h-0' : 'h-2.5')} />
    </div>
  );
}

function EmptyLane({ addr }: { addr: ListAddr }) {
  const { onInsert, readOnly } = useCanvas();
  if (readOnly) return <p className="py-3 text-xs text-zinc-600">No steps</p>;
  return (
    <button
      type="button"
      onClick={() => onInsert(addr, 0)}
      className="focus-ring mt-1 flex h-10 w-full min-w-[19rem] cursor-pointer items-center justify-center gap-1.5 rounded-md border border-dashed border-zinc-700/80 text-xs text-zinc-500 transition-colors hover:border-accent-500/60 hover:bg-accent-500/5 hover:text-accent-200"
    >
      <Plus className="size-3.5" />
      Add step
    </button>
  );
}

const LANE_TONE: Record<string, string> = {
  then: 'text-emerald-300',
  else: 'text-zinc-400',
  default: 'text-zinc-400',
  error: 'text-rose-300',
};

function StepNode({ step, index, count }: { step: WorkflowStep; index: number; count: number }) {
  const { onAddLane, readOnly } = useCanvas();
  const lanes = childLists(step);
  if (step.onError === 'branch' && !step.errorSteps) lanes.push({ key: 'error', label: 'On error', steps: [] });
  if (!lanes.length) return <StepCard step={step} index={index} count={count} />;
  const canAdd = !readOnly && (step.kind === 'switch' || step.kind === 'parallel');
  return (
    <div className={clsx('flex flex-col items-center rounded-xl border border-zinc-800/80 bg-zinc-900/30 p-3 pt-3', step.disabled && 'opacity-60')}>
      <StepCard step={step} index={index} count={count} />
      <div className="h-3 w-px bg-zinc-700" />
      <div className="flex items-start gap-3">
        {lanes.map((lane) => (
          <Lane key={lane.key} label={laneLabel(step, lane.key, lane.label)} tone={LANE_TONE[lane.key] ?? (step.kind === 'switch' ? 'text-sky-300' : 'text-violet-300')} error={lane.key === 'error'}>
            <FlowList steps={lane.steps} addr={{ parent: step.id, key: lane.key }} />
          </Lane>
        ))}
        {canAdd && (
          <button
            type="button"
            onClick={() => onAddLane(step.id)}
            className="focus-ring mt-7 flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-dashed border-zinc-700 px-2.5 text-[11px] text-zinc-500 hover:border-accent-500/60 hover:text-accent-200"
          >
            <Plus className="size-3" />
            {step.kind === 'switch' ? 'Case' : 'Branch'}
          </button>
        )}
      </div>
    </div>
  );
}

function laneLabel(step: WorkflowStep, key: string, label: string): ReactNode {
  if (step.kind === 'switch' && key.startsWith('case')) {
    const c = step.cases[Number(key.slice(4))];
    return (
      <>
        <span className="text-zinc-500">=</span> {c?.value || '""'}
        {c?.label && <span className="ml-1 font-sans text-zinc-500">({c.label})</span>}
      </>
    );
  }
  if (key === 'error') return step.kind === 'approval' ? 'If rejected or it fails' : 'If it fails';
  return label;
}

function Lane({ label, tone, error, children }: { label: ReactNode; tone: string; error?: boolean; children: ReactNode }) {
  return (
    <div className={clsx('flex min-w-[23rem] flex-col items-center rounded-lg border border-dashed px-3 pt-2 pb-3', error ? 'border-rose-500/30 bg-rose-500/[0.03]' : 'border-zinc-800 bg-zinc-950/40')}>
      <div className={clsx('mb-1 max-w-full self-start truncate font-mono text-[11px] font-medium', tone)}>{label}</div>
      {children}
    </div>
  );
}

const fmtSec = (s: number) => (s % 86400 === 0 ? `${s / 86400} d` : s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);

function summary(step: WorkflowStep, connections: Map<string, string>): string {
  switch (step.kind) {
    case 'action': {
      const a = ACTION_MAP[step.action];
      if (!a) return step.action;
      const conn = step.connectionId ? connections.get(step.connectionId) : undefined;
      const str = (k: string) => (typeof step.inputs?.[k] === 'string' ? (step.inputs[k] as string) : '');
      let detail = '';
      if (step.action === 'http.request') detail = `${str('method') || 'GET'} ${str('url')}`;
      else {
        const f = a.fields.find((x) => x.required && typeof step.inputs?.[x.key] === 'string' && (step.inputs[x.key] as string).trim());
        detail = f ? str(f.key) : '';
      }
      const head = step.name?.trim() ? a.label : categoryLabel(a.group);
      return [head, conn, detail].filter(Boolean).join(' · ');
    }
    case 'if':
      return `if ${step.condition || '…'}`;
    case 'switch':
      return `on ${step.value || '…'}`;
    case 'foreach':
      return `each of ${step.items || '…'} · ${step.concurrency ?? 1} at a time`;
    case 'parallel':
      return `${pluralize(step.branches.length, 'branch', 'branches')} at once`;
    case 'wait':
      return step.until?.trim() ? `until ${step.until}` : typeof step.seconds === 'number' ? `for ${fmtSec(step.seconds)}` : `for ${step.seconds ?? '…'} s`;
    case 'approval': {
      const who = step.approverIds?.length ? `${step.approverIds.length} approver${step.approverIds.length === 1 ? '' : 's'}` : 'any responder';
      return `${who} · ${fmtSec(step.timeoutSec ?? 3600)} then ${step.onTimeout === 'approve' ? 'approve' : 'reject'}`;
    }
    case 'script':
      return step.code.split('\n').find((l) => l.trim())?.trim() ?? 'empty script';
    case 'stop':
      return `End the run as ${step.status}${step.message ? ` · ${step.message}` : ''}`;
  }
}

function StepCard({ step, index, count }: { step: WorkflowStep; index: number; count: number }) {
  const { selected, onSelect, issues, risky, connections, readOnly, onCommand } = useCanvas();
  const list = issues.get(step.id) ?? [];
  const on = isStep(selected, step.id);
  const badges: Array<{ icon?: ReactNode; label: string; tone: string }> = [];
  if (step.disabled) badges.push({ icon: <EyeOff className="size-3" />, label: 'Skipped', tone: 'bg-zinc-800 text-zinc-400' });
  if (step.retry?.attempts) badges.push({ icon: <RotateCcw className="size-3" />, label: `Retries ×${step.retry.attempts}`, tone: 'bg-zinc-800 text-zinc-300' });
  if (step.onError === 'continue') badges.push({ label: 'Continues on error', tone: 'bg-zinc-800 text-zinc-300' });
  if (risky.has(step.id)) badges.push({ icon: <ShieldAlert className="size-3" />, label: 'No approval before', tone: 'bg-amber-500/10 text-amber-300' });
  if (isRiskyStep(step) && !step.disabled && !risky.has(step.id)) badges.push({ icon: <ShieldAlert className="size-3" />, label: 'Approved first', tone: 'bg-emerald-500/10 text-emerald-300' });
  return (
    <div className={clsx(CARD, on ? 'border-accent-500/70 ring-1 ring-accent-500/40' : 'border-zinc-800 hover:border-zinc-700', step.disabled && 'opacity-70')}>
      <button type="button" onClick={() => onSelect({ step: step.id })} className="flex w-full cursor-pointer items-start gap-3 p-3 pr-10 text-left">
        <StepGlyph step={step} />
        <span className="min-w-0 flex-1">
          <span className={clsx('block truncate text-[13px] font-medium', step.disabled ? 'text-zinc-400 line-through decoration-zinc-600' : 'text-zinc-100')}>{stepTitle(step)}</span>
          <span className="mt-0.5 block truncate text-[11px] text-zinc-500">{summary(step, connections)}</span>
          <span className="mt-1.5 flex flex-wrap items-center gap-1">
            <code className="rounded bg-zinc-800/80 px-1 py-px font-mono text-[10px] text-zinc-400">{step.id}</code>
            {badges.map((b) => (
              <span key={b.label} className={clsx('inline-flex items-center gap-1 rounded px-1.5 py-px text-[10px] font-medium', b.tone)}>
                {b.icon}
                {b.label}
              </span>
            ))}
          </span>
        </span>
      </button>
      {!readOnly && (
        <div className="absolute top-2 right-2">
          <Menu
            width="w-44"
            trigger={({ open, toggle }) => (
              <button
                type="button"
                aria-label="Step actions"
                onClick={toggle}
                className={clsx('grid size-6 cursor-pointer place-items-center rounded text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200', open && 'bg-zinc-800 text-zinc-200')}
              >
                <Ellipsis className="size-4" />
              </button>
            )}
            items={[
              { label: 'Move up', icon: <ArrowUp />, onClick: () => onCommand(step.id, 'up'), disabled: index === 0 },
              { label: 'Move down', icon: <ArrowDown />, onClick: () => onCommand(step.id, 'down'), disabled: index === count - 1 },
              { label: 'Duplicate', icon: <Copy />, onClick: () => onCommand(step.id, 'duplicate') },
              { label: step.disabled ? 'Enable step' : 'Skip step', icon: step.disabled ? <Eye /> : <EyeOff />, onClick: () => onCommand(step.id, 'toggle') },
              'divider',
              { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => onCommand(step.id, 'delete') },
            ]}
          />
        </div>
      )}
      <IssueMark list={list} />
    </div>
  );
}
