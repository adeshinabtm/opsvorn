import { clsx } from 'clsx';
import { ArrowRight, Siren, Star } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Tabs } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Badge } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { ChannelIcon } from './ChannelIcon';
import type { Catalog, CatalogChannel } from './notifyApi';

/** Search score: label prefix beats label substring beats keyword, type and description matches. */
function score(c: CatalogChannel, q: string): number {
  const label = c.label.toLowerCase();
  if (label.startsWith(q)) return 4;
  if (label.split(/[^a-z0-9]+/).some((w) => w.startsWith(q))) return 3;
  if (label.includes(q) || c.type.includes(q.replace(/\s+/g, '_'))) return 2;
  if (c.keywords.some((k) => k.toLowerCase().startsWith(q))) return 1.5;
  if (c.description.toLowerCase().includes(q) || c.category.includes(q)) return 1;
  return 0;
}

export function searchCatalog(channels: CatalogChannel[], query: string): CatalogChannel[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return channels;
  return channels
    .map((c) => ({ c, s: terms.reduce((sum, t) => (sum < 0 ? sum : score(c, t) ? sum + score(c, t) : -1), 0) }))
    .filter((r) => r.s > 0)
    .sort((a, b) => b.s - a.s || Number(b.c.popular) - Number(a.c.popular) || a.c.label.localeCompare(b.c.label))
    .map((r) => r.c);
}

function Tile({ entry, onPick }: { entry: CatalogChannel; onPick: (c: CatalogChannel) => void }) {
  return (
    <button
      type="button"
      onClick={() => onPick(entry)}
      data-type={entry.type}
      className="focus-ring group flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-zinc-900"
    >
      <ChannelIcon type={entry.type} label={entry.label} category={entry.category} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-[13px] font-medium text-zinc-100">{entry.label}</span>
          {entry.popular && <Star className="size-3 shrink-0 fill-amber-400/80 text-amber-400/80" aria-label="Popular" />}
        </span>
        <span className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-zinc-500" title={entry.description}>
          {entry.description}
        </span>
        {entry.pagingOnly && (
          <span className="mt-1.5 flex">
            <Badge tone="rose" icon={<Siren />} title="Pages people or opens incidents, so it only receives alerts (never notices)">
              Alerts only
            </Badge>
          </span>
        )}
      </span>
      <ArrowRight className="mt-1 size-3.5 shrink-0 text-zinc-600 transition-colors group-hover:text-accent-300" />
    </button>
  );
}

function Grid({ items, onPick }: { items: CatalogChannel[]; onPick: (c: CatalogChannel) => void }) {
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((c) => (
        <Tile key={c.type} entry={c} onPick={onPick} />
      ))}
    </div>
  );
}

function Section({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="flex items-center gap-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">
        {title}
        <span className="tabular font-normal text-zinc-600">{count}</span>
      </h3>
      {children}
    </section>
  );
}

/** The searchable, categorized list of every channel type. */
export function CatalogPicker({ catalog, onPick }: { catalog: Catalog; onPick: (c: CatalogChannel) => void }) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState('all');
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of catalog.channels) m.set(c.category, (m.get(c.category) ?? 0) + 1);
    return m;
  }, [catalog.channels]);
  const categories = catalog.categories.filter((c) => counts.get(c.id));
  const inTab = tab === 'all' ? catalog.channels : catalog.channels.filter((c) => c.category === tab);
  const results = searchCatalog(inTab, query);
  const searching = query.trim().length > 0;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <SearchInput value={query} onChange={setQuery} placeholder={`Search ${pluralize(catalog.channels.length, 'channel')}…`} autoFocus className="sm:w-80" />
        <span className="text-xs text-zinc-500">
          {searching ? `${results.length} of ${catalog.channels.length}` : pluralize(catalog.channels.length, 'channel')} · every one previews exactly what it sends
        </span>
      </div>
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[{ value: 'all', label: 'All', count: catalog.channels.length }, ...categories.map((c) => ({ value: c.id, label: c.label, count: counts.get(c.id) ?? 0 }))]}
      />
      <div className={clsx('flex max-h-[62vh] flex-col gap-5 overflow-y-auto pr-1 pb-1')}>
        {!results.length ? (
          <p className="py-10 text-center text-xs text-zinc-500">No channels match “{query}”. Try the Custom HTTP request channel for anything with an API.</p>
        ) : searching || tab !== 'all' ? (
          <Grid items={results} onPick={onPick} />
        ) : (
          <>
            <Section title="Popular" count={results.filter((c) => c.popular).length}>
              <Grid items={results.filter((c) => c.popular)} onPick={onPick} />
            </Section>
            {categories.map((cat) => {
              const items = results.filter((c) => c.category === cat.id && !c.popular);
              return items.length ? (
                <Section key={cat.id} title={cat.label} count={items.length}>
                  <Grid items={items} onPick={onPick} />
                </Section>
              ) : null;
            })}
          </>
        )}
      </div>
    </div>
  );
}
