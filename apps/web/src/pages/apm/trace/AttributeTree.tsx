import { clsx } from 'clsx';
import { ChevronRight, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { formatSearchTerm } from '@shared/search';
import { CopyButton } from '../../../components/data';
import { SearchInput } from '../../../components/form';
import { nestAttributes } from './model';

const isGroup = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function Value({ v }: { v: unknown }) {
  if (v === null || v === undefined) return <span className="text-zinc-500 italic">null</span>;
  if (typeof v === 'number') return <span className="tabular text-sky-300">{String(v)}</span>;
  if (typeof v === 'boolean') return <span className="text-violet-300">{String(v)}</span>;
  if (typeof v === 'string') return <span className="break-all whitespace-pre-wrap text-zinc-200">{v}</span>;
  return <span className="break-all text-zinc-300">{JSON.stringify(v)}</span>;
}

const asText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

function Leaf({ name, path, value, depth, searchable }: { name: string; path: string; value: unknown; depth: number; searchable: boolean }) {
  const primitive = value === null || ['string', 'number', 'boolean'].includes(typeof value);
  const search = searchable && primitive && value !== null && String(value).length <= 200;
  return (
    <div className="group flex min-h-6 items-start gap-3 rounded px-1 py-0.5 hover:bg-zinc-800/40" style={{ paddingLeft: 4 + depth * 14 }}>
      <span className="w-40 shrink-0 truncate pt-px font-mono text-zinc-500" title={path}>
        {name}
      </span>
      <span className="min-w-0 flex-1 font-mono">
        <Value v={value} />
      </span>
      <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100">
        {search && (
          <Link
            to={`/apm/traces?spans=all&q=${encodeURIComponent(formatSearchTerm(`@${path}`, String(value)))}`}
            title="Find spans with this value"
            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
          >
            <Search className="size-3" />
          </Link>
        )}
        <CopyButton text={asText(value)} size="xs" />
      </span>
    </div>
  );
}

function Group({ name, path, value, depth, searchable, defaultOpen }: { name: string; path: string; value: Record<string, unknown>; depth: number; searchable: boolean; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const keys = Object.keys(value);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex h-6 w-full cursor-pointer items-center gap-1 rounded px-1 text-left font-mono text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200"
        style={{ paddingLeft: depth * 14 }}
        aria-expanded={open}
      >
        <ChevronRight className={clsx('size-3 shrink-0 transition-transform', open && 'rotate-90')} />
        <span className="truncate">{name}</span>
        <span className="text-[10px] text-zinc-600">{keys.length}</span>
      </button>
      {open && <Entries value={value} prefix={path} depth={depth + 1} searchable={searchable} defaultOpen={defaultOpen} />}
    </div>
  );
}

function Entries({ value, prefix, depth, searchable, defaultOpen }: { value: Record<string, unknown>; prefix: string; depth: number; searchable: boolean; defaultOpen: boolean }) {
  const keys = Object.keys(value).sort((a, b) => Number(isGroup(value[a])) - Number(isGroup(value[b])) || a.localeCompare(b));
  return (
    <>
      {keys.map((k) => {
        const v = value[k];
        const path = prefix ? `${prefix}.${k}` : k;
        return isGroup(v) ? (
          <Group key={k} name={k} path={path} value={v} depth={depth} searchable={searchable} defaultOpen={defaultOpen} />
        ) : (
          <Leaf key={k} name={k} path={path} value={v} depth={depth} searchable={searchable} />
        );
      })}
    </>
  );
}

/**
 * Span attributes as a tree: dotted keys are nested ("http.method" under "http"), values are typed
 * and copyable, and primitive values link to a span search for the same attribute value.
 */
export function AttributeTree({ attrs, searchable = true, empty = 'No attributes.' }: { attrs: Record<string, unknown>; searchable?: boolean; empty?: string }) {
  const [filter, setFilter] = useState('');
  const keys = Object.keys(attrs);
  const tree = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const flat = f ? Object.fromEntries(Object.entries(attrs).filter(([k, v]) => k.toLowerCase().includes(f) || asText(v).toLowerCase().includes(f))) : attrs;
    return nestAttributes(flat);
  }, [attrs, filter]);
  if (!keys.length) return <div className="py-6 text-center text-xs text-zinc-500">{empty}</div>;
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        {keys.length > 8 && <SearchInput value={filter} onChange={setFilter} placeholder="Filter attributes…" className="flex-1" />}
        <CopyButton text={JSON.stringify(attrs, null, 2)} label="Copy JSON" size="xs" className={keys.length > 8 ? undefined : 'ml-auto'} />
      </div>
      <div className="text-xs">
        {Object.keys(tree).length ? (
          <Entries value={tree} prefix="" depth={0} searchable={searchable} defaultOpen={keys.length <= 80 || Boolean(filter)} />
        ) : (
          <div className="py-4 text-center text-zinc-500">No attributes match “{filter}”.</div>
        )}
      </div>
    </div>
  );
}
