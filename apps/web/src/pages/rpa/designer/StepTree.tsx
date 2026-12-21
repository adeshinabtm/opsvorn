import { clsx } from 'clsx';
import { ChevronDown, ChevronUp, CircleAlert, Copy, Eye, EyeOff, GripVertical, Plus, Trash2, TriangleAlert } from 'lucide-react';
import { useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { stepDef, stepTitle, type RpaBlockName, type RpaStep, type RpaStepStatus } from '@shared/rpa';
import { STEP_STATUS_META } from '../parts';
import { GROUP_META, groupOf, stepIcon, stepSummary } from './meta';
import { blockLabel, isInside, moveStep, shiftStep, type StepLocation } from './tree';

export interface IssueCount {
  errors: number;
  warnings: number;
}

interface TreeProps {
  steps: RpaStep[];
  selectedId: string | null;
  issues: Map<string, IssueCount>;
  /** Status of each step in the latest debug run. */
  statuses?: Map<string, RpaStepStatus>;
  readOnly?: boolean;
  onSelect: (id: string) => void;
  onChange: (steps: RpaStep[]) => void;
  onAdd: (loc: StepLocation) => void;
  onDelete: (id: string) => void;
  onDuplicate: (id: string) => void;
}

const sameLoc = (a: StepLocation | null, parentId: string | null, block: RpaBlockName | null, index: number) =>
  Boolean(a && a.parentId === parentId && a.block === block && a.index === index);

/** The bot's steps as an indented, drag-and-droppable tree with block sections. */
export function StepTree(props: TreeProps) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<StepLocation | null>(null);

  const canDropInto = (parentId: string | null) => !dragId || !parentId || !isInside(props.steps, parentId, dragId);
  const finish = () => {
    if (dragId && drop) props.onChange(moveStep(props.steps, dragId, drop));
    setDragId(null);
    setDrop(null);
  };
  const dnd = { dragId, drop, setDragId, setDrop, canDropInto, finish };

  return (
    <div role="tree" aria-label="Bot steps" className="flex flex-col" onDragEnd={() => (setDragId(null), setDrop(null))}>
      <StepList {...props} list={props.steps} parentId={null} block={null} depth={0} dnd={dnd} />
    </div>
  );
}

interface Dnd {
  dragId: string | null;
  drop: StepLocation | null;
  setDragId: (id: string | null) => void;
  setDrop: (loc: StepLocation | null) => void;
  canDropInto: (parentId: string | null) => boolean;
  finish: () => void;
}

function DropLine({ active }: { active: boolean }) {
  return <div className={clsx('mx-2 h-0.5 rounded-full transition-colors', active ? 'bg-accent-400' : 'bg-transparent')} />;
}

function StepList(props: TreeProps & { list: RpaStep[]; parentId: string | null; block: RpaBlockName | null; depth: number; dnd: Dnd }) {
  const { list, parentId, block, dnd } = props;
  return (
    <div role="group" className="flex flex-col">
      {list.map((step, i) => (
        <div key={step.id}>
          <DropLine active={sameLoc(dnd.drop, parentId, block, i)} />
          <StepRow {...props} step={step} index={i} />
        </div>
      ))}
      <DropLine active={list.length > 0 && sameLoc(dnd.drop, parentId, block, list.length)} />
    </div>
  );
}

function StepRow(props: TreeProps & { list: RpaStep[]; parentId: string | null; block: RpaBlockName | null; depth: number; dnd: Dnd; step: RpaStep; index: number }) {
  const { step, index, list, parentId, block, depth, dnd, selectedId, readOnly } = props;
  const def = stepDef(step.type);
  const Icon = stepIcon(step.type);
  const group = GROUP_META[groupOf(step.type)];
  const selected = selectedId === step.id;
  const issue = props.issues.get(step.id);
  const status = props.statuses?.get(step.id);
  const StatusIcon = status ? STEP_STATUS_META[status].icon : null;
  const summary = stepSummary(step);

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!dnd.dragId || dnd.dragId === step.id || !dnd.canDropInto(parentId)) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    const at = after ? index + 1 : index;
    if (!sameLoc(dnd.drop, parentId, block, at)) dnd.setDrop({ parentId, block, index: at });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      props.onSelect(step.id);
    } else if (!readOnly && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      props.onChange(shiftStep(props.steps, step.id, e.key === 'ArrowUp' ? -1 : 1));
    } else if (!readOnly && (e.key === 'Delete' || e.key === 'Backspace')) {
      e.preventDefault();
      props.onDelete(step.id);
    }
  };
  const act = (fn: () => void) => (e: { stopPropagation: () => void }) => {
    e.stopPropagation();
    fn();
  };

  return (
    <div role="treeitem" aria-selected={selected} aria-level={depth + 1}>
      <div
        tabIndex={0}
        data-step-id={step.id}
        draggable={!readOnly}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', step.id);
          dnd.setDragId(step.id);
        }}
        onDragOver={onDragOver}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          dnd.finish();
        }}
        onClick={() => props.onSelect(step.id)}
        onKeyDown={onKeyDown}
        className={clsx(
          'group relative flex cursor-pointer items-center gap-2 rounded-lg border px-2 py-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent-500/60',
          selected ? 'border-accent-500/50 bg-accent-500/10' : 'border-transparent hover:border-zinc-800 hover:bg-zinc-900/70',
          dnd.dragId === step.id && 'opacity-40',
          step.disabled && 'opacity-55',
        )}
      >
        {!readOnly && <GripVertical className="size-3.5 shrink-0 cursor-grab text-zinc-600 group-hover:text-zinc-400" aria-hidden />}
        <span className={clsx('flex size-7 shrink-0 items-center justify-center rounded-md ring-1', group.tone)}>
          <Icon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className={clsx('truncate text-[13px] font-medium', step.disabled ? 'text-zinc-400 line-through decoration-zinc-600' : 'text-zinc-100')}>{stepTitle(step)}</span>
            {step.onError === 'continue' && <span className="shrink-0 rounded bg-zinc-800 px-1 text-[10px] text-zinc-400">continue on error</span>}
          </div>
          {summary && <div className="truncate font-mono text-[11px] text-zinc-500">{summary}</div>}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {issue && issue.errors > 0 && (
            <span className="flex items-center gap-0.5 text-[11px] text-rose-300" title={`${issue.errors} error${issue.errors === 1 ? '' : 's'}`}>
              <CircleAlert className="size-3.5" />
              {issue.errors > 1 && issue.errors}
            </span>
          )}
          {issue && !issue.errors && issue.warnings > 0 && (
            <span className="text-amber-300" title={`${issue.warnings} warning${issue.warnings === 1 ? '' : 's'}`}>
              <TriangleAlert className="size-3.5" />
            </span>
          )}
          {StatusIcon && status && (
            <span title={`Debug run: ${STEP_STATUS_META[status].label}`} className={STEP_STATUS_META[status].text}>
              <StatusIcon className={clsx('size-3.5', status === 'running' && 'animate-spin')} />
            </span>
          )}
        </div>
        {!readOnly && (
          <div className={clsx('absolute top-1 right-1 hidden items-center gap-0.5 rounded-md border border-zinc-700 bg-zinc-900 p-0.5 shadow-lg group-hover:flex', selected && 'group-focus-within:flex')}>
            <RowButton label="Move up" disabled={index === 0} onClick={act(() => props.onChange(shiftStep(props.steps, step.id, -1)))}>
              <ChevronUp className="size-3.5" />
            </RowButton>
            <RowButton label="Move down" disabled={index === list.length - 1} onClick={act(() => props.onChange(shiftStep(props.steps, step.id, 1)))}>
              <ChevronDown className="size-3.5" />
            </RowButton>
            <RowButton label={step.disabled ? 'Enable step' : 'Disable step'} onClick={act(() => props.onChange(toggleDisabled(props.steps, step.id)))}>
              {step.disabled ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
            </RowButton>
            <RowButton label="Duplicate" onClick={act(() => props.onDuplicate(step.id))}>
              <Copy className="size-3.5" />
            </RowButton>
            <RowButton label="Delete" danger onClick={act(() => props.onDelete(step.id))}>
              <Trash2 className="size-3.5" />
            </RowButton>
          </div>
        )}
      </div>

      {def?.blocks?.map((name) => {
        const children = step.blocks?.[name] ?? [];
        const dropHere = sameLoc(dnd.drop, step.id, name, 0) && children.length === 0;
        return (
          <div key={name} className="ml-[18px] border-l border-zinc-800 pl-3">
            <div className="flex items-center gap-2 pt-1.5 pb-0.5 pl-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{blockLabel(step.type, name)}</div>
            {children.length > 0 && <StepList {...props} list={children} parentId={step.id} block={name} depth={depth + 1} />}
            {!readOnly && (
              <button
                type="button"
                onClick={() => props.onAdd({ parentId: step.id, block: name, index: children.length })}
                onDragOver={(e) => {
                  if (!dnd.dragId || !dnd.canDropInto(step.id) || dnd.dragId === step.id) return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (!sameLoc(dnd.drop, step.id, name, children.length)) dnd.setDrop({ parentId: step.id, block: name, index: children.length });
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  dnd.finish();
                }}
                className={clsx(
                  'mb-1 flex w-full cursor-pointer items-center gap-1.5 rounded-md border border-dashed px-2 py-1 text-left text-xs transition-colors',
                  dropHere
                    ? 'border-accent-400 bg-accent-500/10 text-accent-200'
                    : 'border-zinc-800 text-zinc-500 hover:border-zinc-600 hover:text-zinc-300',
                )}
              >
                <Plus className="size-3.5" />
                {children.length === 0 ? (dnd.dragId ? 'Drop a step here' : 'Add a step') : 'Add a step'}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function RowButton({ label, onClick, disabled, danger, children }: { label: string; onClick: (e: { stopPropagation: () => void }) => void; disabled?: boolean; danger?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={clsx(
        'flex size-6 cursor-pointer items-center justify-center rounded text-zinc-400 disabled:cursor-not-allowed disabled:opacity-30',
        danger ? 'hover:bg-rose-500/15 hover:text-rose-300' : 'hover:bg-zinc-800 hover:text-zinc-100',
      )}
    >
      {children}
    </button>
  );
}

function toggleDisabled(steps: RpaStep[], id: string): RpaStep[] {
  return steps.map((s) => {
    if (s.id === id) return { ...s, disabled: s.disabled ? undefined : true };
    if (!s.blocks) return s;
    return { ...s, blocks: Object.fromEntries(Object.entries(s.blocks).map(([k, v]) => [k, toggleDisabled(v ?? [], id)])) };
  });
}
