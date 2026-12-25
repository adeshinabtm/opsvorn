// The analytics tab of /search (admins): what people search for, what finds nothing, how fast
// search is, and the state of the search index.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Activity, Database, MousePointerClick, RefreshCw, Search, SearchX, Timer, Users } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { searchApi, useSearchAnalytics, useSearchProviders, type IndexStatus, type SearchAnalytics } from '../../components/command/api';
import { typeLabel } from '../../components/command/parts';
import { QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { formatMs, formatNumber, formatPct, pluralize } from '../../lib/format';
import { toast } from '../../lib/toast';

const RANGES = [
  { value: '1', label: '24 hours' },
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
] as const;
type Range = (typeof RANGES)[number]['value'];

const searchLink = (q: string) => `/search?${new URLSearchParams({ q })}`;

export function AnalyticsTab() {
  const [range, setRange] = useState<Range>('7');
  const analytics = useSearchAnalytics(Number(range));
  return (
    <div className="flex flex-col gap-5" data-testid="search-analytics">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-zinc-500">Searches from the palette, this page, the API and the browser’s address bar. Queries are stored for 30 days.</p>
        <SegmentedControl<Range> size="sm" value={range} onChange={setRange} options={RANGES.map((r) => ({ value: r.value, label: r.label }))} />
      </div>
      <QueryState query={analytics}>{(a) => <Report a={a} />}</QueryState>
      <IndexCard />
    </div>
  );
}

function Report({ a }: { a: SearchAnalytics }) {
  const t = a.totals;
  const zeroRate = t.searches ? t.zeroResults / t.searches : 0;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Searches" value={formatNumber(t.searches)} icon={<Search />} sub={`${formatNumber(t.users)} ${t.users === 1 ? 'person' : 'people'}`} />
        <Stat
          label="Found nothing"
          value={formatPct(zeroRate * 100, 1)}
          icon={<SearchX />}
          tone={zeroRate > 0.2 ? 'amber' : 'neutral'}
          sub={pluralize(t.zeroResults, 'search', 'searches')}
        />
        <Stat label="Opened a result" value={formatPct(t.clickThrough * 100, 1)} icon={<MousePointerClick />} sub={pluralize(t.clicked, 'search', 'searches')} />
        <Stat label="Median time" value={formatMs(t.p50Ms)} icon={<Timer />} tone={t.p50Ms > 100 ? 'amber' : 'emerald'} sub="server side" />
        <Stat label="p95 time" value={formatMs(t.p95Ms)} icon={<Activity />} tone={t.p95Ms > 300 ? 'amber' : 'neutral'} sub="server side" />
      </div>

      <SectionCard title="Searches per day" icon={<Activity />}>
        <DailyBars daily={a.daily} days={a.days} />
      </SectionCard>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <SectionCard title="Top searches" description="What people look for most" icon={<Search />} bodyClassName="">
          {a.topQueries.length === 0 ? (
            <p className="p-4 text-xs text-zinc-500">No searches in this period.</p>
          ) : (
            <Table>
              <THead>
                <TH>Query</TH>
                <TH className="text-right">Searches</TH>
                <TH className="text-right">Avg results</TH>
                <TH className="text-right">Opened</TH>
              </THead>
              <tbody>
                {a.topQueries.map((r) => (
                  <TR key={r.q}>
                    <TD className="max-w-[260px] truncate">
                      <Link to={searchLink(r.q)} className="font-mono text-xs text-zinc-200 hover:text-accent-200">
                        {r.q}
                      </Link>
                    </TD>
                    <TD className="tabular text-right">{formatNumber(r.searches)}</TD>
                    <TD className={clsx('tabular text-right', r.avgResults === 0 && 'text-amber-300')}>{r.avgResults}</TD>
                    <TD className="tabular text-right">{r.searches ? formatPct((r.clicks / r.searches) * 100, 0) : '—'}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </SectionCard>

        <SectionCard
          title="Searches that found nothing"
          description="Candidates for better names, tags, or a new provider"
          icon={<SearchX />}
          bodyClassName=""
        >
          {a.zeroResults.length === 0 ? (
            <p className="p-4 text-xs text-zinc-500">Every search found something. 🎉</p>
          ) : (
            <Table>
              <THead>
                <TH>Query</TH>
                <TH className="text-right">Searches</TH>
              </THead>
              <tbody>
                {a.zeroResults.map((r) => (
                  <TR key={r.q}>
                    <TD className="max-w-[320px] truncate font-mono text-xs text-zinc-200">{r.q}</TD>
                    <TD className="tabular text-right">{formatNumber(r.searches)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </SectionCard>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <SectionCard title="What people open" description="Result types opened from search" icon={<MousePointerClick />}>
          <Breakdown rows={a.clickedTypes.map((r) => ({ label: typeLabel(r.type), value: r.clicks }))} empty="Nothing opened from search yet." />
        </SectionCard>
        <SectionCard title="Where searches come from" icon={<Users />}>
          <Breakdown rows={a.sources.map((r) => ({ label: SOURCES[r.source] ?? r.source, value: r.searches }))} empty="No searches in this period." />
        </SectionCard>
      </div>
    </>
  );
}

const SOURCES: Record<string, string> = { palette: 'Command palette', page: 'Search page', api: 'API', opensearch: 'Browser address bar' };

function DailyBars({ daily, days }: { daily: SearchAnalytics['daily']; days: number }) {
  // Every day of the period, including the ones without searches.
  const byDay = new Map(daily.map((d) => [d.day, d]));
  const list: SearchAnalytics['daily'] = [];
  const today = new Date();
  for (let i = Math.max(1, days) - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
    const key = d.toISOString().slice(0, 10);
    list.push(byDay.get(key) ?? { day: key, searches: 0, zeroResults: 0 });
  }
  const max = Math.max(1, ...list.map((d) => d.searches));
  return (
    <div>
      <div className="flex h-28 items-end gap-1" role="img" aria-label="Searches per day">
        {list.map((d) => (
          <div key={d.day} className="group relative flex h-full min-w-0 flex-1 flex-col justify-end" title={`${d.day}: ${pluralize(d.searches, 'search', 'searches')}, ${d.zeroResults} found nothing`}>
            <div className="flex w-full flex-col justify-end overflow-hidden rounded-sm" style={{ height: `${(d.searches / max) * 100}%`, minHeight: d.searches ? 2 : 0 }}>
              <div className="w-full bg-amber-500/60" style={{ height: d.searches ? `${(d.zeroResults / d.searches) * 100}%` : 0 }} />
              <div className="w-full flex-1 bg-accent-500/70 group-hover:bg-accent-400" />
            </div>
          </div>
        ))}
      </div>
      <div className="mt-2 flex items-center justify-between text-[11px] text-zinc-500">
        <span>{list[0]?.day}</span>
        <span className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-sm bg-accent-500/70" />
            found something
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-sm bg-amber-500/60" />
            found nothing
          </span>
        </span>
        <span>{list.at(-1)?.day}</span>
      </div>
    </div>
  );
}

function Breakdown({ rows, empty }: { rows: Array<{ label: string; value: number }>; empty: string }) {
  if (!rows.length) return <p className="text-xs text-zinc-500">{empty}</p>;
  const total = rows.reduce((n, r) => n + r.value, 0) || 1;
  return (
    <ul className="flex flex-col gap-2">
      {rows.map((r) => (
        <li key={r.label} className="text-xs">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="truncate text-zinc-300">{r.label}</span>
            <span className="tabular text-zinc-500">
              {formatNumber(r.value)} · {formatPct((r.value / total) * 100, 0)}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
            <div className="h-full rounded-full bg-accent-500/70" style={{ width: `${(r.value / total) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function IndexCard() {
  const providers = useSearchProviders();
  const qc = useQueryClient();
  const reindex = useMutation({
    mutationFn: () => searchApi.reindex(),
    onSuccess: (r) => {
      toast.success('Search index rebuilt', { description: `${pluralize(r.report.docs, 'document')} in ${formatMs(r.report.took)}` });
      void qc.invalidateQueries({ queryKey: ['search-providers'] });
      void qc.invalidateQueries({ queryKey: ['search'] });
    },
    onError: (err) => toast.error('Could not rebuild the index', { description: errorMessage(err) }),
  });
  const status: IndexStatus | undefined = providers.data?.index;
  return (
    <SectionCard
      title="Search index"
      description="Names, descriptions and tags of everything searchable, kept in memory and refreshed in the background. Logs, traces and other telemetry are searched live."
      icon={<Database />}
      actions={
        <Button size="sm" icon={<RefreshCw />} loading={reindex.isPending} onClick={() => reindex.mutate()}>
          Rebuild now
        </Button>
      }
      bodyClassName=""
    >
      {!status ? (
        <p className="p-4 text-xs text-zinc-500">{providers.isLoading ? 'Loading…' : 'Index status is not available.'}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-500">
            <span>
              <Badge tone={status.ready ? 'emerald' : 'amber'}>{status.refreshing ? 'Refreshing' : status.ready ? 'Ready' : 'Warming up'}</Badge>
            </span>
            <span>
              <span className="tabular text-zinc-300">{formatNumber(status.docs)}</span> of {pluralize(status.maxDocs, 'document')}
            </span>
            <span>
              Refreshed <RelativeTime value={status.refreshedAt} fallback="never" />
            </span>
            {status.lastRefreshMs !== null && <span>last refresh took {formatMs(status.lastRefreshMs)}</span>}
          </div>
          <Table>
            <THead>
              <TH>Type</TH>
              <TH className="text-right">Documents</TH>
              <TH>Loaded</TH>
              <TH>State</TH>
            </THead>
            <tbody>
              {status.types.map((t) => (
                <TR key={t.type}>
                  <TD>{providers.data?.providers.find((p) => p.type === t.type)?.label ?? typeLabel(t.type)}</TD>
                  <TD className="tabular text-right">{formatNumber(t.docs)}</TD>
                  <TD>
                    <RelativeTime value={t.loadedAt} className="text-xs text-zinc-500" fallback="not loaded" />
                  </TD>
                  <TD>
                    {t.error ? (
                      <Badge tone="rose" title={t.error}>
                        Error
                      </Badge>
                    ) : t.complete ? (
                      <Badge tone="emerald">Complete</Badge>
                    ) : (
                      <Badge tone="amber" title="More documents than the index keeps; the rest are searched live">
                        Partial
                      </Badge>
                    )}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </>
      )}
    </SectionCard>
  );
}
