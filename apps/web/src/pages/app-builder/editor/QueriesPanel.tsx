// The editor's bottom panel: the query list and editor, and the State tab.
import { PROVIDER_CATEGORIES, queryKind, type ProviderInfo } from '@shared/appbuilder';
import type { Scope } from '@shared/appbuilder-expr';
import { clsx } from 'clsx';
import { ChevronDown, ChevronUp, Database, Plus, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { SearchInput } from '../../../components/form';
import { Popover } from '../../../components/overlay';
import { Button, IconButton, Spinner } from '../../../components/ui';
import { categoryLabel } from '../../../lib/format';
import type { AppRuntime } from '../runtime/store';
import { addQuery } from './ops';
import { QueryEditor } from './QueryEditor';
import { StatePanel } from './StatePanel';
import type { EditorState } from './useEditor';

export type BottomTab = 'queries' | 'state';

/** Below this width the query result moves from a side pane into a tab. */
const WIDE_PANEL = 900;

/** True while the element is at least `min` pixels wide. */
function useWide<T extends HTMLElement>(min: number) {
  const ref = useRef<T>(null);
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWide((e?.contentRect.width ?? min) >= min));
    ro.observe(el);
    return () => ro.disconnect();
  }, [min]);
  return [ref, wide] as const;
}

function NewQueryMenu({ providers, onPick }: { providers: ProviderInfo[]; onPick: (p: ProviderInfo) => void }) {
  const [q, setQ] = useState('');
  const match = (p: ProviderInfo) => !q || `${p.label} ${p.id} ${categoryLabel(p.category)} ${p.description}`.toLowerCase().includes(q.toLowerCase());
  return (
    <Popover
      width="w-[340px]"
      className="top-auto! mt-0! bottom-full mb-1 p-0!"
      trigger={({ toggle }) => (
        <Button size="xs" variant="secondary" icon={<Plus />} onClick={toggle}>
          New
        </Button>
      )}
    >
      {(close) => (
        <div className="flex max-h-[60vh] flex-col">
          <div className="border-b border-zinc-800 p-2">
            <SearchInput value={q} onChange={setQ} placeholder="Search resources…" className="sm:w-full!" />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1">
            {PROVIDER_CATEGORIES.map((cat) => {
              const list = providers.filter((p) => p.category === cat && match(p));
              if (!list.length) return null;
              return (
                <div key={cat} className="py-1">
                  <div className="px-2 py-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{categoryLabel(cat)}</div>
                  {list.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => (onPick(p), close())}
                      className="flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-zinc-800/70"
                    >
                      {p.kind === 'action' ? <Zap className="mt-0.5 size-3.5 shrink-0 text-amber-400" /> : <Database className="mt-0.5 size-3.5 shrink-0 text-sky-400" />}
                      <span className="min-w-0">
                        <span className="block text-xs font-medium text-zinc-100">{p.label}</span>
                        <span className="block truncate text-[11px] text-zinc-500">{p.description}</span>
                      </span>
                    </button>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Popover>
  );
}

function QueryList({ ed, rt, providers, selected, onSelect, compact }: { ed: EditorState; rt: AppRuntime; providers: ProviderInfo[]; selected: string | null; onSelect: (id: string) => void; compact: boolean }) {
  const [filter, setFilter] = useState('');
  const pmap = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const list = ed.def.queries.filter((q) => !filter || q.id.toLowerCase().includes(filter.toLowerCase()) || q.provider.includes(filter.toLowerCase()));
  return (
    <div className={clsx('flex shrink-0 flex-col border-r border-zinc-800', compact ? 'w-40' : 'w-56')}>
      <div className="flex items-center gap-1.5 border-b border-zinc-800 p-1.5">
        <div className="min-w-0 flex-1">
          <SearchInput value={filter} onChange={setFilter} placeholder="Filter…" className="sm:w-full!" />
        </div>
        <NewQueryMenu
          providers={providers}
          onPick={(p) => {
            const res = addQuery(ed.def, p);
            ed.apply(() => res.def);
            onSelect(res.id);
          }}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {!list.length && <div className="p-3 text-center text-[11px] text-zinc-500">{ed.def.queries.length ? 'No match' : 'No queries yet. Add one to read data or take actions.'}</div>}
        {list.map((q) => {
          const st = rt.queries[q.id];
          const action = queryKind(q, pmap) === 'action';
          return (
            <button
              key={q.id}
              type="button"
              title={compact ? `${q.id} · ${q.trigger}` : undefined}
              onClick={() => onSelect(q.id)}
              className={clsx('flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left', selected === q.id ? 'bg-accent-500/15 text-zinc-50' : 'text-zinc-300 hover:bg-zinc-800/60')}
            >
              {action ? <Zap className="size-3.5 shrink-0 text-amber-400" /> : <Database className="size-3.5 shrink-0 text-sky-400" />}
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{q.id}</span>
              {st?.loading ? (
                <Spinner className="size-3" />
              ) : st?.status === 'error' ? (
                <span className="size-1.5 rounded-full bg-rose-400" title={st.error ?? 'Failed'} />
              ) : st?.status === 'pending_approval' ? (
                <span className="size-1.5 rounded-full bg-amber-400" title="Waiting for approval" />
              ) : st?.status === 'ok' ? (
                <span className="size-1.5 rounded-full bg-emerald-400" title={`${st.durationMs ?? 0} ms`} />
              ) : null}
              {!compact && <span className="text-[10px] text-zinc-500">{q.trigger}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function BottomPanel(props: {
  ed: EditorState;
  rt: AppRuntime;
  providers: ProviderInfo[];
  scope: Scope;
  tab: BottomTab;
  onTab: (t: BottomTab) => void;
  query: string | null;
  onQuery: (id: string | null) => void;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const { ed, rt, providers, scope, tab, onTab, query, onQuery, open, onOpen } = props;
  useSyncExternalStore(rt.subscribe, rt.getVersion);
  const [height, setHeight] = useState(320);
  const [rootRef, wide] = useWide<HTMLDivElement>(WIDE_PANEL);
  const drag = useRef<{ y: number; h: number } | null>(null);
  const q = ed.def.queries.find((x) => x.id === query) ?? null;
  const tabBtn = (t: BottomTab, label: string, n: number) => (
    <button type="button" onClick={() => (onTab(t), onOpen(true))} className={clsx('cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium', open && tab === t ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-400 hover:text-zinc-200')}>
      {label} <span className="text-zinc-500">{n}</span>
    </button>
  );
  return (
    <div ref={rootRef} className="flex min-w-0 shrink-0 flex-col overflow-x-clip border-t border-zinc-800 bg-zinc-925" style={open ? { height } : undefined}>
      {open && (
        <div
          className="h-1 shrink-0 cursor-row-resize bg-transparent hover:bg-accent-500/40"
          onPointerDown={(e) => {
            drag.current = { y: e.clientY, h: height };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => drag.current && setHeight(Math.min(Math.round(window.innerHeight * 0.7), Math.max(160, drag.current.h - (e.clientY - drag.current.y))))}
          onPointerUp={() => (drag.current = null)}
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize panel"
        />
      )}
      <div className="flex items-center gap-1 border-b border-zinc-800 px-2 py-1">
        {tabBtn('queries', 'Queries', ed.def.queries.length)}
        {tabBtn('state', 'State', ed.def.state.length)}
        <IconButton size="sm" className="ml-auto" label={open ? 'Collapse panel' : 'Expand panel'} onClick={() => onOpen(!open)}>
          {open ? <ChevronDown /> : <ChevronUp />}
        </IconButton>
      </div>
      {open && tab === 'queries' && (
        <div className="flex min-h-0 flex-1">
          <QueryList ed={ed} rt={rt} providers={providers} selected={q?.id ?? null} onSelect={onQuery} compact={!wide} />
          {q ? (
            <QueryEditor key={q.id} q={q} ed={ed} rt={rt} providers={providers} scope={scope} onSelect={onQuery} wide={wide} />
          ) : (
            <div className="flex flex-1 items-center justify-center text-xs text-zinc-500">Pick a query on the left, or add one with New.</div>
          )}
        </div>
      )}
      {open && tab === 'state' && <StatePanel ed={ed} rt={rt} scope={scope} />}
    </div>
  );
}
