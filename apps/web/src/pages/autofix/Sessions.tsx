// The autofix sessions list: every fix, its status, patch size, pull request and CI.
import { ChevronLeft, ChevronRight, CircleOff, Cpu, Plus, PlugZap, Sparkles, Wand2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  AUTOFIX_ACTIVE,
  AUTOFIX_SOURCE_LABELS,
  AUTOFIX_SOURCES,
  AUTOFIX_STEP_LABELS,
  type AutofixSessionList,
  type AutofixSource,
  type AutofixStatus,
} from '@shared/autofix';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatNumber } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useAutofixOverview, useAutofixSessions } from './api';
import { NewFixModal } from './NewFix';
import { AutofixNav, AutofixStatusBadge, Callout, CiStateIcon, DiffStat, FixerBadge, PrLink, SOURCE_ICONS } from './parts';

type Filter = 'all' | 'active' | 'awaiting_approval' | 'merged' | 'suggested' | 'failed' | 'closed';

const FILTERS: Array<{ value: Filter; label: string; statuses: readonly AutofixStatus[] | null }> = [
  { value: 'all', label: 'All', statuses: null },
  { value: 'active', label: 'In progress', statuses: AUTOFIX_ACTIVE.filter((s) => s !== 'awaiting_approval') },
  { value: 'awaiting_approval', label: 'Awaiting approval', statuses: ['awaiting_approval'] },
  { value: 'merged', label: 'Merged', statuses: ['merged'] },
  { value: 'suggested', label: 'Suggestions', statuses: ['suggested'] },
  { value: 'failed', label: 'Failed', statuses: ['failed'] },
  { value: 'closed', label: 'Closed', statuses: ['closed', 'rejected'] },
];

const PAGE = 50;

const countFor = (counts: AutofixSessionList['counts'] | undefined, statuses: readonly AutofixStatus[] | null) => {
  if (!counts) return undefined;
  const all = Object.entries(counts) as Array<[AutofixStatus, number]>;
  return all.filter(([s]) => !statuses || statuses.includes(s)).reduce((n, [, c]) => n + c, 0);
};

export default function SessionsPage() {
  useDocumentTitle('Autofix');
  const navigate = useNavigate();
  const canStart = useCan('responder');
  const [filter, setFilter] = useState<Filter>('all');
  const [source, setSource] = useState<AutofixSource | ''>('');
  const [search, setSearch] = useState('');
  const q = useDebounced(search.trim(), 250);
  const [offset, setOffset] = useState(0);
  const [newOpen, setNewOpen] = useState(false);
  const overview = useAutofixOverview();
  const f = FILTERS.find((x) => x.value === filter)!;
  const list = useAutofixSessions({
    status: filter === 'all' ? undefined : filter === 'active' ? 'active' : f.statuses!.join(','),
    source: source || undefined,
    q: q || undefined,
    limit: PAGE,
    offset,
  });
  useEffect(() => setOffset(0), [filter, source, q]);

  const o = overview.data;
  const counts = list.data?.counts;
  const filtered = Boolean(source || q);
  const total = list.data?.total ?? 0;
  const none = countFor(counts, null) === 0;

  return (
    <div>
      <PageHeader
        icon={<Wand2 />}
        title="Autofix"
        description="From a production error, failing test, slow query or oversized workload to a root cause with cited evidence and a minimal, validated patch, opened as a draft pull request once someone approves it."
        meta={
          o && (
            <>
              <span className="inline-flex items-center gap-1">
                <Cpu className="size-3.5" />
                {o.model ? `Model: ${o.model.name}${o.model.model ? ` (${o.model.model})` : ''}` : o.policy.useModel ? 'No model configured: offline fixers only' : 'Offline fixers only'}
              </span>
              <span className="text-zinc-700">·</span>
              <span>{o.policy.suggestOnly ? 'Suggestions only' : o.policy.requireApproval ? 'Draft pull requests after approval' : 'Draft pull requests without approval'}</span>
            </>
          )
        }
        actions={
          canStart && (
            <Button variant="primary" icon={<Plus />} onClick={() => setNewOpen(true)} disabled={!o}>
              New fix
            </Button>
          )
        }
      />
      <AutofixNav />

      {o && (
        <div className="mb-4 space-y-2">
          {!o.policy.enabled && (
            <Callout
              tone="amber"
              icon={<CircleOff />}
              title="Autofix is turned off"
              action={
                <ButtonLink to="/autofix/policy" size="sm">
                  Open policy
                </ButtonLink>
              }
            >
              No new fix sessions can start until it is turned on in the policy.
            </Callout>
          )}
          {o.policy.enabled && o.connections === 0 && !o.policy.suggestOnly && (
            <Callout
              tone="sky"
              icon={<PlugZap />}
              title="Connect a repository to open pull requests"
              action={
                <ButtonLink to="/autofix/connections" size="sm">
                  Add connection
                </ButtonLink>
              }
            >
              Without a GitHub or GitLab connection, sessions explain the root cause and patch the files you give them, but cannot read your repository or open pull requests.
            </Callout>
          )}
          {o.policy.enabled && o.policy.suggestOnly && (
            <Callout tone="violet" icon={<Sparkles />} title="Suggestions only">
              The policy is set to suggest: sessions explain and propose patches, and never open pull requests.
            </Callout>
          )}
        </div>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SegmentedControl<Filter>
          value={filter}
          onChange={setFilter}
          options={FILTERS.map((x) => ({ value: x.value, label: x.label, count: filtered ? undefined : countFor(counts, x.statuses) }))}
        />
        <Select
          aria-label="Source"
          className="w-48"
          value={source}
          onChange={(e) => setSource(e.target.value as AutofixSource | '')}
          placeholder="All sources"
          options={AUTOFIX_SOURCES.map((s) => ({ value: s, label: AUTOFIX_SOURCE_LABELS[s] }))}
        />
        <SearchInput value={search} onChange={setSearch} placeholder="Search title, service, repository" className="sm:w-64" />
        {list.data && (
          <span className="ml-auto text-xs text-zinc-500">
            {formatNumber(total)} session{total === 1 ? '' : 's'}
          </span>
        )}
      </div>

      {list.isLoading ? (
        <LoadingState />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : !list.data?.sessions.length ? (
        <Card>
          <EmptyState
            icon={<Wand2 />}
            title={none && !filtered ? 'No fixes yet' : 'No sessions match'}
            description={
              none && !filtered ? (
                <>
                  Use <span className="font-medium text-zinc-300">Fix with Opsvorn</span> on an APM error, a database recommendation or a rightsizing recommendation, or report a
                  problem by hand.
                </>
              ) : (
                'Try another status, source or search.'
              )
            }
            action={
              none && !filtered && canStart ? (
                <Button variant="primary" icon={<Plus />} onClick={() => setNewOpen(true)} disabled={!o}>
                  New fix
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <>
          <Card className="overflow-hidden">
            <Table>
              <THead>
                <TH>Problem</TH>
                <TH>Status</TH>
                <TH priority={3}>Fixer</TH>
                <TH className="text-right">Change</TH>
                <TH>Pull request</TH>
                <TH className="text-right">Started</TH>
              </THead>
              <tbody>
                {list.data.sessions.map((s) => {
                  const Icon = SOURCE_ICONS[s.source];
                  return (
                    <TR key={s.id} onClick={() => navigate(`/autofix/sessions/${s.id}`)}>
                      <TD className="max-w-[28rem]">
                        <Link to={`/autofix/sessions/${s.id}`} className="block truncate font-medium text-zinc-100 hover:text-zinc-50" onClick={(e) => e.stopPropagation()}>
                          {s.title}
                        </Link>
                        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-zinc-500">
                          <Icon className="size-3 shrink-0" />
                          <span className="shrink-0">{AUTOFIX_SOURCE_LABELS[s.source]}</span>
                          {s.service && (
                            <>
                              <span className="text-zinc-700">·</span>
                              <span className="truncate font-mono">{s.service}</span>
                            </>
                          )}
                          {s.repo && (
                            <>
                              <span className="text-zinc-700">·</span>
                              <span className="truncate font-mono">{s.repo}</span>
                            </>
                          )}
                        </div>
                      </TD>
                      <TD>
                        <div className="flex flex-col items-start gap-0.5">
                          <AutofixStatusBadge status={s.status} />
                          {s.status === 'running' && <span className="text-[11px] text-zinc-500">{AUTOFIX_STEP_LABELS[s.step]}</span>}
                        </div>
                      </TD>
                      <TD priority={3}>{s.fixer ? <FixerBadge fixer={s.fixer} /> : <span className="text-zinc-600">—</span>}</TD>
                      <TD className="text-right">
                        <DiffStat additions={s.additions} deletions={s.deletions} />
                      </TD>
                      <TD>
                        {s.prUrl ? (
                          <span className="inline-flex items-center gap-1.5">
                            {s.ciState && <CiStateIcon state={s.ciState} />}
                            <PrLink s={s} />
                          </span>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </TD>
                      <TD className="text-right text-xs text-zinc-400">
                        <RelativeTime value={s.createdAt} />
                        {s.createdBy && <div className="truncate text-[11px] text-zinc-600">{s.createdBy.name}</div>}
                      </TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
          </Card>
          {total > PAGE && (
            <div className="mt-3 flex items-center justify-end gap-2 text-xs text-zinc-500">
              <span className="tabular">
                {formatNumber(offset + 1)}–{formatNumber(Math.min(total, offset + PAGE))} of {formatNumber(total)}
              </span>
              <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                Prev
              </Button>
              <Button size="xs" variant="ghost" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
                Next
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          )}
        </>
      )}
      {newOpen && <NewFixModal open onClose={() => setNewOpen(false)} overview={o} />}
    </div>
  );
}
