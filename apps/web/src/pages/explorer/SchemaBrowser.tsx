// The editor's left panel: the schema catalog (tables, columns, functions), saved queries, the
// run history and examples. Clicking inserts into or loads the editor.
import { clsx } from 'clsx';
import { Bookmark, BookOpen, ChevronRight, Clock, Database, History, Lightbulb, Sigma, Table2, Trash2, Users } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { EmptyState, RelativeTime } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Badge, Button, Spinner } from '../../components/ui';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { formatMs, formatNumber, pluralize } from '../../lib/format';
import { KEY, useExamples, useHistory, useSavedQueries, type ExampleQuery, type HistoryItem, type SavedQuery, type SchemaResponse, type SchemaTable } from './api';
import { minutesLabel, StatusBadge, TypeTag } from './shared';

export type SidebarTab = 'schema' | 'saved' | 'history' | 'examples';

const TABS: Array<{ value: SidebarTab; label: string; icon: ReactNode }> = [
  { value: 'schema', label: 'Schema', icon: <Database /> },
  { value: 'saved', label: 'Saved', icon: <Bookmark /> },
  { value: 'history', label: 'History', icon: <History /> },
  { value: 'examples', label: 'Examples', icon: <Lightbulb /> },
];

export function SchemaBrowser({
  schema,
  schemaLoading,
  onInsert,
  onOpenSaved,
  onLoad,
  activeQueryId,
  className,
}: {
  schema: SchemaResponse | undefined;
  schemaLoading: boolean;
  onInsert: (text: string) => void;
  onOpenSaved: (q: SavedQuery) => void;
  onLoad: (sql: string, params?: Record<string, string>, view?: ExampleQuery['view']) => void;
  activeQueryId: string | null;
  className?: string;
}) {
  const [tab, setTab] = useState<SidebarTab>('schema');
  const [q, setQ] = useState('');
  return (
    <aside className={clsx('flex min-h-0 flex-col overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40', className)} aria-label="Schema and queries">
      <div className="grid grid-cols-4 border-b border-zinc-800" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.value}
            type="button"
            role="tab"
            aria-selected={tab === t.value}
            onClick={() => setTab(t.value)}
            className={clsx(
              '-mb-px flex cursor-pointer flex-col items-center gap-0.5 border-b-2 py-2 text-[11px] font-medium transition-colors [&_svg]:size-3.5',
              tab === t.value ? 'border-accent-500 text-zinc-100' : 'border-transparent text-zinc-500 hover:text-zinc-300',
            )}
          >
            {t.icon}
            {t.label}
          </button>
        ))}
      </div>
      <div className="border-b border-zinc-800/70 p-2">
        <SearchInput value={q} onChange={setQ} placeholder={tab === 'schema' ? 'Search tables, columns…' : 'Search…'} className="sm:w-full" />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'schema' && <SchemaTab schema={schema} loading={schemaLoading} q={q} onInsert={onInsert} />}
        {tab === 'saved' && <SavedTab q={q} onOpen={onOpenSaved} activeId={activeQueryId} />}
        {tab === 'history' && <HistoryTab q={q} onLoad={onLoad} />}
        {tab === 'examples' && <ExamplesTab q={q} onLoad={onLoad} />}
      </div>
    </aside>
  );
}

function GroupHeader({ children, count }: { children: ReactNode; count?: number }) {
  return (
    <div className="sticky top-0 z-10 flex items-center justify-between bg-zinc-900/95 px-3 pt-3 pb-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase backdrop-blur">
      <span>{children}</span>
      {count !== undefined && <span className="tabular font-normal">{count}</span>}
    </div>
  );
}

function SchemaTab({ schema, loading, q, onInsert }: { schema: SchemaResponse | undefined; loading: boolean; q: string; onInsert: (text: string) => void }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [showFns, setShowFns] = useState(false);
  const needle = q.trim().toLowerCase();
  const groups = useMemo(() => {
    const out = new Map<string, Array<{ table: SchemaTable; matchCols: boolean }>>();
    for (const t of schema?.tables ?? []) {
      const tableHit = !needle || t.name.toLowerCase().includes(needle) || t.description.toLowerCase().includes(needle);
      const colHit = Boolean(needle) && t.columns.some((c) => c.name.toLowerCase().includes(needle));
      if (!tableHit && !colHit) continue;
      const list = out.get(t.group) ?? [];
      list.push({ table: t, matchCols: colHit && !tableHit });
      out.set(t.group, list);
    }
    return [...out.entries()];
  }, [schema, needle]);
  const fns = useMemo(() => (schema?.functions ?? []).filter((f) => !needle || f.name.toLowerCase().includes(needle) || f.group.toLowerCase().includes(needle)), [schema, needle]);

  if (loading && !schema)
    return (
      <div className="flex items-center justify-center gap-2 py-10 text-xs text-zinc-500">
        <Spinner /> Loading schema…
      </div>
    );
  if (!schema) return <EmptyState compact title="Schema unavailable" />;

  const toggle = (name: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(name)) n.delete(name);
      else n.add(name);
      return n;
    });

  return (
    <div className="pb-3">
      {groups.map(([group, tables]) => (
        <div key={group}>
          <GroupHeader count={tables.length}>{group}</GroupHeader>
          {tables.map(({ table: t, matchCols }) => {
            const expanded = open.has(t.name) || matchCols;
            const cols = matchCols ? t.columns.filter((c) => c.name.toLowerCase().includes(needle)) : t.columns;
            return (
              <div key={t.name}>
                <div className="group flex items-center gap-1 px-1.5">
                  <button
                    type="button"
                    aria-label={expanded ? `Hide columns of ${t.name}` : `Show columns of ${t.name}`}
                    aria-expanded={expanded}
                    onClick={() => toggle(t.name)}
                    className="cursor-pointer rounded p-0.5 text-zinc-600 hover:bg-zinc-800 hover:text-zinc-300"
                  >
                    <ChevronRight className={clsx('size-3.5 transition-transform', expanded && 'rotate-90')} />
                  </button>
                  <button
                    type="button"
                    onClick={() => onInsert(t.name)}
                    title={`${t.description}\n\nClick to insert`}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded px-1 py-1 text-left text-xs hover:bg-zinc-800/70"
                  >
                    {t.group === 'Reference tables' ? <Users className="size-3 shrink-0 text-amber-400/80" /> : <Table2 className="size-3 shrink-0 text-zinc-500" />}
                    <span className="truncate font-mono text-zinc-200">{t.name}</span>
                    {t.time && <Clock className="size-3 shrink-0 text-zinc-600" aria-label={`time column ${t.time.column}`} />}
                    {t.rowCount !== undefined && <span className="tabular ml-auto text-[10px] text-zinc-600">{formatNumber(t.rowCount)}</span>}
                  </button>
                </div>
                {expanded && (
                  <div className="mb-1 ml-6 border-l border-zinc-800 pl-2">
                    {t.time && (
                      <p className="px-1 pt-0.5 pb-1 text-[10px] leading-snug text-zinc-600">
                        Time column <span className="font-mono text-zinc-400">{t.time.column}</span>, default window {minutesLabel(Math.round(t.time.defaultWindowMs / 60_000))}
                      </p>
                    )}
                    {cols.map((c) => (
                      <button
                        key={c.name}
                        type="button"
                        onClick={() => onInsert(c.name)}
                        title={c.description || c.name}
                        className="flex w-full cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-left text-[11.5px] hover:bg-zinc-800/70"
                      >
                        <span className={clsx('min-w-0 flex-1 truncate font-mono', t.time?.column === c.name ? 'text-amber-200' : 'text-zinc-300')}>{c.name}</span>
                        <TypeTag type={c.type} />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ))}
      {!groups.length && !fns.length && <p className="px-3 py-6 text-center text-xs text-zinc-500">Nothing matches “{q}”.</p>}
      <div>
        <GroupHeader count={fns.length}>Functions</GroupHeader>
        {!showFns && !needle ? (
          <button type="button" onClick={() => setShowFns(true)} className="mx-3 cursor-pointer text-xs text-accent-300 hover:text-accent-200">
            Show {pluralize(schema.functions.length, 'function')}
          </button>
        ) : (
          fns.map((f) => (
            <button
              key={f.name}
              type="button"
              onClick={() => onInsert(`${f.name}(`)}
              title={`${f.signature}\n\n${f.description}`}
              className="flex w-full cursor-pointer items-center gap-2 px-3 py-0.5 text-left text-[11.5px] hover:bg-zinc-800/70"
            >
              <Sigma className={clsx('size-3 shrink-0', f.kind === 'aggregate' ? 'text-sky-400' : f.kind === 'window' ? 'text-violet-400' : 'text-zinc-600')} />
              <span className="truncate font-mono text-zinc-300">{f.signature}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}

function SavedTab({ q, onOpen, activeId }: { q: string; onOpen: (q: SavedQuery) => void; activeId: string | null }) {
  const saved = useSavedQueries();
  const needle = q.trim().toLowerCase();
  const list = (saved.data ?? []).filter((s) => !needle || s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle) || s.sql.toLowerCase().includes(needle));
  if (saved.isLoading)
    return (
      <div className="flex justify-center py-10">
        <Spinner />
      </div>
    );
  if (!list.length) return <EmptyState compact icon={<Bookmark />} title={needle ? 'No matches' : 'No saved queries yet'} description={needle ? undefined : 'Save a query to reuse it, schedule it as a report or turn it into a monitor.'} />;
  return (
    <ul className="flex flex-col py-1">
      {list.map((s) => (
        <li key={s.id}>
          <button
            type="button"
            onClick={() => onOpen(s)}
            className={clsx('flex w-full cursor-pointer flex-col gap-0.5 px-3 py-2 text-left hover:bg-zinc-800/60', s.id === activeId && 'bg-accent-500/[0.08]')}
          >
            <span className="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
              <span className="truncate">{s.name}</span>
              {s.shared && (
                <Badge tone="slate" className="ml-auto">
                  shared
                </Badge>
              )}
            </span>
            {s.description && <span className="line-clamp-2 text-[11px] text-zinc-500">{s.description}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

function HistoryTab({ q, onLoad }: { q: string; onLoad: (sql: string, params?: Record<string, string>) => void }) {
  const history = useHistory();
  const clear = useAction(() => http.del('/explorer/history'), { invalidate: [[KEY, 'history']], success: 'History cleared' });
  const needle = q.trim().toLowerCase();
  const list = (history.data ?? []).filter((h: HistoryItem) => !needle || h.sql.toLowerCase().includes(needle));
  if (history.isLoading)
    return (
      <div className="flex justify-center py-10">
        <Spinner />
      </div>
    );
  if (!list.length) return <EmptyState compact icon={<History />} title={needle ? 'No matches' : 'No queries run yet'} description={needle ? undefined : 'Every query you run is kept here for 30 days.'} />;
  return (
    <div>
      <ul className="flex flex-col py-1">
        {list.map((h) => (
          <li key={h.id}>
            <button type="button" onClick={() => onLoad(h.sql, h.params)} className="flex w-full cursor-pointer flex-col gap-1 px-3 py-2 text-left hover:bg-zinc-800/60" title={h.error ?? h.sql}>
              <span className="line-clamp-2 font-mono text-[11px] break-all text-zinc-300">{h.sql.replace(/\s+/g, ' ').slice(0, 200)}</span>
              <span className="flex items-center gap-2 text-[10px] text-zinc-500">
                <StatusBadge status={h.status === 'ok' ? 'done' : h.status} label={h.status === 'ok' ? pluralize(h.rowCount, 'row') : undefined} />
                <span className="tabular">{formatMs(h.elapsedMs)}</span>
                <RelativeTime value={h.createdAt} className="ml-auto" />
              </span>
            </button>
          </li>
        ))}
      </ul>
      {!needle && (
        <div className="px-3 pb-3">
          <Button size="xs" variant="ghost" icon={<Trash2 />} loading={clear.isPending} onClick={() => clear.mutate()}>
            Clear history
          </Button>
        </div>
      )}
    </div>
  );
}

function ExamplesTab({ q, onLoad }: { q: string; onLoad: (sql: string, params?: Record<string, string>, view?: ExampleQuery['view']) => void }) {
  const examples = useExamples();
  const needle = q.trim().toLowerCase();
  const groups = useMemo(() => {
    const out = new Map<string, ExampleQuery[]>();
    for (const e of examples.data ?? []) {
      if (needle && !`${e.name} ${e.description} ${e.sql}`.toLowerCase().includes(needle)) continue;
      out.set(e.group, [...(out.get(e.group) ?? []), e]);
    }
    return [...out.entries()];
  }, [examples.data, needle]);
  if (examples.isLoading)
    return (
      <div className="flex justify-center py-10">
        <Spinner />
      </div>
    );
  if (!groups.length) return <EmptyState compact icon={<BookOpen />} title="No matches" />;
  return (
    <div className="pb-3">
      {groups.map(([group, list]) => (
        <div key={group}>
          <GroupHeader>{group}</GroupHeader>
          {list.map((e) => (
            <button key={e.id} type="button" onClick={() => onLoad(e.sql, e.params, e.view)} className="flex w-full cursor-pointer flex-col gap-0.5 px-3 py-1.5 text-left hover:bg-zinc-800/60">
              <span className="text-xs font-medium text-zinc-200">{e.name}</span>
              <span className="line-clamp-2 text-[11px] text-zinc-500">{e.description}</span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
