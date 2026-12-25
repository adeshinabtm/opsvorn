// Log side panel: message, reserved fields, tags and an attribute tree whose values can be added
// to the query or the list columns, plus the surrounding logs ("context") and trace links.
import { LOG_PIPELINE_ERRORS_ATTRIBUTE, LOG_TRUNCATED_ATTRIBUTE, type LogEntry } from '@shared/logs';
import { formatSearchTerm } from '@shared/search';
import { clsx } from 'clsx';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Columns3,
  Copy,
  ExternalLink,
  FileJson,
  ListTree,
  Shapes,
  SquareMinus,
  SquarePlus,
  TriangleAlert,
  Waypoints,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { copyText, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { setSearchTerm } from '../../components/searchbar';
import { ButtonLink, IconButton, Kbd } from '../../components/ui';
import { pressable } from '../../lib/press';
import { toast } from '../../lib/toast';
import { useLogContext, useLogEntry } from './api';
import { explorerUrl, formatLogTime, Highlighted, StatusPill, statusMeta } from './common';
import { isQueryableField } from './query';

const MINUTE = 60_000;

export interface LogNavigation {
  prev?: () => void;
  next?: () => void;
  /** "12 of 300" */
  position?: string;
}

async function copy(text: string, what = 'Value') {
  if (await copyText(text)) toast.success(`${what} copied`);
  else toast.error('Could not copy to the clipboard');
}

export function LogDetailDrawer({
  id,
  initial,
  onClose,
  nav,
  query,
  onQuery,
  columns,
  onAddColumn,
  onSelect,
  highlight,
}: {
  id: string | null;
  initial?: LogEntry;
  onClose: () => void;
  nav: LogNavigation;
  query: string;
  onQuery: (q: string) => void;
  columns: string[];
  onAddColumn: (field: string) => void;
  onSelect: (id: string) => void;
  highlight: RegExp[];
}) {
  const entry = useLogEntry(id, initial);
  const log = entry.data;
  const [tab, setTab] = useState<'details' | 'context'>('details');

  useEffect(() => {
    if (!id) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))) return;
      if ((e.key === 'j' || e.key === 'ArrowDown') && nav.next) {
        e.preventDefault();
        nav.next();
      } else if ((e.key === 'k' || e.key === 'ArrowUp') && nav.prev) {
        e.preventDefault();
        nav.prev();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [id, nav]);

  const filter = (field: string, value: string, mode: 'include' | 'exclude') => onQuery(setSearchTerm(query, field, value, mode));

  return (
    <Drawer
      open={Boolean(id)}
      onClose={onClose}
      size="lg"
      title={
        log ? (
          <span className="flex items-center gap-2">
            <StatusPill status={log.status} />
            <span className="truncate">{log.service ?? log.host ?? 'Log'}</span>
          </span>
        ) : (
          'Log'
        )
      }
      description={
        log ? (
          <span className="flex flex-wrap items-center gap-x-2">
            <span className="font-mono">{formatLogTime(log.timestamp)}</span>
            <span className="text-zinc-600">·</span>
            <RelativeTime value={log.timestamp} />
            {log.host && (
              <>
                <span className="text-zinc-600">·</span>
                <span className="font-mono">{log.host}</span>
              </>
            )}
          </span>
        ) : undefined
      }
    >
      {entry.error ? (
        <ErrorState error={entry.error} onRetry={() => void entry.refetch()} />
      ) : !log ? (
        <LoadingState />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-md border border-zinc-800">
              <IconButton label="Newer log (k)" size="sm" disabled={!nav.prev} onClick={nav.prev}>
                <ChevronUp />
              </IconButton>
              <IconButton label="Older log (j)" size="sm" disabled={!nav.next} onClick={nav.next}>
                <ChevronDown />
              </IconButton>
            </div>
            {nav.position && (
              <span className="hidden items-center gap-1 text-[11px] text-zinc-500 sm:flex">
                {nav.position} · <Kbd>j</Kbd>
                <Kbd>k</Kbd>
              </span>
            )}
            <span className="flex-1" />
            {log.traceId && (
              <ButtonLink
                size="sm"
                variant="secondary"
                icon={<Waypoints />}
                to={`/apm/traces/${encodeURIComponent(log.traceId)}${log.spanId ? `?span=${encodeURIComponent(log.spanId)}` : ''}`}
              >
                View trace
              </ButtonLink>
            )}
            {log.fingerprint && (
              <ButtonLink size="sm" variant="ghost" icon={<Shapes />} to={explorerUrl(`fingerprint:${log.fingerprint}`)} title="Logs with the same pattern">
                Similar
              </ButtonLink>
            )}
            <IconButton label="Copy as JSON" size="sm" onClick={() => void copy(JSON.stringify(log, null, 2), 'Log JSON')}>
              <FileJson />
            </IconButton>
          </div>

          <SegmentedControl
            size="sm"
            value={tab}
            onChange={(v) => setTab(v as 'details' | 'context')}
            options={[
              { value: 'details', label: 'Details', icon: <ListTree /> },
              { value: 'context', label: 'Context', icon: <Columns3 /> },
            ]}
          />

          {tab === 'details' ? (
            <LogDetails log={log} filter={filter} columns={columns} onAddColumn={onAddColumn} highlight={highlight} />
          ) : (
            <LogContext id={log.id} onSelect={onSelect} />
          )}
        </div>
      )}
    </Drawer>
  );
}

function LogDetails({
  log,
  filter,
  columns,
  onAddColumn,
  highlight,
}: {
  log: LogEntry;
  filter: (field: string, value: string, mode: 'include' | 'exclude') => void;
  columns: string[];
  onAddColumn: (field: string) => void;
  highlight: RegExp[];
}) {
  const pipelineErrors = log.attributes[LOG_PIPELINE_ERRORS_ATTRIBUTE];
  const truncated = log.attributes[LOG_TRUNCATED_ATTRIBUTE];
  const reserved: Array<[string, string, string | null]> = [
    ['Host', 'host', log.host],
    ['Service', 'service', log.service],
    ['Source', 'source', log.source],
    ['Env', 'env', log.env],
    ['Trace ID', 'trace_id', log.traceId],
    ['Span ID', 'span_id', log.spanId],
  ];
  const tags = Object.entries(log.tags).sort(([a], [b]) => a.localeCompare(b));
  const attrCount = Object.keys(log.attributes).length;

  return (
    <div className="space-y-4">
      <section>
        <div className="mb-1.5 flex items-center justify-between">
          <h3 className="text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">Message</h3>
          <IconButton label="Copy message" size="sm" onClick={() => void copy(log.message, 'Message')}>
            <Copy />
          </IconButton>
        </div>
        <pre
          className={clsx(
            'max-h-80 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-[12px] leading-relaxed break-words whitespace-pre-wrap text-zinc-200',
            'border-l-[3px]',
          )}
          style={{ borderLeftColor: statusMeta(log.status).color }}
        >
          <Highlighted text={log.message || '(empty message)'} patterns={highlight} />
        </pre>
        {(pipelineErrors !== undefined || truncated !== undefined) && (
          <div className="mt-2 space-y-1">
            {truncated !== undefined && (
              <p className="flex items-center gap-1.5 text-[11px] text-amber-300/90">
                <TriangleAlert className="size-3" /> Truncated at intake: {Array.isArray(truncated) ? truncated.join(', ') : String(truncated)}
              </p>
            )}
            {pipelineErrors !== undefined && (
              <p className="flex items-center gap-1.5 text-[11px] text-amber-300/90">
                <TriangleAlert className="size-3" /> Pipeline errors: {Array.isArray(pipelineErrors) ? pipelineErrors.join('; ') : String(pipelineErrors)}
              </p>
            )}
          </div>
        )}
      </section>

      <section className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 sm:grid-cols-3">
        {reserved.map(([label, field, value]) => (
          <div key={field} className="min-w-0">
            <div className="text-[10.5px] text-zinc-500">{label}</div>
            {value ? (
              <ValueActions value={value} onFilter={(mode) => filter(field, value, mode)} onCopy={() => void copy(value)}>
                <span className="truncate font-mono text-[12px] text-zinc-200">{value}</span>
              </ValueActions>
            ) : (
              <span className="text-[12px] text-zinc-600">—</span>
            )}
          </div>
        ))}
      </section>

      <section>
        <h3 className="mb-1.5 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">Tags {tags.length > 0 && <span className="text-zinc-600">{tags.length}</span>}</h3>
        {tags.length === 0 ? (
          <p className="text-xs text-zinc-600">No tags</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {tags.map(([k, v]) => (
              <TagChip
                key={k}
                tag={k}
                value={v}
                onFilter={(mode) => filter(k, v, mode)}
                onColumn={columns.includes(k) || !isQueryableField(k) ? undefined : () => onAddColumn(k)}
              />
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="mb-1.5 flex items-center justify-between">
          <h3 className="text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">
            Attributes {attrCount > 0 && <span className="text-zinc-600">{attrCount}</span>}
          </h3>
          {attrCount > 0 && (
            <IconButton label="Copy attributes as JSON" size="sm" onClick={() => void copy(JSON.stringify(log.attributes, null, 2), 'Attributes')}>
              <Copy />
            </IconButton>
          )}
        </div>
        {attrCount === 0 ? (
          <p className="text-xs text-zinc-600">No attributes</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 py-1.5 font-mono text-[12px]">
            <AttributeNode value={log.attributes} path={[]} depth={0} filter={filter} columns={columns} onAddColumn={onAddColumn} />
          </div>
        )}
      </section>
    </div>
  );
}

/** Hover actions for a value: add to the query, exclude, copy. */
function ValueActions({
  value,
  children,
  onFilter,
  onCopy,
  onColumn,
}: {
  value: string;
  children: ReactNode;
  onFilter?: (mode: 'include' | 'exclude') => void;
  onCopy: () => void;
  onColumn?: () => void;
}) {
  return (
    <div className="group/act flex min-w-0 items-center gap-1" title={value}>
      {children}
      <span className="invisible flex shrink-0 items-center group-hover/act:visible">
        {onFilter && (
          <>
            <ActionButton label="Filter by this value" onClick={() => onFilter('include')}>
              <SquarePlus />
            </ActionButton>
            <ActionButton label="Exclude this value" onClick={() => onFilter('exclude')}>
              <SquareMinus />
            </ActionButton>
          </>
        )}
        {onColumn && (
          <ActionButton label="Add as a list column" onClick={onColumn}>
            <Columns3 />
          </ActionButton>
        )}
        <ActionButton label="Copy" onClick={onCopy}>
          <Copy />
        </ActionButton>
      </span>
    </div>
  );
}

function ActionButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="cursor-pointer rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-100 [&_svg]:size-3.5"
    >
      {children}
    </button>
  );
}

function TagChip({ tag, value, onFilter, onColumn }: { tag: string; value: string; onFilter: (mode: 'include' | 'exclude') => void; onColumn?: () => void }) {
  return (
    <span className="group/act inline-flex max-w-full items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 py-0.5 pr-1 pl-2 font-mono text-[11.5px]">
      <span className="text-zinc-500">{tag}:</span>
      <span className="truncate text-zinc-200">{value}</span>
      <span className="hidden items-center group-hover/act:flex">
        <ActionButton label="Filter by this tag" onClick={() => onFilter('include')}>
          <SquarePlus />
        </ActionButton>
        <ActionButton label="Exclude this tag" onClick={() => onFilter('exclude')}>
          <SquareMinus />
        </ActionButton>
        {onColumn && (
          <ActionButton label="Add as a list column" onClick={onColumn}>
            <Columns3 />
          </ActionButton>
        )}
        <ActionButton label="Copy" onClick={() => void copy(formatSearchTerm(tag, value), 'Tag')}>
          <Copy />
        </ActionButton>
      </span>
    </span>
  );
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function AttributeNode({
  value,
  path,
  depth,
  filter,
  columns,
  onAddColumn,
}: {
  value: Record<string, unknown> | unknown[];
  path: string[];
  depth: number;
  filter: (field: string, value: string, mode: 'include' | 'exclude') => void;
  columns: string[];
  onAddColumn: (field: string) => void;
}) {
  const entries: Array<[string, unknown]> = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value);
  const inArray = Array.isArray(value);
  return (
    <div>
      {entries.map(([key, v]) => (
        <AttributeEntry
          key={key}
          name={key}
          value={v}
          path={[...path, key]}
          depth={depth}
          inArray={inArray}
          filter={filter}
          columns={columns}
          onAddColumn={onAddColumn}
        />
      ))}
    </div>
  );
}

function AttributeEntry({
  name,
  value,
  path,
  depth,
  inArray,
  filter,
  columns,
  onAddColumn,
}: {
  name: string;
  value: unknown;
  path: string[];
  depth: number;
  inArray: boolean;
  filter: (field: string, value: string, mode: 'include' | 'exclude') => void;
  columns: string[];
  onAddColumn: (field: string) => void;
}) {
  const nested = isPlainObject(value) || Array.isArray(value);
  const [open, setOpen] = useState(depth < 2);
  const indent = { paddingLeft: `${0.75 + depth * 1}rem` };
  if (nested) {
    const size = Array.isArray(value) ? value.length : Object.keys(value as object).length;
    return (
      <div>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="flex w-full cursor-pointer items-center gap-1 py-[2px] pr-3 text-left hover:bg-zinc-800/40"
          style={indent}
        >
          <ChevronRight className={clsx('size-3 shrink-0 text-zinc-500 transition-transform', open && 'rotate-90')} />
          <span className="text-sky-300/90">{name}</span>
          <span className="text-zinc-600">{Array.isArray(value) ? `[${size}]` : `{${size}}`}</span>
        </button>
        {open && <AttributeNode value={value as Record<string, unknown> | unknown[]} path={path} depth={depth + 1} filter={filter} columns={columns} onAddColumn={onAddColumn} />}
      </div>
    );
  }
  const field = `@${path.join('.')}`;
  const queryable = !inArray && isQueryableField(field) && value !== null && value !== undefined;
  const text = value === null ? 'null' : typeof value === 'string' ? value : String(value);
  return (
    <div className="flex items-start gap-1 py-[2px] pr-2 hover:bg-zinc-800/40" style={indent}>
      <span className="w-3 shrink-0" />
      <span className="shrink-0 text-sky-300/90">{name}:</span>
      <ValueActions
        value={text}
        onFilter={queryable ? (mode) => filter(field, text, mode) : undefined}
        onColumn={queryable && !columns.includes(field) ? () => onAddColumn(field) : undefined}
        onCopy={() => void copy(text)}
      >
        <LeafValue value={value} />
      </ValueActions>
    </div>
  );
}

function LeafValue({ value }: { value: unknown }) {
  const [full, setFull] = useState(false);
  if (value === null || value === undefined) return <span className="text-zinc-500">null</span>;
  if (typeof value === 'number') return <span className="text-amber-200">{value}</span>;
  if (typeof value === 'boolean') return <span className="text-violet-300">{String(value)}</span>;
  const s = String(value);
  const long = s.length > 600;
  return (
    <span className="min-w-0 break-all whitespace-pre-wrap text-emerald-200/90">
      {long && !full ? `${s.slice(0, 600)}…` : s}
      {long && (
        <button type="button" onClick={() => setFull((f) => !f)} className="ml-1 cursor-pointer text-[11px] text-accent-300 hover:text-accent-200">
          {full ? 'less' : `+${s.length - 600} chars`}
        </button>
      )}
    </span>
  );
}

function LogContext({ id, onSelect }: { id: string; onSelect: (id: string) => void }) {
  const ctx = useLogContext(id);
  const current = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ctx.data) current.current?.scrollIntoView({ block: 'center' });
  }, [ctx.data]);
  const rows = useMemo(() => (ctx.data ? [...ctx.data.before, ctx.data.log, ...ctx.data.after] : []), [ctx.data]);
  if (ctx.error) return <ErrorState error={ctx.error} onRetry={() => void ctx.refetch()} />;
  if (!ctx.data) return <LoadingState label="Loading surrounding logs…" />;
  const { log, by } = ctx.data;
  const t = new Date(log.timestamp).getTime();
  const scope = by === 'host' ? `host:${log.host}` : by === 'service' ? `service:${log.service}` : '';
  const scopeQuery = by === 'host' && log.host ? formatSearchTerm('host', log.host) : by === 'service' && log.service ? formatSearchTerm('service', log.service) : '';
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span>
          {ctx.data.before.length} older and {ctx.data.after.length} newer logs {scope ? <>from <span className="font-mono text-zinc-300">{scope}</span></> : 'from all sources'}
        </span>
        <Link
          to={`${explorerUrl(scopeQuery, t - 5 * MINUTE, t + 5 * MINUTE)}&log=${encodeURIComponent(log.id)}`}
          className="inline-flex items-center gap-1 text-accent-300 hover:text-accent-200"
        >
          Open in explorer <ExternalLink className="size-3" />
        </Link>
      </div>
      <div className="max-h-[60vh] overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950 font-mono text-[11.5px]">
        {rows.map((r) => {
          const isCurrent = r.id === log.id;
          return (
            <div
              key={r.id}
              ref={isCurrent ? current : undefined}
              {...(!isCurrent && pressable(() => onSelect(r.id)))}
              className={clsx(
                'relative flex gap-2 border-b border-zinc-900 py-[3px] pr-2 pl-3 leading-[17px]',
                isCurrent ? 'bg-accent-500/15' : 'cursor-pointer hover:bg-zinc-800/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-400',
              )}
            >
              <span className={clsx('absolute inset-y-0 left-0 w-[3px]', statusMeta(r.status).bar)} />
              <span className="shrink-0 text-zinc-500 tabular-nums">{formatLogTime(r.timestamp).slice(-12)}</span>
              {by !== 'service' && <span className="w-20 shrink-0 truncate text-zinc-400">{r.service ?? '—'}</span>}
              <span className={clsx('min-w-0 break-words whitespace-pre-wrap', isCurrent ? 'text-zinc-50' : 'text-zinc-300')}>
                {r.message.length > 2000 ? `${r.message.slice(0, 2000)}…` : r.message}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
