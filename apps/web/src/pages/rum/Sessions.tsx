// RUM sessions explorer: one row per browser session (user, duration, views, actions, errors,
// frustration signals, device), searchable and filterable, opening the session timeline.
import { formatDuration, type RumSession } from '@shared/rum';
import { clsx } from 'clsx';
import { Bug, ChevronLeft, ChevronRight, Frown, UsersRound } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { EmptyState, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Avatar, Badge, Button, Card } from '../../components/ui';
import { formatCompact, formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useRumSessions } from './api';
import { countryFlag, countryName, DeviceIcon, FilterSelect, pathOf, RumGate, RumHeader, sessionHref, useBackState, userLabel, useParam, useRumQuery } from './common';
import { ReplayLink, useRecorded } from './replay/common';

const PAGE = 50;

const SORT_OPTIONS = [
  { value: 'recent', label: 'Recently active' },
  { value: 'started', label: 'Recently started' },
  { value: 'duration', label: 'Longest' },
  { value: 'views', label: 'Most views' },
  { value: 'errors', label: 'Most errors' },
  { value: 'frustrations', label: 'Most frustration' },
];

const DURATION_OPTIONS = [
  { value: '10000', label: '10 s or longer' },
  { value: '60000', label: '1 min or longer' },
  { value: '300000', label: '5 min or longer' },
  { value: '900000', label: '15 min or longer' },
];

export default function RumSessionsPage() {
  useDocumentTitle('RUM sessions');
  const { range, query } = useRumQuery();
  const [search, setSearch] = useParam('query', '');
  const [text, setText] = useState(search);
  const debounced = useDebounced(text, 300);
  useEffect(() => {
    if (debounced.trim() !== search) setSearch(debounced.trim());
    // Only the debounced input drives the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);
  const [hasErrors, setHasErrors] = useParam('hasErrors', '');
  const [hasFrustration, setHasFrustration] = useParam('hasFrustration', '');
  const [minDuration, setMinDuration] = useParam('minDurationMs', '');
  const [rawSort, setSort] = useParam('sort', 'recent');
  const [rawOffset, setOffset] = useParam('offset', '0');
  const sort = SORT_OPTIONS.some((o) => o.value === rawSort) ? rawSort : 'recent';
  const offset = Math.max(0, Math.floor(Number(rawOffset)) || 0);
  const sessions = useRumSessions({
    ...query,
    query: search,
    hasErrors: hasErrors === 'true' ? 'true' : undefined,
    hasFrustration: hasFrustration === 'true' ? 'true' : undefined,
    minDurationMs: minDuration,
    sort,
    limit: PAGE,
    offset,
  });
  const navigate = useNavigate();
  const here = useBackState();
  const recorded = useRecorded(sessions.data?.sessions.map((s) => s.id) ?? []);

  return (
    <div>
      <RumHeader tab="sessions" range={range} />
      <RumGate>
        <Card className={clsx('transition-opacity', sessions.isPlaceholderData && 'opacity-60')}>
          <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
            <SearchInput value={text} onChange={setText} placeholder="User, email, URL, session or trace id…" className="w-full sm:w-72" />
            <Chip active={hasErrors === 'true'} onClick={() => setHasErrors(hasErrors === 'true' ? null : 'true')} icon={<Bug />}>
              With errors
            </Chip>
            <Chip active={hasFrustration === 'true'} onClick={() => setHasFrustration(hasFrustration === 'true' ? null : 'true')} icon={<Frown />}>
              With frustration
            </Chip>
            <FilterSelect label="Duration" value={minDuration} all="Any" onChange={(v) => setMinDuration(v || null)} options={DURATION_OPTIONS} />
            <FilterSelect label="Sort" value={sort} onChange={(v) => setSort(v)} options={SORT_OPTIONS} className="sm:ml-auto" />
          </div>
          <QueryState query={sessions}>
            {(data) =>
              data.sessions.length === 0 ? (
                <EmptyState
                  compact
                  icon={<UsersRound />}
                  title={offset > 0 ? 'No more sessions' : 'No sessions match'}
                  description={offset > 0 ? 'Go back to the first page.' : 'Widen the time range or relax the filters. Sessions appear seconds after users open your pages.'}
                  action={
                    offset > 0 ? (
                      <Button size="sm" onClick={() => setOffset(null)}>
                        First page
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <>
                  <Table>
                    <THead>
                      <TH>User</TH>
                      <TH>Started</TH>
                      <TH className="text-right">Duration</TH>
                      <TH className="text-right">Views</TH>
                      <TH className="text-right max-md:hidden">Actions</TH>
                      <TH className="text-right">Errors</TH>
                      <TH className="text-right" title="Rage clicks and clicks followed by an error">
                        Frustration
                      </TH>
                      <TH className="max-lg:hidden">Device</TH>
                      <TH priority={2} className="max-xl:hidden">Country</TH>
                      <TH priority={3} className="max-xl:hidden">Application</TH>
                    </THead>
                    <tbody>
                      {data.sessions.map((s) => (
                        <SessionRow key={`${s.appId}:${s.id}`} s={s} replayApp={recorded(s.id)} onOpen={() => navigate(sessionHref(s.id, s.appId), { state: here })} />
                      ))}
                    </tbody>
                  </Table>
                  <div className="flex items-center justify-between border-t border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-500">
                    <span className="tabular">
                      {formatNumber(offset + 1)}–{formatNumber(offset + data.sessions.length)} of {pluralize(data.total, 'session')}
                    </span>
                    {data.total > PAGE && (
                      <div className="flex gap-1">
                        <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => setOffset(String(Math.max(0, offset - PAGE)))}>
                          Previous
                        </Button>
                        <Button size="xs" variant="ghost" disabled={offset + PAGE >= data.total} onClick={() => setOffset(String(offset + PAGE))}>
                          Next <ChevronRight className="size-3.5" />
                        </Button>
                      </div>
                    )}
                  </div>
                </>
              )
            }
          </QueryState>
        </Card>
      </RumGate>
    </div>
  );
}

function Chip({ active, onClick, icon, children }: { active: boolean; onClick: () => void; icon: ReactNode; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        'focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors [&_svg]:size-3.5',
        active ? 'border-accent-500/50 bg-accent-500/10 text-zinc-50' : 'border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
      )}
    >
      {icon}
      {children}
    </button>
  );
}

function SessionRow({ s, replayApp, onOpen }: { s: RumSession; replayApp: string | null; onOpen: () => void }) {
  const label = userLabel(s);
  const secondary = s.user.name ? s.user.email || s.user.id : s.user.email ? s.user.id : null;
  return (
    <TR onClick={onOpen}>
      <TD className="max-w-72 min-w-52">
        <div className="flex items-center gap-2.5">
          <Avatar name={s.user.id || s.user.email || s.user.name ? label : '?'} size="sm" className={clsx(!s.user.id && !s.user.email && !s.user.name && 'opacity-50')} />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className={clsx('truncate text-[13px]', s.user.id || s.user.email || s.user.name ? 'text-zinc-100' : 'text-zinc-400 italic')}>{label}</span>
              {s.active && (
                <Badge tone="emerald" title="Events arrived in the last 15 minutes">
                  <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" />
                  Live
                </Badge>
              )}
              {s.synthetic && (
                <Badge tone="violet" title="Recorded by a synthetic browser check">
                  Synthetic
                </Badge>
              )}
              {replayApp && <ReplayLink sessionId={s.id} appId={replayApp} pill />}
            </div>
            <div className="truncate font-mono text-[11px] text-zinc-500" title={s.firstUrl ?? undefined}>
              {secondary ?? pathOf(s.firstUrl) ?? s.id}
            </div>
          </div>
        </div>
      </TD>
      <TD className="text-xs whitespace-nowrap text-zinc-300">
        <span title={formatDateTime(s.startedAt, { second: '2-digit', year: 'numeric' })}>
          <RelativeTime value={s.startedAt} />
        </span>
      </TD>
      <TD className="tabular text-right text-zinc-200">{formatDuration(s.durationMs)}</TD>
      <TD className="tabular text-right text-zinc-300">{formatCompact(s.viewCount)}</TD>
      <TD className="tabular text-right text-zinc-400 max-md:hidden">{formatCompact(s.actionCount)}</TD>
      <TD className={clsx('tabular text-right', s.errorCount ? 'font-medium text-rose-300' : 'text-zinc-600')}>{formatCompact(s.errorCount)}</TD>
      <TD className={clsx('tabular text-right', s.frustrationCount ? 'font-medium text-amber-300' : 'text-zinc-600')}>{formatCompact(s.frustrationCount)}</TD>
      <TD className="text-xs text-zinc-400 max-lg:hidden">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <DeviceIcon device={s.device} />
          {[s.browser, s.os].filter(Boolean).join(' · ') || '—'}
        </span>
      </TD>
      <TD priority={2} className="text-xs whitespace-nowrap text-zinc-400 max-xl:hidden">
        {s.country ? (
          <span title={countryName(s.country)}>
            {countryFlag(s.country)} {s.country}
          </span>
        ) : (
          '—'
        )}
      </TD>
      <TD priority={3} className="max-w-40 truncate text-xs text-zinc-400 max-xl:hidden">{s.appName}</TD>
    </TR>
  );
}
