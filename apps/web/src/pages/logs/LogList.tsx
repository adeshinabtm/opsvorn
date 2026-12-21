// Dense log list used by the explorer (search results and live tail): a CSS grid per row with a
// status color bar, fixed columns, user-chosen attribute/tag columns and the highlighted message.
// Off-screen rows skip layout and paint via content-visibility, which keeps thousands of rows cheap.
import type { LogEntry } from '@shared/logs';
import { clsx } from 'clsx';
import { Plus, X } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { displayValue, fieldValue, formatLogTime, Highlighted, statusMeta } from './common';

const BASE_COLUMNS = ['9.5rem', 'minmax(4rem,8.5rem)', 'minmax(4rem,8rem)'];

export function gridTemplate(columns: string[]): string {
  return [...BASE_COLUMNS, ...columns.map(() => 'minmax(5rem,9rem)'), 'minmax(10rem,1fr)'].join(' ');
}

export function LogListHeader({ columns, onRemoveColumn, onAddColumn }: { columns: string[]; onRemoveColumn: (field: string) => void; onAddColumn: () => void }) {
  return (
    <div
      role="row"
      className={clsx(
        'sticky z-10 grid items-center gap-x-3 border-b border-zinc-800 bg-zinc-900/95 py-1.5 pr-3 pl-3.5 text-[11px] font-medium text-zinc-500 backdrop-blur @max-[32rem]:flex @max-[32rem]:flex-wrap',
        columns.length ? 'top-0' : 'top-14 sm:top-16',
      )}
      style={{ gridTemplateColumns: gridTemplate(columns) }}
    >
      <span>Date</span>
      <span>Host</span>
      <span>Service</span>
      {columns.map((c) => (
        <span key={c} className="group flex min-w-0 items-center gap-1" title={c}>
          <span className="truncate font-mono text-[10.5px]">{c}</span>
          <button
            type="button"
            aria-label={`Remove column ${c}`}
            onClick={() => onRemoveColumn(c)}
            className="shrink-0 cursor-pointer rounded text-zinc-500 hover:text-zinc-200"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      <span className="flex items-center justify-between gap-2 @max-[32rem]:basis-full">
        <span>Message</span>
        <button
          type="button"
          onClick={onAddColumn}
          className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-normal text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
        >
          <Plus className="size-3" /> Column
        </button>
      </span>
    </div>
  );
}

export const LogRow = memo(function LogRow({
  log,
  template,
  columns,
  wrap,
  selected,
  fresh,
  onSelect,
  highlight,
}: {
  log: LogEntry;
  template: string;
  columns: string[];
  wrap: boolean;
  selected: boolean;
  /** Briefly highlighted (new live-tail rows). */
  fresh?: boolean;
  onSelect: (log: LogEntry) => void;
  highlight: RegExp[];
}) {
  const meta = statusMeta(log.status);
  const limit = wrap ? 4000 : 500;
  const message = log.message.length > limit ? `${log.message.slice(0, limit)}…` : log.message;
  const severe = log.status === 'error' || log.status === 'critical';
  return (
    <div
      role="row"
      data-log-id={log.id}
      aria-selected={selected}
      onClick={() => onSelect(log)}
      className={clsx(
        'relative grid cursor-pointer gap-x-3 border-b border-zinc-800/40 py-[3px] pr-3 pl-3.5 font-mono text-[12px] leading-[18px] [contain-intrinsic-size:auto_25px] [content-visibility:auto] @max-[32rem]:flex @max-[32rem]:flex-wrap @max-[32rem]:py-2',
        selected ? 'bg-accent-500/15' : severe ? 'bg-red-500/[0.03] hover:bg-zinc-800/50' : 'hover:bg-zinc-800/50',
        fresh && 'animate-fade-in',
      )}
      style={{ gridTemplateColumns: template }}
    >
      <span className={clsx('absolute inset-y-0 left-0 w-[3px]', meta.bar)} />
      <span className="whitespace-nowrap text-zinc-500 tabular-nums">{formatLogTime(log.timestamp)}</span>
      <span className="truncate text-zinc-400" title={log.host ?? undefined}>
        {log.host ?? ''}
      </span>
      <span className="truncate text-zinc-300" title={log.service ?? undefined}>
        {log.service ?? ''}
      </span>
      {columns.map((c) => {
        const v = displayValue(fieldValue(log, c));
        return (
          <span key={c} className="truncate text-zinc-300" title={v}>
            {v || <span className="text-zinc-700">—</span>}
          </span>
        );
      })}
      <Highlighted
        className={clsx('min-w-0 @max-[32rem]:basis-full', wrap ? 'break-words whitespace-pre-wrap' : 'truncate', severe ? 'text-red-100/90' : 'text-zinc-200')}
        text={message}
        patterns={highlight}
      />
    </div>
  );
});

export function LogList({
  logs,
  columns,
  wrap,
  selectedId,
  onSelect,
  highlight,
  onRemoveColumn,
  onAddColumn,
  footer,
  freshIds,
}: {
  logs: LogEntry[];
  columns: string[];
  wrap: boolean;
  selectedId: string | null;
  onSelect: (log: LogEntry) => void;
  highlight: RegExp[];
  onRemoveColumn: (field: string) => void;
  onAddColumn: () => void;
  footer?: ReactNode;
  freshIds?: ReadonlySet<string>;
}) {
  const template = gridTemplate(columns);
  return (
    <div className={columns.length ? 'overflow-x-auto' : undefined}>
      <div role="table" aria-label="Logs" className="@container" style={{ minWidth: columns.length ? `${32 + columns.length * 5.75}rem` : undefined }}>
        <LogListHeader columns={columns} onRemoveColumn={onRemoveColumn} onAddColumn={onAddColumn} />
        <div role="rowgroup">
          {logs.map((log) => (
            <LogRow
              key={log.id}
              log={log}
              template={template}
              columns={columns}
              wrap={wrap}
              selected={log.id === selectedId}
              fresh={freshIds?.has(log.id)}
              onSelect={onSelect}
              highlight={highlight}
            />
          ))}
        </div>
      </div>
      {footer}
    </div>
  );
}
