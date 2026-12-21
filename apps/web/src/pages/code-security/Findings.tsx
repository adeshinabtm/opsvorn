import { IGNORE_REASON_LABELS, LANGUAGE_LABELS, type CodeFindingSummary, type CodeLanguage } from '@shared/codesec';
import { clsx } from 'clsx';
import { Activity, Download, EyeOff, FilterX, KeyRound, RotateCcw, SearchX, ShieldCheck, TimerOff, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { BulkBar, EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, MultiSelect, SearchInput, SegmentedControl, Select } from '../../components/form';
import { Avatar, Badge, Button, Card, buttonClass } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDebounced, useDocumentTitle, useUsers } from '../../lib/hooks';
import { FINDING_SORTS, sarifExportUrl, useBulkUpdateFindings, useCodeFindings, useCodeRepos, type FindingQuery, type FindingSort } from './api';
import { LANGUAGE_OPTIONS } from './Overview';
import { AssignPopover, IgnoreModal, SeverityMenu } from './triage';
import {
  CODE_SEV_META,
  CodeSecHeader,
  CodeSeverityBadge,
  CweChips,
  FindingStateBadge,
  Pager,
  PathLine,
  ProductionBadge,
  SEVERITY_DESC,
  SlaCell,
  ToolBadge,
  usePage,
  useParam,
} from './util';

const PAGE_SIZE = 50;

const SORT_LABELS: Record<FindingSort, string> = {
  priority: 'Priority',
  severity: 'Severity',
  newest: 'Newest first',
  oldest: 'Oldest first',
  sla: 'SLA due',
  path: 'File path',
  updated: 'Recently updated',
};

const STATE_OPTIONS = [
  { value: 'active', label: 'Open' },
  { value: 'fixed', label: 'Fixed' },
  { value: 'ignored', label: 'Ignored' },
  { value: 'all', label: 'All' },
];

/** Filters that only arrive through links (rule, CWE, branch...), shown as removable chips. */
const CHIP_PARAMS: Array<{ key: string; label: string }> = [
  { key: 'rule', label: 'Rule' },
  { key: 'cwe', label: 'CWE' },
  { key: 'branch', label: 'Branch' },
  { key: 'tool', label: 'Tool' },
  { key: 'path', label: 'Path' },
  { key: 'scan', label: 'Scan' },
  { key: 'secret', label: 'Secret' },
];

export default function Findings() {
  useDocumentTitle('Findings · Code security');
  const navigate = useNavigate();
  const canTriage = useCan('responder');
  const [repo, setRepo] = useParam('repo');
  const [state, setState] = useParam('state', 'active');
  const [severity, setSeverity] = useParam('severity');
  const [kind, setKind] = useParam('kind');
  const [language, setLanguage] = useParam('language');
  const [assignee, setAssignee] = useParam('assignee');
  const [reachable, setReachable] = useParam('reachable');
  const [sla, setSla] = useParam('sla');
  const [sort, setSort] = useParam('sort', 'priority');
  const [q, setQ] = useParam('q');
  const [rule, setRule] = useParam('rule');
  const [cwe, setCwe] = useParam('cwe');
  const [branch, setBranch] = useParam('branch');
  const [tool, setTool] = useParam('tool');
  const [path, setPath] = useParam('path');
  const [scan, setScan] = useParam('scan');
  const [secret, setSecret] = useParam('secret');
  const [page, setPage] = usePage();
  const chipValues: Record<string, [string, (v: string | null) => void]> = {
    rule: [rule, setRule],
    cwe: [cwe, setCwe],
    branch: [branch, setBranch],
    tool: [tool, setTool],
    path: [path, setPath],
    scan: [scan, setScan],
    secret: [secret, setSecret],
  };

  const [search, setSearch] = useState(q);
  const debounced = useDebounced(search, 300);
  useEffect(() => {
    if (debounced !== q) setQ(debounced);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);
  useEffect(() => setSearch(q), [q]);

  const query: FindingQuery = {
    repo: repo || undefined,
    state,
    severity: severity || undefined,
    kind: kind === 'sast' || kind === 'secret' ? kind : undefined,
    language: language || undefined,
    assignee: assignee || undefined,
    reachable: reachable === 'true' ? true : undefined,
    slaBreached: sla === 'breached' ? true : undefined,
    sort: (FINDING_SORTS as readonly string[]).includes(sort) ? (sort as FindingSort) : 'priority',
    q: q || undefined,
    rule: rule || undefined,
    cwe: cwe || undefined,
    branch: branch || undefined,
    tool: tool || undefined,
    path: path || undefined,
    scan: scan || undefined,
    secret: secret || undefined,
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  };
  const findings = useCodeFindings(query);
  const repos = useCodeRepos();
  const users = useUsers();
  const filtered = Boolean(
    repo || severity || kind || language || assignee || reachable || sla || q || rule || cwe || branch || tool || path || scan || secret || state !== 'active',
  );

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const queryKey = JSON.stringify(query);
  useEffect(() => setSelected(new Set()), [queryKey]);
  const items = findings.data?.items ?? [];
  const selectedItems = items.filter((f) => selected.has(f.id));
  const allSelected = items.length > 0 && selectedItems.length === items.length;
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const bulk = useBulkUpdateFindings();
  const [ignoring, setIgnoring] = useState(false);
  const ids = [...selected];

  const clearAll = () => navigate({ search: '' }, { replace: true });
  const stateOptions = STATE_OPTIONS.some((o) => o.value === state) ? STATE_OPTIONS : [...STATE_OPTIONS, { value: state, label: state }];

  return (
    <>
      <CodeSecHeader
        tab="findings"
        actions={
          <a href={sarifExportUrl({ ...query, limit: undefined, offset: undefined })} download className={buttonClass('secondary', 'sm')}>
            <Download className="size-3.5" />
            Export SARIF
          </a>
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search title, file, rule or fingerprint…" className="sm:w-80" />
        <SegmentedControl options={stateOptions} value={state} onChange={(v) => setState(v)} />
        <SegmentedControl
          options={[
            { value: '', label: 'All kinds' },
            { value: 'sast', label: 'Code' },
            { value: 'secret', label: 'Secrets', icon: <KeyRound /> },
          ]}
          value={kind === 'sast' || kind === 'secret' ? kind : ''}
          onChange={(v) => setKind(v)}
        />
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <MultiSelect
          className="w-56"
          placeholder="Any severity"
          options={SEVERITY_DESC.map((s) => ({ value: s, label: CODE_SEV_META[s].label }))}
          value={severity ? severity.split(',') : []}
          onChange={(v) => setSeverity(SEVERITY_DESC.filter((s) => v.includes(s)).join(','))}
        />
        <Select
          inputSize="sm"
          className="w-48"
          aria-label="Repository"
          placeholder="All repositories"
          value={repo}
          onChange={(e) => setRepo(e.target.value)}
          options={(repos.data ?? []).map((r) => ({ value: r.id, label: r.name }))}
        />
        <Select
          inputSize="sm"
          className="w-36"
          aria-label="Language"
          placeholder="Any language"
          value={language}
          onChange={(e) => setLanguage(e.target.value)}
          options={LANGUAGE_OPTIONS}
        />
        <Select
          inputSize="sm"
          className="w-40"
          aria-label="Assignee"
          placeholder="Anyone"
          value={assignee}
          onChange={(e) => setAssignee(e.target.value)}
          options={[{ value: 'none', label: 'Unassigned' }, ...(users.data ?? []).map((u) => ({ value: u.id, label: u.name }))]}
        />
        <FilterToggle active={reachable === 'true'} onClick={() => setReachable(reachable === 'true' ? null : 'true')} icon={<Activity />}>
          In production
        </FilterToggle>
        <FilterToggle active={sla === 'breached'} onClick={() => setSla(sla === 'breached' ? null : 'breached')} icon={<TimerOff />}>
          SLA breached
        </FilterToggle>
        <div className="ml-auto flex items-center gap-2">
          <label htmlFor="cs-sort" className="text-xs text-zinc-500">
            Sort
          </label>
          <Select
            id="cs-sort"
            inputSize="sm"
            className="w-40"
            value={query.sort}
            onChange={(e) => setSort(e.target.value)}
            options={FINDING_SORTS.map((s) => ({ value: s, label: SORT_LABELS[s] }))}
          />
        </div>
      </div>
      {(CHIP_PARAMS.some((c) => chipValues[c.key]![0]) || filtered) && (
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          {CHIP_PARAMS.filter((c) => chipValues[c.key]![0]).map((c) => {
            const [v, set] = chipValues[c.key]!;
            return (
              <span key={c.key} className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 py-0.5 pr-0.5 pl-2 text-xs">
                <span className="text-zinc-500">{c.label}</span>
                <span className="max-w-64 truncate font-mono text-zinc-200">{c.key === 'secret' || c.key === 'scan' ? v.slice(0, 12) : v}</span>
                <button
                  type="button"
                  aria-label={`Remove the ${c.label.toLowerCase()} filter`}
                  className="cursor-pointer rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                  onClick={() => set(null)}
                >
                  <X className="size-3" />
                </button>
              </span>
            );
          })}
          {filtered && (
            <Button size="xs" variant="ghost" icon={<FilterX />} onClick={clearAll}>
              Clear filters
            </Button>
          )}
        </div>
      )}

      <Card className="overflow-hidden">
        {findings.isLoading ? (
          <LoadingState />
        ) : findings.error ? (
          <ErrorState error={findings.error} onRetry={() => void findings.refetch()} />
        ) : !items.length ? (
          filtered ? (
            <EmptyState
              icon={<SearchX />}
              title="No findings match these filters"
              description="Try another state or severity, or clear the filters."
              action={
                <Button size="sm" icon={<FilterX />} onClick={clearAll}>
                  Clear filters
                </Button>
              }
            />
          ) : (
            <EmptyState icon={<ShieldCheck />} title="No open findings" description="Every finding on default branches is fixed or triaged. New scans show up here." />
          )
        ) : (
          <>
            <Table>
              <THead>
                {canTriage && (
                  <TH className="w-8">
                    <Checkbox
                      ariaLabel="Select every finding on this page"
                      checked={allSelected}
                      indeterminate={selectedItems.length > 0 && !allSelected}
                      onChange={(v) => setSelected(v ? new Set(items.map((f) => f.id)) : new Set())}
                    />
                  </TH>
                )}
                <TH className="w-24">Severity</TH>
                <TH>Finding</TH>
                <TH>CWE</TH>
                <TH>State</TH>
                <TH>Runtime</TH>
                <TH>SLA</TH>
                <TH>Assignee</TH>
                <TH className="text-right">First seen</TH>
              </THead>
              <tbody className={clsx(findings.isPlaceholderData && 'opacity-60')}>
                {items.map((f) => (
                  <FindingRow
                    key={f.id}
                    f={f}
                    selectable={canTriage}
                    selected={selected.has(f.id)}
                    onSelect={() => toggle(f.id)}
                    onOpen={() => navigate(`/code-security/findings/${f.id}`)}
                    showBranch={Boolean(branch || scan)}
                  />
                ))}
              </tbody>
            </Table>
            <Pager page={page} pageSize={PAGE_SIZE} total={findings.data?.total ?? 0} onPage={setPage} />
          </>
        )}
      </Card>

      <BulkBar count={selected.size} onClear={() => setSelected(new Set())}>
        <AssignPopover size="xs" value={null} label="Assign" disabled={bulk.isPending} onChange={(assigneeId) => bulk.mutate({ ids, assigneeId }, { onSuccess: () => setSelected(new Set()) })} />
        <SeverityMenu size="xs" disabled={bulk.isPending} onChange={(s) => bulk.mutate({ ids, severity: s }, { onSuccess: () => setSelected(new Set()) })} />
        {selectedItems.some((f) => f.state !== 'ignored') && (
          <Button size="xs" icon={<EyeOff />} disabled={bulk.isPending} onClick={() => setIgnoring(true)}>
            Ignore
          </Button>
        )}
        {selectedItems.some((f) => f.state === 'ignored') && (
          <Button size="xs" icon={<RotateCcw />} loading={bulk.isPending} onClick={() => bulk.mutate({ ids, ignore: null }, { onSuccess: () => setSelected(new Set()) })}>
            Restore
          </Button>
        )}
      </BulkBar>
      {ignoring && (
        <IgnoreModal
          open
          count={selected.size}
          secrets={selectedItems.some((f) => f.kind === 'secret')}
          loading={bulk.isPending}
          onClose={() => setIgnoring(false)}
          onSubmit={(ignore) =>
            bulk.mutate(
              { ids, ignore },
              {
                onSuccess: () => {
                  setIgnoring(false);
                  setSelected(new Set());
                },
              },
            )
          }
        />
      )}
    </>
  );
}

function FilterToggle({ active, onClick, icon, children }: { active: boolean; onClick: () => void; icon: ReactNode; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        'focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors [&_svg]:size-3.5',
        active ? 'border-accent-500/50 bg-accent-500/10 text-accent-200' : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
      )}
    >
      {icon}
      {children}
    </button>
  );
}

function FindingRow({
  f,
  selectable,
  selected,
  onSelect,
  onOpen,
  showBranch,
}: {
  f: CodeFindingSummary;
  selectable: boolean;
  selected: boolean;
  onSelect: () => void;
  onOpen: () => void;
  showBranch: boolean;
}) {
  const ignoredTitle =
    f.state === 'ignored' && f.ignoreReason
      ? `${IGNORE_REASON_LABELS[f.ignoreReason]}${f.ignoredUntil ? ` until ${new Date(f.ignoredUntil).toLocaleDateString()}` : ''}${f.ignoreComment ? `: ${f.ignoreComment}` : ''}`
      : undefined;
  return (
    <TR onClick={onOpen} selected={selected}>
      {selectable && (
        <TD className="w-8">
          <Checkbox ariaLabel={`Select ${f.title}`} checked={selected} onChange={onSelect} />
        </TD>
      )}
      <TD>
        <CodeSeverityBadge severity={f.severity} />
      </TD>
      <TD className="max-w-0 min-w-80">
        <div className="flex items-center gap-1.5">
          {f.kind === 'secret' && <KeyRound className="size-3.5 shrink-0 text-amber-300" aria-label="Secret" />}
          <Link
            to={`/code-security/findings/${f.id}`}
            onClick={(e) => e.stopPropagation()}
            className="truncate font-medium text-zinc-100 hover:text-accent-200 hover:underline"
          >
            {f.title}
          </Link>
          {f.isNew && <Badge tone="accent">New in scan</Badge>}
          <ToolBadge tool={f.tool} />
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
          <span className="shrink-0 text-zinc-400">{f.repo}</span>
          {showBranch && <span className="shrink-0 font-mono">@{f.branch}</span>}
          <span>·</span>
          <PathLine path={f.path} line={f.line} className="text-[11px]" />
          {f.language !== 'other' && <span className="hidden shrink-0 xl:inline">· {LANGUAGE_LABELS[f.language as CodeLanguage]}</span>}
        </div>
      </TD>
      <TD>
        <CweChips cwe={f.cwe} max={1} />
      </TD>
      <TD>
        <span title={ignoredTitle}>
          <FindingStateBadge state={f.state} />
        </span>
      </TD>
      <TD>{f.production?.reachable ? <ProductionBadge production={f.production} /> : <span className="text-xs text-zinc-600">—</span>}</TD>
      <TD>
        <SlaCell finding={f} />
      </TD>
      <TD>
        {f.assigneeName ? (
          <span className="flex items-center gap-1.5 text-xs whitespace-nowrap text-zinc-300">
            <Avatar name={f.assigneeName} size="xs" />
            {f.assigneeName}
          </span>
        ) : (
          <span className="text-xs text-zinc-600">—</span>
        )}
      </TD>
      <TD className="text-right text-xs text-zinc-500">
        <RelativeTime value={f.firstSeenAt} />
      </TD>
    </TR>
  );
}
