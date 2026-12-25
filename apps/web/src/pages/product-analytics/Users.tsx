import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Building2, ChevronLeft, ChevronRight, UserCheck, Users as UsersIcon } from 'lucide-react';
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Avatar, Badge, Button, Card } from '../../components/ui';
import { formatNumber, relativeTime, pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { analyticsApi } from './api';
import { CsvButton, PaHeader, SegmentSelect, countryFlag, personName, propValueText, userHref } from './common';

type View = 'people' | 'groups';
type Identified = 'all' | 'true' | 'false';
type Sort = 'last_seen' | 'first_seen' | 'event_count';
const PAGE = 50;

export default function Users() {
  useDocumentTitle('Users · Product analytics');
  const [params, setParams] = useSearchParams();
  const view: View = params.get('view') === 'groups' ? 'groups' : 'people';
  return (
    <div>
      <PaHeader tab="users" />
      <div className="mb-3">
        <SegmentedControl<View>
          value={view}
          onChange={(v) => setParams(v === 'groups' ? { view: 'groups' } : {}, { replace: true })}
          options={[
            { value: 'people', label: 'People', icon: <UsersIcon /> },
            { value: 'groups', label: 'Companies', icon: <Building2 /> },
          ]}
        />
      </div>
      {view === 'people' ? <People /> : <Groups />}
    </div>
  );
}

function People() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [q, setQ] = useState(params.get('q') ?? '');
  const debounced = useDebounced(q.trim(), 300);
  const segmentId = params.get('segment');
  const identified = (params.get('identified') as Identified | null) ?? 'all';
  const sort = (params.get('sort') as Sort | null) ?? 'last_seen';
  const [offset, setOffset] = useState(0);
  const set = (key: string, value: string | null) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  const query = { q: debounced || undefined, segmentId: segmentId || undefined, identified: identified === 'all' ? undefined : identified, sort, limit: PAGE, offset };
  const users = useQuery({ queryKey: ['analytics', 'users', query], queryFn: () => analyticsApi.users(query), placeholderData: keepPreviousData });
  const total = users.data?.total ?? 0;

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
        <SearchInput
          value={q}
          onChange={(v) => {
            setQ(v);
            setOffset(0);
          }}
          placeholder="Search by user id, email or name…"
          className="sm:w-72"
        />
        <SegmentSelect
          value={segmentId}
          onChange={(v) => {
            set('segment', v);
            setOffset(0);
          }}
        />
        <SegmentedControl<Identified>
          size="sm"
          value={identified}
          onChange={(v) => {
            set('identified', v === 'all' ? null : v);
            setOffset(0);
          }}
          options={[
            { value: 'all', label: 'Everyone' },
            { value: 'true', label: 'Identified' },
            { value: 'false', label: 'Anonymous' },
          ]}
        />
        <Select
          aria-label="Sort"
          inputSize="sm"
          className="w-40"
          value={sort}
          onChange={(e) => set('sort', e.target.value === 'last_seen' ? null : e.target.value)}
          options={[
            { value: 'last_seen', label: 'Recently seen' },
            { value: 'first_seen', label: 'Newest' },
            { value: 'event_count', label: 'Most active' },
          ]}
        />
        <div className="ml-auto flex items-center gap-2">
          <span className="tabular text-xs text-zinc-500">{users.data ? pluralize(total, 'person', 'people') : ''}</span>
          <CsvButton
            filename="users"
            disabled={!users.data?.users.length}
            rows={() => [
              ['person_id', 'user_id', 'name', 'email', 'identified', 'first_seen', 'last_seen', 'events', 'country', 'browser', 'plan'],
              ...(users.data?.users ?? []).map((u) => [u.personId, u.userId, u.name, u.email, u.identified, u.firstSeen, u.lastSeen, u.eventCount, u.country, u.browser, u.plan]),
            ]}
          />
        </div>
      </div>
      {users.error ? (
        <ErrorState error={users.error} onRetry={() => void users.refetch()} />
      ) : !users.data ? (
        <LoadingState />
      ) : !users.data.users.length ? (
        <EmptyState compact icon={<UsersIcon className="size-6" />} title="No people found" description={debounced ? 'Try a different search.' : 'People appear once events arrive.'} />
      ) : (
        <>
          <div className={clsx('transition-opacity', users.isFetching && 'opacity-60')}>
            <Table>
              <THead>
                <TH>Person</TH>
                <TH>Plan</TH>
                <TH>Location</TH>
                <TH>Browser</TH>
                <TH className="text-right">Events</TH>
                <TH>First seen</TH>
                <TH>Last seen</TH>
              </THead>
              <tbody>
                {users.data.users.map((u) => (
                  <TR key={u.personId} onClick={() => navigate(userHref(u))}>
                    <TD>
                      <div className="flex items-center gap-2.5">
                        <Avatar name={personName(u)} size="sm" />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 truncate font-medium text-zinc-100">
                            {personName(u)}
                            {u.identified && <UserCheck className="size-3.5 text-emerald-400" aria-label="Identified" />}
                          </div>
                          <div className="truncate font-mono text-[11px] text-zinc-500">{u.userId ?? u.personId}</div>
                        </div>
                      </div>
                    </TD>
                    <TD>{u.plan ? <Badge tone={u.plan === 'free' ? 'neutral' : 'violet'}>{u.plan}</Badge> : <span className="text-zinc-600">—</span>}</TD>
                    <TD className="text-zinc-300">{u.country ? `${countryFlag(u.country)} ${u.country}` : '—'}</TD>
                    <TD className="text-zinc-400">{u.browser ?? '—'}</TD>
                    <TD className="tabular text-right text-zinc-300">{formatNumber(u.eventCount)}</TD>
                    <TD className="text-zinc-400">{relativeTime(u.firstSeen)}</TD>
                    <TD className="text-zinc-400">{relativeTime(u.lastSeen)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-zinc-800/70 px-4 py-2 text-xs text-zinc-500">
            <span className="tabular">
              {formatNumber(offset + 1)}–{formatNumber(Math.min(offset + PAGE, total))} of {formatNumber(total)}
            </span>
            <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              Previous
            </Button>
            <Button size="xs" variant="ghost" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
              Next
              <ChevronRight />
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

function Groups() {
  const [q, setQ] = useState('');
  const debounced = useDebounced(q.trim(), 300);
  const groups = useQuery({
    queryKey: ['analytics', 'groups', debounced],
    queryFn: () => analyticsApi.groups({ q: debounced || undefined, limit: 200 }),
    placeholderData: keepPreviousData,
  });
  return (
    <Card>
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
        <SearchInput value={q} onChange={setQ} placeholder="Search companies…" className="sm:w-72" />
        <span className="tabular ml-auto text-xs text-zinc-500">{groups.data ? `${formatNumber(groups.data.groups.length)} companies` : ''}</span>
      </div>
      {groups.error ? (
        <ErrorState error={groups.error} onRetry={() => void groups.refetch()} />
      ) : !groups.data ? (
        <LoadingState />
      ) : !groups.data.groups.length ? (
        <EmptyState
          compact
          icon={<Building2 className="size-6" />}
          title="No companies yet"
          description="Companies (accounts) appear when your app sends Segment group calls: analytics.group('acme', { name: 'Acme', plan: 'enterprise' })."
        />
      ) : (
        <Table>
          <THead>
            <TH>Company</TH>
            <TH className="text-right">Members</TH>
            <TH>Traits</TH>
            <TH>First seen</TH>
            <TH>Last seen</TH>
          </THead>
          <tbody>
            {groups.data.groups.map((g) => (
              <TR key={g.groupId}>
                <TD>
                  <div className="flex items-center gap-2.5">
                    <Avatar name={g.name ?? g.groupId} size="sm" />
                    <div className="min-w-0">
                      <div className="truncate font-medium text-zinc-100">{g.name ?? g.groupId}</div>
                      <div className="truncate font-mono text-[11px] text-zinc-500">{g.groupId}</div>
                    </div>
                  </div>
                </TD>
                <TD className="tabular text-right text-zinc-300">{formatNumber(g.members)}</TD>
                <TD>
                  <div className="flex max-w-md flex-wrap gap-1">
                    {Object.entries(g.properties)
                      .filter(([k]) => k !== 'name')
                      .slice(0, 5)
                      .map(([k, v]) => (
                        <span key={k} className="rounded border border-zinc-800 bg-zinc-950/40 px-1.5 py-0.5 text-[11px] text-zinc-400">
                          {k}: <span className="text-zinc-200">{propValueText(v)}</span>
                        </span>
                      ))}
                  </div>
                </TD>
                <TD className="text-zinc-400">{relativeTime(g.firstSeen)}</TD>
                <TD className="text-zinc-400">{relativeTime(g.lastSeen)}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
