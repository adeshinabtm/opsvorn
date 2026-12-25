// One notebook cell as it sits in the document: its header and actions (edit, move, resize, time
// range, snapshot, comments, links), the inline Markdown editor, and the "+" inserters between cells.
import clsx from 'clsx';
import {
  ArrowDown,
  ArrowUp,
  Clock,
  Compass,
  Copy,
  Ellipsis,
  GripVertical,
  Link2,
  Lock,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Plus,
  Radio,
  Snowflake,
  Trash2,
} from 'lucide-react';
import type { DragEvent, ReactNode } from 'react';
import { applyVariables, type VariableValues } from '@shared/dashboards';
import { CELL_META, CELL_SIZES, cellToWidget, cellWindow, isStaticCellType, isWidgetCell, type Cell, type CellLock, type CellSize, type CellType, type NotebookTime } from '@shared/notebooks';
import { SegmentedControl } from '../../components/form';
import { Menu, Popover, type MenuItem } from '../../components/overlay';
import { IconButton, Spinner } from '../../components/ui';
import { EXPLORER_LABEL, explorerHref, explorerTargets } from '../dashboards/lib';
import { CellContent, SnapshotNote, type CellRenderCtx } from './cells';
import { CellPicker, MarkdownEditor, TimePanel } from './editors';
import { CELL_ICONS, cellTitle, shortTimeLabel, timeLabel } from './lib';

export const CELL_DRAG_TYPE = 'application/x-opsvorn-notebook-cell';

export type CellAction =
  | { type: 'edit' }
  | { type: 'duplicate' }
  | { type: 'move'; delta: -1 | 1 }
  | { type: 'delete' }
  | { type: 'size'; size: CellSize }
  | { type: 'time'; time: NotebookTime | undefined }
  | { type: 'snapshot' }
  | { type: 'live' }
  | { type: 'comment' }
  | { type: 'copyLink' };

const SIZE_LABEL: Record<CellSize, string> = { s: 'S', m: 'M', l: 'L' };

/** Links to the explorers for the data a cell shows. */
function explorerLinks(cell: Cell, values: VariableValues, time: NotebookTime): Array<{ label: string; href: string }> {
  const range = cellWindow(cell, time);
  if (isWidgetCell(cell)) {
    const targets = explorerTargets(cellToWidget(cell), values, range);
    return targets.map((t) => ({ label: targets.length > 1 ? `${EXPLORER_LABEL[t.source]} (${t.name})` : EXPLORER_LABEL[t.source], href: t.href }));
  }
  if (cell.type === 'trace_list') return [{ label: EXPLORER_LABEL.spans, href: explorerHref({ source: 'spans', query: applyVariables(cell.options.query, 'spans', values) }, range) }];
  return [];
}

export interface CellFrameProps {
  cell: Cell;
  ctx: CellRenderCtx;
  canEdit: boolean;
  first: boolean;
  last: boolean;
  /** The Markdown editor is open on this cell. */
  editingText: boolean;
  /** Outline anchors of a Markdown cell's headings. */
  anchors?: string[];
  openThreads: number;
  /** Someone else is editing this cell. */
  lock: CellLock | null;
  highlighted: boolean;
  snapshotting: boolean;
  onAction: (a: CellAction) => void;
  onText: (text: string) => void;
  onTextDone: () => void;
  onSlash: (type: CellType, before: string, after: string) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
}

export function CellFrame(props: CellFrameProps) {
  const { cell, ctx, canEdit, editingText, anchors, openThreads, lock, highlighted, onAction } = props;
  const text = cell.type === 'markdown';
  const title = cellTitle(cell, ctx.values);
  const Icon = CELL_ICONS[cell.type];
  const actions = <CellActions {...props} />;

  if (text) {
    return (
      <section
        aria-label={title || 'Text'}
        className={clsx(
          'group/cell relative rounded-lg px-4 py-1 transition-colors',
          highlighted ? 'bg-accent-500/5 ring-1 ring-accent-500/40' : !editingText && 'hover:bg-zinc-900/40',
        )}
      >
        {editingText ? (
          <div className="py-1">
            {lock && <LockNote lock={lock} className="mb-2" />}
            <MarkdownEditor value={cell.options.text} onChange={props.onText} onDone={props.onTextDone} onSlash={props.onSlash} />
          </div>
        ) : (
          <>
            <div
              className={clsx('min-h-7 py-1', canEdit && 'cursor-text')}
              onDoubleClick={canEdit ? () => onAction({ type: 'edit' }) : undefined}
              title={canEdit ? 'Double-click to edit' : undefined}
            >
              <CellContent cell={cell} ctx={ctx} anchors={anchors} onEmptyText={canEdit ? () => onAction({ type: 'edit' }) : undefined} />
            </div>
            <div className="absolute -top-3 right-2 z-10 flex items-center gap-1">
              {lock && <LockNote lock={lock} compact />}
              {openThreads > 0 && <ThreadCount n={openThreads} onClick={() => onAction({ type: 'comment' })} />}
              <div className="flex items-center gap-0.5 rounded-md border border-zinc-800 bg-zinc-900 px-0.5 opacity-0 shadow-lg shadow-black/30 transition-opacity group-hover/cell:opacity-100 focus-within:opacity-100 [&:has([aria-expanded=true])]:opacity-100">
                {actions}
              </div>
            </div>
          </>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label={title || CELL_META[cell.type].label}
      className={clsx(
        'group/cell rounded-lg border bg-zinc-900/40 transition-colors',
        highlighted ? 'border-accent-500/60 ring-2 ring-accent-500/20' : lock ? 'border-amber-500/40' : 'border-zinc-800 hover:border-zinc-700',
      )}
    >
      <header className="flex h-10 items-center gap-2 border-b border-zinc-800/70 pr-1.5 pl-3">
        <Icon className="size-3.5 shrink-0 text-zinc-500" />
        <h3 className="min-w-16 truncate text-[13px] font-medium text-zinc-200" title={title}>
          {title || <span className="text-zinc-500">{CELL_META[cell.type].label}</span>}
        </h3>
        {cell.time && !isStaticCellType(cell.type) && (
          <span
            className="tabular inline-flex min-w-0 items-center gap-1 rounded-full bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-300"
            title={`This cell uses its own time range: ${timeLabel(cell.time)}`}
          >
            <Clock className="size-3 shrink-0" />
            <span className="truncate">{shortTimeLabel(cell.time)}</span>
          </span>
        )}
        <SnapshotNote cell={cell} />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {lock && <LockNote lock={lock} compact />}
          {openThreads > 0 && <ThreadCount n={openThreads} onClick={() => onAction({ type: 'comment' })} />}
          <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/cell:opacity-100 focus-within:opacity-100 [&:has([aria-expanded=true])]:opacity-100">
            {actions}
          </div>
        </div>
      </header>
      <div className="p-3">
        <CellContent cell={cell} ctx={ctx} />
      </div>
    </section>
  );
}

function CellActions({ cell, ctx, canEdit, first, last, snapshotting, onAction, onDragStart, onDragEnd }: CellFrameProps) {
  const data = !isStaticCellType(cell.type);
  const links = data ? explorerLinks(cell, ctx.values, ctx.time) : [];
  const items: MenuItem[] = [];
  if (canEdit) {
    items.push(
      { label: 'Edit', icon: <Pencil />, onClick: () => onAction({ type: 'edit' }), hint: cell.type === 'markdown' ? 'Double-click' : undefined },
      { label: 'Duplicate', icon: <Copy />, onClick: () => onAction({ type: 'duplicate' }) },
      { label: 'Move up', icon: <ArrowUp />, onClick: () => onAction({ type: 'move', delta: -1 }), disabled: first },
      { label: 'Move down', icon: <ArrowDown />, onClick: () => onAction({ type: 'move', delta: 1 }), disabled: last },
    );
    if (data)
      items.push(
        'divider',
        cell.snapshot
          ? { label: 'Use live data', icon: <Radio />, onClick: () => onAction({ type: 'live' }) }
          : { label: 'Snapshot data', icon: <Snowflake />, onClick: () => onAction({ type: 'snapshot' }), disabled: snapshotting },
      );
    items.push('divider');
  }
  items.push(
    { label: 'Comment', icon: <MessageSquarePlus />, onClick: () => onAction({ type: 'comment' }) },
    { label: 'Copy link to cell', icon: <Link2 />, onClick: () => onAction({ type: 'copyLink' }) },
  );
  for (const l of links) items.push({ label: `Open in ${l.label}`, icon: <Compass />, href: l.href });
  if (canEdit) items.push('divider', { label: 'Delete cell', icon: <Trash2 />, danger: true, onClick: () => onAction({ type: 'delete' }) });

  const sizeHeader =
    canEdit && data && cell.type !== 'monitor_summary' ? (
      <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-2">
        <span className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Height</span>
        <SegmentedControl<CellSize>
          size="sm"
          value={cell.size ?? (cell.type === 'query_value' || cell.type === 'slo' ? 's' : 'm')}
          onChange={(size) => onAction({ type: 'size', size })}
          options={CELL_SIZES.map((s) => ({ value: s, label: SIZE_LABEL[s] }))}
        />
      </div>
    ) : undefined;

  return (
    <>
      {canEdit && (
        <span
          draggable
          role="button"
          tabIndex={-1}
          aria-label="Drag to move"
          title="Drag to move"
          onDragStart={(e: DragEvent<HTMLSpanElement>) => {
            e.dataTransfer.setData(CELL_DRAG_TYPE, cell.id);
            e.dataTransfer.effectAllowed = 'move';
            const el = e.currentTarget.closest('[data-cell]');
            if (el) e.dataTransfer.setDragImage(el, 24, 16);
            onDragStart();
          }}
          onDragEnd={onDragEnd}
          className="flex size-6 cursor-grab items-center justify-center rounded text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 active:cursor-grabbing"
        >
          <GripVertical className="size-3.5" />
        </span>
      )}
      {snapshotting && <Spinner className="mx-1 size-3.5" />}
      {canEdit && data && (
        <Popover
          align="right"
          width="w-72"
          trigger={({ open, toggle }) => (
            <IconButton label="Cell time range" size="sm" onClick={toggle} aria-expanded={open} aria-haspopup="dialog" className={clsx(cell.time && 'text-accent-300')}>
              <Clock />
            </IconButton>
          )}
        >
          {(close) => <TimePanel value={cell.time} inherit={ctx.time} onChange={(time) => onAction({ type: 'time', time })} onDone={close} />}
        </Popover>
      )}
      {canEdit && (
        <IconButton label="Edit" size="sm" onClick={() => onAction({ type: 'edit' })}>
          <Pencil />
        </IconButton>
      )}
      <Menu
        width="w-60"
        items={items}
        header={sizeHeader}
        trigger={({ open, toggle }) => (
          <IconButton label="Cell actions" size="sm" onClick={toggle} aria-expanded={open} aria-haspopup="menu">
            <Ellipsis />
          </IconButton>
        )}
      />
    </>
  );
}

function ThreadCount({ n, onClick }: { n: number; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={`${n} open comment thread${n === 1 ? '' : 's'}`}
      className="tabular inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-amber-500/10 px-2 text-[11px] font-medium text-amber-200 ring-1 ring-amber-500/30 transition-colors ring-inset hover:bg-amber-500/20"
    >
      <MessageSquare className="size-3" />
      {n}
    </button>
  );
}

export function LockNote({ lock, compact, className }: { lock: CellLock; compact?: boolean; className?: string }) {
  const first = lock.name.split(' ')[0] || lock.name;
  return (
    <span
      className={clsx('inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-200 ring-1 ring-amber-500/30 ring-inset', className)}
      title={`${lock.name} is editing this cell. Edits made at the same time may conflict.`}
    >
      <Lock className="size-3" />
      {compact ? `${first} is editing` : `${lock.name} is editing this cell too. Your changes may conflict with theirs.`}
    </span>
  );
}

/** The "+" between cells: a searchable list of cell types. */
export function CellInserter({ onPick, label = 'Insert a cell here', visible }: { onPick: (t: CellType) => void; label?: string; visible?: boolean }) {
  return (
    <div className="group/ins relative flex h-5 items-center justify-center">
      <div className="pointer-events-none absolute inset-x-4 top-1/2 h-px bg-accent-500/0 transition-colors group-hover/ins:bg-accent-500/30" />
      <Popover
        width="w-80"
        className="!p-1.5"
        trigger={({ open, toggle }) => (
          <button
            type="button"
            onClick={toggle}
            aria-label={label}
            title={label}
            aria-expanded={open}
            className={clsx(
              'relative flex size-5 cursor-pointer items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-zinc-400 transition-all hover:border-accent-500/60 hover:text-accent-200',
              open || visible ? 'opacity-100' : 'opacity-0 group-hover/ins:opacity-100 focus-visible:opacity-100',
            )}
          >
            <Plus className="size-3" />
          </button>
        )}
      >
        {(close) => (
          <CellPicker
            onPick={(t) => {
              close();
              onPick(t);
            }}
          />
        )}
      </Popover>
    </div>
  );
}

const QUICK_TYPES: CellType[] = ['markdown', 'timeseries', 'log_stream', 'trace_list', 'event_stream', 'image'];

/** The bar at the end of the notebook. */
export function AddCellBar({ onPick, children }: { onPick: (t: CellType) => void; children?: ReactNode }) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-dashed border-zinc-800 px-3 py-2.5">
      <span className="mr-1 text-xs text-zinc-500">Add</span>
      {QUICK_TYPES.map((t) => {
        const Icon = CELL_ICONS[t];
        return (
          <button
            key={t}
            type="button"
            onClick={() => onPick(t)}
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 text-xs text-zinc-300 transition-colors hover:border-accent-500/40 hover:text-accent-100"
          >
            <Icon className="size-3.5 text-zinc-500" />
            {CELL_META[t].label}
          </button>
        );
      })}
      <Popover
        width="w-80"
        className="!p-1.5"
        trigger={({ open, toggle }) => (
          <button
            type="button"
            onClick={toggle}
            aria-expanded={open}
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
          >
            <Plus className="size-3.5" />
            More…
          </button>
        )}
      >
        {(close) => (
          <CellPicker
            onPick={(t) => {
              close();
              onPick(t);
            }}
          />
        )}
      </Popover>
      {children}
    </div>
  );
}
