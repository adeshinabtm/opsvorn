// Session replay list: recorded browser sessions with headline numbers, searchable and filterable
// like the RUM sessions explorer (same time range and filter bar), each opening the player.
import { replayHref, type ReplaySessionSummary } from '@shared/replay';
import { formatDuration } from '@shared/rum';
import { clsx } from 'clsx';
import { Bug, ChevronLeft, ChevronRight, Clapperboard, Flame, Frown, HardDrive, MousePointerClick, Play, Settings2, Timer } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { EmptyState, QueryState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../../components/data';
import { SearchInput } from '../../../components/form';
import { Avatar, Badge, Button, ButtonLink, Card } from '../../../components/ui';
import { useCan } from '../../../lib/auth';
import { formatBytes, formatCompact, formatDateTime, formatNumber, pluralize } from '../../../lib/format';
import { useDebounced, useDocumentTitle } from '../../../lib/hooks';
import { DeviceIcon, FilterSelect, pathOf, RumGate, RumHeader, useBackState, useParam, useRumHref, useRumQuery } from '../common';
import { useReplays } from './api';
import { ReplaySettingsModal } from './Settings';

const PAGE = 50;

const SORT_OPTIONS = [
  { value: 'recent', label: 'Most recent' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'duration', label: 'Longest' },
  { value: 'activity', label: 'Most interactions' },
  { value: 'errors', label: 'Most errors' },
  { value: 'frustration', label: 'Most frustration' },
];

const DURATION_OPTIONS = [
  { value: '10000', label: '10 s or longer' },
  { value: '60000', label: '1 min or longer' },
  { value: '300000', label: '5 min or longer' },
  { value: '900000', label: '15 min or longer' },
];

const errorsOf = (r: ReplaySessionSummary) => Math.max(r.errorCount, r.consoleErrorCount);
const frustrationOf = (r: ReplaySessionSummary) => Math.max(r.frustrationCount, r.deadClickCount + r.rageClickCount);

export default function ReplayListPage() {
  useDocumentTitle('Session replays');
  const { range, query, filters } = useRumQuery('7d');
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
  const [settingsParam, setSettingsParam] = useParam('settings', '');
  const sort = SORT_OPTIONS.some((o) => o.value === rawSort) ? rawSort : 'recent';
  const offset = Math.max(0, Math.floor(Number(rawOffset)) || 0);
  const list = useReplays({
    ...query,
    query: search || undefined,
    hasErrors: hasErrors === 'true' ? 'true' : undefined,
    hasFrustration: hasFrustration === 'true' ? 'true' : undefined,
    minDurationMs: minDuration || undefined,
    sort,
    limit: PAGE,
    offset,
  });
  const admin = useCan('admin');
  const href = useRumHref();
  const navigate = useNavigate();
  const here = useBackState();
  const filtered = Boolean(search || hasErrors || hasFrustration || minDuration || Object.keys(filters).length);
  const stats = list.data?.stats;

  return (
    <div>
      <RumHeader
        tab="replay"
        range={range}
        actions={
          <>
            <ButtonLink to={href('/rum/replay/heatmaps')} size="sm" icon={<Flame />}>
              Heatmaps
            </ButtonLink>
            {admin && (
              <Button size="sm" icon={<Settings2 />} onClick={() => setSettingsParam('1')}>
                Settings
              </Button>
            )}
          </>
        }
      />
      <RumGate>
        <div className={clsx('mb-4 grid grid-cols-2 gap-3 transition-opacity md:grid-cols-3 xl:grid-cols-5', list.isPlaceholderData && 'opacity-60')}>
          <Stat label="Recorded sessions" icon={<Clapperboard />} value={stats ? formatNumber(stats.sessions) : '—'} sub="In the time range" />
          <Stat
            label="With errors"
            icon={<Bug />}
            tone={stats?.withErrors ? 'rose' : 'neutral'}
            value={stats ? formatNumber(stats.withErrors) : '—'}
            sub={stats?.sessions ? `${Math.round((stats.withErrors / stats.sessions) * 100)}% of recordings` : 'JavaScript and console errors'}
          />
          <Stat
            label="With frustration"
            icon={<Frown />}
            tone={stats?.frustrated ? 'amber' : 'neutral'}
            value={stats ? formatNumber(stats.frustrated) : '—'}
            sub="Rage, dead or error clicks"
          />
          <Stat label="Average duration" icon={<Timer />} value={stats ? formatDuration(stats.avgDurationMs) : '—'} sub="Per recorded session" />
          <Stat label="Stored" icon={<HardDrive />} value={stats ? formatBytes(stats.bytes) : '—'} sub="Compressed recordings" className="max-xl:hidden" />
        </div>
        <Card className={clsx('transition-opacity', list.isPlaceholderData && 'opacity-60')}>
          <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
            <SearchInput value={text} onChange={setText} placeholder="User, email, URL or session id…" className="w-full sm:w-72" />
            <Chip active={hasErrors === 'true'} onClick={() => setHasErrors(hasErrors === 'true' ? null : 'true')} icon={<Bug />}>
              With errors
            </Chip>
            <Chip active={hasFrustration === 'true'} onClick={() => setHasFrustration(hasFrustration === 'true' ? null : 'true')} icon={<Frown />}>
              With frustration
            </Chip>
            <FilterSelect label="Duration" value={minDuration} all="Any" onChange={(v) => setMinDuration(v || null)} options={DURATION_OPTIONS} />
            <FilterSelect label="Sort" value={sort} onChange={(v) => setSort(v)} options={SORT_OPTIONS} className="sm:ml-auto" />
          </div>
          <QueryState query={list}>
            {(data) =>
              data.replays.length === 0 ? (
                offset > 0 ? (
                  <EmptyState
                    compact
                    icon={<Clapperboard />}
                    title="No more recordings"
                    description="Go back to the first page."
                    action={
                      <Button size="sm" onClick={() => setOffset(null)}>
                        First page
                      </Button>
                    }
                  />
                ) : filtered ? (
                  <EmptyState compact icon={<Clapperboard />} title="No recordings match" description="Widen the time range or relax the filters." />
                ) : (
                  <EmptyState
                    icon={<Clapperboard />}
                    title="No session recordings yet"
                    description={
                      <>
                        Watch exactly what users saw, with their clicks, console and network calls next to it. Add{' '}
                        <code className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-[11px] text-zinc-200">sessionReplaySampleRate: 20</code> to{' '}
                        <code className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-[11px] text-zinc-200">OpsvornRum.init</code> to record a share of sessions.
                        Inputs are masked by default.
                      </>
                    }
                    action={
                      admin ? (
                        <Button size="sm" icon={<Settings2 />} onClick={() => setSettingsParam('1')}>
                          Replay settings
                        </Button>
                      ) : undefined
                    }
                  />
                )
              ) : (
                <>
                  <Table>
                    <THead>
                      <TH className="w-10">
                        <span className="sr-only">Play</span>
                      </TH>
                      <TH>User</TH>
                      <TH>Recorded</TH>
                      <TH className="text-right">Duration</TH>
                      <TH className="text-right">Views</TH>
                      <TH className="text-right max-md:hidden" title="Clicks and form inputs">
                        Interactions
                      </TH>
                      <TH className="text-right">Errors</TH>
                      <TH className="text-right" title="Rage clicks, dead clicks and clicks followed by an error">
                        Frustration
                      </TH>
                      <TH className="max-lg:hidden">Device</TH>
                      <TH priority={3} className="text-right max-xl:hidden">Size</TH>
                      <TH priority={2} className="max-2xl:hidden">Application</TH>
                    </THead>
                    <tbody>
                      {data.replays.map((r) => (
                        <ReplayRow key={`${r.appId}:${r.sessionId}`} r={r} onOpen={() => navigate(replayHref(r.sessionId, { appId: r.appId }), { state: here })} />
                      ))}
                    </tbody>
                  </Table>
                  <div className="flex items-center justify-between border-t border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-500">
                    <span className="tabular">
                      {formatNumber(offset + 1)}–{formatNumber(offset + data.replays.length)} of {pluralize(data.total, 'recording')}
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
      <ReplaySettingsModal open={admin && settingsParam === '1'} onClose={() => setSettingsParam(null)} />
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

function ReplayRow({ r, onOpen }: { r: ReplaySessionSummary; onOpen: () => void }) {
  const named = Boolean(r.user.id || r.user.email || r.user.name);
  const label = r.user.name || r.user.email || r.user.id || 'Anonymous user';
  const secondary = r.user.name ? r.user.email || r.user.id : r.user.email ? r.user.id : null;
  const errors = errorsOf(r);
  const frustration = frustrationOf(r);
  return (
    <TR onClick={onOpen} className="group">
      <TD className="w-10 pr-0">
        <span className="flex size-7 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-zinc-300 transition-colors group-hover:border-accent-500/60 group-hover:bg-accent-500 group-hover:text-zinc-50">
          <Play className="ml-px size-3.5 fill-current" />
        </span>
      </TD>
      <TD className="max-w-72 min-w-52">
        <div className="flex items-center gap-2.5">
          <Avatar name={named ? label : '?'} size="sm" className={clsx(!named && 'opacity-50')} />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className={clsx('truncate text-[13px]', named ? 'text-zinc-100' : 'text-zinc-400 italic')}>{label}</span>
              {r.live && (
                <Badge tone="rose" title="Still recording">
                  <span className="size-1.5 animate-pulse rounded-full bg-rose-400" />
                  Live
                </Badge>
              )}
            </div>
            <div className="truncate font-mono text-[11px] text-zinc-500" title={r.firstUrl ?? undefined}>
              {secondary ?? pathOf(r.firstUrl) ?? r.sessionId}
            </div>
          </div>
        </div>
      </TD>
      <TD className="text-xs whitespace-nowrap text-zinc-300">
        <span title={formatDateTime(r.startedAt, { second: '2-digit', year: 'numeric' })}>
          <RelativeTime value={r.startedAt} />
        </span>
      </TD>
      <TD className="tabular text-right text-zinc-200">{formatDuration(r.durationMs)}</TD>
      <TD className="tabular text-right text-zinc-300">{formatCompact(r.viewCount)}</TD>
      <TD className="tabular text-right text-zinc-400 max-md:hidden">
        <span className="inline-flex items-center gap-1" title={`${pluralize(r.clickCount, 'click')}, ${pluralize(r.inputCount, 'input')}`}>
          <MousePointerClick className="size-3 text-zinc-600" />
          {formatCompact(r.clickCount + r.inputCount)}
        </span>
      </TD>
      <TD className={clsx('tabular text-right', errors ? 'font-medium text-rose-300' : 'text-zinc-600')}>{formatCompact(errors)}</TD>
      <TD
        className={clsx('tabular text-right', frustration ? 'font-medium text-amber-300' : 'text-zinc-600')}
        title={frustration ? `${formatNumber(r.rageClickCount)} rage clicks, ${formatNumber(r.deadClickCount)} dead clicks` : undefined}
      >
        {formatCompact(frustration)}
      </TD>
      <TD className="text-xs text-zinc-400 max-lg:hidden">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <DeviceIcon device={r.device} />
          {[r.browser, r.os].filter(Boolean).join(' · ') || '—'}
          {r.viewport && <span className="tabular text-zinc-600 max-2xl:hidden">{`${r.viewport.w}×${r.viewport.h}`}</span>}
        </span>
      </TD>
      <TD priority={3} className="tabular text-right text-xs whitespace-nowrap text-zinc-500 max-xl:hidden">{formatBytes(r.bytes)}</TD>
      <TD priority={2} className="max-w-40 truncate text-xs text-zinc-400 max-2xl:hidden">{r.appName}</TD>
    </TR>
  );
}
