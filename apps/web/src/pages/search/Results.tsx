// The results tab of /search: everything matching the query, grouped by type, with facets on the
// left, "Jump to" for pasted ids, suggestions and per-type pagination.
import { clsx } from 'clsx';
import { ArrowLeft, ArrowRight, ArrowUpRight, CircleAlert, Search, SearchX, Sparkles, Star } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import {
  isExternalUrl,
  recordOpen,
  resolveHref,
  useSearch,
  useToggleFavorite,
  type SearchFacet,
  type SearchGroup,
  type SearchHit,
} from '../../components/command/api';
import { SearchIcon } from '../../components/command/icons';
import { Highlight, HitBadges, typeLabel } from '../../components/command/parts';
import { noteRecorded } from '../../components/command/recents';
import { openPalette } from '../../components/command/registry';
import { IS_MAC } from '../../components/command/shortcuts';
import { EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { inputClass } from '../../components/form';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useDebounced } from '../../lib/hooks';
import { formatNumber } from '../../lib/format';

/** Results per group when showing every type. */
const GROUP_LIMIT = 5;
/** Results per page when one type is selected. */
const PAGE_SIZE = 20;
/** The server pages up to this offset. */
const MAX_OFFSET = 1000;

const EXAMPLES: Array<{ q: string; label: string }> = [
  { q: 'checkout', label: 'Anything named checkout' },
  { q: 'type:monitor api', label: 'Only monitors' },
  { q: 'team:mine', label: "Your teams' things" },
  { q: 'is:fav', label: 'Your favorites' },
  { q: 'down monitors', label: 'Monitors that are down' },
  { q: '@', label: 'People and teams' },
  { q: '!', label: 'Open incidents and alerts' },
  { q: 'errors in checkout last 2h', label: 'Plain language' },
];

/** Hits whose URL only changes the current page's time range make no sense on /search. */
const usable = (h: SearchHit) => !h.url.startsWith('?');

export function Results() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const q = params.get('q') ?? '';
  const types = (params.get('types') ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const filtered = types.length > 0;
  const page = Math.max(1, Math.trunc(Number(params.get('p'))) || 1);
  const offset = Math.min(MAX_OFFSET, (page - 1) * PAGE_SIZE);
  const fromBrowser = params.get('src') === 'opensearch';
  const origin = fromBrowser ? 'opensearch' : 'page';
  const hasQuery = q.trim().length > 0;

  // The box updates the URL (and so the results) shortly after typing stops.
  const [draft, setDraft] = useState(q);
  const pushed = useRef(q);
  useEffect(() => {
    if (q !== pushed.current) {
      pushed.current = q;
      setDraft(q);
    }
  }, [q]);
  const debounced = useDebounced(draft, 250);
  const update = (next: string, replace: boolean) => {
    pushed.current = next;
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (next.trim()) n.set('q', next);
        else n.delete('q');
        n.delete('p');
        n.delete('src');
        return n;
      },
      { replace },
    );
  };
  useEffect(() => {
    // Only typing (the debounced value) pushes a new query; `q` changes come from the URL.
    if (debounced.trim() !== q.trim()) update(debounced, Boolean(q));
  }, [debounced]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (draft.trim() !== q.trim()) update(draft, false);
  };

  // Every type (also the source of the facets), and the selected type's page.
  const all = useSearch({ q, limit: GROUP_LIMIT, origin, enabled: hasQuery });
  const one = useSearch({ q, types, limit: PAGE_SIZE, offset, origin, enabled: hasQuery && filtered });
  const current = filtered ? one : all;
  const data = current.data;

  // From the browser's address bar: a pasted id (trace, INC-123, a host…) opens its page directly.
  const jumped = useRef(false);
  useEffect(() => {
    if (!fromBrowser || jumped.current || !all.data || all.isPlaceholderData || all.data.q !== q) return;
    jumped.current = true;
    const target = all.data.jump.find((h) => h.url.startsWith('/'));
    if (!target) return;
    recordOpen(target, q);
    noteRecorded(target.url);
    void navigate(target.url, { replace: true });
  }, [fromBrowser, all.data, all.isPlaceholderData, q, navigate]);

  const setTypes = (next: string[]) =>
    setParams((p) => {
      const n = new URLSearchParams(p);
      if (next.length) n.set('types', next.join(','));
      else n.delete('types');
      n.delete('p');
      return n;
    });
  const setPage = (n: number) =>
    setParams((p) => {
      const x = new URLSearchParams(p);
      if (n > 1) x.set('p', String(n));
      else x.delete('p');
      return x;
    });

  const groups = (data?.groups ?? []).filter((g) => g.hits.length > 0);
  const jump = (data?.jump ?? []).filter(usable);
  const suggestions = (filtered ? [] : (data?.suggestions ?? [])).filter(usable);
  const facets = all.data?.facets ?? [];
  const shownTotal = filtered ? groups.reduce((n, g) => n + g.total, 0) : (data?.total ?? 0);
  const nothing = Boolean(data) && !current.isPlaceholderData && groups.length === 0 && jump.length === 0 && suggestions.length === 0;

  return (
    <div className="flex flex-col gap-5">
      <form onSubmit={submit} role="search" className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search className="pointer-events-none absolute left-3 size-4 text-zinc-500" />
          <input
            type="search"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Search monitors, services, incidents, people, dashboards… or paste an id"
            aria-label="Search"
            autoFocus={!hasQuery}
            autoComplete="off"
            spellCheck={false}
            className={clsx(inputClass, 'h-10 pl-9 text-sm')}
            data-testid="search-page-input"
          />
        </div>
        <Button type="button" variant="ghost" size="sm" className="shrink-0" onClick={() => openPalette(q)}>
          Open in palette <span className="font-mono text-[10px] text-zinc-500">{IS_MAC ? '⌘K' : 'Ctrl K'}</span>
        </Button>
      </form>

      {!hasQuery ? (
        <SearchTips onPick={(x) => update(x, false)} />
      ) : current.error && !data ? (
        <Card>
          <ErrorState error={current.error} onRetry={() => void current.refetch()} />
        </Card>
      ) : !data ? (
        <LoadingState label="Searching…" />
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[220px_minmax(0,1fr)]">
          <Facets facets={facets} total={all.data?.total ?? data.total} selected={types} onSelect={setTypes} />

          <div className={clsx('flex min-w-0 flex-col gap-4 transition-opacity', current.isPlaceholderData && 'opacity-60')} data-testid="search-results">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
              <span>
                <span className="tabular font-medium text-zinc-300">{formatNumber(shownTotal)}</span> {shownTotal === 1 ? 'result' : 'results'} for “
                <span className="text-zinc-300">{q}</span>”
                {filtered && ` in ${types.map((t) => facets.find((f) => f.type === t)?.label ?? typeLabel(t)).join(', ')}`}
              </span>
              <span className="tabular">{data.took} ms</span>
              {data.partial.length > 0 && (
                <span className="inline-flex items-center gap-1 text-amber-300" title={data.partial.join(', ')}>
                  <CircleAlert className="size-3.5" />
                  Some sources didn’t answer in time: {data.partial.slice(0, 3).join(', ')}
                </span>
              )}
            </div>

            {jump.length > 0 && page === 1 && (
              <ResultCard title="Jump to" icon="arrow-right" hits={jump} q={q} showType highlight />
            )}

            {nothing ? (
              <NoResults q={q} filtered={filtered} onClear={() => setTypes([])} />
            ) : filtered ? (
              groups.map((g) => (
                <ResultCard
                  key={g.type}
                  title={g.label}
                  icon={g.icon}
                  hits={g.hits}
                  q={q}
                  footer={<Pager group={g} page={page} onPage={setPage} />}
                />
              ))
            ) : (
              groups.map((g) => (
                <ResultCard
                  key={g.type}
                  title={g.label}
                  icon={g.icon}
                  count={g.total}
                  hits={g.hits}
                  q={q}
                  footer={
                    g.total > g.hits.length ? (
                      <button
                        type="button"
                        onClick={() => setTypes([g.type])}
                        className="flex w-full cursor-pointer items-center gap-1.5 px-4 py-2 text-xs font-medium text-accent-300 hover:bg-zinc-800/30 hover:text-accent-200"
                      >
                        See all {formatNumber(g.total)} {g.label.toLowerCase()}
                        <ArrowRight className="size-3.5" />
                      </button>
                    ) : undefined
                  }
                />
              ))
            )}

            {suggestions.length > 0 && <ResultCard title="Suggestions" icon="sparkles" hits={suggestions} q={q} />}
          </div>
        </div>
      )}
    </div>
  );
}

function Facets({ facets, total, selected, onSelect }: { facets: SearchFacet[]; total: number; selected: string[]; onSelect: (types: string[]) => void }) {
  const known = new Set(facets.map((f) => f.type));
  const extra = selected.filter((t) => !known.has(t));
  const row = (key: string, label: string, icon: string, count: number | null, active: boolean, onClick: () => void) => (
    <button
      key={key}
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={clsx(
        'flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors',
        active ? 'bg-accent-500/12 text-zinc-50' : 'text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-100',
      )}
    >
      <SearchIcon name={icon} className={clsx('size-3.5 shrink-0', active ? 'text-accent-300' : 'text-zinc-500')} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count !== null && <span className="tabular text-[11px] text-zinc-500">{formatNumber(count)}</span>}
    </button>
  );
  return (
    <nav aria-label="Result types" className="flex flex-row gap-1 overflow-x-auto lg:sticky lg:top-4 lg:flex-col lg:self-start" data-testid="search-facets">
      {row('all', 'All results', 'search', total, selected.length === 0, () => onSelect([]))}
      {facets.map((f) => row(f.type, f.label, f.icon, f.count, selected.includes(f.type), () => onSelect(selected.length === 1 && selected[0] === f.type ? [] : [f.type])))}
      {extra.map((t) => row(t, typeLabel(t), 'search', null, true, () => onSelect(selected.filter((x) => x !== t))))}
    </nav>
  );
}

function ResultCard({
  title,
  icon,
  count,
  hits,
  q,
  footer,
  showType,
  highlight,
}: {
  title: string;
  icon: string;
  count?: number;
  hits: SearchHit[];
  q: string;
  footer?: ReactNode;
  showType?: boolean;
  highlight?: boolean;
}) {
  return (
    <Card className={clsx('overflow-hidden', highlight && 'border-accent-500/30')}>
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
        <SearchIcon name={icon} className="size-4 text-zinc-500" />
        <h2 className="text-[13px] font-semibold text-zinc-100">{title}</h2>
        {count !== undefined && <span className="tabular rounded-full bg-zinc-800 px-1.5 py-px text-[10px] text-zinc-400">{formatNumber(count)}</span>}
      </div>
      <ul className="divide-y divide-zinc-800/50">
        {hits.map((h) => (
          <li key={`${h.type}:${h.id}`}>
            <ResultRow hit={h} q={q} showType={showType} />
          </li>
        ))}
      </ul>
      {footer && <div className="border-t border-zinc-800/70">{footer}</div>}
    </Card>
  );
}

const STARRABLE = (h: SearchHit) => h.url.startsWith('/') && !['suggestion', 'action', 'trace', 'span', 'logs', 'favorite'].includes(h.type);

function ResultRow({ hit, q, showType }: { hit: SearchHit; q: string; showType?: boolean }) {
  const location = useLocation();
  const href = resolveHref(hit.url, location);
  const external = isExternalUrl(href);
  const toggle = useToggleFavorite();
  const record = () => {
    if (external || hit.type === 'suggestion') return;
    recordOpen({ ...hit, url: href }, q);
    noteRecorded(href);
  };
  const body = (
    <>
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950/60 text-zinc-400">
        <SearchIcon name={hit.icon} className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-[13px] font-medium text-zinc-100">
            <Highlight text={hit.title} query={q} />
          </span>
          {external && <ArrowUpRight className="size-3 shrink-0 text-zinc-500" aria-label="Opens in a new tab" />}
        </span>
        {hit.subtitle && (
          <span className="block truncate text-xs text-zinc-500">
            <Highlight text={hit.subtitle} query={q} />
          </span>
        )}
        {hit.why && hit.why.length > 0 && <span className="block truncate font-mono text-[10px] text-zinc-600">{hit.why.join(' · ')}</span>}
      </span>
      <span className="hidden shrink-0 items-center gap-1.5 sm:flex">
        <HitBadges badges={hit.badges} max={3} />
      </span>
      {showType && <span className="shrink-0 text-[11px] text-zinc-500">{typeLabel(hit.type)}</span>}
      {hit.updatedAt && <RelativeTime value={hit.updatedAt} className="hidden shrink-0 text-[11px] text-zinc-500 md:inline" />}
    </>
  );
  const cls = 'flex min-w-0 flex-1 items-center gap-3 px-4 py-2.5';
  return (
    <div className="group flex items-center transition-colors hover:bg-zinc-800/25">
      {external ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className={cls}>
          {body}
        </a>
      ) : (
        <Link to={href} onClick={record} className={cls} data-testid="search-result">
          {body}
        </Link>
      )}
      {STARRABLE(hit) && (
        <button
          type="button"
          aria-pressed={Boolean(hit.favorite)}
          aria-label={hit.favorite ? `Remove ${hit.title} from favorites` : `Add ${hit.title} to favorites`}
          title={hit.favorite ? 'Remove from favorites' : 'Add to favorites'}
          disabled={toggle.isPending}
          onClick={() =>
            toggle.mutate({
              entry: { type: hit.type, entityId: hit.id, title: hit.title, subtitle: hit.subtitle, url: hit.url },
              starred: Boolean(hit.favorite),
            })
          }
          className={clsx(
            'mr-3 flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-opacity hover:bg-zinc-800 focus-visible:opacity-100',
            hit.favorite ? 'text-amber-400' : 'text-zinc-500 opacity-0 group-hover:opacity-100',
          )}
        >
          <Star className={clsx('size-3.5', hit.favorite && 'fill-amber-400')} />
        </button>
      )}
    </div>
  );
}

function Pager({ group, page, onPage }: { group: SearchGroup; page: number; onPage: (n: number) => void }) {
  const start = (page - 1) * PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(Math.min(group.total, MAX_OFFSET + PAGE_SIZE) / PAGE_SIZE));
  if (pages <= 1 && page === 1) return null;
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-2 text-xs text-zinc-500">
      <span className="tabular">
        {formatNumber(start + 1)}–{formatNumber(start + group.hits.length)} of {formatNumber(group.total)}
      </span>
      <div className="flex items-center gap-1.5">
        <Button size="xs" variant="ghost" icon={<ArrowLeft />} disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <Button size="xs" variant="ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next
          <ArrowRight className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

function NoResults({ q, filtered, onClear }: { q: string; filtered: boolean; onClear: () => void }) {
  return (
    <Card>
      <EmptyState
        icon={<SearchX />}
        title={`No results for “${q}”`}
        description={
          filtered
            ? 'Nothing of this type matches. Try all types, fewer words or a different spelling.'
            : 'Try fewer words, check the spelling, or paste an id: a trace or request id, INC-123, a host name or an IP.'
        }
        action={
          <>
            {filtered && (
              <Button size="sm" onClick={onClear}>
                Search all types
              </Button>
            )}
            <ButtonLink size="sm" variant="secondary" icon={<Sparkles />} to={`/assistant?${new URLSearchParams({ prompt: q })}`}>
              Ask the assistant
            </ButtonLink>
            <ButtonLink size="sm" variant="ghost" to="/search/help#syntax">
              Search syntax
            </ButtonLink>
          </>
        }
      />
    </Card>
  );
}

function SearchTips({ onPick }: { onPick: (q: string) => void }) {
  return (
    <Card className="p-5">
      <h2 className="text-[13px] font-semibold text-zinc-100">Search everything in Opsvorn</h2>
      <p className="mt-1 max-w-2xl text-xs leading-relaxed text-zinc-500">
        Monitors, services, incidents, alerts, people, schedules, dashboards, SLOs, hosts, APM services and more, with your favorites, your teams and recent
        activity ranked first. Paste a trace id, request id, IP or INC-123 to jump straight to it.
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        {EXAMPLES.map((x) => (
          <button
            key={x.q}
            type="button"
            onClick={() => onPick(x.q)}
            className="group flex cursor-pointer items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 px-2.5 py-1.5 text-left transition-colors hover:border-zinc-700 hover:bg-zinc-900"
          >
            <code className="font-mono text-xs text-accent-200">{x.q}</code>
            <span className="text-[11px] text-zinc-500 group-hover:text-zinc-400">{x.label}</span>
          </button>
        ))}
      </div>
      <div className="mt-4 text-xs text-zinc-500">
        <Link to="/search/help" className="text-accent-300 hover:text-accent-200">
          Search syntax and shortcuts
        </Link>
      </div>
    </Card>
  );
}
